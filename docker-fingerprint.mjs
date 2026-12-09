import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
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
  ["::ffff:0:0:0", 96],
  ["100::", 64],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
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

/** 校验上游协议与公网解析地址，返回钉扎公网 IP 列表以阻断 DNS Rebinding */
export const resolvePublicAudioUrl = async (url) => {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("无效的音源地址");
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("音源协议无效");
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new Error("禁止读取本地网络");
  }
  const hostFamily = isIP(host);
  if (hostFamily) {
    if (!isPublicAddress(host)) throw new Error("禁止读取本地网络");
    return { parsed, addresses: [{ address: host, family: hostFamily }] };
  }
  const resolved = await dnsLookup(host, { all: true });
  if (!resolved.length || resolved.some((item) => !isPublicAddress(item.address))) {
    throw new Error("禁止读取本地网络");
  }
  return { parsed, addresses: resolved };
};

export const checkPublicAudioUrl = async (url) => (await resolvePublicAudioUrl(url)).parsed;

/** 创建钉扎到已校验公网 IP 的自定义 lookup，杜绝建连时二次解析私网 */
export const createPinnedLookup = (addresses) => (_hostname, options, callback) => {
  const cb = typeof options === "function" ? options : callback;
  const opts = typeof options === "object" && options ? options : {};
  const list = opts.family
    ? addresses.filter((item) => item.family === opts.family)
    : addresses;
  const chosen = list.length ? list : addresses;
  if (opts.all) {
    cb(null, chosen);
  } else {
    cb(null, chosen[0].address, chosen[0].family);
  }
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

const downloadSingleHop = (parsed, addresses, headers, timeoutMs) =>
  new Promise((resolve, reject) => {
    const mod = parsed.protocol === "https:" ? https : http;
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const req = mod.request(
      parsed,
      {
        method: "GET",
        headers,
        lookup: createPinnedLookup(addresses),
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) {
          res.resume();
          finish(null, { redirect: res.headers.location || "" });
          return;
        }
        if (status === 206) {
          res.destroy();
          finish(new Error("音源仅返回部分文件"));
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          finish(new Error(`音源 HTTP ${status}`));
          return;
        }
        const length = Number(res.headers["content-length"] || 0);
        if (length > MAX_BYTES) {
          res.destroy();
          finish(new Error("音源文件过大"));
          return;
        }
        const contentType = String(res.headers["content-type"] || "");
        if (/text\/html|application\/json/i.test(contentType)) {
          res.destroy();
          finish(new Error("不是音频内容"));
          return;
        }
        const chunks = [];
        let bytes = 0;
        res.on("data", (chunk) => {
          bytes += chunk.byteLength;
          if (bytes > MAX_BYTES) {
            res.destroy();
            finish(new Error("音源超过大小限制"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (bytes < 80000) {
            finish(new Error("音频文件太短"));
            return;
          }
          finish(null, { buffer: Buffer.concat(chunks, bytes) });
        });
        res.on("error", (err) => finish(err));
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error("音源下载超时"));
    }, timeoutMs);
    req.on("error", (err) => finish(err));
    req.end();
  });

const download = async (url) => {
  let next = url;
  const deadline = Date.now() + 30000;
  for (let attempt = 0; attempt < 5; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("音源下载超时");
    const { parsed, addresses } = await resolvePublicAudioUrl(next);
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
    const result = await downloadSingleHop(
      parsed,
      addresses,
      {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0 Safari/537.36",
        Accept: "*/*",
        ...(referer ? { Referer: referer } : {}),
      },
      Math.max(1000, deadline - Date.now()),
    );
    if (result.redirect !== undefined) {
      if (!result.redirect) throw new Error("无效的音源跳转");
      next = new URL(result.redirect, next).toString();
      continue;
    }
    return result.buffer;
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
