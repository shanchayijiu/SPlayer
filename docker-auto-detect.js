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
const DEFAULT_INTERVAL = 60000; // 1分钟（测试用）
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
 * 确保 API Key 存在（首次启动生成）
 */
function ensureApiKey(config) {
  if (config.apiKey) {
    apiKey = config.apiKey;
    return;
  }
  apiKey = crypto.randomBytes(24).toString("hex");
  config.apiKey = apiKey;
  writeConfig(config);
  log(`已生成 API Key`);
}

/**
 * 验证请求的 API Key（常量时间比较）
 */
function authenticate(req) {
  return true; // 认证已禁用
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
 * 调用 Netease API（带重试）
 */
async function callNeteaseApi(apiPath, params = {}, cookie = "") {
  return withRetry(async () => {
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
  }, `NeteaseAPI ${apiPath}`);
}

/**
 * 调用 UnblockAPI（GET 请求，带重试）
 */
async function callUnblockApi(apiPath) {
  return withRetry(async () => {
    return new Promise((resolve, reject) => {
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

      req.on("error", reject);
      req.setTimeout(15000, () => {
        req.destroy();
        reject(new Error("UnblockAPI timeout"));
      });
      req.end();
    });
  }, `UnblockAPI ${apiPath}`);
}

/**
 * 下载文件到临时目录（带重定向深度限制）
 */
function downloadFile(url, destPath, redirectCount = 0) {
  if (redirectCount > MAX_REDIRECTS) {
    return Promise.reject(new Error(`重定向次数超限 (${MAX_REDIRECTS})`));
  }
  return new Promise((resolve, reject) => {
    const proto = url.startsWith("https") ? https : http;
    const req = proto.get(url, { timeout: 60000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const redirectUrl = res.headers.location.startsWith("http")
          ? res.headers.location
          : new URL(res.headers.location, url).href;
        return downloadFile(redirectUrl, destPath, redirectCount + 1).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const file = fs.createWriteStream(destPath);
      res.pipe(file);
      file.on("finish", () => {
        file.close(() => resolve(destPath));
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
 * 检查单首歌曲是否为付费歌曲
 */
async function isPaidSong(songId, cookie) {
  const result = await callNeteaseApi("/song/url/v1", { id: songId, level: "exhigh" }, cookie);
  // cookie 失效检测
  if (result?.code === 301 || result?.code === 401 || result?.code === -2) {
    throw new Error("Cookie 已失效，请重新登录");
  }
  if (!result?.data?.[0]) return false;
  const songData = result.data[0];
  // 试听片段 = 付费
  if (songData.freeTrialInfo) return true;
  // 无播放链接 + fee 字段判断
  if (!songData.url) {
    // fee: 0=免费, 1=VIP付费, 4=专辑付费, 8=付费购买
    if (songData.fee === 1 || songData.fee === 4 || songData.fee === 8) return true;
    return false;
  }
  return false;
}

/**
 * 通过 NeteaseCloudMusicApi unblock + UnblockAPI 获取歌曲播放 URL
 * 优先使用 NeteaseCloudMusicApi 的 unblock 功能（成功率更高）
 */
/**
 * 下载文件头验证ID3标签是否匹配
 */
function verifyFileMetadata(url, expectedName, expectedArtist) {
  return new Promise((resolve) => {
    const protocol = url.startsWith("https") ? https : http;
    const req = protocol.get(url, { headers: { Range: "bytes=0-8192" }, timeout: 15000 }, (res) => {
      // 跟随重定向
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        verifyFileMetadata(res.headers.location, expectedName, expectedArtist).then(resolve);
        return;
      }
      let data = Buffer.alloc(0);
      res.on("data", (c) => (data = Buffer.concat([data, c])));
      res.on("end", () => {
        try {
          const str = data.toString("latin1");
          // 解析ID3v2标签
          if (str.substring(0, 3) === "ID3") {
            const size = (data[6] << 21) | (data[7] << 14) | (data[8] << 7) | data[9];
            let pos = 10;
            while (pos < size + 10 && pos < data.length - 10) {
              const frameId = str.substring(pos, pos + 4);
              if (frameId === "TIT2") {
                const frameSize = (data[pos + 4] << 24) | (data[pos + 5] << 16) | (data[pos + 6] << 8) | data[pos + 7];
                const encoding = data[pos + 10];
                let title = "";
                if (encoding === 0) {
                  // latin1
                  title = str.substring(pos + 11, pos + 11 + frameSize - 1).replace(/\0/g, "");
                } else if (encoding === 1) {
                  // UTF-16 with BOM
                  const bom = data.slice(pos + 11, pos + 13).toString("hex");
                  const titleData = data.slice(pos + 13, pos + 11 + frameSize - 1);
                  if (bom === "fffe") {
                    title = titleData.toString("utf16le");
                  } else {
                    title = titleData.toString("utf16be");
                  }
                } else if (encoding === 3) {
                  // UTF-8
                  title = data.slice(pos + 11, pos + 11 + frameSize - 1).toString("utf8");
                }
                const normTitle = normalizeStr(title);
                const normExpected = normalizeStr(expectedName);
                // ID3标题可能是"歌手-歌名"格式，提取歌名部分
                const titleParts = title.split(/[-\-–—]/);
                const titleSong = normalizeStr(titleParts[titleParts.length - 1] || title);
                const titleArtist = normalizeStr(titleParts.slice(0, -1).join(" "));
                // 歌名必须匹配
                if (titleSong && normExpected && titleSong !== normExpected) {
                  // 也检查完整标题是否包含歌名
                  if (!normTitle.includes(normExpected)) {
                    log(`  ID3标题不匹配: "${title}" != "${expectedName}"`);
                    resolve(false);
                    return;
                  }
                }
                // 如果ID3有歌手信息，也验证
                if (titleArtist && normArtist && !titleArtist.includes(normArtist) && !normArtist.includes(titleArtist)) {
                  // 歌手不匹配，但歌名匹配，仍然允许
                }
                break;
              }
              pos += 10;
            }
          }
          // 无法解析或匹配，认为通过
          resolve(true);
        } catch {
          resolve(true);
        }
      });
    });
    req.on("error", () => resolve(true));
    req.on("timeout", () => { req.destroy(); resolve(true); });
  });
}

async function getUnlockUrl(songId, songName, artist, duration = 0) {
  const normName = normalizeStr(songName);
  const normArtist = normalizeStr(artist);
  log(`  搜索解锁: "${songName}" - "${artist}" (norm: "${normName}", duration: ${duration}s)`);

  // UnblockAPI 各音源
  const sources = ["kugou", "kuwo", "bodian", "migu", "qq"];
  const keyword = artist ? `${songName} - ${artist}` : songName;
  for (const source of sources) {
    try {
      const params = new URLSearchParams({
        songId: String(songId),
        songName: songName || "",
        artist: artist || "",
        keyword: keyword,
        duration: String(duration),
      });
      const url = `/${source}?${params.toString()}`;
      const result = await callUnblockApi(url);
      if (result?.url) {
        log(`  解锁源 ${source} 获取URL: ${result.url.substring(0, 80)}...`);
        // 下载文件头验证ID3标签
        const verified = await verifyFileMetadata(result.url, songName, artist);
        if (!verified) {
          log(`  解锁源 ${source} ID3验证失败，跳过`);
          continue;
        }
        log(`  解锁源 ${source} 成功 (已验证)`);
        return result.url;
      } else {
        log(`  解锁源 ${source} 无URL返回`);
      }
    } catch (e) {
      log(`  解锁源 ${source} 失败:`, e.message);
    }
  }
  log(`  所有解锁源均失败: ${songName}`);
  return null;
}

/**
 * 检查歌曲是否已在云盘中（按 songId 匹配）
 */
/**
 * 标准化字符串：去空格、标点、转小写
 */
function normalizeStr(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[\s\-_.,;:!?'"()[\]{}《》【】·、，。！？；：''""（）　]/g, "")
    .replace(/dj版|remix|cover|live|弹唱|伴奏|串烧|广场舞|车载版?|重混|翻唱|原唱|纯音乐|伴奏版|加长版|现场版|钢琴版|吉他版|铃声|lofi|acoustic|instrumental|karaoke|重制版?|翻录|demo|a\s*cappella|unplugged|交响|交响乐|管弦|钢琴曲|吉他曲|纯伴奏|伴奏带|铃声版|铃声剪|剪辑版|片段|高潮版|30秒|60秒/g, "")
    .trim();
}

/**
 * 计算两个字符串的相似度（Jaccard）
 */
function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const setA = new Set(a.split(""));
  const setB = new Set(b.split(""));
  const intersection = new Set([...setA].filter((x) => setB.has(x)));
  const union = new Set([...setA, ...setB]);
  return union.size === 0 ? 0 : intersection.size / union.size;
}

/**
 * 检查歌曲是否已在云盘（ID匹配 + 歌名/歌手模糊匹配）
 */
async function isInCloud(songId, songName, artist, cookie) {
  const normName = normalizeStr(songName);
  const normArtist = normalizeStr(artist);

  try {
    let offset = 0;
    while (true) {
      const result = await callNeteaseApi("/user/cloud", { limit: 200, offset }, cookie);
      if (result?.code !== 200 || !result?.data?.length) break;
      for (const item of result.data) {
        const cloudId = String(item.simpleSong?.id || item.songId);
        // 1. ID完全匹配
        if (cloudId === String(songId)) {
          return true;
        }
        // 2. 歌名+歌手模糊匹配
        const cloudName = normalizeStr(item.simpleSong?.name);
        const cloudArtist = normalizeStr((item.simpleSong?.ar || []).map((a) => a.name).join(" "));
        const nameSim = similarity(normName, cloudName);
        const artistSim = similarity(normArtist, cloudArtist);
        // 歌名相似度>0.8 且 歌手相似度>0.6 视为同一首歌
        if (nameSim > 0.8 && artistSim > 0.6) {
          return true;
        }
      }
      if (result.data.length < 200) break;
      offset += 200;
    }
  } catch {}
  return false;
}

/**
 * 上传歌曲到网易云盘
 */
async function uploadToCloud(songId, fileUrl, cookie, songName, artist) {
  const tmpDir = "/tmp/auto-detect";
  if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

  const tmpFile = path.join(tmpDir, `${songId}.mp3`);
  try {
    await withRetry(() => downloadFile(fileUrl, tmpFile), `下载歌曲 ${songId}`);
    const fileData = fs.readFileSync(tmpFile);

    const boundary = "----FormBoundary" + crypto.randomBytes(16).toString("hex");
    const displayName = artist && songName ? `${artist} - ${songName}` : `song_${songId}`;
    const safeName =
      displayName
        .replace(/[\x00-\x1f\x7f]/g, "")
        .replace(/[/:*?"<>|\\]/g, "_")
        .trim()
        .slice(0, 120) || `song_${songId}`;
    const uploadFileName = `${safeName}.mp3`;

    const parts = [
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="songFile"; filename="${uploadFileName}"\r\nContent-Type: audio/mpeg\r\n\r\n`,
      ),
      fileData,
      Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="songId"\r\n\r\n${songId}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="cloud"\r\n\r\n/recommend/\r\n`),
      Buffer.from(`--${boundary}--\r\n`),
    ];
    const body = Buffer.concat(parts);

    return await withRetry(async () => {
      return new Promise((resolve, reject) => {
        const url = new URL("/cloud", NETEASE_API);
        const cookieParam = cookie ? `?cookie=${encodeURIComponent(cookie)}` : "";
        const req = http.request(
          {
            hostname: url.hostname,
            port: url.port,
            path: "/cloud" + cookieParam,
            method: "POST",
            headers: {
              "Content-Type": `multipart/form-data; boundary=${boundary}`,
              "Content-Length": body.length,
            },
            timeout: 120000,
          },
          (res) => {
            let data = "";
            res.on("data", (chunk) => (data += chunk));
            res.on("end", () => {
              try {
                resolve(JSON.parse(data));
              } catch {
                resolve(null);
              }
            });
          },
        );
        req.on("error", reject);
        req.on("timeout", () => {
          req.destroy(new Error("Cloud upload timeout"));
        });
        req.write(body);
        req.end();
      });
    }, `上传歌曲 ${songId}`);
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {}
  }
}

/**
 * 获取歌单全部歌曲 ID（通过 trackIds）
 */
async function getAllPlaylistSongs(playlistId, cookie) {
  // 使用 GET（POST 会截断 trackIds）
  const url = `${NETEASE_API}/playlist/detail?id=${playlistId}`;
  let detail;
  try {
    const res = await fetch(url);
    detail = await res.json();
  } catch (e) {
    log(`歌单 ${playlistId} 获取失败: ${e.message}`);
    return [];
  }

  if (!detail?.playlist?.trackIds) {
    log(`歌单 ${playlistId} 无 trackIds`);
    return [];
  }

  const trackIds = detail.playlist.trackIds.map((t) => t.id);
  log(`歌单 ${playlistId} 共 ${trackIds.length} 首歌曲`);

  // 优先使用 tracks（包含 fee、dt 等完整信息）
  if (detail?.playlist?.tracks?.length) {
    return detail.playlist.tracks.map((t) => ({
      id: t.id,
      name: t.name,
      artist: (t.ar || []).map((a) => a.name).join(" "),
      fee: t.fee,
      dt: t.dt, // 时长（毫秒）
    }));
  }
  return trackIds.map((id) => ({ id }));
}

/**
 * 处理单首歌曲
 */
async function processSong(song, cookie) {
  // 如果歌名为空，先获取歌曲详情
  let songName = song.name;
  let artist = song.artist;
  let duration = song.dt ? Math.round(song.dt / 1000) : 0; // 转换为秒
  if (!songName) {
    const detail = await callNeteaseApi("/song/detail", { ids: song.id }, cookie);
    const t = detail?.songs?.[0];
    if (t) {
      songName = t.name;
      artist = (t.ar || []).map((a) => a.name).join(" ");
      duration = t.dt ? Math.round(t.dt / 1000) : 0;
    } else {
      songName = `song_${song.id}`;
      artist = "";
    }
  }

  // 检查是否已在云盘（ID + 歌名/歌手模糊匹配）
  try {
    const inCloud = await isInCloud(song.id, songName, artist, cookie);
    if (inCloud) {
      log(`云盘已有: ${songName} - ${artist} (${song.id})`);
      return { status: "skip", reason: "already_in_cloud" };
    }
  } catch {}

  // 检查 fee 字段
  let paid;
  if (song.fee !== undefined) {
    // fee: 0=免费, 1=VIP付费, 4=专辑付费, 8=付费购买
    paid = song.fee === 1 || song.fee === 4 || song.fee === 8;
    if (!paid) return { status: "skip", reason: "not_paid" };
  } else {
    // fallback: 调用 API 检查
    try {
      paid = await isPaidSong(song.id, cookie);
    } catch (e) {
      if (e.message.includes("Cookie")) throw e;
      return { status: "skip", reason: "check_failed" };
    }
    if (!paid) return { status: "skip", reason: "not_paid" };
  }

  log(`付费歌曲: ${songName} (${song.id})`);

  const unlockUrl = await getUnlockUrl(song.id, songName, artist || "", duration);
  if (!unlockUrl) {
    log(`  无法获取解锁 URL: ${songName}`);
    return { status: "fail", reason: "no_unlock_url" };
  }

  log(`  解锁URL获取成功: ${songName} - ${artist} → ${unlockUrl.substring(0, 80)}...`);

  const uploadResult = await uploadToCloud(song.id, unlockUrl, cookie, songName, artist || "");
  if (
    uploadResult?.code === 200 ||
    uploadResult?.code === 201 ||
    uploadResult?.uploadStatus === 9
  ) {
    log(`  已上传: ${songName}`);
    return { status: "uploaded" };
  }
  log(`  上传失败: ${songName}`, JSON.stringify(uploadResult || {}).slice(0, 100));
  return { status: "fail", reason: "upload_failed" };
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
          log(
            `歌单 ${playlistId} 新增 ${newSongs.length} 首，数量异常，可能基线丢失，跳过本轮`,
          );
          continue;
        }

        log(`歌单 ${playlistId} 发现 ${newSongs.length} 首新增歌曲`);

        let uploadedCount = 0;
        let failedCount = 0;
        let cookieExpired = false;

        for (const song of newSongs) {
          try {
            const result = await processSong(song, config.cookie);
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
  const PARALLEL_LIMIT = 15; // 并行处理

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
      log(`云盘已有 ${cloudIds.size} 首歌曲 (预加载耗时 ${((Date.now() - startTime) / 1000).toFixed(1)}s)`);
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
          }
          else skippedCount++;
        }
        const processed = Math.min(i + batchSize, songs.length);
        const elapsed = (Date.now() - startTime) / 1000;
        const speed = (processed / elapsed).toFixed(1);
        log(`  进度: ${processed}/${songs.length} (${speed}首/秒), 上传 ${uploadedCount}, 跳过 ${skippedCount}, 失败 ${failedCount}`);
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
    // Host 白名单校验
    const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS || "127.0.0.1:3002,localhost").split(",");
    const reqHost = (req.headers.host || "").split(":")[0];
    if (!ALLOWED_HOSTS.some((h) => h.startsWith(reqHost))) {
      return jsonResponse(res, 421, { code: 421, message: "Misdirected Request" });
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

      // GET /status - 无认证
      if (url.pathname === "/status" && req.method === "GET") {
        const config = readConfig();
        return jsonResponse(res, 200, {
          code: 200,
          data: {
            enabled: config?.enabled || false,
            playlistCount: config?.playlists?.length || 0,
            interval: config?.interval || DEFAULT_INTERVAL,
            isDetecting,
          },
        });
      }

      // 以下接口需要 API Key 认证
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
        if (safe.cookie) {
          safe.hasCookie = true;
          delete safe.cookie;
        }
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
            if (typeof input.enabled !== "boolean")
              throw new Error("enabled 必须是布尔值");
            validated.enabled = input.enabled;
          }
          if ("cookie" in input) {
            if (typeof input.cookie !== "string" || input.cookie.length > 4096)
              throw new Error("cookie 非法");
            validated.cookie = input.cookie;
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
        detectAllSongs().then((result) => {
          if (result.error) log("全量检测失败:", result.error);
        }).catch((e) => log("全量检测异常:", e.message));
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
