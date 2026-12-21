#!/usr/bin/env node
// 命令列入口。
//   node pipeline/run.mjs --out dist                  正式：需要環境變數 YT_API_KEY
//   node pipeline/run.mjs --out dist --offline        不呼叫 API，只用上一次的 state 重組網站
//   node pipeline/run.mjs --out dist --mock           用虛構資料示範，不連網
// 其他選項：--state <path>（上一次的 state.json，預設 <out>/data/state.json）
//           --config <path>（預設 config.json）  --budget <units>（本次最多用多少；不會超過每日預算扣掉今天已用的）
//           --channels <dir>（手動頻道清單資料夾，預設 channels/）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { YouTube, Quota } from './youtube.mjs';
import { update, emptyState, budgetForRun } from './update.mjs';
import { loadChannelList } from './channels.mjs';
import { assemble, buildFiles } from './catalog.mjs';
import { t2sMap, hash } from './text.mjs';
import { mockFetch, MOCK_NOW } from './mock.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const a = { out: 'dist', offline: false, mock: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--offline') a.offline = true;
    else if (k === '--mock') a.mock = true;
    else if (k.startsWith('--')) a[k.slice(2)] = argv[++i];
  }
  return a;
}

function readJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const out = path.resolve(args.out);
  const config = readJson(path.resolve(args.config ?? path.join(ROOT, 'config.json')), null);
  if (!config) throw new Error('讀不到設定檔 config.json');
  const statePath = path.resolve(args.state ?? path.join(out, 'data', 'state.json'));
  const state = args.mock ? emptyState() : readJson(statePath, emptyState());
  const mode = args.mock ? 'mock' : args.offline ? 'offline' : 'online';
  const now = mode === 'mock' ? MOCK_NOW : Date.now();
  const { budget, usedToday, day } = budgetForRun(state, config, now, args.budget);
  const quota = new Quota(budget);
  const channelList = loadChannelList(path.resolve(args.channels ?? path.join(ROOT, 'channels')));
  let summary = null;

  console.log(`模式：${mode}；上次執行：${state.lastRun ?? '（無）'}；本次可用額度：${budget} units（${day} 太平洋時間已用 ${usedToday}）；手動頻道 ${channelList.length} 個`);
  if (mode !== 'offline') {
    const key = mode === 'mock' ? 'MOCK' : process.env.YT_API_KEY;
    if (!key) {
      console.error('找不到環境變數 YT_API_KEY。請先設定（見 README.md），或改用 --mock / --offline。');
      process.exitCode = 2;
      return;
    }
    const fetchImpl = mode === 'mock' ? mockFetch() : globalThis.fetch;
    const yt = new YouTube({ key, quota, fetchImpl, log: args.verbose ? console.log : () => {} });
    summary = await update(state, config, { yt, fetchImpl, now, log: console.log, channelList: mode === 'mock' ? [] : channelList });
  }

  const cat = assemble(state, config);
  const generatedAt = new Date(mode === 'mock' ? now : Date.now()).toISOString();
  const meta = {
    generatedAt, mode, quotaUsed: quota.used, quotaBudget: budget, quotaToday: state.quotaDay ?? null,
    calls: quota.calls, bySteps: quota.bySteps, summary, stats: cat.stats,
  };

  // 輸出：網站檔案 + 資料
  copyDir(path.join(ROOT, 'web'), out);
  const ver = hash(fs.readFileSync(path.join(ROOT, 'web', 'app.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'web', 'style.css'), 'utf8'));
  const indexPath = path.join(out, 'index.html');
  fs.writeFileSync(indexPath, fs.readFileSync(indexPath, 'utf8').replace('href="style.css"', `href="style.css?v=${ver}"`).replace('src="app.js"', `src="app.js?v=${ver}"`));
  fs.mkdirSync(path.join(out, 'data'), { recursive: true });
  fs.writeFileSync(path.join(out, 'data', 'catalog.json'), JSON.stringify({ version: 1, generatedAt, source: 'YouTube Data API v3', demo: mode === 'mock', channels: cat.channels, videos: cat.videos }));
  fs.rmSync(path.join(out, 'data', 'd'), { recursive: true, force: true });
  fs.mkdirSync(path.join(out, 'data', 'd'), { recursive: true });
  const { files, ver: dataVer } = buildFiles(cat, { generatedAt, demo: mode === 'mock', now });
  for (const [rel, obj] of Object.entries(files)) fs.writeFileSync(path.join(out, rel), JSON.stringify(obj));
  meta.dataVer = dataVer;
  fs.writeFileSync(path.join(out, 'data', 'meta.json'), JSON.stringify(meta, null, 2));
  fs.writeFileSync(path.join(out, 'data', 'state.json'), JSON.stringify(state));
  fs.writeFileSync(path.join(out, 't2s.json'), JSON.stringify(Object.fromEntries(t2sMap())));

  console.log(`完成：${cat.stats.videos} 支影片、${cat.stats.channels} 個頻道`);
  console.log(`配額用量：${quota.used} / ${budget} units ${JSON.stringify(quota.calls)}`);
  console.log(`各步驟用量：${JSON.stringify(quota.bySteps)}`);
  if (summary) console.log(`摘要：${JSON.stringify(summary)}`);
  return { cat, meta, state };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`執行失敗：${e.message}`);
    process.exitCode = 1;
  });
}
