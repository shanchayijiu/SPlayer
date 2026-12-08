/**
 * Docker 服务端自动检测付费歌曲并上传云盘
 *
 * 运行在 Docker 容器后台，无需打开网页即可自动补齐付费歌曲。
 *
 * 配置文件: /data/auto-detect.json
 * {
 *   "cookie": "MUSIC_U=xxx; __csrf=xxx",
 *   "playlists": [123456, 789012],
 *   "interval": 1800000,
 *   "enabled": true,
 *   "apiKey": "auto-generated-on-first-start"
 * }
 */

const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const CONFIG_PATH = process.env.AUTO_DETECT_CONFIG || "/data/auto-detect.json";
const NETEASE_API = process.env.NETEASE_API || "http://127.0.0.1:3000";
const UNBLOCK_API = process.env.UNBLOCK_API || "http://127.0.0.1:3001";
const DEFAULT_INTERVAL = 30 * 60 * 1000; // 默认 30 分钟检测一次
const MAX_REDIRECTS = 10;
const MAX_RETRIES = 3;

// ========== 状态 ==========

let isDetecting = false; // 任务锁，防止竞态
let apiKey = ""; // API 认证密钥，启动时生成或读取
let nextDetectTimer = null; // 定时检测 timer

// ========== 工具函数 ==========

function log(...args) {
  const time = new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
  console.log(`[AutoDetect ${time}]`, ...args);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 调度下一次增量检测
 */
function scheduleNextDetect() {
  if (nextDetectTimer) {
    clearTimeout(nextDetectTimer);
    nextDetectTimer = null;
  }
  const config = readConfig();
  if (!config?.enabled) {
    log("自动检测未启用，等待配置...");
    nextDetectTimer = setTimeout(scheduleNextDetect, 30000);
    return;
  }
  const interval = config?.interval || DEFAULT_INTERVAL;
  log(`下次检测: ${Math.round(interval / 60000)} 分钟后`);
  nextDetectTimer = setTimeout(async () => {
    try {
      await detectNewSongs();
    } catch (e) {
      log("定时检测异常:", e.message);
    }
    scheduleNextDetect();
  }, interval);
}

/**
 * 带指数退避的重试执行器
 */
async function withRetry(fn, label, maxRetries = MAX_RETRIES) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt === maxRetries) {
        log(`${label} 失败 (${maxRetries} 次重试后):`, e.message);
        throw e;
      }
      const delay = Math.min(1000 * 2 ** (attempt - 1), 10000);
      log(`${label} 第 ${attempt} 次失败，${delay / 1000}s 后重试...`);
      await sleep(delay);
    }
  }
}

/**
 * 读取配置文件（容错）
 */
function readConfig() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) return null;
    const raw = fs.readFileSync(CONFIG_PATH, "utf-8");
    return JSON.parse(raw);
  } catch (e) {
    log("读取配置失败:", e.message);
    return null;
  }
}

/**
 * 读取配置（严格模式，配置损坏时抛错）
 */
function readConfigStrict() {
  if (!fs.existsSync(CONFIG_PATH)) return null;
  const raw = fs.readFileSync(CONFIG_PATH, "utf-8");
  return JSON.parse(raw);
}

/**
 * 写入配置文件（写入前备份，原子写入）
 */
function writeConfig(config) {
  const dir = path.dirname(CONFIG_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // 备份旧配置
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      fs.copyFileSync(CONFIG_PATH, CONFIG_PATH + ".bak");
    } catch {}
  }
  // 原子写入：先写临时文件再 rename
  const tmp = `${CONFIG_PATH}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { encoding: "utf-8", mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
}

/**
 * 确保 API Key 存在（优先读取环境变量 AUTO_DETECT_API_KEY，否则首次启动生成）
 */
function ensureApiKey(config) {
  const envKey = String(process.env.AUTO_DETECT_API_KEY || "").trim();
  if (envKey) {
    apiKey = envKey;
    if (config.apiKey !== envKey) {
      config.apiKey = envKey;
      writeConfig(config);
    }
    log("已加载环境变量 AUTO_DETECT_API_KEY");
    return;
  }
  if (config.apiKey) {
    apiKey = config.apiKey;
    return;
  }
  apiKey = crypto.randomBytes(24).toString("hex");
  config.apiKey = apiKey;
  writeConfig(config);
  log(`已首次生成 API Key，请查看 ${CONFIG_PATH} 或设置环境变量 AUTO_DETECT_API_KEY`);
}

/**
 * 验证请求的 API Key（常量时间比较，兼容 X-API-Key 与 Bearer Token）
 */
function authenticate(req) {
  if (!apiKey) return false;
  const headerKey = String(req.headers["x-api-key"] || "").trim();
  const authHeader = String(req.headers.authorization || "").trim();
  const bearerKey = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";
  const candidate = headerKey || bearerKey;
  if (!candidate) return false;
  const expectedBuf = Buffer.from(apiKey, "utf-8");
  const candidateBuf = Buffer.from(candidate, "utf-8");
  if (expectedBuf.length !== candidateBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, candidateBuf);
}

/**
 * 发送 JSON 响应
 */
function jsonResponse(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

/**
 * 调用 Netease API（非幂等写请求须传 maxRetries=1）
 */
async function callNeteaseApi(apiPath, params = {}, cookie = "", maxRetries = MAX_RETRIES) {
  return withRetry(
    async () => {
      return new Promise((resolve, reject) => {
        const allParams = { ...params };
        if (cookie) allParams.cookie = cookie;
        const postData = new URLSearchParams(allParams).toString();
        const url = new URL(apiPath, NETEASE_API);
        const options = {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname + url.search,
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "Content-Length": Buffer.byteLength(postData),
          },
        };

        const req = http.request(options, (res) => {
          let data = "";
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => {
            if (res.statusCode < 200 || res.statusCode >= 300) {
              return reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
            }
            try {
              resolve(JSON.parse(data));
            } catch {
              reject(new Error(`响应非 JSON (${res.statusCode}): ${data.slice(0, 200)}`));
            }
          });
        });

        req.on("error", reject);
        req.setTimeout(30000, () => {
          req.destroy();
          reject(new Error("Netease API timeout"));
        });
        req.write(postData);
        req.end();
      });
    },
    `NeteaseAPI ${apiPath}`,
    maxRetries,
  );
}

/**
 * 调用 UnblockAPI（支持外部取消信号，首胜后断开其余候选请求）
 */
async function callUnblockApi(apiPath, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const url = new URL(apiPath, UNBLOCK_API);
    const options = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: "GET",
    };

    const req = http.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
        }
        try {
          resolve(JSON.parse(data));
        } catch {
          reject(new Error(`响应非 JSON (${res.statusCode}): ${data.slice(0, 200)}`));
        }
      });
    });

    const onAbort = () => {
      req.destroy(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("close", () => signal?.removeEventListener("abort", onAbort));
    req.on("error", reject);
    req.setTimeout(90000, () => {
      req.destroy();
      reject(new Error("UnblockAPI timeout"));
    });
    req.end();
  });
}

/** 浏览器 UA：酷狗 sharefs 等直链无 UA 会返回 HTML 403 */
const DOWNLOAD_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  Accept: "*/*",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
};

function buildDownloadHeaders(fileUrl) {
  const headers = { ...DOWNLOAD_HEADERS };
  try {
    const host = new URL(fileUrl).hostname || "";
    if (host.includes("kugou")) headers.Referer = "https://www.kugou.com/";
    else if (host.includes("kuwo")) headers.Referer = "https://www.kuwo.cn/";
    else if (host.includes("qq.com") || host.includes("tencent"))
      headers.Referer = "https://y.qq.com/";
    else if (host.includes("migu")) headers.Referer = "https://music.migu.cn/";
    else if (host.includes("126.net") || host.includes("163.com"))
      headers.Referer = "https://music.163.com/";
  } catch {
    /* ignore */
  }
  return headers;
}

/** 校验是否为真实音频文件（拒绝 HTML 403 页 / JSON 错误） */
function isAudioBuffer(buf) {
  if (!buf || buf.length < 12) return false;
  // HTML / XML
  const head = buf.slice(0, 64).toString("utf8").trimStart().toLowerCase();
  if (
    head.startsWith("<!doctype") ||
    head.startsWith("<html") ||
    head.startsWith("<?xml") ||
    head.startsWith("{") ||
    head.startsWith("[")
  ) {
    return false;
  }
  // ID3 / MP3 frame / FLAC / OGG / RIFF(WAV) / ftyp(M4A)
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true; // ID3
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true; // MPEG frame
  if (buf.slice(0, 4).toString("ascii") === "fLaC") return true;
  if (buf.slice(0, 4).toString("ascii") === "OggS") return true;
  if (buf.slice(0, 4).toString("ascii") === "RIFF") return true;
  if (buf.slice(4, 8).toString("ascii") === "ftyp") return true;
  return false;
}

/**
 * 下载文件到临时目录
 * 与前端 Web 手动上传一致：优先经 UnblockAPI /stream 代理拉取（带 UA/Referer），
 * 避免酷狗 sharefs 等直链无鉴权返回 HTML 403 导致云盘 409。
 */
function _downloadFile(url, destPath, redirectCount = 0) {
  // 外链音频一律走 stream 代理（与前端播放/上传同源）
  if (
    redirectCount === 0 &&
    /^https?:\/\//i.test(url) &&
    !url.includes("/stream?") &&
    !url.includes("127.0.0.1") &&
    !url.includes("localhost")
  ) {
    const proxyUrl = `${UNBLOCK_API}/stream?url=${encodeURIComponent(url)}`;
    return downloadFileDirect(proxyUrl, destPath, 0).catch((err) => {
      log(`  stream 代理下载失败，回退直连: ${err.message}`);
      return downloadFileDirect(url, destPath, 0);
    });
  }
  return downloadFileDirect(url, destPath, redirectCount);
}

function downloadFileDirect(url, destPath, redirectCount = 0) {
  if (redirectCount > MAX_REDIRECTS) {
    return Promise.reject(new Error(`重定向次数超限 (${MAX_REDIRECTS})`));
  }
  return new Promise((resolve, reject) => {
    const proto = url.startsWith("https") ? https : http;
    const headers = buildDownloadHeaders(url);
    const req = proto.get(url, { timeout: 120000, headers }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const redirectUrl = res.headers.location.startsWith("http")
          ? res.headers.location
          : new URL(res.headers.location, url).href;
        return downloadFileDirect(redirectUrl, destPath, redirectCount + 1)
          .then(resolve)
          .catch(reject);
      }
      if (res.statusCode !== 200 && res.statusCode !== 206) {
        // 读一点 body 方便排错
        let errBody = "";
        res.on("data", (c) => {
          if (errBody.length < 200) errBody += c.toString();
        });
        res.on("end", () => {
          reject(new Error(`HTTP ${res.statusCode}: ${errBody.slice(0, 120)}`));
        });
        return;
      }
      const ct = String(res.headers["content-type"] || "").toLowerCase();
      if (
        ct.includes("text/html") ||
        ct.includes("application/json") ||
        ct.includes("text/plain")
      ) {
        res.resume();
        return reject(new Error(`非音频 Content-Type: ${ct || "empty"}`));
      }
      const file = fs.createWriteStream(destPath);
      res.pipe(file);
      file.on("finish", () => {
        file.close(() => {
          try {
            const fd = fs.openSync(destPath, "r");
            const head = Buffer.alloc(64);
            const n = fs.readSync(fd, head, 0, 64, 0);
            fs.closeSync(fd);
            if (!isAudioBuffer(head.slice(0, n))) {
              try {
                fs.unlinkSync(destPath);
              } catch {}
              return reject(new Error("下载内容不是音频（可能是防盗链 HTML）"));
            }
            resolve(destPath);
          } catch (e) {
            reject(e);
          }
        });
      });
      file.on("error", (err) => {
        fs.unlink(destPath, () => {});
        reject(err);
      });
      res.on("error", (err) => {
        file.close(() => {
          fs.unlink(destPath, () => {});
          reject(err);
        });
      });
    });
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Download timeout"));
    });
  });
}

// ========== 核心逻辑 ==========

/**
 * 检查单首歌曲是否为付费歌曲（自动检测筛选用，手动上传没有这一步）
 */
/**
 * 与前端 batchImportSongsToCloud 一致：
 * getOnlineUrl 有完整 URL 且非试听 → 可免费播放，不上传
 * 返回 true = 应跳过上传
 */
async function canSkipAsFreePlayable(songId, cookie) {
  const result = await callNeteaseApi("/song/url/v1", { id: songId, level: "exhigh" }, cookie);
  if (result?.code === 301 || result?.code === 401 || result?.code === -2) {
    throw new Error("Cookie 已失效，请重新登录");
  }
  const songData = result?.data?.[0];
  if (!songData) return false;
  // url 存在且无 freeTrialInfo = 完整可播
  if (songData.url && !songData.freeTrialInfo) return true;
  return false;
}

function normalizeStr(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[\s\-_.,;:!?'"()[\]{}《》【】·、，。！？；：''""（）\u3000]/g, "")
    .replace(
      /dj版|remix|cover|live|弹唱|伴奏|串烧|广场舞|车载版?|重混|翻唱|原唱|纯音乐|伴奏版|加长版|现场版|钢琴版|吉他版|铃声|lofi|acoustic|instrumental|karaoke|重制版?|翻录|demo|a\s*cappella|unplugged|交响|交响乐|管弦|钢琴曲|吉他曲|纯伴奏|伴奏带|铃声版|铃声剪|剪辑版|片段|高潮版|30秒|60秒/g,
      "",
    )
    .trim();
}

function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const setA = new Set(a.split(""));
  const setB = new Set(b.split(""));
  const intersection = new Set([...setA].filter((x) => setB.has(x)));
  const union = new Set([...setA, ...setB]);
  return union.size === 0 ? 0 : intersection.size / union.size;
}

async function isInCloud(songId, songName, artist, cookie) {
  const normName = normalizeStr(songName);
  const normArtist = normalizeStr(artist);
  try {
    let offset = 0;
    while (true) {
      const result = await callNeteaseApi("/user/cloud", { limit: 200, offset }, cookie);
      const list = result?.data || [];
      if (!list.length) break;
      for (const item of list) {
        const cloudId = String(item.simpleSong?.id || item.songId);
        if (cloudId === String(songId)) return true;
        const cloudName = normalizeStr(item.simpleSong?.name);
        const cloudArtist = normalizeStr((item.simpleSong?.ar || []).map((a) => a.name).join(" "));
        const nameSim = similarity(normName, cloudName);
        const artistSim = similarity(normArtist, cloudArtist);
        if (nameSim >= 0.85 && artistSim >= 0.6) return true;
      }
      if (list.length < 200) break;
      offset += 200;
    }
  } catch {}
  return false;
}

// ========== 完整照搬前端右键「导入至云盘」useSongMenu.uploadAndMatchSong ==========
// 正确路径（唯一）：
//   getUnlockSongUrl(song) → fetch(unlock.url)  // Web 下 unlock.url 已是 /stream 代理
//   → uploadCloudSong(file) → matchUploadedCloudSong
//
// 「检测付费歌曲」批量：batchImportSongsToCloud → 同上 uploadAndMatchSong（保留免费跳过）
// 服务端自动：isPaid/isInCloud 筛选后 → 只调 uploadAndMatchSong（禁止另写上传）

const MIN_UPLOAD_BYTES = 800000; // 与 useSongMenu 一致
const cloudImportsInProgress = new Set();
// 串行上传互斥链，防止并发上传时云盘匹配互相串台
let uploadQueue = Promise.resolve();

/** 与前端 stores/setting.ts 对齐：优先跨平台酷我源与稳定网易云解析源 */
const UNLOCK_SOURCES = ["wzapi", "suyin", "odysphere", "byfuns", "jerry", "netease"];
const SOURCE_DELAYS = {
  wzapi: 0,
  suyin: 500,
  odysphere: 2000,
  byfuns: 3000,
  jerry: 5000,
  netease: 7000,
};

function inferFileType(url) {
  const fromUrl = String(url)
    .match(/\.([a-z0-9]+)(?:[?#]|$)/i)?.[1]
    ?.toLowerCase();
  if (fromUrl && ["mp3", "flac", "wav", "m4a", "aac", "ogg", "ape"].includes(fromUrl)) {
    return fromUrl;
  }
  if (String(url).includes(".flac") || String(url).includes(".wav")) return "flac";
  return "mp3";
}

function getSafeFileName(songName, artist) {
  const artists = artist || "";
  return `${artists ? `${artists} - ` : ""}${songName || "song"}`
    .replace(/[\\/:*?"<>|]/g, "_")
    .trim();
}

/**
 * 照搬 SongManager.getUnlockSongUrl（Web）
 * - keyword = name + "-" + artists(join " & ")
 * - 并发请求各音源，按 UNLOCK_SOURCES 顺序取第一个成功
 * - Web 返回 stream 代理 URL（与前端 playUrl 一致）
 */
// 服务端自动检测也必须使用网易云原曲的完整时长
async function getOriginalDurationMs(songId) {
  const url = `${NETEASE_API}/song/detail?ids=${encodeURIComponent(songId)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error("无法获取原曲时长");
  const detail = await response.json();
  const duration = Number(detail?.songs?.[0]?.dt);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("原曲时长无效");
  return duration;
}

async function getUnlockSongUrl(songId, songName, artist, preferredQuality) {
  const artistName = artist || "";
  const keyWord = songName + "-" + artistName;
  if (!songId || !keyWord) return { url: undefined, rawUrl: undefined, source: undefined };
  const durationMs = await getOriginalDurationMs(songId);

  const params = new URLSearchParams({
    id: String(songId),
    durationMs: String(durationMs),
    keyword: keyWord,
    songName: songName || "",
    artist: artistName,
    noCookie: "true",
    ...(preferredQuality ? { preferredQuality } : {}),
  });
  const controllers = [];
  let settled = false;
  let verified;
  try {
    verified = await Promise.any(
      UNLOCK_SOURCES.map(async (server) => {
        const controller = new AbortController();
        controllers.push(controller);
        const delay = SOURCE_DELAYS[server] ?? 8000;
        if (delay) {
          await sleep(delay);
          if (settled || controller.signal.aborted) throw new Error("已有有效音源，取消剩余候选");
        }
        const result = await callUnblockApi(`/${server}?${params.toString()}`, controller.signal);
        if (
          result?.code !== 200 ||
          !result.url ||
          !/^[a-f0-9]{64}$/i.test(result.verifiedSha256 || "")
        )
          throw new Error("没有验证成功的完整音频");
        return { server, result };
      }),
    );
  } catch {
    return { url: undefined, rawUrl: undefined, source: undefined, durationMs };
  } finally {
    settled = true;
    for (const controller of controllers) controller.abort();
  }
  const rawUrl = verified.result.url;
  const playUrl = `${UNBLOCK_API}/stream?url=${encodeURIComponent(rawUrl)}`;
  log(`  unlock 成功: ${verified.server}`);
  return {
    url: playUrl,
    rawUrl,
    source: verified.server,
    verifiedSha256: verified.result.verifiedSha256,
    durationMs,
  };
}

/**
 * 下载经核验的解锁音频并逐字节校验 SHA-256 与魔数
 */
async function downloadUnlockAudioFile(songId, songName, artist, preferredQuality) {
  const unlock = await getUnlockSongUrl(songId, songName, artist, preferredQuality);
  if (!unlock.url) {
    throw new Error("无法获取通过校验的解锁链接，无法上传至云盘");
  }

  let fileType = inferFileType(unlock.rawUrl || unlock.url);
  const safeName = getSafeFileName(songName, artist);

  const response = await fetch(unlock.url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) {
    throw new Error("下载解锁文件失败");
  }
  const ab = await response.arrayBuffer();
  const fileData = Buffer.from(ab);
  if (fileData.length < MIN_UPLOAD_BYTES) {
    throw new Error(
      `解锁文件过小（${(fileData.length / 1024).toFixed(0)}KB），疑似试听片段，已拒绝上传`,
    );
  }
  if (crypto.createHash("sha256").update(fileData).digest("hex") !== unlock.verifiedSha256) {
    throw new Error("下载文件与校验结果不一致，拒绝云盘上传");
  }
  const magic = fileData.subarray(0, 4).toString("ascii");
  if (magic === "fLaC") fileType = "flac";
  else if (magic.startsWith("ID3") || fileData[0] === 0xff) fileType = "mp3";
  else if (magic === "OggS") fileType = "ogg";

  return {
    buffer: fileData,
    size: fileData.length,
    fileType,
    fileName: `song_${songId}.${fileType}`,
    displayName: safeName || String(songId),
    source: unlock.source,
    durationMs: unlock.durationMs,
  };
}

/** POST 非幂等：附带 manualUpload=1 使打补丁的 NCM API 使用真实码率，且不自动重传 */
async function uploadCloudSong(fileBuffer, fileName, fileType, cookie) {
  const boundary = "----FormBoundary" + crypto.randomBytes(16).toString("hex");
  const mime =
    fileType === "flac"
      ? "audio/flac"
      : fileType === "m4a"
        ? "audio/mp4"
        : fileType === "wav"
          ? "audio/wav"
          : fileType === "mp3"
            ? "audio/mpeg"
            : `audio/${fileType}`;
  const parts = [
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="manualUpload"\r\n\r\n1\r\n`,
    ),
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="songFile"; filename="${fileName}"\r\nContent-Type: ${mime}\r\n\r\n`,
    ),
    fileBuffer,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ];
  const body = Buffer.concat(parts);
  return new Promise((resolve, reject) => {
    const cookieParam = cookie ? `?cookie=${encodeURIComponent(cookie)}` : "";
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: 3000,
        path: "/cloud" + cookieParam,
        method: "POST",
        headers: {
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": body.length,
        },
        timeout: 150000,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            resolve({ httpStatus: res.statusCode, body: JSON.parse(data) });
          } catch {
            reject(new Error("上传响应非JSON，上传结果未知"));
          }
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("Cloud upload timeout")));
    req.write(body);
    req.end();
  });
}

async function getUserId(cookie) {
  try {
    const account = await callNeteaseApi("/user/account", {}, cookie);
    const uid = account?.account?.id || account?.profile?.userId;
    if (uid) return Number(uid);
  } catch (e) {
    log("获取 userId 失败:", e.message);
  }
  return null;
}

function getCloudSongId(item) {
  const id = Number(item?.simpleSong?.id ?? item?.songInfo?.id ?? item?.id ?? item?.songId);
  return Number.isFinite(id) && id > 0 ? id : undefined;
}

async function getCloudSnapshot(cookie, full = true) {
  const limit = 200;
  const items = [];
  let offset = 0;
  for (let page = 0; page < (full ? 80 : 1); page++) {
    const data = await callNeteaseApi("/user/cloud", { limit, offset }, cookie);
    if (data?.code !== 200 || !Array.isArray(data.data)) {
      throw new Error("云盘查询失败，拒绝可能重复的上传");
    }
    const batch = data.data;
    items.push(...batch);
    offset += batch.length;
    const total = Number(data.count);
    if (
      full &&
      Number.isFinite(total) &&
      total > offset &&
      (batch.length === 0 || data.hasMore === false)
    ) {
      throw new Error("云盘分页不完整，拒绝可能重复的上传");
    }
    if (
      batch.length === 0 ||
      data.hasMore === false ||
      (Number.isFinite(total) && total > 0 && offset >= total) ||
      (!Number.isFinite(total) && batch.length < limit)
    )
      break;
    if (page === 79 && full) throw new Error("云盘数据超出可安全查重的页数");
  }
  return { raw: items, ids: new Set(items.map(getCloudSongId).filter(Boolean)) };
}

/** 核对文件大小和文件名，且 /cloud/match 为非幂等写请求，严禁重试或循环重发 */
async function matchUploadedCloudSong(
  songId,
  songName,
  fileName,
  fileSize,
  beforeSnapshot,
  cookie,
  fromCloudImport = false,
) {
  const userId = await getUserId(cookie);
  if (!userId) return false;

  const normalizeFileName = (name) =>
    typeof name === "string" ? name.normalize("NFC").trim().toLowerCase() : "";
  const expectedNames = new Set([normalizeFileName(fileName)]);
  if (fromCloudImport && songName) {
    const ext = fileName.split(".").pop() || "mp3";
    expectedNames.add(normalizeFileName(`${songName}.${ext}`));
    expectedNames.add(normalizeFileName(`${songName}.mp3`));
  }

  for (let attempt = 0; attempt < 8; attempt++) {
    if (attempt > 0) await sleep(1500);

    const afterSnapshot = await getCloudSnapshot(cookie, false);
    const addedSongs = afterSnapshot.raw.filter((item) => {
      const cloudSongId = getCloudSongId(item);
      return cloudSongId && !beforeSnapshot.ids.has(cloudSongId);
    });

    const candidates = addedSongs.filter((item) => {
      if (Number(item?.fileSize) !== fileSize) return false;
      if (getCloudSongId(item) === songId) return true;
      const name = normalizeFileName(item?.fileName ?? item?.filename);
      return name !== "" && expectedNames.has(name);
    });
    const cloudSong = candidates.length === 1 ? candidates[0] : undefined;
    const cloudSongId = getCloudSongId(cloudSong);
    if (!cloudSongId) continue;

    if (cloudSongId === songId) {
      log(`  已是目标 ID，无需 match: ${cloudSongId}`);
      return true;
    }

    try {
      const matchResult = await callNeteaseApi(
        "/cloud/match",
        { uid: String(userId), sid: String(cloudSongId), asid: String(songId) },
        cookie,
        1,
      );
      if (matchResult?.code === 200) {
        log(`  match 成功: cloud ${cloudSongId} → song ${songId}`);
        return true;
      }
      log(`  match 未确认:`, JSON.stringify(matchResult || {}).slice(0, 120));
      return false;
    } catch (e) {
      log(`  match 异常（停止重复提交）:`, e.message);
      return false;
    }
  }
  return false;
}

const isDedupArchiveFailure = (body) => {
  const msg = typeof body?.msg === "string" ? body.msg : "";
  return (
    body?.errorCode === "CLOUD_DEDUP_ARCHIVE_FAILED" ||
    (body?.code === 404 && /uploadStatus:\s*9\b/.test(msg) && /objectKey:\s*null\b/i.test(msg))
  );
};

// 单曲云盘导入串行互斥：全量查重 → 核验下载 → 单次上传 → 必要时 409 单次秒传 → 匹配
async function uploadAndMatchSong(songId, songName, artist, cookie, preferredQuality) {
  if (cloudImportsInProgress.has(songId)) throw new Error("该歌曲正在上传");
  cloudImportsInProgress.add(songId);
  const run = async () => {
    const beforeSnapshot = await getCloudSnapshot(cookie);
    if (beforeSnapshot.ids.has(songId)) {
      return { matched: true, already: true, size: 0, source: "cloud" };
    }
    const { buffer, size, fileType, fileName, source, durationMs } = await downloadUnlockAudioFile(
      songId,
      songName,
      artist,
      preferredQuality,
    );
    let uploadResp;
    try {
      uploadResp = await uploadCloudSong(buffer, fileName, fileType, cookie);
    } catch {
      if (await matchUploadedCloudSong(songId, songName, fileName, size, beforeSnapshot, cookie)) {
        return { matched: true, size, source, uncertainResponse: true };
      }
      throw new Error("云盘上传响应不明确，需先核查云盘再重试");
    }
    const result = uploadResp?.body;
    if (result?.code !== 200 && result?.code !== 201) {
      if (await matchUploadedCloudSong(songId, songName, fileName, size, beforeSnapshot, cookie)) {
        return { matched: true, size, source, uncertainResponse: true };
      }
      if (isDedupArchiveFailure(result)) {
        const md5 = crypto.createHash("md5").update(buffer).digest("hex");
        const bitrate = Math.floor((size * 8) / (durationMs / 1000) / 1000);
        if (Number.isFinite(bitrate) && bitrate > 0) {
          const imported = await callNeteaseApi(
            "/cloud/import",
            {
              id: String(songId),
              song: songName || `song_${songId}`,
              fileType,
              fileSize: String(size),
              bitrate: String(bitrate),
              md5,
              artist: artist || "",
              album: "",
            },
            cookie,
            1,
          );
          if (imported?.code === 200) {
            const matched = await matchUploadedCloudSong(
              songId,
              songName,
              fileName,
              size,
              beforeSnapshot,
              cookie,
              true,
            );
            return { matched, size, source, imported: true };
          }
        }
      }
      throw new Error(result?.message || result?.msg || "云盘上传未成功");
    }
    const matched = await matchUploadedCloudSong(
      songId,
      songName,
      fileName,
      size,
      beforeSnapshot,
      cookie,
    );
    return { matched, size, source, raw: result };
  };

  try {
    const task = uploadQueue.then(run, run);
    uploadQueue = task.catch(() => {});
    return await task;
  } finally {
    cloudImportsInProgress.delete(songId);
  }
}

async function getAllPlaylistSongs(playlistId, cookie) {
  let detail;
  try {
    detail = await callNeteaseApi("/playlist/detail", { id: String(playlistId) }, cookie);
  } catch (e) {
    log(`歌单 ${playlistId} 获取失败: ${e.message}`);
    return [];
  }

  if (!detail?.playlist?.trackIds) {
    log(`歌单 ${playlistId} 无 trackIds`);
    return [];
  }

  const trackIds = detail.playlist.trackIds.map((t) => t.id);
  const directTracks = detail?.playlist?.tracks || [];
  log(`歌单 ${playlistId} 共 ${trackIds.length} 首歌曲`);

  // 大歌单或隐私歌单的 detail.tracks 可能被截断，需带 Cookie 分页拉全
  if (directTracks.length >= trackIds.length && directTracks.length > 0) {
    return directTracks.map((t) => ({
      id: t.id,
      name: t.name,
      artist: (t.ar || []).map((a) => a.name).join(" & "),
      fee: t.fee,
      dt: t.dt,
    }));
  }

  const allTracks = [];
  const limit = 500;
  for (let offset = 0; offset < trackIds.length; offset += limit) {
    try {
      const page = await callNeteaseApi(
        "/playlist/track/all",
        { id: String(playlistId), limit: String(limit), offset: String(offset) },
        cookie,
      );
      if (Array.isArray(page?.songs) && page.songs.length > 0) {
        allTracks.push(
          ...page.songs.map((t) => ({
            id: t.id,
            name: t.name,
            artist: (t.ar || []).map((a) => a.name).join(" & "),
            fee: t.fee,
            dt: t.dt,
          })),
        );
      } else {
        break;
      }
    } catch (e) {
      log(`歌单 ${playlistId} 分页 offset=${offset} 拉取失败: ${e.message}`);
      break;
    }
  }
  if (allTracks.length > 0) return allTracks;
  return trackIds.map((id) => ({ id }));
}

/**
 * 自动检测单曲
 * - 保留筛选：已在云盘跳过、免费不上传
 * - 上传本体 = 右键 importSongToCloud → uploadAndMatchSong，无分叉
 */
async function processSong(song, cookie, preferredQuality) {
  let songName = song.name;
  let artist = song.artist || "";
  if (!songName) {
    const detail = await callNeteaseApi("/song/detail", { ids: song.id }, cookie);
    const t = detail?.songs?.[0];
    if (t) {
      songName = t.name;
      artist = (t.ar || []).map((a) => a.name).join(" & ");
    } else {
      songName = `song_${song.id}`;
      artist = "";
    }
  }

  // 自动筛选：已在云盘
  try {
    const inCloud = await isInCloud(song.id, songName, artist, cookie);
    if (inCloud) {
      log(`云盘已有: ${songName} - ${artist} (${song.id})`);
      return { status: "skip", reason: "already_in_cloud" };
    }
  } catch {}

  // 与「检测付费歌曲」batch 一致：能完整免费播则跳过
  try {
    const skipFree = await canSkipAsFreePlayable(song.id, cookie);
    if (skipFree) {
      log(`可免费完整播放，跳过: ${songName} (${song.id})`);
      return { status: "skip", reason: "free_playable" };
    }
  } catch (e) {
    if (e.message.includes("Cookie")) throw e;
    // 检查失败仍尝试上传（付费/无链接场景）
    log(`免费可播检查失败，继续尝试上传: ${songName}`, e.message);
  }

  log(`需上传: ${songName} (${song.id})`);

  // 与右键「导入至云盘」相同
  try {
    const result = await uploadAndMatchSong(
      song.id,
      songName,
      artist || "",
      cookie,
      preferredQuality,
    );
    log(
      `  已上传: ${songName}${result.matched ? "（已匹配原曲）" : "（匹配未确认）"} via ${result.source || "?"} size=${result.size || 0}`,
    );
    return {
      status: "uploaded",
      matched: !!result.matched,
      source: result.source,
    };
  } catch (e) {
    log(`  上传失败: ${songName}`, e.message);
    return { status: "fail", reason: e.message || "upload_failed" };
  }
}

/**
 * 增量检测 — 只检测基线之后新增的歌曲
 */
async function detectNewSongs() {
  if (isDetecting) {
    log("上一轮检测尚未完成，跳过");
    return;
  }

  const config = readConfig();
  if (!config || !config.enabled) {
    log("未启用或配置不存在");
    return;
  }
  if (!config.cookie) {
    log("未配置 cookie，跳过");
    return;
  }
  if (!config.playlists?.length) {
    log("未配置监控歌单，跳过");
    return;
  }

  // 无基线时先快照，不处理任何歌曲
  if (!config.baseline || Object.keys(config.baseline).length === 0) {
    log("无基线，先建立快照...");
    await snapshotBaseline(config);
    return;
  }

  isDetecting = true;
  log("开始检测新增付费歌曲...");

  try {
    for (const playlistId of config.playlists) {
      try {
        log(`检测歌单: ${playlistId}`);
        const songs = await getAllPlaylistSongs(playlistId, config.cookie);
        log(`歌单 ${playlistId} 共 ${songs.length} 首歌曲`);

        const baselineIds = config.baseline?.[String(playlistId)] || [];
        const baselineSet = new Set(baselineIds);
        const newSongs = songs.filter((s) => !baselineSet.has(s.id));

        if (newSongs.length === 0) {
          log(`歌单 ${playlistId} 无新增歌曲，跳过`);
          continue;
        }

        // 熔断：新增数量异常大，可能是基线丢失
        if (newSongs.length > 50) {
          log(`歌单 ${playlistId} 新增 ${newSongs.length} 首，数量异常，可能基线丢失，跳过本轮`);
          continue;
        }

        log(`歌单 ${playlistId} 发现 ${newSongs.length} 首新增歌曲`);

        let uploadedCount = 0;
        let failedCount = 0;
        let cookieExpired = false;

        for (const song of newSongs) {
          try {
            const result = await processSong(song, config.cookie, config.quality);
            if (result.status === "uploaded") uploadedCount++;
            else if (result.status === "fail") failedCount++;
          } catch (e) {
            if (e.message.includes("Cookie")) {
              log("Cookie 已失效，终止本轮检测");
              cookieExpired = true;
              break;
            }
            failedCount++;
          }
          await sleep(2000);
        }

        // 更新基线：把当前所有歌曲 ID 加入
        const updatedConfig = readConfig() || {};
        if (!updatedConfig.baseline) updatedConfig.baseline = {};
        updatedConfig.baseline[String(playlistId)] = songs.map((s) => s.id);
        writeConfig(updatedConfig);

        log(
          `歌单 ${playlistId} 完成: 新增 ${newSongs.length} 首, 上传 ${uploadedCount} 首, 失败 ${failedCount} 首${cookieExpired ? " (Cookie已失效)" : ""}`,
        );
      } catch (e) {
        log(`歌单 ${playlistId} 检测异常:`, e.message);
      }
    }
  } finally {
    isDetecting = false;
  }

  log("本轮检测结束");
}

/**
 * 手动全量检测 — 扫描歌单全部歌曲，不影响基线
 */
async function detectAllSongs() {
  if (isDetecting) {
    return { error: "检测正在进行中" };
  }

  const config = readConfig();
  if (!config?.cookie) {
    return { error: "未配置 cookie" };
  }
  if (!config.playlists?.length) {
    return { error: "未配置监控歌单" };
  }

  isDetecting = true;
  const startTime = Date.now();
  log("手动全量检测开始...");

  const results = [];
  const PARALLEL_LIMIT = 4; // 指纹计算需要控制容器内存与并发

  try {
    // 预加载云盘歌曲 ID，避免每首都查一次
    const cloudIds = new Set();
    try {
      let offset = 0;
      while (true) {
        const r = await callNeteaseApi("/user/cloud", { limit: 200, offset }, config.cookie);
        if (r?.code !== 200 || !r?.data?.length) break;
        for (const item of r.data) {
          const id = item.simpleSong?.id || item.songId;
          if (id) cloudIds.add(String(id));
        }
        if (r.data.length < 200) break;
        offset += 200;
      }
      log(
        `云盘已有 ${cloudIds.size} 首歌曲 (预加载耗时 ${((Date.now() - startTime) / 1000).toFixed(1)}s)`,
      );
    } catch {}

    for (const playlistId of config.playlists) {
      const songs = await getAllPlaylistSongs(playlistId, config.cookie);
      log(`歌单 ${playlistId} 共 ${songs.length} 首，${PARALLEL_LIMIT}并发检测中...`);

      let uploadedCount = 0;
      let failedCount = 0;
      let skippedCount = 0;
      let cookieExpired = false;

      // 并行处理函数
      const processOne = async (song) => {
        const sid = String(song.id);
        if (cloudIds.has(sid)) {
          return { status: "skip", reason: "already_in_cloud" };
        }
        try {
          const result = await processSong(song, config.cookie);
          if (result.status === "uploaded") {
            cloudIds.add(sid);
          }
          return result;
        } catch (e) {
          if (e.message.includes("Cookie")) {
            return { status: "fail", reason: "cookie_expired" };
          }
          return { status: "fail", reason: e.message };
        }
      };

      // 分批并行处理
      const batchSize = PARALLEL_LIMIT;
      for (let i = 0; i < songs.length; i += batchSize) {
        if (cookieExpired) break;
        const batch = songs.slice(i, i + batchSize);
        const batchResults = await Promise.all(batch.map(processOne));
        for (const result of batchResults) {
          if (result.status === "uploaded") uploadedCount++;
          else if (result.status === "fail") {
            if (result.reason === "cookie_expired") {
              cookieExpired = true;
              break;
            }
            failedCount++;
          } else skippedCount++;
        }
        const processed = Math.min(i + batchSize, songs.length);
        const elapsed = (Date.now() - startTime) / 1000;
        const speed = (processed / elapsed).toFixed(1);
        log(
          `  进度: ${processed}/${songs.length} (${speed}首/秒), 上传 ${uploadedCount}, 跳过 ${skippedCount}, 失败 ${failedCount}`,
        );
      }

      const totalTime = ((Date.now() - startTime) / 1000).toFixed(1);
      results.push({
        playlistId,
        total: songs.length,
        uploaded: uploadedCount,
        failed: failedCount,
        skipped: skippedCount,
        cookieExpired,
        timeSeconds: totalTime,
      });

      log(
        `歌单 ${playlistId} 完成: 上传 ${uploadedCount}, 失败 ${failedCount}, 跳过 ${skippedCount}, 耗时 ${totalTime}秒${cookieExpired ? " (Cookie已失效)" : ""}`,
      );
    }
  } finally {
    isDetecting = false;
  }

  return { results };
}

/**
 * 快照当前歌单作为基线（开启自动检测时调用）
 */
async function snapshotBaseline(config) {
  if (!config?.cookie || !config.playlists?.length) return;

  isDetecting = true;
  try {
    const baseline = {};
    for (const playlistId of config.playlists) {
      const songs = await getAllPlaylistSongs(playlistId, config.cookie);
      baseline[String(playlistId)] = songs.map((s) => s.id);
      log(`基线快照: 歌单 ${playlistId} 记录 ${songs.length} 首歌曲`);
    }
    const updatedConfig = readConfig() || {};
    updatedConfig.baseline = baseline;
    writeConfig(updatedConfig);
    log("基线快照完成");
  } finally {
    isDetecting = false;
  }
}

// ========== 本地 API 服务（供前端配置） ==========

function startConfigServer() {
  const server = http.createServer((req, res) => {
    // 仅在显式配置 ALLOWED_HOSTS 时启用精确 Host 白名单校验，避免远程 Web 访问被误拦或前缀绕过
    if (process.env.ALLOWED_HOSTS) {
      const allowed = process.env.ALLOWED_HOSTS.split(",")
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean);
      const rawHost = String(req.headers.host || "")
        .trim()
        .toLowerCase();
      const hostName = rawHost.replace(/:\d+$/, "");
      if (!rawHost || !allowed.some((h) => h === rawHost || h.replace(/:\d+$/, "") === hostName)) {
        return jsonResponse(res, 421, { code: 421, message: "Misdirected Request" });
      }
    }

    let body = "";
    let bodySize = 0;
    const MAX_BODY = 64 * 1024;
    req.on("data", (chunk) => {
      bodySize += chunk.length;
      if (bodySize > MAX_BODY) {
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on("end", () => {
      const url = new URL(req.url, "http://localhost");

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        return res.end();
      }

      // GET /status - 仅暴露最小健康状态，不泄露敏感配置
      if (url.pathname === "/status" && req.method === "GET") {
        const config = readConfig();
        return jsonResponse(res, 200, {
          code: 200,
          data: {
            enabled: config?.enabled || false,
            isDetecting,
          },
        });
      }

      // 以下接口强制校验 API Key
      if (!authenticate(req)) {
        return jsonResponse(res, 401, { code: 401, message: "Unauthorized" });
      }

      // GET /config
      if (url.pathname === "/config" && req.method === "GET") {
        const config = readConfig() || {
          enabled: false,
          playlists: [],
          interval: DEFAULT_INTERVAL,
        };
        const safe = { ...config };
        safe.hasCookie = Boolean(safe.cookie);
        delete safe.cookie;
        delete safe.apiKey;
        return jsonResponse(res, 200, { code: 200, data: safe });
      }

      // POST /config
      if (url.pathname === "/config" && req.method === "POST") {
        try {
          const input = JSON.parse(body);
          const MIN_INTERVAL = 5 * 60 * 1000;
          const validated = {};

          if ("enabled" in input) {
            if (typeof input.enabled !== "boolean") throw new Error("enabled 必须是布尔值");
            validated.enabled = input.enabled;
          }
          if ("cookie" in input) {
            if (typeof input.cookie !== "string" || input.cookie.length > 4096)
              throw new Error("cookie 非法");
            // 前端隐藏已保存 Cookie，未显式传 clearCookie 时禁止空字符串覆盖旧凭证
            if (input.cookie.trim() !== "") {
              validated.cookie = input.cookie.trim();
            } else if (input.clearCookie === true) {
              validated.cookie = "";
            }
          }
          if ("playlists" in input) {
            if (!Array.isArray(input.playlists) || input.playlists.length > 50)
              throw new Error("playlists 非法");
            validated.playlists = input.playlists.map((v) => {
              const n = Number(v);
              if (!Number.isInteger(n) || n <= 0) throw new Error(`歌单 ID 非法: ${v}`);
              return n;
            });
          }
          if ("interval" in input) {
            const n = Number(input.interval);
            if (!Number.isFinite(n) || n < MIN_INTERVAL)
              throw new Error(`interval 不能小于 ${MIN_INTERVAL}ms`);
            validated.interval = n;
          }
          if ("quality" in input) {
            if (!["standard", "exhigh", "lossless"].includes(input.quality))
              throw new Error("quality 仅支持 standard/exhigh/lossless");
            validated.quality = input.quality;
          }

          const current = readConfig() || {};
          const merged = { ...current, ...validated, apiKey: current.apiKey || apiKey };
          writeConfig(merged);
          log("配置已更新");

          // 开启自动检测时，快照当前歌单作为基线
          if (merged.enabled && !current.enabled && merged.playlists?.length) {
            log("自动检测已开启，建立基线快照...");
            snapshotBaseline(readConfig()).catch((e) => log("基线快照失败:", e.message));
          }

          // 重启定时器（仅在启用状态下）
          if (merged.enabled) {
            scheduleNextDetect();
          }

          return jsonResponse(res, 200, { code: 200, message: "配置已保存" });
        } catch (e) {
          return jsonResponse(res, 400, { code: 400, message: e.message || "配置格式错误" });
        }
      }

      // POST /detect - 增量检测（只检测新增歌曲）
      if (url.pathname === "/detect" && req.method === "POST") {
        if (isDetecting) {
          return jsonResponse(res, 200, { code: 200, message: "检测正在进行中" });
        }
        log("手动触发增量检测");
        detectNewSongs().catch((e) => log("检测异常:", e.message));
        return jsonResponse(res, 200, { code: 200, message: "已触发增量检测" });
      }

      // POST /detect/full - 全量检测（扫描所有歌曲，不影响基线）
      if (url.pathname === "/detect/full" && req.method === "POST") {
        if (isDetecting) {
          return jsonResponse(res, 200, { code: 200, message: "检测正在进行中" });
        }
        log("手动触发全量检测");
        detectAllSongs()
          .then((result) => {
            if (result.error) log("全量检测失败:", result.error);
          })
          .catch((e) => log("全量检测异常:", e.message));
        return jsonResponse(res, 200, { code: 200, message: "已触发全量检测" });
      }

      // POST /detect/reset - 重置基线（会丢失历史记录）
      if (url.pathname === "/detect/reset" && req.method === "POST") {
        const cfg = readConfig() || {};
        cfg.baseline = {};
        writeConfig(cfg);
        log("基线已重置");
        return jsonResponse(res, 200, { code: 200, message: "基线已重置" });
      }

      // GET /state - 查看当前状态（含基线信息）
      if (url.pathname === "/state" && req.method === "GET") {
        if (!authenticate(req)) {
          return jsonResponse(res, 401, { code: 401, message: "未授权" });
        }
        const cfg = readConfig() || {};
        const baselineInfo = {};
        if (cfg.baseline) {
          for (const [pid, ids] of Object.entries(cfg.baseline)) {
            baselineInfo[pid] = { count: ids.length };
          }
        }
        return jsonResponse(res, 200, {
          code: 200,
          data: {
            enabled: cfg.enabled ?? false,
            isDetecting,
            baseline: baselineInfo,
            playlistCount: cfg.playlists?.length || 0,
            interval: cfg.interval || DEFAULT_INTERVAL,
          },
        });
      }

      jsonResponse(res, 404, { code: 404, message: "Not Found" });
    });
  });

  server.on("error", (e) => {
    log("配置服务启动失败:", e?.stack || e);
    process.exit(1);
  });

  const port = process.env.AUTO_DETECT_PORT || 3002;
  server.listen(port, "127.0.0.1", () => {
    log(`配置服务已启动: http://127.0.0.1:${port}`);
  });
}

// ========== 主流程 ==========

async function main() {
  log("自动检测服务启动中...");

  let initConfig;
  try {
    initConfig = readConfigStrict() || {};
  } catch (e) {
    log("配置文件损坏，拒绝启动:", e.message);
    process.exit(1);
  }
  ensureApiKey(initConfig);

  startConfigServer();

  let retries = 30;
  while (retries > 0) {
    try {
      const test = await callNeteaseApi("/playlist/detail", { id: 1 });
      if (test) break;
    } catch {}
    retries--;
    log(`等待 Netease API 就绪... (${retries})`);
    await sleep(5000);
  }

  if (retries === 0) {
    log("Netease API 未就绪，退出");
    process.exit(1);
  }

  log("Netease API 已就绪");

  // 启动后立即执行一次检测
  const config = readConfig();
  if (config?.enabled) {
    try {
      await detectNewSongs();
    } catch (e) {
      log("首次检测异常:", e.message);
    }
  }
  scheduleNextDetect();
}

process.on("SIGTERM", () => {
  log("收到 SIGTERM，正在退出...");
  process.exit(0);
});
process.on("SIGINT", () => {
  log("收到 SIGINT，正在退出...");
  process.exit(0);
});
process.on("uncaughtException", (e) => {
  log("未捕获异常，进程退出:", e?.stack || e);
  process.exit(1);
});
process.on("unhandledRejection", (e) => {
  log("未处理 Promise 拒绝:", e?.stack || e);
});

main().catch((e) => {
  log("致命错误:", e);
  process.exit(1);
});
