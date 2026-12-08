import { randomBytes } from "node:crypto";

/**
 * 一次性暂存已经通过声纹、时长及手动上传音质校验的原始音频字节。
 * 仅服务于本次手动上传；不保存磁盘、不缓存普通播放，也不信任歌曲ID作为领取凭据。
 */
const MAX_CACHE_BYTES = 128 * 1024 * 1024;
const MAX_ENTRY_BYTES = 80 * 1024 * 1024;
const CACHE_TTL_MS = 90_000;

type CachedUploadAudio = {
  songId: number;
  sha256: string;
  bytes: Buffer;
  expires: number;
};

const entries = new Map<string, CachedUploadAudio>();
let retainedBytes = 0;

const discard = (token: string) => {
  const entry = entries.get(token);
  if (!entry) return;
  entries.delete(token);
  retainedBytes -= entry.bytes.byteLength;
};

const prune = () => {
  const now = Date.now();
  for (const [token, entry] of entries) {
    if (entry.expires <= now) discard(token);
  }
};

/** 成功验证后保留同一份Buffer；缓存压力大时允许回退重新下载，不影响正确性。 */
export const retainVerifiedUploadAudio = (
  songId: number,
  sha256: string,
  bytes: Buffer,
): string | undefined => {
  if (
    !Number.isSafeInteger(songId) ||
    songId <= 0 ||
    !/^[a-f0-9]{64}$/i.test(sha256) ||
    bytes.byteLength < 800_000 ||
    bytes.byteLength > MAX_ENTRY_BYTES
  ) {
    return;
  }
  prune();
  // 并行音源可能相继通过校验。保留同歌最早验证成功的音频，
  // 避免后完成的候选顶掉已返回给客户端的令牌（造成偶发重复下载）。
  for (const [existingToken, entry] of entries) {
    if (entry.songId !== songId) continue;
    return entry.sha256 === sha256.toLowerCase() ? existingToken : undefined;
  }
  while (retainedBytes + bytes.byteLength > MAX_CACHE_BYTES && entries.size) {
    discard(entries.keys().next().value!);
  }
  const token = randomBytes(24).toString("hex");
  entries.set(token, {
    songId,
    sha256: sha256.toLowerCase(),
    bytes,
    expires: Date.now() + CACHE_TTL_MS,
  });
  retainedBytes += bytes.byteLength;
  // 无新请求时也及时释放，定时器不保留音频Buffer引用
  setTimeout(() => discard(token), CACHE_TTL_MS).unref();
  return token;
};

/** 领取即删除，验证歌曲ID和服务端SHA；无效/超时令牌返回null触发安全下载回退。 */
export const takeVerifiedUploadAudio = (
  token: string,
  songId: number,
  expectedSha256: string,
): Buffer | null => {
  if (
    typeof token !== "string" ||
    !/^[a-f0-9]{48}$/.test(token) ||
    !Number.isSafeInteger(songId) ||
    typeof expectedSha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(expectedSha256)
  ) {
    return null;
  }
  prune();
  const entry = entries.get(token);
  if (!entry || entry.songId !== songId || entry.sha256 !== expectedSha256.toLowerCase()) {
    return null;
  }
  discard(token);
  return entry.bytes;
};
