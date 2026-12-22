// 台灣時事新聞影片目錄 PWA：純前端，資料來自 data/ 的分片檔；收藏與看過紀錄只存在本機 localStorage。
const $app = document.getElementById('app');
const PAGE = 30;
const HOUR = 3600000, DAY = 24 * HOUR;

const TIME_FILTERS = [
  ['all', '全部'],
  ['1h', '1 小時內', HOUR],
  ['6h', '6 小時內', 6 * HOUR],
  ['1d', '24 小時內', DAY],
  ['7d', '7 天內', 7 * DAY],
];
const LEN_FILTERS = [
  ['all', '全部'],
  ['short', 'Shorts（1 分內）', (v) => v.duration <= 60],
  ['mid', '1–30 分', (v) => v.duration > 60 && v.duration < 1800],
  ['long', '30 分以上', (v) => v.duration >= 1800],
];
const SORTS = {
  new: ['最新', (a, b) => cmp(b.publishedAt, a.publishedAt)],
  hot: ['觀看數', (a, b) => b.views - a.views || cmp(b.publishedAt, a.publishedAt)],
};
const cmp = (a, b) => String(a ?? '').localeCompare(String(b ?? ''));

// ---------- 本機儲存 ----------
const store = {
  // 同一個網域（github.io）下還有其他目錄網站，鍵名加前綴避免互相覆蓋
  get(k, d) { try { return JSON.parse(localStorage.getItem('news:' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('news:' + k, JSON.stringify(v)); } catch {} },
};
let favs = store.get('favs', {}); // { videoId: addedAt }
let seen = store.get('seen', {}); // { videoId: at }
const ui = Object.assign({ topic: 'all', time: 'all', len: 'noshort', sort: 'new', ch: 'all' }, store.get('ui', {}), { q: '' });
if (!LEN_FILTERS.some(([k]) => k === ui.len) && ui.len !== 'noshort') ui.len = 'noshort';
const saveUi = () => store.set('ui', { ...ui, q: '' });
const FILTER_DEFAULTS = { topic: 'all', time: 'all', len: 'noshort', ch: 'all' };
const activeFilters = () => Object.entries(FILTER_DEFAULTS).filter(([k, d]) => ui[k] !== d).length;
let filtersOpen = false;
let shown = PAGE;

// ---------- 資料（拆檔載入） ----------
let catalog = null, byId = new Map(), chById = new Map(), t2s = {};
let indexReady = null, searchReady = null, searchLoaded = false;
const detailCache = new Map();

function decode(data) {
  const ix = Object.fromEntries(data.cols.map((c, i) => [c, i]));
  const chans = data.channels.map(([id, title, thumb, subs, views, count, handle]) => ({ id, title, thumb, subs, views, count, handle }));
  const videos = data.rows.map((r) => {
    const ch = chans[r[ix.ch]] ?? { id: '', title: '' };
    const v = {
      id: r[ix.id], title: r[ix.title], channel: ch, topics: r[ix.topics].map((i) => data.topics[i]).filter(Boolean),
      duration: r[ix.duration], views: r[ix.views], publishedAt: r[ix.publishedAt],
    };
    v.t = Date.parse(v.publishedAt.length <= 16 ? v.publishedAt + 'Z' : v.publishedAt);
    v.q = fold([v.title, ch.title, v.topics.join(' ')].join(' '));
    return v;
  });
  return { chans, videos };
}

function setCatalog(data, partial) {
  const prev = byId;
  const { chans, videos } = decode(data);
  for (const v of videos) { const old = prev.get(v.id); if (old?.detail) Object.assign(v, { detail: old.detail, title: old.title, q2: old.q2 }); }
  catalog = { ver: data.ver, generatedAt: data.generatedAt, demo: data.demo, topics: data.topics, shards: data.shards, total: data.total, partial, videos, channels: chans };
  byId = new Map(videos.map((v) => [v.id, v]));
  chById = new Map(chans.map((c) => [c.id, c]));
  const badge = document.getElementById('dataBadge');
  badge.hidden = !data.demo;
  badge.textContent = '示範資料';
}

const getJson = (url, opts) => fetch(url, opts).then((r) => { if (!r.ok) throw new Error(`${url} HTTP ${r.status}`); return r.json(); });

async function load() {
  t2s = await getJson('t2s.json').catch(() => ({}));
  const top = await getJson('data/top.json', { cache: 'no-cache' });
  setCatalog(top, true);
  indexReady = getJson(`data/index.json?v=${top.ver}`).then((full) => {
    setCatalog(full, false);
    if (searchLoaded) { searchReady = null; searchLoaded = false; if (ui.q.trim()) loadSearch(); }
    afterIndex();
  });
  indexReady.catch(() => {
    const c = document.getElementById('count');
    if (c) c.textContent = '完整目錄載入失敗，請重新整理';
  });
}

function afterIndex() {
  if (document.getElementById('results')) {
    if (document.activeElement?.id === 'q') renderResults();
    else { const y = window.scrollY; renderHome(); window.scrollTo(0, y); }
  }
}

function loadSearch() {
  if (searchReady) return searchReady;
  searchReady = (indexReady ?? Promise.resolve())
    .then(() => getJson(`data/search.json?v=${catalog.ver}`))
    .then((d) => {
      if (d.ver !== catalog.ver || d.q.length !== catalog.videos.length) return;
      catalog.videos.forEach((v, i) => (v.q2 = d.q[i]));
      searchLoaded = true;
      if (document.getElementById('results')) renderResults();
    })
    .catch(() => {});
  return searchReady;
}

function shardOf(id, n) {
  let h = 0;
  for (const c of String(id)) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return h % n;
}

async function loadDetail(v) {
  if (v.detail) return v;
  const n = shardOf(v.id, catalog.shards);
  const key = `${catalog.ver}/${n}`;
  if (!detailCache.has(key)) detailCache.set(key, getJson(`data/d/${n}.json?v=${catalog.ver}`).catch((e) => { detailCache.delete(key); throw e; }));
  const d = (await detailCache.get(key)).videos[v.id] ?? {};
  v.detail = d;
  if (d.title) v.title = d.title;
  return v;
}

/** 與管線相同的折疊：NFKC、逐字轉簡體、小寫 */
function fold(s) {
  let out = '';
  for (const ch of String(s ?? '').normalize('NFKC')) out += t2s[ch] ?? ch;
  return out.toLowerCase().replace(/\s+/g, ' ').trim();
}

// ---------- 工具 ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const thumb = (id) => `https://i.ytimg.com/vi/${encodeURIComponent(id)}/mqdefault.jpg`;
const ytUrl = (id) => `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
const fmtNum = (n) => (n >= 1e8 ? `${(n / 1e8).toFixed(1)} 億` : n >= 1e4 ? `${(n / 1e4).toFixed(1)} 萬` : String(n ?? 0));
const fmtDur = (sec) => {
  if (!sec) return '';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
};
function ago(t) {
  const d = Date.now() - t;
  if (!Number.isFinite(d)) return '';
  if (d < HOUR) return `${Math.max(1, Math.round(d / 60000))} 分鐘前`;
  if (d < DAY) return `${Math.round(d / HOUR)} 小時前`;
  if (d < 30 * DAY) return `${Math.round(d / DAY)} 天前`;
  return new Date(t).toLocaleDateString('zh-TW', { year: 'numeric', month: 'numeric', day: 'numeric' });
}
const markSeen = (id) => { seen[id] = new Date().toISOString(); const keys = Object.keys(seen); if (keys.length > 3000) for (const k of keys.slice(0, keys.length - 3000)) delete seen[k]; store.set('seen', seen); };

// ---------- 卡片 ----------
function card(v) {
  const tags = v.topics.slice(0, 3).map((t) => `<span class="tag">${esc(t)}</span>`).join('');
  const meta = [v.views ? `${fmtNum(v.views)} 次觀看` : '', ago(v.t)].filter(Boolean).join(' · ');
  return `<article class="card ${seen[v.id] ? 'seen' : ''}">
    <a class="thumbwrap" href="#/v/${encodeURIComponent(v.id)}"><img class="thumb" loading="lazy" alt="" src="${thumb(v.id)}" onerror="this.style.visibility='hidden'"><span class="dur">${v.duration <= 60 ? 'Shorts' : fmtDur(v.duration)}</span></a>
    <a class="body" href="#/v/${encodeURIComponent(v.id)}">
      <div class="title">${esc(v.title)}</div>
      <div class="meta">${esc(v.channel.title)}</div>
      <div class="meta">${esc(meta)}${seen[v.id] ? ' · <span class="seenmark">看過</span>' : ''}</div>
      ${tags ? `<div class="tags">${tags}</div>` : ''}
    </a>
    <button class="fav" data-fav="${esc(v.id)}" aria-pressed="${!!favs[v.id]}" aria-label="收藏">${favs[v.id] ? '★' : '☆'}</button>
  </article>`;
}

// ---------- 探索（首頁） ----------
function filtered() {
  const terms = fold(ui.q).split(' ').filter(Boolean);
  if (terms.length && !searchLoaded) loadSearch();
  const span = TIME_FILTERS.find(([k]) => k === ui.time)?.[2];
  const lenFn = ui.len === 'noshort' ? (v) => v.duration > 60 : LEN_FILTERS.find(([k]) => k === ui.len)?.[2];
  const now = Date.now();
  const list = catalog.videos.filter((v) => {
    if (ui.ch !== 'all' && v.channel.id !== ui.ch) return false;
    if (ui.topic !== 'all' && !v.topics.includes(ui.topic)) return false;
    if (span && now - v.t > span) return false;
    if (lenFn && !lenFn(v)) return false;
    return terms.every((t) => v.q.includes(t) || (v.q2 && v.q2.includes(t)));
  });
  list.sort(SORTS[ui.sort]?.[1] ?? SORTS.new[1]);
  if (!terms.length) return list;
  // 標題吻合的排前面，其次是頻道名稱
  const rank = (v) => (terms.every((x) => fold(v.title).includes(x)) ? 0 : terms.every((x) => fold(v.channel.title).includes(x)) ? 1 : 2);
  return list.map((v, i) => [rank(v), i, v]).sort((x, y) => x[0] - y[0] || x[1] - y[1]).map((x) => x[2]);
}

function chips(key, options) {
  return options.map(([v, label]) => `<button class="chip" data-k="${key}" data-v="${esc(v)}" aria-pressed="${ui[key] === v}">${esc(label)}</button>`).join('');
}

function renderHome() {
  const topics = catalog.topics.filter((t) => catalog.videos.some((v) => v.topics.includes(t)));
  const ch = ui.ch !== 'all' ? chById.get(ui.ch) : null;
  $app.innerHTML = `
    ${catalog.demo ? '<div class="notice">目前是<b>示範資料</b>（虛構內容）。設定好 YouTube API Key 並執行更新後，就會換成真實目錄。</div>' : ''}
    <form class="search" role="search" id="searchForm">
      <span aria-hidden="true">⌕</span>
      <input id="q" type="search" enterkeyhint="search" placeholder="搜尋新聞標題、頻道、主題" value="${esc(ui.q)}" autocomplete="off">
      <button type="button" id="clearQ" aria-label="清除" ${ui.q ? '' : 'hidden'}>✕</button>
    </form>
    ${ch ? `<div class="filterbar"><span class="chip on-ch">頻道：${esc(ch.title)}</span><button type="button" class="chip" id="clearCh">✕ 所有頻道</button></div>` : ''}
    <div class="row topics">${chips('topic', [['all', '全部主題'], ...topics.map((t) => [t, t])])}</div>
    <div class="filterbar">
      <button type="button" class="chip" id="toggleFilters" aria-expanded="${filtersOpen}">篩選${activeFilters() ? `（${activeFilters()}）` : ''} ${filtersOpen ? '▴' : '▾'}</button>
      <button type="button" class="chip" id="resetFilters" ${activeFilters() ? '' : 'hidden'}>清除篩選</button>
    </div>
    <div class="filters" id="filters" ${filtersOpen ? '' : 'hidden'}>
      <div class="row"><span class="row-label">時間</span>${chips('time', TIME_FILTERS.map(([k, l]) => [k, l]))}</div>
      <div class="row"><span class="row-label">長度</span>${chips('len', [['noshort', '不含 Shorts'], ...LEN_FILTERS.map(([k, l]) => [k, l])])}</div>
    </div>
    <div class="toolbar">
      <span id="count"></span>
      <select id="sort" aria-label="排序">${Object.entries(SORTS).map(([k, [l]]) => `<option value="${k}" ${ui.sort === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
    </div>
    <div id="results"></div>`;
  renderResults();

  const q = document.getElementById('q');
  let timer;
  const applyQuery = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (q.value === ui.q) return;
      ui.q = q.value;
      shown = PAGE;
      document.getElementById('clearQ').hidden = !ui.q;
      renderResults();
    }, 120);
  };
  for (const ev of ['input', 'compositionend', 'change', 'search', 'keyup']) q.addEventListener(ev, applyQuery);
  document.getElementById('searchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    ui.q = q.value;
    renderResults();
    q.blur();
  });
  document.getElementById('toggleFilters').addEventListener('click', () => { filtersOpen = !filtersOpen; renderHome(); });
  document.getElementById('resetFilters').addEventListener('click', resetFilters);
  document.getElementById('clearCh')?.addEventListener('click', () => { ui.ch = 'all'; saveUi(); shown = PAGE; renderHome(); });
  document.getElementById('clearQ').addEventListener('click', () => {
    q.value = ui.q = '';
    document.getElementById('clearQ').hidden = true;
    renderResults();
  });
  document.getElementById('sort').addEventListener('change', (e) => { ui.sort = e.target.value; shown = PAGE; saveUi(); renderResults(); });
  $app.querySelectorAll('.chip[data-k]').forEach((b) =>
    b.addEventListener('click', () => {
      ui[b.dataset.k] = b.dataset.v;
      shown = PAGE;
      saveUi();
      $app.querySelectorAll(`.chip[data-k="${b.dataset.k}"]`).forEach((x) => x.setAttribute('aria-pressed', x === b));
      const n = activeFilters();
      document.getElementById('toggleFilters').textContent = `篩選${n ? `（${n}）` : ''} ${filtersOpen ? '▴' : '▾'}`;
      document.getElementById('resetFilters').hidden = !n;
      renderResults();
    }),
  );
}

function renderResults() {
  const list = filtered();
  const n = activeFilters();
  document.getElementById('count').textContent = `${ui.q.trim() ? `「${ui.q.trim()}」` : ''}${list.length} 支影片${n ? `（套用 ${n} 個篩選）` : ''}${catalog.partial ? `（先顯示部分，完整 ${catalog.total} 支載入中…）` : ui.q.trim() && !searchLoaded ? '（搜尋資料載入中…）' : ''}`;
  const el = document.getElementById('results');
  if (!catalog.videos.length && !catalog.partial) {
    el.innerHTML = '<p class="empty">目錄還沒有資料。到 GitHub repo 的 Actions 分頁手動執行一次「定時更新目錄」即可。</p>';
    return;
  }
  if (!list.length) {
    el.innerHTML = `<p class="empty">沒有符合的影片。${n ? '目前有篩選條件，<button class="chip" id="emptyReset">清除篩選再找</button>' : '試試別的關鍵字。'}</p>`;
    document.getElementById('emptyReset')?.addEventListener('click', resetFilters);
    return;
  }
  el.innerHTML = `<div class="list">${list.slice(0, shown).map(card).join('')}</div>${list.length > shown ? '<button class="more" id="more">載入更多</button>' : ''}`;
  document.getElementById('more')?.addEventListener('click', () => { shown += PAGE; renderResults(); });
}

function resetFilters() {
  Object.assign(ui, FILTER_DEFAULTS);
  shown = PAGE;
  saveUi();
  const q = document.getElementById('q')?.value ?? '';
  renderHome();
  document.getElementById('q').value = ui.q = q;
  document.getElementById('clearQ').hidden = !q;
  renderResults();
}

// ---------- 影片頁 ----------
let routeSeq = 0;
async function waitIndex() {
  if (!catalog.partial) return true;
  const seq = routeSeq;
  $app.innerHTML = '<p class="empty">載入中…</p>';
  await indexReady?.catch(() => {});
  return seq === routeSeq;
}

async function renderVideo(id) {
  const seq = routeSeq;
  let v = byId.get(id);
  if (!v && !(await waitIndex())) return;
  v ??= byId.get(id);
  if (!v) {
    $app.innerHTML = '<a class="back" href="#/">‹ 返回</a><p class="empty">找不到這支影片，可能已經下架或超過 30 天保留期間。</p>';
    return;
  }
  if (!v.detail) {
    if (!$app.querySelector('.hero')) $app.innerHTML = '<p class="empty">載入中…</p>';
    try { await loadDetail(v); } catch { v.detail = {}; }
    if (seq !== routeSeq) return;
  }
  const more = catalog.videos.filter((x) => x.channel.id === v.channel.id && x.id !== v.id && x.duration > 60).slice(0, 8);
  $app.innerHTML = `
    <a class="back" href="#/" onclick="if(history.length>1){history.back();return false}">‹ 返回</a>
    <section class="hero">
      <a class="thumbwrap" data-play="${esc(v.id)}" href="${ytUrl(v.id)}" target="_blank" rel="noopener"><img class="thumb" alt="" src="${thumb(v.id)}" onerror="this.style.visibility='hidden'"><span class="playbig" aria-hidden="true">▶</span></a>
      <div class="info">
        <h1>${esc(v.title)}</h1>
        <div class="meta"><a class="chlink" href="#/c/${encodeURIComponent(v.channel.id)}">${esc(v.channel.title)}</a> · ${fmtDur(v.duration)}${v.views ? ` · ${fmtNum(v.views)} 次觀看` : ''} · ${esc(ago(v.t))}</div>
        <div class="tags">${v.topics.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>
        <div class="actions">
          <a class="btn primary" data-play="${esc(v.id)}" href="${ytUrl(v.id)}" target="_blank" rel="noopener">▶ 在 YouTube 觀看</a>
          <button class="btn" data-fav="${esc(v.id)}" aria-pressed="${!!favs[v.id]}">${favs[v.id] ? '★ 已收藏' : '☆ 收藏'}</button>
          <a class="btn" href="#/c/${encodeURIComponent(v.channel.id)}">頻道其他影片</a>
        </div>
        ${v.detail?.desc ? `<div class="desc">${esc(v.detail.desc)}</div>` : ''}
      </div>
    </section>
    ${more.length ? `<section class="eps"><h2>${esc(v.channel.title)} 的最新影片</h2>${more.map((x) => `<a class="ep" href="#/v/${encodeURIComponent(x.id)}"><span class="t">${esc(x.title)}</span><span class="d">${esc(ago(x.t))}</span></a>`).join('')}</section>` : ''}
    <p class="meta" style="margin-top:14px">影片由 YouTube 提供，點擊後在 YouTube 播放。主題依標題自動判斷，可能有誤；只保留最近 30 天的影片。</p>`;
  $app.querySelectorAll('[data-play]').forEach((a) => a.addEventListener('click', () => markSeen(v.id)));
}

// ---------- 頻道 ----------
async function renderChannels() {
  if (!(await waitIndex())) return;
  const list = [...catalog.channels].sort((a, b) => b.views - a.views);
  $app.innerHTML = `
    <h2 style="margin:4px 0 4px">頻道</h2>
    <p class="meta" style="margin:0 0 12px">依頻道總觀看數排序，共 ${list.length} 個。點頻道只看它的影片。</p>
    <div class="chlist">${list.map((c, i) => `
      <a class="chrow" href="#/c/${encodeURIComponent(c.id)}">
        <span class="rank">${i + 1}</span>
        ${c.thumb ? `<img class="avatar" loading="lazy" alt="" src="${esc(c.thumb)}" onerror="this.style.visibility='hidden'">` : '<span class="avatar"></span>'}
        <span class="chinfo"><span class="chname">${esc(c.title)}</span><span class="meta">${fmtNum(c.subs)} 位訂閱 · 總觀看 ${fmtNum(c.views)} · 收錄 ${c.count} 支</span></span>
      </a>`).join('')}
    </div>`;
}

async function renderChannel(id) {
  if (!(await waitIndex())) return;
  if (!chById.has(id)) {
    $app.innerHTML = '<a class="back" href="#/channels">‹ 頻道</a><p class="empty">找不到這個頻道。</p>';
    return;
  }
  ui.ch = id;
  saveUi();
  shown = PAGE;
  renderHome();
  const c = chById.get(id);
  $app.insertAdjacentHTML('afterbegin', `<div class="chhead"><a class="back" href="#/channels">‹ 頻道</a>
    <a class="btn" href="https://www.youtube.com/channel/${encodeURIComponent(c.id)}" target="_blank" rel="noopener">在 YouTube 開啟頻道</a></div>`);
}

// ---------- 收藏 ----------
async function renderFavs() {
  if (!(await waitIndex())) return;
  const entries = Object.entries(favs).sort((a, b) => cmp(b[1], a[1])).map(([id]) => byId.get(id)).filter(Boolean);
  const missing = Object.keys(favs).filter((id) => !byId.has(id)).length;
  $app.innerHTML = `
    <h2 style="margin:4px 0 12px">收藏</h2>
    ${entries.length ? `<div class="list">${entries.map(card).join('')}</div>` : '<p class="empty">還沒有收藏。在影片卡片上點 ☆ 就能收藏，之後在這裡找。</p>'}
    ${missing ? `<p class="meta">另有 ${missing} 支已從目錄移除（可能已下架或超過保留期間）。</p>` : ''}`;
}

// ---------- 設定 ----------
async function renderSettings() {
  let meta = null;
  try { meta = await fetch('data/meta.json', { cache: 'no-cache' }).then((r) => r.json()); } catch {}
  $app.innerHTML = `
    <h2 style="margin:4px 0 12px">設定</h2>
    <section class="panel">
      <h2>加到主畫面</h2>
      ${installHtml()}
    </section>
    <section class="panel">
      <h2>資料</h2>
      <p>目錄更新時間：${esc(catalog.generatedAt ? new Date(catalog.generatedAt).toLocaleString('zh-TW') : '未知')}<br>
      共 ${catalog.total} 支影片、${catalog.channels.length} 個頻道${catalog.demo ? '（示範資料）' : ''}
      ${meta?.quotaUsed != null ? `<br>上次更新使用 API 配額：${meta.quotaUsed} units` : ''}</p>
      <p>收藏 ${Object.keys(favs).length} 支、看過 ${Object.keys(seen).length} 支，只存在這支手機的瀏覽器裡。</p>
    </section>
    <section class="panel">
      <h2>看過紀錄</h2>
      <label class="setting"><span>清除「看過」標記<small>從這裡點去 YouTube 觀看的影片會標成看過</small></span><button class="btn" id="clearSeen">清除</button></label>
    </section>
    <section class="panel">
      <h2>關於</h2>
      <p>本目錄自動挑選總觀看數較高的台灣新聞 YouTube 頻道，每 3 小時更新，只保留最近 30 天，透過 YouTube API Services 取得公開影片資訊，只保存標題、縮圖網址與連結，不下載或轉載影片，影片一律在 YouTube 播放。
      使用本目錄即表示同意 <a href="https://www.youtube.com/t/terms" target="_blank" rel="noopener">YouTube 服務條款</a>；資料處理請參考 <a href="https://policies.google.com/privacy" target="_blank" rel="noopener">Google 隱私權政策</a>。
      本目錄是個人整理，與 YouTube 及各頻道無關，不代表任何立場。</p>
    </section>`;
  document.getElementById('installBtn')?.addEventListener('click', doInstall);
  document.getElementById('clearSeen').addEventListener('click', () => {
    if (!confirm('確定要清除所有「看過」標記嗎？')) return;
    seen = {};
    store.set('seen', seen);
    renderSettings();
  });
}

// ---------- 加到主畫面 ----------
// Chrome 的自動安裝提示由瀏覽器自己決定要不要跳（被關掉一次後會很久不再出現），
// 所以另外提供按鈕：有 beforeinstallprompt 就直接叫出安裝視窗，否則顯示手動步驟。
let installEvt = null;
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent);
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvt = e;
  if (!store.get('installHidden', false) && !isStandalone()) showInstallBar();
  if (location.hash === '#/settings') renderSettings();
});
window.addEventListener('appinstalled', () => {
  installEvt = null;
  document.getElementById('installBar')?.remove();
});
function showInstallBar() {
  if (document.getElementById('installBar')) return;
  const bar = document.createElement('div');
  bar.id = 'installBar';
  bar.className = 'install-bar';
  bar.innerHTML = '<span>把「時事新聞」加到主畫面，像 App 一樣開啟</span><button class="btn" id="installBarBtn">安裝</button><button class="install-x" id="installBarX" aria-label="不要再顯示">✕</button>';
  document.body.appendChild(bar);
  bar.querySelector('#installBarBtn').addEventListener('click', doInstall);
  bar.querySelector('#installBarX').addEventListener('click', () => {
    store.set('installHidden', true);
    bar.remove();
  });
}
async function doInstall() {
  if (!installEvt) {
    alert(isIOS() ? '請用 Safari 開啟本頁，點下方「分享」→「加入主畫面」。' : '請點 Chrome 右上角「⋮」→「加到主畫面」或「安裝應用程式」。');
    return;
  }
  installEvt.prompt();
  await installEvt.userChoice.catch(() => {});
  installEvt = null;
  document.getElementById('installBar')?.remove();
  if (location.hash === '#/settings') renderSettings();
}
function installHtml() {
  if (isStandalone()) return '<p>目前已經是從主畫面開啟的 App。</p>';
  const how = isIOS()
    ? 'iPhone／iPad：用 Safari 開啟本頁，點下方「分享」→「加入主畫面」。'
    : 'Android：點 Chrome 右上角「⋮」→「加到主畫面」或「安裝應用程式」。';
  return `<p>${how}</p><button class="btn" id="installBtn">安裝到主畫面</button>`;
}

// ---------- 收藏按鈕（事件委派） ----------

$app.addEventListener('click', (e) => {
  const b = e.target.closest('[data-fav]');
  if (!b) return;
  e.preventDefault();
  const id = b.dataset.fav;
  if (favs[id]) delete favs[id];
  else favs[id] = new Date().toISOString();
  store.set('favs', favs);
  const on = !!favs[id];
  b.setAttribute('aria-pressed', on);
  b.textContent = b.classList.contains('btn') ? (on ? '★ 已收藏' : '☆ 收藏') : on ? '★' : '☆';
});

// ---------- 路由 ----------
function route() {
  if (!catalog) return;
  routeSeq++;
  const h = location.hash.replace(/^#/, '') || '/';
  let tab = 'home';
  if (h.startsWith('/v/')) (tab = ''), renderVideo(decodeURIComponent(h.slice(3)));
  else if (h.startsWith('/c/')) (tab = 'channels'), renderChannel(decodeURIComponent(h.slice(3)));
  else if (h === '/channels') (tab = 'channels'), renderChannels();
  else if (h === '/fav') (tab = 'fav'), renderFavs();
  else if (h === '/settings') (tab = 'settings'), renderSettings();
  else renderHome();
  document.querySelectorAll('.tabbar a').forEach((a) => a.classList.toggle('on', a.dataset.tab === tab));
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);

load()
  .then(route)
  .catch((e) => {
    $app.innerHTML = `<p class="empty">目錄資料載入失敗，請檢查網路後重新整理。<br><small>${esc(e.message)}</small></p>`;
  });

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// ---------- 切換目錄選單：點選單外面就收起來 ----------
document.addEventListener('click', (e) => {
  const d = document.getElementById('siteSwitch');
  if (d?.open && !d.contains(e.target)) d.open = false;
});
