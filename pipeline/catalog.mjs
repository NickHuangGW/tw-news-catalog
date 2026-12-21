// 把 state 組成網頁用的資料檔（拆檔，手機好載入）：
//   data/top.json        首頁第一屏（最新＋近 7 天最熱門各一批），先顯示
//   data/index.json      全部影片的列表欄位，背景載入後可篩選、排序、搜尋
//   data/search.json     搜尋補充（被截短的完整標題＋影片關鍵字），與 index.json 同順序，第一次搜尋時才載入
//   data/d/<n>.json      詳情分片（完整標題、說明），進入影片頁才載入
//   data/catalog.json    完整目錄（給其他程式用，網頁不載入）
// 檔名不變；內容版本 ver 寫在 index/top 裡，其餘檔案以 ?v=ver 取用，舊快取自然失效。
import { fold, hash } from './text.mjs';
import { TOPICS, videoTopics, lengthKind } from './topics.mjs';

export const INDEX_COLS = ['id', 'title', 'ch', 'topics', 'duration', 'views', 'publishedAt'];
export const TITLE_MAX = 48;
const DAY = 86400000;

const chars = (t) => [...String(t ?? '')];
const cut = (t) => { const a = chars(t); return a.length > TITLE_MAX ? a.slice(0, TITLE_MAX - 1).join('') + '…' : a.join(''); };
const isCut = (t) => chars(t).length > TITLE_MAX;
const cleanDesc = (d) => String(d ?? '').replace(/#[^\s#]+/g, ' ').replace(/https?:\/\/\S+/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 300);

/** id → 分片編號（前端用同一個函式） */
export function shardOf(id, n) {
  let h = 0;
  for (const c of String(id)) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return h % n;
}

/** state → 目錄（影片由新到舊） */
export function assemble(state, config = {}) {
  const tracked = Object.values(state.channels).filter((c) => c.tracked);
  const trackedIds = new Set(tracked.map((c) => c.id));
  const videos = Object.values(state.videos)
    .filter((v) => trackedIds.has(v.channelId) && !v.live && v.duration > 0)
    .filter((v) => !(config.blockedWords ?? []).some((w) => fold(v.title).includes(fold(w))))
    .map((v) => ({
      id: v.id,
      title: v.title,
      channelId: v.channelId,
      topics: videoTopics(v.title),
      kind: lengthKind(v.duration),
      duration: v.duration,
      views: v.views ?? 0,
      publishedAt: v.publishedAt,
      desc: cleanDesc(v.description),
      tags: (v.tags ?? []).slice(0, 8),
    }))
    .sort((a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt)));
  const counts = {};
  for (const v of videos) counts[v.channelId] = (counts[v.channelId] ?? 0) + 1;
  const channels = tracked
    .map((c) => ({ id: c.id, title: c.title, thumb: c.thumb ?? '', subs: c.subs ?? 0, views: c.views ?? 0, handle: c.handle ?? null, count: counts[c.id] ?? 0 }))
    .sort((a, b) => b.views - a.views);
  const stats = { videos: videos.length, channels: channels.length, videosKnown: Object.keys(state.videos).length };
  return { videos, channels, stats };
}

/** 目錄 → { files: { 相對路徑: 物件 }, ver, shards } */
export function buildFiles({ videos, channels }, { generatedAt, demo = false, perShard = 400, topN = 120, now = Date.now() } = {}) {
  const ver = hash(generatedAt + ':' + videos.length).slice(0, 8);
  const shards = Math.max(1, Math.ceil(videos.length / perShard));
  const topics = TOPICS.map(([name]) => name);
  const topicIdx = new Map(topics.map((t, i) => [t, i]));
  const chIdx = new Map(channels.map((c, i) => [c.id, i]));
  const chRows = channels.map((c) => [c.id, c.title, c.thumb, c.subs, c.views, c.count, c.handle ?? '']);
  const rowOf = (v) => [v.id, cut(v.title), chIdx.get(v.channelId), v.topics.map((t) => topicIdx.get(t)), v.duration, v.views, String(v.publishedAt ?? '').slice(0, 16)];
  const head = { version: 1, ver, generatedAt, demo, topics, shards, cols: INDEX_COLS, total: videos.length, channels: chRows };
  const index = { ...head, rows: videos.map(rowOf) };

  // 首屏：最新 topN 支＋近 7 天觀看數最高的 topN 支
  const pick = new Set(videos.slice(0, topN));
  videos.filter((v) => now - Date.parse(v.publishedAt) <= 7 * DAY).sort((a, b) => b.views - a.views).slice(0, topN).forEach((v) => pick.add(v));
  const top = { ...head, partial: true, rows: videos.filter((v) => pick.has(v)).map(rowOf) };

  // 搜尋補充：完整標題（若被截短）＋影片關鍵字中標題沒有的字
  const search = {
    ver,
    q: videos.map((v) => {
      const base = fold(v.title);
      const extra = v.tags.map(fold).filter((t) => t && !base.includes(t)).slice(0, 5);
      return [isCut(v.title) ? base : '', ...extra].filter(Boolean).join(' ');
    }),
  };

  const details = Array.from({ length: shards }, () => ({}));
  for (const v of videos) {
    const d = {};
    if (isCut(v.title)) d.title = v.title;
    if (v.desc) d.desc = v.desc;
    details[shardOf(v.id, shards)][v.id] = d;
  }
  const files = { 'data/index.json': index, 'data/top.json': top, 'data/search.json': search };
  details.forEach((d, i) => (files[`data/d/${i}.json`] = { ver, videos: d }));
  return { files, ver, shards };
}
