import axios from "axios";
import { serverLog } from "../../main/logger";
import type { SongMatchInfo, SongUrlResult } from "./unblock";
import { verifyRemoteAudioFingerprint } from "./verify";

const API = "https://api.odysphere.tech/jiexi/wyy";
const empty = (): SongUrlResult => ({ code: 404, url: null });

/** 仅采用网易云CDN返回的真实全曲，支持多档音质回退并由声纹/时长校验 */
export const getOdysphereSongUrl = async (match: SongMatchInfo): Promise<SongUrlResult> => {
  if (!Number.isSafeInteger(match.id) || match.id <= 0 || match.durationMs <= 0) return empty();
  const levels: string[] =
    match.preferredQuality === "lossless"
      ? ["lossless"]
      : match.preferredQuality === "exhigh"
        ? ["exhigh", "lossless"]
        : match.preferredQuality === "standard"
          ? ["standard", "exhigh", "lossless"]
          : ["exhigh", "standard", "lossless"];

  for (const level of levels) {
    if (match.signal?.aborted) break;
    try {
      const { data } = await axios.get(API, {
        params: { ids: match.id, level, type: "json" },
        timeout: 14000,
        signal: match.signal,
      });
      if (data?.status !== 200 || typeof data?.url !== "string") continue;
      const parsed = new URL(data.url);
      const host = parsed.hostname.toLowerCase();
      if (
        !["http:", "https:"].includes(parsed.protocol) ||
        !(host.endsWith(".music.126.net") || host.endsWith(".music.163.com"))
      )
        continue;
      const verified = await verifyRemoteAudioFingerprint(parsed.toString(), match);
      if (verified.code === 200 && verified.verifiedSha256) {
        serverLog.info(`[Unlock] Odysphere ${match.id} ${level} 指纹/音质核验通过`);
        return verified;
      }
    } catch (error) {
      serverLog.warn(
        `[Unlock] Odysphere ${match.id} ${level} 不可用：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return empty();
};
