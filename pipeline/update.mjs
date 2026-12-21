// 定時更新（時事目錄，每 3 小時一次）。額度分工：
//   找頻道：每 discoverEveryDays 天用 search.list（type=channel、依觀看數排序，100 units／次）找台灣新聞頻道，
//           再用 channels.list 取國家與總觀看數，取總觀看數最高的 trackTopN 個追蹤
//   追新片：每個頻道抓上傳清單第一頁（playlistItems.list，1 unit／50 支），整頁都新才往後翻；不補舊片
//   補資料：videos.list 一次 50 支（1 unit）；近 hotDays 天的影片每 statsEveryHours 小時更新觀看數
//   只留 keepDays（預設 30）天內的影片
//   預算保護：每個太平洋時間日合計不超過 quotaBudget；每次執行另有上限 maxUnitsPerRun（要找頻道那次用 maxUnitsPerDiscoverRun），
//             讓一天內的每一次都分得到額度
import { QuotaExceeded, COSTS, isGone } from './youtube.mjs';
import { isTargetChannel } from './topics.mjs';

const DAY = 86400000;

export function emptyState() {
  return { version: 1, lastRun: null, channels: {}, videos: {}, skipped: {} };
}

const iso = (t) => new Date(t).toISOString();
const olderThan = (when, days, now) => !when || now - Date.parse(when) > days * DAY;

/** YouTube 配額以太平洋時間午夜重置：回傳 YYYY-MM-DD */
export function pacificDay(now) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date(now));
}

/** 本次可用額度＝每日預算 − 今天（太平洋時間）已用；--budget 只能再往下調 */
export function budgetForRun(state, config, now, override) {
  const day = pacificDay(now);
  const usedToday = state.quotaDay?.day === day ? state.quotaDay.used : 0;
  const daily = config.quotaBudget ?? 1500;
  const discoverDue = (config.discoverQueries ?? []).length > 0 && olderThan(state.lastDiscover, config.discoverEveryDays ?? 30, now);
  const perRun = discoverDue ? config.maxUnitsPerDiscoverRun ?? daily : config.maxUnitsPerRun ?? daily;
  const cap = override != null && Number.isFinite(Number(override)) ? Math.min(Number(override), daily) : daily;
  return { budget: Math.max(0, Math.min(cap - usedToday, perRun)), usedToday, day };
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

/** 依總觀看數排出要追蹤的頻道 */
export function rankChannels(state, config) {
  const blocked = new Set(config.blockedChannels ?? []);
  return Object.values(state.channels)
    .filter((c) => !blocked.has(c.id) && (c.listed || c.seed || isTargetChannel(c, config)))
    .sort((a, b) => (b.views ?? 0) - (a.views ?? 0));
}

/**
 * 更新 state（就地修改）。回傳本次的日誌摘要。
 * deps: { yt, fetchImpl, now, log, channelList: [{id?|handle?, title}] }
 */
export async function update(state, config, { yt, fetchImpl = globalThis.fetch, now = Date.now(), log = console.log, channelList = [] }) {
  const summary = {
    discovered: 0, searched: 0, candidates: 0, tracked: 0, newlyTracked: 0, listed: 0,
    polled: 0, pollPages: 0, pollNew: 0,
    newVideos: 0, liveSkipped: 0, statsRefreshed: 0, refreshed: 0, removed: 0, apiSkipped: 0,
    skippedSteps: [], stoppedByQuota: false,
  };
  const q = yt.quota;
  const reserve = config.reserveUnits ?? 50;
  const afford = (method, n = 1) => q.remaining - COSTS[method] * n >= reserve;
  const keepMs = (config.keepDays ?? 365) * DAY;
  const tooOld = (date) => date && now - Date.parse(date) > keepMs;
  const pendingVideos = new Set();
  const seenThisRun = new Set();
  const nowIso = iso(now);
  const known = (id) => state.videos[id] || state.skipped?.[id];

  const addVideoIds = (ids) => {
    let added = 0;
    for (const id of ids) {
      if (!known(id) && !pendingVideos.has(id)) { pendingVideos.add(id); added++; }
      seenThisRun.add(id);
    }
    return added;
  };

  async function fetchPendingVideos() {
    const ids = [...pendingVideos];
    if (!ids.length) return;
    const affordable = Math.max(0, Math.floor((q.remaining - Math.floor(reserve / 3)) / COSTS.videos)) * 50;
    const take = ids.slice(0, affordable);
    pendingVideos.clear();
    if (take.length < ids.length) summary.skippedSteps.push(`videos:${ids.length - take.length}`);
    if (!take.length) return;
    const step = q.step;
    q.step = 'videos';
    const vids = await yt.videos(take);
    q.step = step;
    for (const v of vids) {
      // 直播中或預告中的影片還沒有長度與最終觀看數：先不記，下次 RSS 再看到時重抓
      if (v.live) { summary.liveSkipped++; continue; }
      if (tooOld(v.publishedAt) || !state.channels[v.channelId]?.tracked) { state.skipped[v.id] = 1; continue; }
      state.videos[v.id] = { ...v, fetchedAt: nowIso, statsAt: nowIso };
      summary.newVideos++;
    }
  }

  async function addChannels(ids) {
    const fresh = [...new Set(ids)].filter((id) => !state.channels[id]);
    if (!fresh.length || !afford('channels', Math.ceil(fresh.length / 50))) return [];
    const step = q.step;
    q.step = 'channels';
    const got = await yt.channels(fresh);
    q.step = step;
    for (const c of got) state.channels[c.id] = { ...c, tracked: false, fetchedAt: nowIso };
    return got;
  }

  try {
    state.skipped ??= {};

    // 0. 手動指定的頻道（channels/ 資料夾、config.seedChannels）一律追蹤
    q.step = 'channels';
    state.handles ??= {};
    const wanted = [
      ...(config.seedChannels ?? []).map((s) => ({ ...(typeof s === 'string' ? { id: s } : s), seed: true })),
      ...channelList.map((c) => ({ ...c, listed: true })),
    ];
    const resolved = [];
    for (const sd of wanted) {
      let id = sd.id;
      if (!id && sd.handle) {
        id = state.handles[sd.handle.toLowerCase()];
        if (!id) {
          if (!afford('channels')) continue;
          const c = await yt.channelByHandle(sd.handle);
          if (!c) { log(`找不到頻道 ${sd.handle}`); continue; }
          state.handles[sd.handle.toLowerCase()] = id = c.id;
          state.channels[c.id] ??= { ...c, tracked: false, fetchedAt: nowIso };
        }
      }
      if (id) resolved.push({ id, sd });
    }
    await addChannels(resolved.map((r) => r.id));
    for (const { id, sd } of resolved) {
      const ch = state.channels[id];
      if (!ch) continue;
      if (sd.seed) ch.seed = true;
      if (sd.listed) ch.listed = true;
    }
    summary.listed = Object.values(state.channels).filter((c) => c.listed).length;

    // 1. 30 天刷新（開發者政策要求定期重新取得或刪除 API 資料）——放最前面，確保一定做得到
    q.step = 'refresh';
    const stale = Object.values(state.videos)
      .filter((v) => olderThan(v.fetchedAt, config.refreshAfterDays ?? 25, now))
      .sort((a, b) => String(a.fetchedAt).localeCompare(String(b.fetchedAt)))
      .slice(0, (config.maxRefreshVideoCalls ?? 40) * 50)
      .map((v) => v.id);
    if (stale.length) {
      const got = new Map((await yt.videos(stale)).map((v) => [v.id, v]));
      for (const id of stale) {
        if (got.has(id)) {
          state.videos[id] = { ...got.get(id), fetchedAt: nowIso, statsAt: nowIso };
          summary.refreshed++;
        } else {
          delete state.videos[id]; // 已刪除或轉為私人
          summary.removed++;
        }
      }
    }
    const staleCh = Object.values(state.channels).filter((c) => olderThan(c.fetchedAt, config.refreshAfterDays ?? 25, now)).map((c) => c.id);
    if (staleCh.length && afford('channels', Math.ceil(staleCh.length / 50))) {
      const got = new Map((await yt.channels(staleCh)).map((c) => [c.id, c]));
      for (const id of staleCh) {
        if (got.has(id)) Object.assign(state.channels[id], got.get(id), { fetchedAt: nowIso });
        else delete state.channels[id];
      }
    }

    // 2. 找頻道：依觀看數排序搜尋頻道，取總觀看數最高的台灣新聞頻道
    q.step = 'discover';
    const queries = (config.discoverQueries ?? []).filter((x) => x.enabled !== false);
    if (queries.length && olderThan(state.lastDiscover, config.discoverEveryDays ?? 30, now)) {
      const ids = [];
      let done = 0;
      for (const dq of queries) {
        if (done >= (config.maxDiscoverSearches ?? 10) || !afford('search')) { summary.skippedSteps.push('discover'); break; }
        const got = await yt.searchChannels({ q: dq.q, order: 'viewCount', regionCode: config.regionCode ?? 'TW', relevanceLanguage: config.relevanceLanguage ?? 'zh-Hant' });
        done++;
        ids.push(...got);
      }
      summary.searched = done;
      summary.discovered = (await addChannels(ids)).length;
      if (done === queries.length || done >= (config.maxDiscoverSearches ?? 10)) state.lastDiscover = nowIso;
    }

    // 3. 決定追蹤哪些頻道：手動指定的＋總觀看數前 trackTopN 名（已追蹤的不會被擠掉）
    const ranked = rankChannels(state, config);
    summary.candidates = ranked.length;
    const topN = config.trackTopN ?? 60;
    const beforeTracked = new Set(Object.values(state.channels).filter((c) => c.tracked).map((c) => c.id));
    let auto = ranked.filter((c) => !c.listed && !c.seed && c.tracked).length;
    for (const c of ranked) {
      if (c.listed || c.seed) { c.tracked = true; continue; }
      if (c.tracked) continue;
      if (auto >= topN) continue;
      c.tracked = true;
      auto++;
    }
    for (const id of config.blockedChannels ?? []) if (state.channels[id]) state.channels[id].tracked = false;
    const trackedList = Object.values(state.channels).filter((c) => c.tracked);
    summary.tracked = trackedList.length;
    summary.newlyTracked = trackedList.filter((c) => !beforeTracked.has(c.id)).length;

    // 4. 追新片：新聞台一天上傳幾十到上百支，RSS 只列 15 支會漏，改抓上傳清單第一頁（50 支、1 unit）；
    //    整頁都是新的才往後翻，最多 pollPages 頁；比 keepDays 舊的不收
    q.step = 'poll';
    let polled = 0;
    const order = [...trackedList].sort((x, y) => String(x.polledAt ?? '').localeCompare(String(y.polledAt ?? ''))); // 最久沒看的先看
    for (const ch of order) {
      if (!ch.uploads) continue;
      let token;
      for (let i = 0; i < (config.pollPages ?? 3); i++) {
        if (!afford('playlistItems', 2)) { summary.skippedSteps.push('poll'); break; }
        let page;
        try { page = await yt.playlistPage(ch.uploads, token); } catch (e) {
          if (!isGone(e)) throw e;
          summary.apiSkipped++;
          break;
        }
        summary.pollPages++;
        const fresh = page.ids.filter((id, k) => !known(id) && !tooOld(page.dates[k]));
        summary.pollNew += addVideoIds(fresh);
        token = page.next;
        const reachedOld = page.ids.some((id, k) => known(id) || tooOld(page.dates[k]));
        if (reachedOld || !page.next) break;
      }
      ch.polledAt = nowIso;
      polled++;
      if (pendingVideos.size >= 1000) await fetchPendingVideos();
      if (!afford('playlistItems', 2)) break;
    }
    summary.polled = polled;
    await fetchPendingVideos();

    // 6. 近期影片更新觀看數（排「熱門」用）：近 hotDays 天、上次更新超過 statsEveryHours 小時
    q.step = 'stats';
    const hotMs = (config.hotDays ?? 14) * DAY;
    const hot = Object.values(state.videos)
      .filter((v) => now - Date.parse(v.publishedAt) <= hotMs && olderThan(v.statsAt, (config.statsEveryHours ?? 20) / 24, now))
      .map((v) => v.id);
    const calls = Math.min(Math.ceil(hot.length / 50), config.maxStatsCalls ?? 40, Math.max(0, Math.floor((q.remaining - reserve) / COSTS.videos)));
    if (calls > 0) {
      const ids = hot.slice(0, calls * 50);
      const got = new Map((await yt.videos(ids)).map((v) => [v.id, v]));
      for (const id of ids) {
        if (got.has(id)) { Object.assign(state.videos[id], { views: got.get(id).views, likes: got.get(id).likes, statsAt: nowIso }); summary.statsRefreshed++; }
        else { delete state.videos[id]; summary.removed++; }
      }
    } else if (hot.length) summary.skippedSteps.push('stats');
  } catch (e) {
    if (e instanceof QuotaExceeded) {
      summary.stoppedByQuota = true;
      log(`⚠️ ${e.message}，已取得的資料仍會輸出。`);
    } else throw e;
  }
  q.step = 'other';
  summary.skippedSteps = [...new Set(summary.skippedSteps)];

  prune(state, config, now);
  state.lastRun = nowIso;
  recordQuota(state, now, q);
  return summary;
}

/** 記下今天（太平洋時間）已用多少，並保留最近 30 次的用量明細 */
export function recordQuota(state, now, quota) {
  const day = pacificDay(now);
  const prev = state.quotaDay?.day === day ? state.quotaDay.used : 0;
  state.quotaDay = { day, used: prev + quota.used };
  state.quotaHistory ??= [];
  state.quotaHistory.push({ at: iso(now), day, used: quota.used, calls: { ...quota.calls }, bySteps: { ...quota.bySteps } });
  state.quotaHistory = state.quotaHistory.slice(-30);
}

/** 刪掉超過 keepDays 天的影片、沒在追蹤的頻道的影片與沒用到的頻道，控制 state 大小 */
export function prune(state, config, now = Date.now()) {
  const keepMs = (config.keepDays ?? 365) * DAY;
  for (const v of Object.values(state.videos)) {
    const ch = state.channels[v.channelId];
    if (!ch?.tracked || now - Date.parse(v.publishedAt) > keepMs) {
      state.skipped[v.id] = 1;
      delete state.videos[v.id];
    }
  }
  const sk = Object.keys(state.skipped ?? {});
  if (sk.length > 200000) for (const id of sk.slice(0, sk.length - 200000)) delete state.skipped[id];
  // 沒追蹤的候選頻道只留 isTargetChannel 的（下次排名用），其他刪掉
  for (const c of Object.values(state.channels)) {
    if (c.tracked || c.listed || c.seed) continue;
    if (!isTargetChannel(c, config)) delete state.channels[c.id];
  }
}
