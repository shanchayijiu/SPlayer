import axios from "axios";
import { serverLog } from "../../main/logger";
import type { SongMatchInfo, SongUrlResult } from "./unblock";
import { verifyRemoteAudioFingerprint } from "./verify";

const API = "https://api.byfuns.top/1/";
const empty = (): SongUrlResult => ({ code: 404, url: null });

/** 按网易云ID与目标等级获得URL文本，支持多档音质回退并由声纹/时长校验 */
export const getByfunsSongUrl = async (match: SongMatchInfo): Promise<SongUrlResult> => {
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
      const { data } = await axios.get<string>(API, {
        params: { id: match.id, level },
        timeout: 14000,
        signal: match.signal,
        responseType: "text",
        maxRedirects: 0,
      });
      if (typeof data !== "string") continue;
      const parsed = new URL(data.trim());
      const host = parsed.hostname.toLowerCase();
      if (
        !["http:", "https:"].includes(parsed.protocol) ||
        !(host.endsWith(".music.126.net") || host.endsWith(".music.163.com"))
      )
        continue;
      const verified = await verifyRemoteAudioFingerprint(parsed.toString(), match);
      if (verified.code === 200 && verified.verifiedSha256) {
        serverLog.info(`[Unlock] Byfuns ${match.id} ${level} 指纹/音质核验通过`);
        return verified;
      }
    } catch (error) {
      serverLog.warn(
        `[Unlock] Byfuns ${match.id} ${level} 不可用：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return empty();
};
