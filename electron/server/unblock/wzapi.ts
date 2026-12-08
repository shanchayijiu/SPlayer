import axios from "axios";
import { serverLog } from "../../main/logger";
import type { SongMatchInfo, SongUrlResult } from "./unblock";
import { verifyRemoteAudioFingerprint } from "./verify";

const API = "https://wzapi.com/api/wyy";
const empty = (): SongUrlResult => ({ code: 404, url: null });

/** WZAPI: 按网易云ID获取320k完整音频，官方试听声纹为唯一认可依据 */
export const getWzapiSongUrl = async (match: SongMatchInfo): Promise<SongUrlResult> => {
  if (!Number.isSafeInteger(match.id) || match.id <= 0 || match.durationMs <= 0) return empty();
  try {
    const response = await axios.get(API, {
      params: { id: match.id },
      timeout: 14000,
      signal: match.signal,
    });
    const data = response.data;
    if (
      data?.success !== true ||
      Number(data?.id) !== match.id ||
      Number(data?.song?.id) !== match.id ||
      !Array.isArray(data?.levels)
    )
      return empty();
    const listedDuration = Number(data.song.duration_ms);
    if (!Number.isFinite(listedDuration) || Math.abs(listedDuration - match.durationMs) > 2500)
      return empty();

    const levels: string[] =
      match.preferredQuality === "lossless"
        ? ["lossless"]
        : match.preferredQuality === "exhigh"
          ? ["exhigh", "lossless"]
          : match.preferredQuality === "standard"
            ? ["standard", "exhigh", "lossless"]
            : ["exhigh", "standard", "lossless"];
    const deadline = Date.now() + 55000;
    for (const level of levels) {
      if (match.signal?.aborted || Date.now() > deadline) break;
      const candidate = data.levels.find((item: { level?: string }) => item.level === level);
      if (typeof candidate?.url !== "string") continue;
      let parsed: URL;
      try {
        parsed = new URL(candidate.url);
      } catch {
        continue;
      }
      const hostname = parsed.hostname.toLowerCase();
      if (
        !["http:", "https:"].includes(parsed.protocol) ||
        !(hostname.endsWith(".music.126.net") || hostname.endsWith(".music.163.com"))
      )
        continue;
      try {
        const checked = await verifyRemoteAudioFingerprint(parsed.toString(), match);
        if (checked.code === 200 && checked.verifiedSha256) {
          serverLog.info(`[Unlock] WZAPI ${match.id} ${level} 声纹验证通过`);
          return checked;
        }
      } catch {
        // 此码率无完整录音时继续另一个码率
      }
    }
    return empty();
  } catch (error) {
    serverLog.warn(`[Unlock] WZAPI ${match.id} 暂时不可用：${String(error)}`);
    return empty();
  }
};
