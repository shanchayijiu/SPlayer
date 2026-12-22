import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { BlockList, isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import * as chromaprint from "rusty-chromaprint-wasm/dist/rusty_chromaprint_wasm_bg.js";

const require = createRequire(import.meta.url);
const exec = promisify(execFile);
const MAX_BYTES = 80 * 1024 * 1024; // 允许常规无损 FLAC 整曲，拒绝无界大文件
const MAX_SECONDS = 105;
const MAX_EXTENDED_SECONDS = 360;
const references = new Map();
const loading = new Map();

// 限制容器中并行解码和完整音频下载，避免批量检测耗尽内存
let active = 0;
const waiting = [];
const withCapacity = (work) =>
  new Promise((resolve, reject) => {
    const run = () => {
      active++;
      Promise.resolve()
        .then(work)
        .then(
          (value) => {
            active--;
            waiting.shift()?.();
            resolve(value);
          },
          (error) => {
            active--;
            waiting.shift()?.();
            reject(error);
          },
        );
    };
    if (active < 4) run();
    else if (waiting.length < 32) waiting.push(run);
    else reject(new Error("声音指纹校验队列已满"));
  });

let ready;

const empty = () => ({ code: 404, url: null });

// 屏蔽所有非公网 IP 与 IPv4 映射地址，防止 SSRF
const audioBlocklist = new BlockList();
for (const [addr, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
]) {
  audioBlocklist.addSubnet(addr, prefix, "ipv4");
}
for (const [addr, prefix] of [
  ["::", 96],
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001::", 32],
  ["2001:2::", 48],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
]) {
  audioBlocklist.addSubnet(addr, prefix, "ipv6");
}

const isPublicAddress = (value) => {
  const addr = String(value || "").replace(/^\[|\]$/g, "");
  const family = isIP(addr);
  return family !== 0 && !audioBlocklist.check(addr, family === 4 ? "ipv4" : "ipv6");
};

const dohCache = new Map();

/** 系统解析器返回假 IP 的环境改走 DoH 查真实地址 */
const resolveViaDoh = async (host) => {
  const cached = dohCache.get(host);
  if (cached?.expires > Date.now()) return cached.addresses;
  const addresses = [];
  for (const type of ["A", "AAAA"]) {
    try {
      const response = await fetch(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`,
        {
          headers: { accept: "application/dns-json" },
          signal: AbortSignal.timeout(8000),
        },
      );
      if (!response.ok) continue;
      const payload = await response.json();
      for (const answer of payload?.Answer || []) {
        if ((answer.type === 1 || answer.type === 28) && isIP(answer.data)) {
          addresses.push(answer.data);
        }
      }
    } catch {
      // 单个记录类型失败时继续尝试另一个
    }
  }
  if (dohCache.size >= 512) dohCache.delete(dohCache.keys().next().value);
  dohCache.set(host, { expires: Date.now() + 5 * 60 * 1000, addresses });
  return addresses;
};

/** 校验上游协议与公网解析地址，禁止把音源接口变成私网读取代理 */
export const checkPublicAudioUrl = async (url) => {
  const parsed = new URL(url);
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("音源协议无效");
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new Error("禁止读取本地网络");
  }
  if (isIP(host)) {
    if (!isPublicAddress(host)) throw new Error("禁止读取本地网络");
    return parsed;
  }
  // 优先用 DoH 的真实解析结果校验，系统解析的假 IP 不代表真实目标
  const dohAddresses = await resolveViaDoh(host);
  if (dohAddresses.length) {
    if (dohAddresses.some((address) => !isPublicAddress(address))) {
      throw new Error("禁止读取本地网络");
    }
    return parsed;
  }
  const resolved = await dnsLookup(host, { all: true });
  const real = resolved.filter((item) => !/^198\.(18|19)\./.test(item.address));
  if (!real.length || real.some((item) => !isPublicAddress(item.address))) {
    throw new Error("禁止读取本地网络");
  }
  return parsed;
};

/** 检测音频魔数与扣除 ID3v2 标签后的有效码率 */
const inspectQuality = (bytes, duration) => {
  const isFlac = bytes.length >= 4 && bytes.subarray(0, 4).toString("ascii") === "fLaC";
  let payloadBytes = bytes.byteLength;
  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const tagSize =
      10 +
      ((bytes[6] & 0x7f) << 21) +
      ((bytes[7] & 0x7f) << 14) +
      ((bytes[8] & 0x7f) << 7) +
      (bytes[9] & 0x7f);
    if (tagSize < bytes.byteLength) payloadBytes = bytes.byteLength - tagSize;
  }
  const bitrate = duration > 0 ? (payloadBytes * 8) / duration : 0;
  return { lossless: isFlac, bitrate };
};

const meetsQuality = (qualityInfo, requested) => {
  if (!requested) return true;
  if (requested === "lossless") return qualityInfo.lossless === true;
  if (qualityInfo.lossless) return true;
  if (!Number.isFinite(qualityInfo.bitrate)) return false;
  return qualityInfo.bitrate >= (requested === "exhigh" ? 256_000 : 112_000);
};

const VERSION_SUFFIX_RE =
  /(dj[\s版]*|remix|cover|live|弹唱|伴奏|串烧|广场舞|车载版?|重混|翻唱|纯音乐|伴奏版|加长版|现场版|钢琴版|吉他版|铃声|lofi|acoustic|instrumental|karaoke|重制版?|翻录|demo|a\s*cappella|unplugged|交响|交响乐|管弦|钢琴曲|吉他曲|纯伴奏|伴奏带|铃声版|铃声剪|剪辑版|片段|高潮版|30秒|60秒)/i;

const normalizeName = (name = "") =>
  String(name)
    .replace(/[\u2018\u2019\u2032']/g, "")
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, "")
    .trim();

const normalizeArtist = (artist = "") =>
  String(artist)
    .toLowerCase()
    .replace(/[&/、，,;；]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const isVersionCompatible = (resultName, originalName) => {
  if (!originalName || !resultName) return true;
  if (!VERSION_SUFFIX_RE.test(originalName) && VERSION_SUFFIX_RE.test(resultName)) return false;
  return true;
};

const isMetaMatched = (title, artist, match) => {
  if (!title || !isVersionCompatible(title, match.songName || "")) return false;
  const normRes = normalizeName(title);
  const normOrig = normalizeName(match.songName || "");
  if (!normRes) return false;
  if (normOrig && !normRes.includes(normOrig) && !normOrig.includes(normRes)) return false;
  if (artist && match.artist) {
    const resArt = normalizeArtist(artist);
    const origArt = normalizeArtist(match.artist);
    if (resArt && origArt && !resArt.includes(origArt) && !origArt.includes(resArt)) return false;
  }
  return true;
};

const download = async (url) => {
  let next = url;
  for (let attempt = 0; attempt < 5; attempt++) {
    const parsed = await checkPublicAudioUrl(next);
    const host = parsed.hostname.toLowerCase();
    const referer = /(^|\.)kugou\.com$/.test(host)
      ? "https://www.kugou.com/"
      : /(^|\.)kuwo\.cn$/.test(host)
        ? "https://www.kuwo.cn/"
        : /(^|\.)(qq\.com|tencent\.com)$/.test(host)
          ? "https://y.qq.com/"
          : /(^|\.)migu\.cn$/.test(host)
            ? "https://music.migu.cn/"
            : /(^|\.)(126\.net|163\.com)$/.test(host)
              ? "https://music.163.com/"
              : undefined;
    const response = await fetch(next, {
      redirect: "manual",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0 Safari/537.36",
        Accept: "*/*",
        ...(referer ? { Referer: referer } : {}),
      },
      signal: AbortSignal.timeout(30000),
    });
    if (response.status >= 300 && response.status < 400) {
      const redirect = response.headers.get("location");
      if (!redirect) throw new Error("无效的音源跳转");
      next = new URL(redirect, next).toString();
      await response.body?.cancel();
      continue;
    }
    if (response.status === 206) {
      await response.body?.cancel();
      throw new Error("音源仅返回部分文件");
    }
    if (!response.ok || !response.body) throw new Error(`音源 HTTP ${response.status}`);
    const length = Number(response.headers.get("content-length") || 0);
    if (length > MAX_BYTES) throw new Error("音源文件过大");
    const contentType = response.headers.get("content-type") || "";
    if (/text\/html|application\/json/i.test(contentType)) throw new Error("不是音频内容");
    const chunks = [];
    let bytes = 0;
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_BYTES) throw new Error("音源超过大小限制");
        chunks.push(Buffer.from(value));
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (bytes < 80000) throw new Error("音频文件太短");
    return Buffer.concat(chunks, bytes);
  }
  throw new Error("音源跳转次数过多");
};

const prepare = () => {
  if (!ready) {
    ready = (async () => {
      const path = require.resolve("rusty-chromaprint-wasm/dist/rusty_chromaprint_wasm_bg.wasm");
      const bytes = await readFile(path);
      const { instance } = await WebAssembly.instantiate(bytes, {
        "./rusty_chromaprint_wasm_bg.js": chromaprint,
      });
      chromaprint.__wbg_set_wasm(instance.exports);
      instance.exports.__wbindgen_start();
    })().catch((error) => {
      ready = undefined;
      throw error;
    });
  }
  return ready;
};

/** fpcalc 负责跨格式解码，按试听窗口动态调整解码长度 */
export const fingerprint = async (bytes, windowEndSeconds) => {
  await prepare();
  const dir = await mkdtemp(join(tmpdir(), "splayer-fp-"));
  const decodeLength =
    typeof windowEndSeconds === "number" &&
    Number.isFinite(windowEndSeconds) &&
    windowEndSeconds > 0
      ? Math.min(MAX_EXTENDED_SECONDS, Math.max(MAX_SECONDS, Math.ceil(windowEndSeconds)))
      : MAX_SECONDS;
  try {
    const file = join(dir, "audio");
    await writeFile(file, bytes);
    const { stdout } = await exec(
      process.env.FPCALC_BINARY || "fpcalc",
      ["-raw", "-json", "-length", String(decodeLength), file],
      { timeout: 35000, maxBuffer: 4 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout);
    const duration = Number(parsed.duration);
    const raw = Uint32Array.from(parsed.fingerprint || []);
    if (!Number.isFinite(duration) || duration < 16 || raw.length < 70) {
      throw new Error("无法提取足够长的有效音频指纹");
    }
    const quality = inspectQuality(bytes, duration);
    return {
      duration,
      raw,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      lossless: quality.lossless,
      bitrate: quality.bitrate,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

export const compare = (reference, candidate, durationMs) => {
  const difference = Math.abs(candidate.duration - durationMs / 1000);
  const matching = chromaprint.matchFingerprints(reference.raw, candidate.raw);
  try {
    const segments = matching.segments.map((segment) => ({
      seconds: segment.duration,
      score: segment.score,
    }));
    const requiredSeconds = Math.max(16, Math.min(28, reference.duration * 0.55));
    const best = segments.sort((a, b) => b.seconds - a.seconds)[0];
    return {
      matched:
        durationMs > 0 &&
        difference <= 4.0 &&
        segments.some((item) => item.seconds >= requiredSeconds && item.score <= 1.5),
      seconds: best?.seconds || 0,
      score: best?.score ?? Infinity,
      difference,
    };
  } finally {
    matching.free();
  }
};

/** 官方试听 URL 必须来自网易云 CDN，无试听时返回 null 进入严格兜底 */
const official = async (songId) => {
  const root = process.env.NETEASE_API || "http://127.0.0.1:3000";
  const response = await fetch(`${root}/song/url/v1?id=${songId}&level=standard`, {
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error("官方试听接口不可用");
  const json = await response.json();
  const result = json?.data?.[0];
  if (!result?.url) return null;
  const host = (await checkPublicAudioUrl(result.url)).hostname.toLowerCase();
  if (!/(^|\.)music\.(126\.net|163\.com)$/.test(host)) {
    throw new Error("官方参考的音频域名不可信");
  }
  const trialStart = Number(result.freeTrialInfo?.start || 0);
  const trialEnd = Number(result.freeTrialInfo?.end || 0);
  if (trialEnd > 0 && trialEnd - trialStart < 16) return null;
  const fp = await fingerprint(await download(result.url));
  return { fp, trialStart, trialEnd };
};

const referenceFor = (id) => {
  const cached = references.get(id);
  if (cached?.expires > Date.now()) return Promise.resolve(cached.data);
  const existing = loading.get(id);
  if (existing) return existing;
  const promise = official(id)
    .then((data) => {
      if (references.size >= 256) references.delete(references.keys().next().value);
      references.set(id, { expires: Date.now() + (data ? 5 : 2) * 60 * 1000, data });
      return data;
    })
    .finally(() => loading.delete(id));
  loading.set(id, promise);
  return promise;
};

/** 一次性暂存已验证音频字节，供 Web 端手动上传直接领取，避免重新下载签名 URL */
const verifiedUploadEntries = new Map();
let verifiedUploadBytes = 0;
const VERIFIED_UPLOAD_TTL_MS = 180_000;
const VERIFIED_UPLOAD_MAX_BYTES = 128 * 1024 * 1024;

const discardVerifiedUpload = (token) => {
  const entry = verifiedUploadEntries.get(token);
  if (!entry) return;
  verifiedUploadEntries.delete(token);
  verifiedUploadBytes -= entry.bytes.byteLength;
};

const retainVerifiedUploadAudio = (songId, sha256, bytes) => {
  if (bytes.byteLength < 800_000 || bytes.byteLength > MAX_BYTES) return undefined;
  const now = Date.now();
  for (const [token, entry] of verifiedUploadEntries) {
    if (entry.expires <= now) discardVerifiedUpload(token);
  }
  for (const [existingToken, entry] of verifiedUploadEntries) {
    if (entry.songId !== songId) continue;
    return entry.sha256 === sha256.toLowerCase() ? existingToken : undefined;
  }
  while (
    verifiedUploadBytes + bytes.byteLength > VERIFIED_UPLOAD_MAX_BYTES &&
    verifiedUploadEntries.size
  ) {
    discardVerifiedUpload(verifiedUploadEntries.keys().next().value);
  }
  const token = randomBytes(24).toString("hex");
  verifiedUploadEntries.set(token, {
    songId,
    sha256: sha256.toLowerCase(),
    bytes,
    expires: now + VERIFIED_UPLOAD_TTL_MS,
  });
  verifiedUploadBytes += bytes.byteLength;
  setTimeout(() => discardVerifiedUpload(token), VERIFIED_UPLOAD_TTL_MS).unref();
  return token;
};

/** 领取即删除；令牌无效或过期返回 null，前端回退重新下载 */
export const takeVerifiedUploadAudio = (token, songId, expectedSha256) => {
  if (
    typeof token !== "string" ||
    !/^[a-f0-9]{48}$/.test(token) ||
    !Number.isSafeInteger(songId) ||
    typeof expectedSha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(expectedSha256)
  ) {
    return null;
  }
  const entry = verifiedUploadEntries.get(token);
  if (
    !entry ||
    entry.expires <= Date.now() ||
    entry.songId !== songId ||
    entry.sha256 !== expectedSha256.toLowerCase()
  ) {
    if (entry) discardVerifiedUpload(token);
    return null;
  }
  discardVerifiedUpload(token);
  return entry.bytes;
};

export const verify = async (url, match) => {
  const id = Number(match.id);
  const durationMs = Number(match.durationMs);
  if (!url || !Number.isSafeInteger(id) || id <= 0 || durationMs <= 0) return empty();
  try {
    return await withCapacity(async () => {
      const reference = await referenceFor(id);
      const bytes = await download(url);

      // 无官方试听曲目：走严格元信息 + 时长 + 真实音质核验
      if (!reference) {
        if (bytes.byteLength < 800_000) return empty();
        const candidate = await fingerprint(bytes);
        const diff = Math.abs(candidate.duration - durationMs / 1000);
        if (diff > 3.5) return empty();
        if (!meetsQuality(candidate, match.preferredQuality)) return empty();
        const sourceTitle = match.candidateMeta?.title || "";
        const sourceArtist = match.candidateMeta?.artist || "";
        const host = new URL(url).hostname.toLowerCase();
        const isNeteaseCdn = host.endsWith(".music.126.net") || host.endsWith(".music.163.com");
        if (!isMetaMatched(sourceTitle, sourceArtist, match) && !(isNeteaseCdn && diff <= 2.5)) {
          return empty();
        }
        console.log(`[Fingerprint] 无官方试听，严格兜底通过 ${id}，时长差 ${diff.toFixed(1)} 秒`);
        return {
          code: 200,
          url,
          verifiedSha256: candidate.sha256,
          verifiedAudioToken: match.preferredQuality
            ? retainVerifiedUploadAudio(id, candidate.sha256, bytes)
            : undefined,
          verificationMode: "metadata-fallback",
        };
      }

      const windowEnd = reference.trialEnd > 0 ? reference.trialEnd + 20 : undefined;
      const candidate = await fingerprint(bytes, windowEnd);
      const comparison = compare(reference.fp, candidate, durationMs);
      if (!comparison.matched) {
        console.warn(
          `[Fingerprint] 拒绝 ${id}：匹配 ${comparison.seconds.toFixed(1)} 秒，误差 ${comparison.score.toFixed(2)}，时长差 ${comparison.difference.toFixed(1)} 秒`,
        );
        return empty();
      }
      if (!meetsQuality(candidate, match.preferredQuality)) {
        console.warn(`[Fingerprint] 音质未达 ${match.preferredQuality}，拒绝 ${id}`);
        return empty();
      }
      console.log(`[Fingerprint] 通过 ${id}，连续 ${comparison.seconds.toFixed(1)} 秒`);
      return {
        code: 200,
        url,
        verifiedSha256: candidate.sha256,
        verifiedAudioToken: match.preferredQuality
          ? retainVerifiedUploadAudio(id, candidate.sha256, bytes)
          : undefined,
        matchedSeconds: comparison.seconds,
        fingerprintScore: comparison.score,
        verificationMode: "fingerprint",
      };
    });
  } catch (error) {
    console.warn(`[Fingerprint] 无法核验 ${id}：${error?.message || error}`);
    return empty();
  }
};
