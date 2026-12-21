// 假的 YouTube API（只供示範與測試，不連網、不耗配額）。所有頻道與影片都是虛構的示範資料（時事目錄用）。
const DAY = 86400000;
export const MOCK_NOW = Date.parse('2026-12-01T12:00:00Z');

function vid(id, channelId, title, { min = 12, daysAgo = 1, views = 1000, desc = '', live = null } = {}) {
  const sec = Math.round(min * 60);
  return {
    id,
    snippet: { channelId, title, description: desc, publishedAt: new Date(MOCK_NOW - daysAgo * DAY).toISOString(), tags: ['示範'], liveBroadcastContent: live ?? 'none' },
    contentDetails: { duration: live ? 'P0D' : `PT${Math.floor(sec / 60)}M${sec % 60}S` },
    statistics: { viewCount: String(views), likeCount: String(Math.round(views / 40)) },
  };
}

export function mockData() {
  const channels = [
    { id: 'UCmockNewsA000000000001', title: '示範新聞台', description: '台灣即時新聞、政治、社會、國際（虛構示範頻道）', country: 'TW', views: 900000000, uploads: 'UUmockNewsA' },
    { id: 'UCmockNewsB000000000002', title: '示範政論節目', description: '台灣時事政論 每晚直播', country: null, views: 300000000, uploads: 'UUmockNewsB' },
    { id: 'UCmockNewsC000000000003', title: '港聞速遞（示範）', description: '香港新聞', country: 'HK', views: 800000000, uploads: 'UUmockNewsC' },
    { id: 'UCmockNewsD000000000004', title: '示範遊戲實況', description: '遊戲直播', country: 'TW', views: 990000000, uploads: 'UUmockNewsD' },
  ];
  const [A, B, C, D] = channels.map((c) => c.id);
  const HOUR = 1 / 24;
  const videos = [];
  // A：新聞台一天上傳很多支（超過 RSS 的 15 支）
  for (let i = 0; i < 70; i++) videos.push(vid(`mNA_${String(i).padStart(3, '0')}`, A, ['立法院三讀通過預算案', '颱風逼近 氣象署發布海上警報', '台積電股價創新高', '警方破獲詐騙集團', '美國總統大選最新民調'][i % 5] + ` 第${i}則`, { min: 2 + (i % 4), daysAgo: i * 2 * HOUR, views: 10000 + i * 100 }));
  videos.push(vid('mNA_live', A, '【LIVE】新聞直播', { live: 'live', daysAgo: 0 }));
  videos.push(vid('mNA_short', A, '一分鐘看新聞 #shorts', { min: 0.8, daysAgo: 0.2, views: 90000 }));
  videos.push(vid('mNA_old', A, '兩個月前的新聞', { min: 3, daysAgo: 60, views: 9000 }));
  videos.push(vid('mNB_talk', B, '【政論】朝野協商破局？藍白合作再起', { min: 95, daysAgo: 0.5, views: 300000 }));
  videos.push(vid('mNB_intl', B, '以色列與伊朗局勢升溫 國際觀察', { min: 40, daysAgo: 3, views: 120000 }));
  videos.push(vid('mNC_hk', C, '香港今日新聞', { min: 5, daysAgo: 0.1 }));
  videos.push(vid('mND_game', D, '遊戲直播精華', { min: 20, daysAgo: 0.1 }));
  const uploads = {};
  for (const c of channels) uploads[c.uploads] = videos.filter((v) => v.snippet.channelId === c.id).sort((x, y) => y.snippet.publishedAt.localeCompare(x.snippet.publishedAt)).map((v) => v.id);
  return { channels, videos, uploads };
}

function json(body, status = 200) {
  return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) };
}

/** 回傳一個模擬 fetch，只回應 YouTube API 與 RSS 的網址 */
export function mockFetch(data = mockData()) {
  const byVid = new Map(data.videos.map((v) => [v.id, v]));
  return async (url) => {
    const u = new URL(url);
    const p = u.searchParams;
    if (u.hostname === 'www.youtube.com' && u.pathname === '/feeds/videos.xml') {
      const ch = data.channels.find((c) => c.id === p.get('channel_id'));
      const ids = ch ? data.uploads[ch.uploads] ?? [] : [];
      const xml = `<feed>${ids.slice(0, 15).map((id) => `<entry><yt:videoId>${id}</yt:videoId></entry>`).join('')}</feed>`;
      return { ok: true, status: 200, text: async () => xml };
    }
    const method = u.pathname.split('/').pop();
    switch (method) {
      case 'search':
        return json({ items: data.channels.map((c) => ({ id: { kind: 'youtube#channel', channelId: c.id }, snippet: { channelId: c.id } })) });
      case 'videos':
        return json({ items: p.get('id').split(',').map((id) => byVid.get(id)).filter(Boolean) });
      case 'channels':
        return json({
          items: (p.get('forHandle') ? [p.get('forHandle') === '@demoA' ? data.channels[0].id : 'none'] : p.get('id').split(','))
            .map((id) => data.channels.find((c) => c.id === id)).filter(Boolean)
            .map((c) => ({
              id: c.id,
              snippet: { title: c.title, description: c.description, country: c.country ?? undefined, thumbnails: { default: { url: '' } } },
              statistics: { subscriberCount: '1000', viewCount: String(c.views), videoCount: '100' },
              contentDetails: { relatedPlaylists: { uploads: c.uploads } },
            })),
        });
      case 'playlistItems': {
        const all = data.uploads[p.get('playlistId')] ?? [];
        const start = Number(p.get('pageToken') ?? 0);
        const ids = all.slice(start, start + 50);
        const next = start + 50 < all.length ? String(start + 50) : undefined;
        return json({ items: ids.map((v) => ({ contentDetails: { videoId: v, videoPublishedAt: byVid.get(v)?.snippet.publishedAt } })), nextPageToken: next });
      }
      default:
        return json({ error: { message: 'unknown' } }, 404);
    }
  };
}
