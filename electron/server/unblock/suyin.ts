import axios from "axios";
import { serverLog } from "../../main/logger";
import { isVersionCompatible, normalizeName } from "./match";
import type { SongMatchInfo, SongUrlResult } from "./unblock";
import { verifyRemoteAudioFingerprint } from "./verify";

const API = "https://oiapi.net/api/Kuwo";
const TIMEOUT_MS = 9000;
const MAX_CANDIDATES = 8;

type QualityEntry = {
  level?: string;
  bitrate?: number | string;
  format?: string;
  size?: string;
};

type SearchEntry = {
  song?: string;
  singer?: string;
  time?: number | string;
  rid?: string;
  types?: QualityEntry[];
};

type Candidate = {
  index: number;
  rid: string;
  title: string;
  singer: string;
  durationMs: number;
  types: QualityEntry[];
};

const missing = (): SongUrlResult => ({ code: 404, url: null });

/** 根据酷我候选的 types 列表挑选符合目标音质的 1-based br 编号 */
const resolveBitrateIndices = (
  types: QualityEntry[],
  preferredQuality?: SongMatchInfo["preferredQuality"],
): number[] => {
  if (!Array.isArray(types) || !types.length) {
    if (preferredQuality === "lossless") return [1];
    if (preferredQuality === "exhigh") return [5, 1];
    if (preferredQuality === "standard") return [7, 5, 1];
    return [5, 7, 1];
  }

  const indexed = types.map((entry, idx) => ({
    br: idx + 1,
    format: String(entry?.format || "").toLowerCase(),
    bitrate: Number(entry?.bitrate || 0),
  }));

  const flacList = indexed.filter((item) => item.format === "flac").map((item) => item.br);
  const mp3High = indexed
    .filter((item) => item.format === "mp3" && item.bitrate >= 256)
    .map((item) => item.br);
  const mp3Std = indexed
    .filter((item) => item.format === "mp3" && item.bitrate >= 112 && item.bitrate < 256)
    .map((item) => item.br);

  const ordered =
    preferredQuality === "lossless"
      ? flacList
      : preferredQuality === "exhigh"
        ? [...mp3High, ...flacList]
        : preferredQuality === "standard"
          ? [...mp3Std, ...mp3High, ...flacList]
          : [...mp3High, ...mp3Std, ...flacList];

  return [...new Set(ordered)];
};

/** 跨平台酷我检索与解析：兼容新旧响应结构，支持 MP3 与无损 FLAC */
export const getSuyinSongUrl = async (match: SongMatchInfo): Promise<SongUrlResult> => {
  if (!match.id || !match.durationMs || !match.songName) return missing();
  const keyword = `${match.songName.replace(/[‘’′]/g, "'")} ${match.artist || ""}`.trim();
  const deadline = Date.now() + 55_000;

  try {
    const response = await axios.get(API, {
      params: { msg: keyword, page: 1, limit: 12 },
      timeout: TIMEOUT_MS,
      signal: match.signal,
    });
    // 兼容上游从 data 数组变更为 data.items 数组的结构
    const rawList = Array.isArray(response.data?.data)
      ? response.data.data
      : Array.isArray(response.data?.data?.items)
        ? response.data.data.items
        : null;
    if (!rawList) return missing();

    const originalTitle = normalizeName(match.songName);
    const rank = (title: string) => {
      const versionPenalty = isVersionCompatible(title, match.songName) ? 0 : 10;
      const normalized = normalizeName(title);
      const titleScore =
        normalized === originalTitle ? 0 : normalized.includes(originalTitle) ? 1 : 2;
      return versionPenalty + titleScore;
    };
    const candidates: Candidate[] = (rawList as SearchEntry[])
      .map((item, index) => ({
        index: index + 1,
        rid: String(item?.rid || "").replace(/^MUSIC_/i, ""),
        title: String(item?.song || ""),
        singer: String(item?.singer || ""),
        durationMs: Number(item?.time || 0) * 1000,
        types: Array.isArray(item?.types) ? item.types : [],
      }))
      .filter((item) => item.rid && item.title)
      .sort(
        (a, b) =>
          rank(a.title) - rank(b.title) ||
          Math.abs(a.durationMs - match.durationMs) - Math.abs(b.durationMs - match.durationMs),
      )
      .slice(0, MAX_CANDIDATES);

    for (const item of candidates) {
      if (match.signal?.aborted || Date.now() >= deadline) return missing();
      const levels = resolveBitrateIndices(item.types, match.preferredQuality);
      for (const br of levels) {
        if (match.signal?.aborted || Date.now() >= deadline) return missing();
        try {
          const detail = await axios.get(API, {
            params: { msg: keyword, page: 1, limit: 12, n: item.index, br },
            timeout: TIMEOUT_MS,
            signal: match.signal,
          });
          const data = detail.data?.data;
          const id = String(data?.id || data?.rid || "").replace(/^MUSIC_/i, "");
          if (id !== item.rid) break; // 搜索顺序变化时不使用错误候选
          const fmt = String(data?.format || "").toLowerCase();
          if (!["mp3", "flac"].includes(fmt)) continue;
          const parsed = new URL(data?.url || "");
          // 公共聚合站不得引导本机下载任意网络地址
          if (
            !["http:", "https:"].includes(parsed.protocol) ||
            !parsed.hostname.endsWith(".kuwo.cn")
          )
            continue;
          const checked = await verifyRemoteAudioFingerprint(parsed.toString(), {
            ...match,
            candidateMeta: {
              title: String(data?.song || item.title),
              artist: String(data?.singer || item.singer),
            },
          });
          if (checked.code === 200 && checked.verifiedSha256) {
            serverLog.info(
              `[Unlock] 溯音酷我 ${match.id} 已验证：候选 ${item.rid}，${fmt}/${data?.bitrate || br}`,
            );
            return checked;
          }
        } catch (error) {
          serverLog.warn(`[Unlock] 溯音酷我候选 ${item.rid} 失败：${String(error)}`);
        }
      }
    }
    return missing();
  } catch (error) {
    serverLog.warn(`[Unlock] 溯音酷我搜索失败：${String(error)}`);
    return missing();
  }
};
