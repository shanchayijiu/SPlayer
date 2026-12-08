export type SongUrlResult = {
  code: number;
  url: string | null;
  verifiedSha256?: string;
  /** 仅手动上传场景的一次性验证音频领取令牌，绝不包含音频字节 */
  verifiedAudioToken?: string;
  matchedSeconds?: number;
  fingerprintScore?: number;
  /** 核验模式：官方试听声纹匹配，或无官方试听时的严格元信息+时长核验 */
  verificationMode?: "fingerprint" | "metadata-fallback";
};

/** 候选音源元信息，仅在网易云无官方试听时用于严格兜底核验 */
export type CandidateMeta = {
  title?: string;
  artist?: string;
};

/** 搜索信息只负责候选召回，声音身份以网易云原曲 ID 为准 */
export type SongMatchInfo = {
  id: number;
  durationMs: number;
  keyword: string;
  songName: string;
  artist: string;
  /** 内部请求取消信号：由本机Fastify绑定客户端断开，不信任外部查询参数 */
  signal?: AbortSignal;
  /** 仅手动云盘上传会携带；播放和自动上传不改变原有行为 */
  preferredQuality?: "standard" | "exhigh" | "lossless";
  /** 候选搜索结果元信息（供无官方试听曲目兜底校验） */
  candidateMeta?: CandidateMeta;
};
