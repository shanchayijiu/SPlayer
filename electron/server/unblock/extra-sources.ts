import axios from "axios";
import { serverLog } from "../../main/logger";
import { normalizeName } from "./match";
import { verifyRemoteAudioFingerprint } from "./verify";
import type { SongMatchInfo, SongUrlResult } from "./unblock";

type Candidate = {
  id: string;
  name: string;
  durationMs?: number;
  directUrls?: string[];
  copyrightId?: string;
};

const empty = (): SongUrlResult => ({ code: 404, url: null });
const TIMEOUT = 8000;

/** 搜索信息只用于排序和扩大候选集，不作为声音身份的硬条件 */
const gatherCandidates = async (
  match: SongMatchInfo,
  search: (keyword: string, signal?: AbortSignal) => Promise<Candidate[]>,
): Promise<Candidate[]> => {
  const queries = [...new Set([match.keyword, match.songName].filter(Boolean))];
  const results = await Promise.allSettled(queries.map((keyword) => search(keyword, match.signal)));
  const unique = new Map<string, Candidate>();
  for (const result of results) {
    if (result.status !== "fulfilled") continue;
    for (const item of result.value) {
      if (item.id && !unique.has(item.id)) unique.set(item.id, item);
    }
  }
  const title = normalizeName(match.songName).replace(/\s+/g, "");
  const rank = (item: Candidate) => {
    const name = normalizeName(item.name).replace(/\s+/g, "");
    const titleRank = name === title ? 0 : name.includes(title) ? 1 : 2;
    const durationRank = item.durationMs ? Math.abs(item.durationMs - match.durationMs) / 1000 : 10;
    return titleRank * 1000 + durationRank;
  };
  return [...unique.values()].sort((a, b) => rank(a) - rank(b)).slice(0, 8);
};

const checkUrl = async (url: unknown, match: SongMatchInfo): Promise<SongUrlResult> => {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return empty();
  return verifyRemoteAudioFingerprint(url, match);
};

const getKugouCandidates = async (keyword: string, signal?: AbortSignal): Promise<Candidate[]> => {
  const result = await axios.get("http://mobilecdn.kugou.com/api/v3/search/song", {
    params: { format: "json", keyword, page: 1, pagesize: 20, showtype: 1, plat: 0 },
    timeout: TIMEOUT,
    signal,
  });
  const songs = result.data?.data?.info;
  return Array.isArray(songs)
    ? songs
        .filter((song) => !!song.hash)
        .map((song) => ({
          id: String(song.hash),
          name: String(song.songname || ""),
          durationMs: Number(song.duration || 0) * 1000,
        }))
    : [];
};

export const getKugouSongUrl = async (match: SongMatchInfo): Promise<SongUrlResult> => {
  const songs = await gatherCandidates(match, getKugouCandidates);
  if (!songs.length) {
    serverLog.info(`[Unlock] 酷狗未找到候选：${match.id}`);
    return empty();
  }

  for (const song of songs) {
    if (match.signal?.aborted) return empty();
    const hash = encodeURIComponent(song.id);
    const urls = [
      `http://trackercdn.kugou.com/i/v2/?cmd=23&pid=1&behavior=play&hash=${hash}`,
      `https://wwwapi.kugou.com/yy/index.php?r=play/getdata&hash=${hash}`,
      `http://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=${hash}`,
    ];
    for (const endpoint of urls) {
      if (match.signal?.aborted) return empty();
      try {
        const response = await axios.get(endpoint, {
          timeout: TIMEOUT,
          signal: match.signal,
          headers: { "User-Agent": "Mozilla/5.0" },
        });
        const data = response.data;
        const tracker = data?.url?.[0]?.url;
        const trackUrl = Array.isArray(tracker) ? tracker[0] : tracker;
        const url =
          (typeof trackUrl === "string" ? trackUrl : null) ||
          data?.data?.play_url ||
          (typeof data?.url === "string" ? data.url : null);
        const checked = await checkUrl(url, match);
        if (checked.code === 200) return checked;
      } catch {
        // 继续尝试其他歌曲/接口，不把单个来源的错误当成所有来源失败
      }
    }
  }
  serverLog.info(`[Unlock] 酷狗候选 ${songs.length} 个，无可验证录音：${match.id}`);
  return empty();
};

const getQQCandidates = async (keyword: string, signal?: AbortSignal): Promise<Candidate[]> => {
  const result = await axios.get("https://c.y.qq.com/soso/fcgi-bin/client_search_cp", {
    params: { w: keyword, format: "json", p: 1, n: 20, cr: 1 },
    headers: { Referer: "https://y.qq.com/", "User-Agent": "Mozilla/5.0" },
    timeout: TIMEOUT,
    signal,
  });
  const songs = result.data?.data?.song?.list;
  return Array.isArray(songs)
    ? songs
        .filter((song) => !!song.songmid)
        .map((song) => ({
          id: String(song.songmid),
          name: String(song.songname || ""),
          durationMs: Number(song.interval || 0) * 1000,
        }))
    : [];
};

export const getQQSongUrl = async (match: SongMatchInfo): Promise<SongUrlResult> => {
  const songs = await gatherCandidates(match, getQQCandidates);
  if (!songs.length) {
    serverLog.info(`[Unlock] QQ未找到候选：${match.id}`);
    return empty();
  }
  for (const song of songs) {
    if (match.signal?.aborted) return empty();
    for (const prefix of ["M500", "C400", "M800"]) {
      if (match.signal?.aborted) return empty();
      const filename = `${prefix}${song.id}.mp3`;
      try {
        const result = await axios.get(
          "https://c.y.qq.com/base/fcgi-bin/fcg_music_express_mobile3.fcg",
          {
            params: {
              format: "json",
              platform: "yqq",
              vid: 0,
              filename,
              songmid: song.id,
              guid: 0,
            },
            headers: { Referer: "https://y.qq.com/", "User-Agent": "Mozilla/5.0" },
            timeout: TIMEOUT,
            signal: match.signal,
          },
        );
        const item = result.data?.data?.items?.[0];
        if (!item?.vkey || !item?.purl) continue;
        const url = new URL(String(item.purl), "https://dl.stream.qqmusic.qq.com/").toString();
        const checked = await checkUrl(url, match);
        if (checked.code === 200) return checked;
      } catch {
        // 免费播放凭证不可用时继续其他候选
      }
    }
  }
  serverLog.info(`[Unlock] QQ候选 ${songs.length} 个，未取得可验证播放凭证：${match.id}`);
  return empty();
};

const getMiguCandidates = async (keyword: string, signal?: AbortSignal): Promise<Candidate[]> => {
  const result = await axios.get("https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/search_all.do", {
    params: {
      ua: "Android_migu",
      version: "5.0.1",
      text: keyword,
      pageNo: 1,
      pageSize: 20,
      searchSwitch: '{"song":1}',
    },
    headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 11)", channel: "0146831" },
    timeout: TIMEOUT,
    signal,
  });
  const songs = result.data?.songResultData?.result;
  return Array.isArray(songs)
    ? songs
        .filter((song) => !!song.id)
        .map((song) => ({
          id: String(song.id),
          name: String(song.name || song.songName || ""),
          copyrightId: String(song.copyrightId || ""),
          directUrls: [song.mp3, song.hqUrl, song.sqUrl].filter(
            (url): url is string => typeof url === "string",
          ),
        }))
    : [];
};

export const getMiguSongUrl = async (match: SongMatchInfo): Promise<SongUrlResult> => {
  const songs = await gatherCandidates(match, getMiguCandidates);
  if (!songs.length) {
    serverLog.info(`[Unlock] 咪咕未找到候选：${match.id}`);
    return empty();
  }
  for (const song of songs) {
    if (match.signal?.aborted) return empty();
    for (const url of song.directUrls || []) {
      const checked = await checkUrl(url, match);
      if (checked.code === 200) return checked;
    }
    for (const toneFlag of ["PQ", "HQ"]) {
      if (match.signal?.aborted) return empty();
      try {
        const result = await axios.get(
          "https://app.c.nf.migu.cn/MIGUM2.0/strategy/listen-url/v2.4",
          {
            params: {
              netType: "01",
              resourceType: "2",
              songId: song.id,
              toneFlag,
            },
            headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 11)", channel: "0146831" },
            timeout: TIMEOUT,
            signal: match.signal,
          },
        );
        const url = result.data?.data?.url || result.data?.url;
        const checked = await checkUrl(url, match);
        if (checked.code === 200) return checked;
      } catch {
        // 免费公开流不可用，继续其他候选
      }
    }
  }
  serverLog.info(`[Unlock] 咪咕候选 ${songs.length} 个，未取得可验证音频：${match.id}`);
  return empty();
};
