import test from 'node:test';
import assert from 'node:assert/strict';
import { YouTube, Quota } from '../pipeline/youtube.mjs';
import { update, emptyState, budgetForRun, prune } from '../pipeline/update.mjs';
import { assemble, buildFiles } from '../pipeline/catalog.mjs';
import { isTargetChannel, videoTopics } from '../pipeline/topics.mjs';
import { mockFetch, mockData, MOCK_NOW } from '../pipeline/mock.mjs';

const cfg = {
  quotaBudget: 1500, maxUnitsPerRun: 150, maxUnitsPerDiscoverRun: 800, reserveUnits: 20, trackTopN: 40, keepDays: 30, pollPages: 3,
  maxDiscoverSearches: 6, discoverQueries: [{ q: '新聞' }, { q: '政論' }], hotDays: 2, statsEveryHours: 6, maxStatsCalls: 40,
};
const HOUR = 3600000, DAY = 24 * HOUR;
const run = async (state, config = cfg, opts = {}) => {
  const now = opts.now ?? MOCK_NOW;
  const budget = opts.budget ?? budgetForRun(state, config, now).budget;
  const fetchImpl = mockFetch(opts.data);
  const quota = new Quota(budget);
  const summary = await update(state, config, { yt: new YouTube({ key: 'k', quota, fetchImpl }), fetchImpl, now, log: () => {} });
  return { summary, quota, budget };
};

test('台灣新聞頻道判斷', () => {
  assert.equal(isTargetChannel({ title: '某某新聞台', description: '', country: 'TW' }), true);
  assert.equal(isTargetChannel({ title: '政論節目', description: '台灣時事政論', country: null }), true);
  assert.equal(isTargetChannel({ title: '港聞', description: '香港新聞', country: 'HK' }), false);
  assert.equal(isTargetChannel({ title: '遊戲實況', description: '遊戲直播', country: 'TW' }), false);
});

test('主題標籤', () => {
  assert.ok(videoTopics('立法院三讀通過預算案').includes('政治'));
  assert.ok(videoTopics('颱風逼近 氣象署發布海上警報').includes('氣象災害'));
  assert.ok(videoTopics('台積電股價創新高').includes('財經'));
  assert.ok(!videoTopics('Taiwan maintains').includes('科技'), '不會因為 taiwan 裡的 ai 誤判');
});

test('每次執行上限：要找頻道那次 800，平常 150；每天合計不超過 1500', () => {
  const s = emptyState();
  assert.equal(budgetForRun(s, cfg, MOCK_NOW).budget, 800);
  s.lastDiscover = new Date(MOCK_NOW).toISOString();
  assert.equal(budgetForRun(s, cfg, MOCK_NOW).budget, 150);
  s.quotaDay = { day: budgetForRun(s, cfg, MOCK_NOW).day, used: 1400 };
  assert.equal(budgetForRun(s, cfg, MOCK_NOW).budget, 100);
});

test('追新片用上傳清單：超過 15 支也不漏，整頁都新會翻頁；30 天前與直播不收', async () => {
  const state = emptyState();
  const { summary, quota } = await run(state);
  const data = mockData();
  const A = data.channels[0].id;
  const fromA = Object.values(state.videos).filter((v) => v.channelId === A);
  assert.ok(fromA.length >= 70, `收到 ${fromA.length} 支`);
  assert.ok(summary.pollPages >= 2, '整頁都新時往後翻');
  assert.ok(!state.videos.mNA_old && !state.videos.mNA_live);
  assert.ok(state.videos.mNB_talk);
  assert.ok(!state.videos.mNC_hk && !state.videos.mND_game);
  assert.ok(quota.used <= 800);
});

test('之後每次：每個頻道只看第一頁，額度很少', async () => {
  const state = emptyState();
  await run(state);
  const r2 = await run(state, cfg, { now: MOCK_NOW + 3 * HOUR });
  assert.equal(r2.budget, 150);
  assert.equal(r2.quota.calls.search ?? 0, 0);
  assert.equal(r2.summary.pollPages, 2, '兩個頻道各一頁');
  assert.ok(r2.quota.used <= 150);
});

test('30 天前的影片會被修剪', async () => {
  const state = emptyState();
  await run(state);
  const n = Object.keys(state.videos).length;
  prune(state, cfg, MOCK_NOW + 31 * DAY);
  assert.ok(Object.keys(state.videos).length < n);
  assert.equal(Object.keys(state.videos).length, 0);
});

test('拆檔：首屏與索引一致', async () => {
  const state = emptyState();
  await run(state);
  const cat = assemble(state, cfg);
  const { files } = buildFiles(cat, { generatedAt: new Date(MOCK_NOW).toISOString(), now: MOCK_NOW });
  assert.equal(files['data/index.json'].rows.length, cat.videos.length);
  assert.equal(files['data/search.json'].q.length, cat.videos.length);
  assert.ok(files['data/top.json'].rows.length > 0);
});
