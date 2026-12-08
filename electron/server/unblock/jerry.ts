import axios from "axios";
import { serverLog } from "../../main/logger";
import type { SongMatchInfo, SongUrlResult } from "./unblock";
import { verifyRemoteAudioFingerprint } from "./verify";

const API = "https://music-api.jerrynis.com/api/song/url/v1";
const empty = (): SongUrlResult => ({ code: 404, url: null });

/** 备用解析器直接按网易云 ID 请求，支持多档音质回退并由声纹/时长校验 */
export const getJerrySongUrl = async (match: SongMatchInfo): Promise<SongUrlResult> => {
  if (!Number.isSafeInteger(match.id) || match.id <= 0 || match.durationMs <= 0) {
    return empty();
  }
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
      const response = await axios.get(API, {
        params: { id: match.id, level },
        timeout: 18000,
        signal: match.signal,
      });
      const data = response.data?.data?.[0];
      if (!data?.url || typeof data.url !== "string") continue;

      // 此来源仅接受网易云音乐CDN；第三方响应不能让客户端任意下载内网资源
      const parsed = new URL(data.url);
      const host = parsed.hostname.toLowerCase();
      if (
        !["http:", "https:"].includes(parsed.protocol) ||
        !(host.endsWith(".music.126.net") || host.endsWith(".music.163.com"))
      )
        continue;

      // 上游可能将 FLAC 错标为 MP3，校验器按音频头而不是声明格式解码
      const checked = await verifyRemoteAudioFingerprint(parsed.toString(), match);
      if (checked.code === 200) {
        serverLog.info(`[Unlock] JerryMusic ${match.id} ${level} 完整音频校验通过`);
        return checked;
      }
    } catch (error) {
      serverLog.warn(`[Unlock] JerryMusic 无有效音源 ${match.id} ${level}：${String(error)}`);
    }
  }
  return empty();
};
