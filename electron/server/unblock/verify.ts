import NeteaseCloudMusicApi from "@neteasecloudmusicapienhanced/api";
import { serverLog } from "../../main/logger";
import { ensureNcmConfig } from "../netease/ncm-config";
import type { SongMatchInfo, SongUrlResult } from "./unblock";
import { meetsCloudUploadQuality } from "../../../src/utils/cloudUploadQuality";
import { isSongMatch, isVersionCompatible } from "./match";
import {
  compareAudioFingerprints,
  downloadFingerprintAudio,
  fingerprintAudio,
  inspectAudioMetadata,
  type AudioFingerprint,
} from "./fingerprint";
import { retainVerifiedUploadAudio } from "./verified-upload-audio";

type OfficialReference = {
  fingerprint: AudioFingerprint;
  trialStart: number;
  trialEnd: number;
};

const references = new Map<number, { expires: number; data: OfficialReference | null }>();
const inflight = new Map<number, Promise<OfficialReference | null>>();

/** 以网易云原曲 ID 获取官方试听参考；无版权/无试听时返回 null 交由严格兜底核验 */
const getOfficialReference = (id: number): Promise<OfficialReference | null> => {
  const cached = references.get(id);
  if (cached && cached.expires > Date.now()) return Promise.resolve(cached.data);
  const existing = inflight.get(id);
  if (existing) return existing;

  const promise = (async (): Promise<OfficialReference | null> => {
    await ensureNcmConfig();
    const module = NeteaseCloudMusicApi as unknown as Record<
      string,
      (query: Record<string, unknown>) => Promise<{
        body: {
          data?: Array<{
            url?: string;
            freeTrialInfo?: { start?: number; end?: number } | null;
          }>;
        };
      }>
    >;
    const result = await module.song_url_v1({ id: String(id), level: "standard", cookie: {} });
    const item = result?.body?.data?.[0];
    const url = item?.url;
    if (!url) {
      if (references.size >= 256) references.delete(references.keys().next().value!);
      references.set(id, { expires: Date.now() + 2 * 60 * 1000, data: null });
      return null;
    }
    const trialStart = Number(item?.freeTrialInfo?.start || 0);
    const trialEnd = Number(item?.freeTrialInfo?.end || 0);
    try {
      const fingerprint = await fingerprintAudio(await downloadFingerprintAudio(url));
      const data: OfficialReference = {
        fingerprint,
        trialStart: Number.isFinite(trialStart) ? trialStart : 0,
        trialEnd: Number.isFinite(trialEnd) ? trialEnd : 0,
      };
      if (references.size >= 256) references.delete(references.keys().next().value!);
      references.set(id, { expires: Date.now() + 5 * 60 * 1000, data });
      return data;
    } catch (error) {
      // 官方试听片段过短或不可解码时，按无官方试听处理
      const message = error instanceof Error ? error.message : String(error);
      if (/时长不足|指纹过短|无法解码/.test(message)) {
        if (references.size >= 256) references.delete(references.keys().next().value!);
        references.set(id, { expires: Date.now() + 2 * 60 * 1000, data: null });
        return null;
      }
      throw error;
    }
  })().finally(() => {
    inflight.delete(id);
  });
  inflight.set(id, promise);
  return promise;
};

/** 无官方试听时的严格元信息+时长核验（防止无版权灰歌被一刀切拒绝） */
const verifyByStrictMetadataFallback = async (
  url: string,
  candidateBytes: Buffer,
  match: SongMatchInfo,
): Promise<SongUrlResult> => {
  if (candidateBytes.byteLength < 800_000) {
    serverLog.warn(`[Unlock] 无试听兜底拒绝：歌曲 ${match.id} 文件过小`);
    return { code: 404, url: null };
  }
  const meta = await inspectAudioMetadata(candidateBytes, match.signal);
  const container = String(meta.container || "").toLowerCase();
  if (!/(flac|mpeg|mp4|ogg|wave)/.test(container)) {
    serverLog.warn(`[Unlock] 无试听兜底拒绝：歌曲 ${match.id} 未知容器 ${container}`);
    return { code: 404, url: null };
  }
  const durationDiff = Math.abs(meta.duration - match.durationMs / 1000);
  if (durationDiff > 3.5) {
    serverLog.warn(
      `[Unlock] 无试听兜底拒绝：歌曲 ${match.id} 时长差 ${durationDiff.toFixed(1)}s 超出阈值`,
    );
    return { code: 404, url: null };
  }
  if (match.preferredQuality && !meetsCloudUploadQuality(meta, match.preferredQuality)) {
    serverLog.info(
      `[Unlock] 歌曲 ${match.id} 兜底音质低于 ${match.preferredQuality}，拒绝用于云盘上传`,
    );
    return { code: 404, url: null };
  }

  // 检查来源元信息或音频内嵌标签，过滤 DJ/Live/翻唱/伴奏等非原版
  const sourceTitle = match.candidateMeta?.title || "";
  const sourceArtist = match.candidateMeta?.artist || "";
  const tagTitle = meta.title || "";
  const tagArtist = meta.artist || "";
  if (sourceTitle && !isVersionCompatible(sourceTitle, match.songName)) {
    return { code: 404, url: null };
  }
  if (tagTitle && !isVersionCompatible(tagTitle, match.songName)) {
    return { code: 404, url: null };
  }
  const sourceMatched = sourceTitle ? isSongMatch(sourceTitle, sourceArtist, match) : false;
  const tagMatched = tagTitle ? isSongMatch(tagTitle, tagArtist, match) : false;
  const host = new URL(url).hostname.toLowerCase();
  const isNeteaseCdn = host.endsWith(".music.126.net") || host.endsWith(".music.163.com");
  if (!sourceMatched && !tagMatched && !(isNeteaseCdn && durationDiff <= 2.5)) {
    serverLog.warn(`[Unlock] 无试听兜底拒绝：歌曲 ${match.id} 歌名/歌手核验未通过`);
    return { code: 404, url: null };
  }

  match.signal?.throwIfAborted();
  const verifiedAudioToken = match.preferredQuality
    ? retainVerifiedUploadAudio(match.id, meta.sha256, candidateBytes)
    : undefined;
  serverLog.info(
    `[Unlock] 无官方试听，已通过严格元信息+时长核验：歌曲 ${match.id}，时长差 ${durationDiff.toFixed(1)}s`,
  );
  return {
    code: 200,
    url,
    verifiedSha256: meta.sha256,
    verifiedAudioToken,
    verificationMode: "metadata-fallback",
  };
};

/** 优先声音指纹+完整时长验证；网易云无官方试听时启用严格元信息+时长兜底 */
export const verifyRemoteAudioFingerprint = async (
  url: string,
  match: SongMatchInfo,
): Promise<SongUrlResult> => {
  const songId = Number(match.id);
  const durationMs = Number(match.durationMs);
  if (!Number.isSafeInteger(songId) || songId <= 0 || durationMs <= 0) {
    return { code: 404, url: null };
  }

  try {
    // 官方参考音频按原曲ID共享，单个请求取消不能中止其他请求复用的参考缓存
    const reference = await getOfficialReference(songId);
    match.signal?.throwIfAborted();
    const candidateBytes = await downloadFingerprintAudio(url, match.signal);
    match.signal?.throwIfAborted();

    if (!reference) {
      return await verifyByStrictMetadataFallback(url, candidateBytes, match);
    }

    // 按官方试听区间终点扩大解码窗口，避免副歌试听超过前 105 秒被误杀
    const windowEndSeconds = reference.trialEnd > 0 ? reference.trialEnd + 20 : undefined;
    const candidate = await fingerprintAudio(candidateBytes, match.signal, windowEndSeconds);
    match.signal?.throwIfAborted();
    const comparison = compareAudioFingerprints(reference.fingerprint, candidate, durationMs);
    if (!comparison.matched) {
      serverLog.warn(
        `[Unlock] 声纹未通过：歌曲 ${songId}，连续 ${comparison.seconds.toFixed(1)}s，误差 ${comparison.score.toFixed(2)}，时长差 ${comparison.durationDifference.toFixed(1)}s，候选 ${candidate.title || "无标签"} / ${candidate.artist || "无标签"}`,
      );
      return { code: 404, url: null };
    }

    // 质量是手动云盘上传的最低要求；播放和自动上传不提供此参数，保持旧行为
    if (match.preferredQuality && !meetsCloudUploadQuality(candidate, match.preferredQuality)) {
      serverLog.info(
        `[Unlock] 歌曲 ${songId} 录音匹配但实际音质低于 ${match.preferredQuality}，拒绝用于云盘上传`,
      );
      return { code: 404, url: null };
    }
    serverLog.info(
      `[Unlock] 声纹验证通过：歌曲 ${songId}，连续 ${comparison.seconds.toFixed(1)}s，误差 ${comparison.score.toFixed(2)}，时长差 ${comparison.durationDifference.toFixed(1)}s`,
    );
    match.signal?.throwIfAborted();
    const verifiedAudioToken = match.preferredQuality
      ? retainVerifiedUploadAudio(songId, candidate.sha256, candidateBytes)
      : undefined;
    return {
      code: 200,
      url,
      verifiedSha256: candidate.sha256,
      verifiedAudioToken,
      matchedSeconds: comparison.seconds,
      fingerprintScore: comparison.score,
      verificationMode: "fingerprint",
    };
  } catch (error) {
    if (match.signal?.aborted) return { code: 404, url: null };
    const message = error instanceof Error ? error.message : String(error);
    serverLog.warn(`[Unlock] 声纹校验无法完成：歌曲 ${songId}，${message}`);
    return { code: 404, url: null };
  }
};
