import { lookup as dnsLookup } from "node:dns";
import { BlockList, isIP } from "node:net";
import { Agent } from "undici";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parseBuffer } from "music-metadata";
import { MPEGDecoder } from "mpg123-decoder";
import { FLACDecoder } from "@wasm-audio-decoders/flac";
import * as chromaprint from "rusty-chromaprint-wasm/dist/rusty_chromaprint_wasm_bg.js";
type ChromaprintBindings = {
  __wbg_set_wasm: (exports: WebAssembly.Exports) => void;
  fingerprintFromSamples: (
    sampleRate: number,
    channels: number,
    samples: Int16Array,
  ) => { raw: Uint32Array; free: () => void };
  matchFingerprints: (
    reference: Uint32Array,
    candidate: Uint32Array,
  ) => {
    segments: Array<{ duration: number; score: number }>;
    free: () => void;
  };
};
const bindings = chromaprint as unknown as ChromaprintBindings;

const require = createRequire(import.meta.url);
export const MAX_AUDIO_BYTES = 80 * 1024 * 1024; // 允许常规无损 FLAC 整曲，但拒绝无界大文件
const MAX_FINGERPRINT_SECONDS = 105;
const MAX_EXTENDED_FINGERPRINT_SECONDS = 360;

/** 音源 URL 是第三方提供的：拒绝所有非公网 IP，包含 IPv4-mapped IPv6。 */
const audioAddressBlocklist = new BlockList();
for (const [address, prefix] of [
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
] as const) {
  audioAddressBlocklist.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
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
] as const) {
  audioAddressBlocklist.addSubnet(address, prefix, "ipv6");
}

export const isPublicAudioAddress = (value: string) => {
  const address = value.replace(/^\[|\]$/g, "");
  const family = isIP(address);
  return family !== 0 && !audioAddressBlocklist.check(address, family === 4 ? "ipv4" : "ipv6");
};

/** DNS 验证发生在 Undici 建立连接的 lookup 回调中，避免检查后再次解析的 DNS rebinding。 */
export const publicAudioAgent = new Agent({
  connect: {
    lookup(hostname, options, callback) {
      dnsLookup(
        hostname,
        { family: options.family, hints: options.hints, all: true },
        (error, addresses) => {
          if (error) return callback(error, []);
          if (!addresses.length || addresses.some((item) => !isPublicAudioAddress(item.address))) {
            return callback(new Error("拒绝下载本地网络地址"), []);
          }
          if (options.all) callback(null, addresses);
          else callback(null, addresses[0].address, addresses[0].family);
        },
      );
    },
  },
});

export type AudioMetadataSummary = {
  duration: number;
  sha256: string;
  bitrate?: number;
  lossless?: boolean;
  container?: string;
  title?: string;
  artist?: string;
};

export type AudioFingerprint = AudioMetadataSummary & {
  raw: Uint32Array;
};

export type FingerprintComparison = {
  matched: boolean;
  seconds: number;
  score: number;
  durationDifference: number;
};

let wasmReady: Promise<void> | undefined;

/** 复用 WASM，不依赖系统安装 fpcalc、ffmpeg 或 Rust */
const prepareChromaprint = () => {
  if (!wasmReady) {
    wasmReady = (async () => {
      const wasmPath =
        require.resolve("rusty-chromaprint-wasm/dist/rusty_chromaprint_wasm_bg.wasm");
      const bytes = readFileSync(wasmPath);
      const { instance } = await WebAssembly.instantiate(bytes, {
        "./rusty_chromaprint_wasm_bg.js": chromaprint,
      });
      bindings.__wbg_set_wasm(instance.exports);
      (instance.exports.__wbindgen_start as () => void)();
    })().catch((error) => {
      wasmReady = undefined;
      throw error;
    });
  }
  return wasmReady;
};

/** 限制音源大小与跳转次数，防止通过下载 IPC 访问私有网络 */
export const downloadFingerprintAudio = async (
  url: string,
  signal?: AbortSignal,
): Promise<Buffer> => {
  let next = url;
  for (let attempt = 0; attempt < 5; attempt++) {
    signal?.throwIfAborted();
    const parsed = new URL(next);
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("非 HTTP 音源");
    // 先拦截数字 IP；域名的实际 DNS 地址在底层 TCP lookup 时验证并固定。
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      (isIP(host) && !isPublicAudioAddress(host))
    ) {
      throw new Error("拒绝下载本地网络地址");
    }

    // 部分公开音频 CDN 校验浏览器 UA 和音乐平台 Referer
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
      dispatcher: publicAudioAgent,
      redirect: "manual",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0 Safari/537.36",
        Accept: "*/*",
        ...(referer ? { Referer: referer } : {}),
      },
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(25000)])
        : AbortSignal.timeout(25000),
    } as RequestInit & { dispatcher: Agent }).catch((error: unknown) => {
      // Undici 会将连接期的私网 DNS 拒绝包装为 TypeError("fetch failed")。
      // 保留安全拒绝原因，不泄露可能含签名参数的上游完整异常。
      if ((error as { cause?: { message?: string } })?.cause?.message === "拒绝下载本地网络地址") {
        throw new Error("拒绝下载本地网络地址");
      }
      throw error;
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error("音源跳转地址无效");
      next = new URL(location, next).toString();
      await response.body?.cancel().catch(() => {});
      continue;
    }
    // 没有主动发送Range请求，206只能代表未验证的部分音频，不能当完整文件。
    if (response.status === 206) {
      await response.body?.cancel().catch(() => {});
      throw new Error("音源仅返回部分文件，已拒绝校验");
    }
    if (!response.ok || !response.body) throw new Error(`音源 HTTP ${response.status}`);
    if (Number(response.headers.get("content-length") || 0) > MAX_AUDIO_BYTES) {
      await response.body.cancel();
      throw new Error("音频文件过大");
    }
    const contentType = response.headers.get("content-type") || "";
    if (/text\/html|application\/json/i.test(contentType)) throw new Error("不是音频内容");

    // 音频CDN通常有准确Content-Length，直接填一份最终Buffer，省去所有分块
    // Buffer及末尾Buffer.concat造成的额外整曲副本；压缩响应不可相信压缩前长度。
    const contentLength = response.headers.get("content-length");
    const declaredLength =
      contentLength && /^\d+$/.test(contentLength) ? Number(contentLength) : undefined;
    const contentEncoding = response.headers.get("content-encoding")?.toLowerCase();
    const knownLength =
      Number.isSafeInteger(declaredLength) &&
      declaredLength! >= 80_000 &&
      declaredLength! <= MAX_AUDIO_BYTES &&
      (!contentEncoding || contentEncoding === "identity")
        ? declaredLength!
        : undefined;
    // 直到收到第一块数据才预分配；若请求在headers后即取消，不空占40MiB。
    let completedAudio: Buffer | undefined;
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_AUDIO_BYTES) throw new Error("音频文件超过大小上限");
        if (knownLength) {
          if (total > knownLength) throw new Error("音频声明长度与实际数据不符");
          // 若备用音源刚启动就被首胜取消，不为几十KB数据预分配整首40MiB。
          if (!completedAudio && total < 1024 * 1024) {
            chunks.push(Buffer.from(value));
            continue;
          }
          if (!completedAudio) {
            completedAudio = Buffer.allocUnsafe(knownLength);
            let offset = 0;
            for (const chunk of chunks) {
              completedAudio.set(chunk, offset);
              offset += chunk.length;
            }
            chunks.length = 0;
          }
          completedAudio.set(value, total - value.byteLength);
        } else {
          chunks.push(Buffer.from(value));
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (total < 80_000) throw new Error("音频文件不完整");
    if (knownLength && total !== knownLength) {
      throw new Error("音频声明长度与实际数据不符");
    }
    signal?.throwIfAborted();
    return completedAudio || Buffer.concat(chunks, total);
  }
  throw new Error("音源跳转次数过多");
};
/** 解析完整音频的真实容器、时长、码率、标签与整文件 SHA-256 */
export const inspectAudioMetadata = async (
  bytes: Buffer,
  signal?: AbortSignal,
): Promise<AudioMetadataSummary> => {
  signal?.throwIfAborted();
  const meta = await parseBuffer(bytes, undefined, { duration: true, skipCovers: true });
  signal?.throwIfAborted();
  const duration = meta.format.duration ?? 0;
  if (!Number.isFinite(duration) || duration < 16) throw new Error("音频时长不足");
  return {
    duration,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bitrate: meta.format.bitrate,
    lossless: meta.format.lossless,
    container: meta.format.container,
    title: meta.common.title,
    artist: meta.common.artist,
  };
};

/** 解码覆盖试听区间的音频并计算声音指纹，保留整文件 SHA-256 用于上传后核对 */
export const fingerprintAudio = async (
  bytes: Buffer,
  signal?: AbortSignal,
  windowEndSeconds?: number,
): Promise<AudioFingerprint> => {
  signal?.throwIfAborted();
  await prepareChromaprint();
  signal?.throwIfAborted();
  const meta = await parseBuffer(bytes, undefined, { duration: true, skipCovers: true });
  signal?.throwIfAborted();
  const duration = meta.format.duration ?? 0;
  if (!Number.isFinite(duration) || duration < 16) throw new Error("音频时长不足");

  // 按官方试听结束位置动态扩大解码窗口，避免副歌试听落在 105 秒后导致误杀
  const targetWindow =
    typeof windowEndSeconds === "number" &&
    Number.isFinite(windowEndSeconds) &&
    windowEndSeconds > 0
      ? Math.min(
          MAX_EXTENDED_FINGERPRINT_SECONDS,
          Math.max(MAX_FINGERPRINT_SECONDS, windowEndSeconds),
        )
      : MAX_FINGERPRINT_SECONDS;
  const decodeSeconds = Math.min(duration, targetWindow);
  const sampleBytes =
    decodeSeconds >= duration * 0.85
      ? bytes.byteLength
      : Math.min(
          bytes.byteLength,
          Math.ceil((bytes.byteLength * decodeSeconds) / duration) + 512 * 1024,
        );
  // 上游可能将FLAC错误标为MP3；依据文件内容而非响应标签选择解码器
  const isFlac =
    bytes.subarray(0, 4).toString("ascii") === "fLaC" ||
    String(meta.format.container || "")
      .toLowerCase()
      .includes("flac");
  const decoder = isFlac ? new FLACDecoder() : new MPEGDecoder();
  let result: { channelData: Float32Array[]; samplesDecoded: number; sampleRate: number };
  try {
    await decoder.ready;
    signal?.throwIfAborted();
    result = await decoder.decode(bytes.subarray(0, sampleBytes));
  } finally {
    // 即使等待解码器就绪期间收到取消，也必须释放WASM资源。
    decoder.free();
  }
  // 已取消的输家不再分配/转换大量PCM，也不执行Chromaprint匹配。
  signal?.throwIfAborted();
  const channels = Math.min(result.channelData.length, 2);
  const samples = Math.min(result.samplesDecoded, Math.floor(result.sampleRate * decodeSeconds));
  if (!channels || samples < result.sampleRate * 16) throw new Error("无法解码完整的声音参考片段");
  const pcm = new Int16Array(samples * channels);
  for (let i = 0; i < samples; i++) {
    for (let ch = 0; ch < channels; ch++) {
      pcm[i * channels + ch] = Math.max(
        -32768,
        Math.min(32767, Math.round(result.channelData[ch][i] * 32767)),
      );
    }
  }

  const computed = bindings.fingerprintFromSamples(result.sampleRate, channels, pcm);
  const raw = computed.raw.slice();
  computed.free();
  if (raw.length < 70) throw new Error("有效声音指纹过短");
  return {
    raw,
    duration,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bitrate: meta.format.bitrate,
    lossless: meta.format.lossless,
    container: meta.format.container,
    title: meta.common.title,
    artist: meta.common.artist,
  };
};

/** 连续声音匹配 + 完整时长共同验证，跨平台静音差放宽至 4 秒 */
export const compareAudioFingerprints = (
  reference: AudioFingerprint,
  candidate: AudioFingerprint,
  expectedDurationMs: number,
): FingerprintComparison => {
  const differences =
    expectedDurationMs > 0 ? Math.abs(candidate.duration - expectedDurationMs / 1000) : Infinity;
  const matching = bindings.matchFingerprints(reference.raw, candidate.raw);
  try {
    const segments = matching.segments;
    const sorted = segments
      .map((s) => ({ seconds: s.duration, score: s.score }))
      .sort((a, b) => b.seconds - a.seconds);
    const best = sorted[0] ?? { seconds: 0, score: Infinity };
    const requiredSeconds = Math.max(16, Math.min(28, reference.duration * 0.55));
    return {
      matched:
        differences <= 4.0 && sorted.some((s) => s.seconds >= requiredSeconds && s.score <= 1.5),
      seconds: best.seconds,
      score: best.score,
      durationDifference: differences,
    };
  } finally {
    matching.free();
  }
};
