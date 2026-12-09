const http = require("http");
const https = require("https");
const { createHash } = require("crypto");
const { URL } = require("url");
const { encryptQuery } = require("./electron/server/unblock/kwDES.js");

const PORT = Number(process.env.UNBLOCK_API_PORT || 3001);

const json = (res, status, body) => {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(data),
    "access-control-allow-origin": "*",
  });
  res.end(data);
};

const normalizeName = (name = "") =>
  String(name)
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, "")
    .trim();

const normalizeArtist = (artist = "") =>
  String(artist)
    .toLowerCase()
    .replace(/[&/、，,;；]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * 检测版本后缀：DJ版、Remix、Cover、Live、弹唱、伴奏等
 * 返回 true 表示该名称是一个"特殊版本"（非原版）
 * 不用 \b 因为中文没有 word boundary
 */
const VERSION_SUFFIX_RE =
  /(dj[\s版]*|remix|cover|live|弹唱|伴奏|串烧|广场舞|车载版?|重混|翻唱|原唱|纯音乐|伴奏版|加长版|现场版|钢琴版|吉他版|铃声|lofi|acoustic|instrumental|karaoke|重制版?|翻录|demo|a\s*cappella|unplugged|交响|交响乐|管弦|钢琴曲|吉他曲|纯伴奏|伴奏带|铃声版|铃声剪|剪辑版|片段|高潮版|30秒|60秒)/i;
const hasVersionSuffix = (name = "") => VERSION_SUFFIX_RE.test(String(name));

/**
 * 版本兼容检查：如果原版没有版本后缀但结果有，拒绝匹配
 * 避免搜"江南"匹配到"江南(DJ版)"
 */
const isVersionCompatible = (resultName, originalName) => {
  if (!originalName || !resultName) return true;
  const originalHas = hasVersionSuffix(originalName);
  const resultHas = hasVersionSuffix(resultName);
  // 原版没有后缀，结果有后缀 → 不兼容
  if (!originalHas && resultHas) return false;
  return true;
};

/**
 * 时长匹配检查：比较原曲和搜索结果的时长
 * @param {number} resultDuration - 搜索结果时长（秒）
 * @param {number} originalDuration - 原曲时长（秒）
 * @param {number} tolerance - 容差（秒），默认 ±3 秒（同版本不同编码的微小差异）
 * @returns {boolean} 时长是否匹配
 */
const isDurationMatch = (resultDuration, originalDuration, tolerance = 3) => {
  if (!resultDuration || !originalDuration) return true; // 无数据时放行
  return Math.abs(resultDuration - originalDuration) <= tolerance;
};

/**
 * 计算时长匹配分数（用于排序）
 * @returns {number} 0-1，1 表示完全匹配，越小差异越大
 */
const _durationScore = (resultDuration, originalDuration) => {
  if (!resultDuration || !originalDuration) return 0.5; // 无数据返回中等分数
  const diff = Math.abs(resultDuration - originalDuration);
  if (diff === 0) return 1;
  if (diff <= 1) return 0.95;
  if (diff <= 3) return 0.8;
  if (diff <= 10) return 0.4;
  return 0.1; // 差距太大，低分
};

const isSongMatch = (resultName, resultArtist, match, resultDuration = 0) => {
  const normalizedResult = normalizeName(resultName);
  const normalizedOriginal = normalizeName(match.songName);
  if (!normalizedResult) return false;
  // 版本兼容检查：拒绝 DJ/Remix/Cover 等
  if (!isVersionCompatible(resultName, match.songName)) return false;
  // 歌名必须匹配（子串关系）
  if (
    normalizedOriginal &&
    !normalizedResult.includes(normalizedOriginal) &&
    !normalizedOriginal.includes(normalizedResult)
  ) {
    return false;
  }
  // 歌手匹配：必须有一个包含关系
  if (resultArtist && match.artist) {
    const normalizedResultArtist = normalizeArtist(resultArtist);
    const normalizedOriginalArtist = normalizeArtist(match.artist);
    if (
      normalizedResultArtist &&
      normalizedOriginalArtist &&
      !normalizedResultArtist.includes(normalizedOriginalArtist) &&
      !normalizedOriginalArtist.includes(normalizedResultArtist)
    ) {
      return false;
    }
  }
  // 时长匹配：如果有原曲时长，检查搜索结果时长是否在容差范围内
  if (match.duration && resultDuration) {
    if (!isDurationMatch(resultDuration, match.duration)) {
      console.log(
        `[match] 时长不匹配: ${resultName} (${resultDuration}s) vs 原曲 (${match.duration}s)`,
      );
      return false;
    }
  }
  return true;
};

/**
 * 检查搜索结果是否与关键词大致匹配（宽松匹配，用于无精确匹配时的降级）
 * 歌名关键词必须≥2字符才认为可能匹配，避免短歌名误匹配
 */
const isLooseMatch = (resultName, keyword) => {
  if (!resultName || !keyword) return false;
  const name = normalizeName(resultName);
  // 从关键词中提取歌名部分（"歌名 - 歌手" 格式）
  const parts = keyword.split(/\s*-\s*/);
  const songPart = normalizeName(parts[0] || keyword);
  if (!songPart || songPart.length < 2) return false;
  // 版本兼容检查：原版歌名 vs 结果名
  if (!isVersionCompatible(resultName, parts[0] || keyword)) return false;
  return name.includes(songPart) || songPart.includes(name);
};

const buildMatchInfo = (params) => {
  let songName = params.get("songName") || "";
  let artist = params.get("artist") || "";
  const duration = parseInt(params.get("duration") || "0", 10) || 0; // 兼容原有秒单位
  const keyword = params.get("keyword") || "";
  // 优先使用显式传入的 songName/artist
  if (!songName && keyword) {
    const lastIdx = keyword.lastIndexOf("-");
    if (lastIdx > 0) {
      songName = keyword.slice(0, lastIdx).trim();
      artist = artist || keyword.slice(lastIdx + 1).trim();
    } else {
      songName = keyword.trim();
    }
  }
  // 确保中文正确解码
  try {
    songName = decodeURIComponent(songName);
    artist = decodeURIComponent(artist);
  } catch {}
  const rawQuality = params.get("preferredQuality") || "";
  const preferredQuality = ["standard", "exhigh", "lossless"].includes(rawQuality)
    ? rawQuality
    : undefined;
  return {
    id: Number(params.get("id") || 0),
    durationMs: Number(params.get("durationMs") || duration * 1000),
    keyword,
    songName,
    artist,
    duration,
    preferredQuality,
  };
};

const fetchText = async (url, options = {}) => {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(Number(process.env.UNBLOCK_FETCH_TIMEOUT || 12000)),
  });
  return response.text();
};

const fetchJson = async (url, options = {}) => {
  const text = await fetchText(url, options);
  return JSON.parse(text);
};

// ================================================================
// 第三方音源适配器（兼容洛雪/LX Music 自定义音源协议）
//
// 配置方式（任选其一）:
//   1. 环境变量 LX_SOURCES='[{"name":"xx","api":"https://xxx","sources":["kw","kg"]}]'
//   2. 配置文件 /data/lx-sources.json
//   3. Docker Compose 挂载
//
// 每个 source 对象:
//   name   - 显示名（必填）
//   api    - API 基础地址，如 https://example.com/api（必填）
//   token  - 认证 token，有些源需要（可选）
//   sources - 支持的音源 ID 列表（可选，默认全部）
// ================================================================

/** 加载第三方音源配置 */
const loadLxSources = () => {
  const sources = [];
  // 1. 环境变量
  try {
    const env = process.env.LX_SOURCES;
    if (env) {
      const parsed = JSON.parse(env);
      if (Array.isArray(parsed)) sources.push(...parsed);
    }
  } catch {}
  // 2. 配置文件
  try {
    const fs = require("fs");
    const configPath = process.env.LX_SOURCES_PATH || "/data/lx-sources.json";
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, "utf-8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) sources.push(...parsed);
    }
  } catch {}
  return sources;
};

const lxSources = loadLxSources();
if (lxSources.length > 0) {
  console.log(
    `📡 已加载 ${lxSources.length} 个第三方音源: ${lxSources.map((s) => s.name).join(", ")}`,
  );
}

/**
 * 调用第三方 LX 源搜索接口
 * 支持两种常见格式:
 *   格式 A (LX 标准): /search?keyword=xxx&sources=kw,kg
 *   格式 B (goapi):   /search?keyword=xxx&source=kw
 *   格式 C (musicfree): /api/search?keyword=xxx
 */
const searchLxSource = async (source, keyword, searchSource) => {
  const sources = searchSource || "kw";
  const searchApis = [
    `${source.api}/search?keyword=${encodeURIComponent(keyword)}&sources=${sources}&limit=10`,
    `${source.api}/search?keyword=${encodeURIComponent(keyword)}&source=${sources}&page=1&limit=10`,
    `${source.api}/api/search?keyword=${encodeURIComponent(keyword)}&page=1&limit=10`,
  ];
  for (const apiUrl of searchApis) {
    try {
      const headers = { "User-Agent": "SPlayer/1.0" };
      if (source.token) headers["Authorization"] = `Bearer ${source.token}`;
      const result = await fetchJson(apiUrl, { headers });
      // 兼容多种响应格式
      const list = result?.data || result?.songs || result?.list || result?.results || [];
      if (Array.isArray(list) && list.length > 0) return list;
    } catch {
      continue;
    }
  }
  return null;
};

/**
 * 调用第三方 LX 源获取播放 URL
 * 支持两种常见格式:
 *   格式 A: /url?id=xxx&source=kw&quality=320k
 *   格式 B: /url?id=xxx&Quality=320k
 *   格式 C: /api/url?id=xxx
 */
const getLxSourceUrl = async (source, songId, searchSource, quality = "320k") => {
  const sources = searchSource || "kw";
  const urlApis = [
    `${source.url || source.api}/url?id=${songId}&source=${sources}&quality=${quality}`,
    `${source.url || source.api}/url?id=${songId}&Quality=${quality}`,
    `${source.url || source.api}/api/url?id=${songId}&quality=${quality}`,
    `${source.url || source.api}/url?id=${songId}`,
  ];
  for (const apiUrl of urlApis) {
    try {
      const headers = { "User-Agent": "SPlayer/1.0" };
      if (source.token) headers["Authorization"] = `Bearer ${source.token}`;
      const result = await fetchJson(apiUrl, { headers });
      const url = result?.url || result?.data?.url || result?.data;
      if (url && typeof url === "string" && url.startsWith("http") && !url.includes("null")) {
        return url;
      }
    } catch {
      continue;
    }
  }
  return null;
};

/**
 * 通用第三方音源处理器
 * @param {Object} match - { keyword, songName, artist }
 * @param {Object} sourceConfig - 第三方源配置
 * @param {string} searchSource - 音源 ID（kw/kg/mg/...）
 * @returns {{ code: number, url: string|null }}
 */
const getThirdPartySongUrl = async (match, sourceConfig, searchSource) => {
  try {
    if (!match.keyword) return { code: 404, url: null };
    // 1. 搜索
    const results = await searchLxSource(sourceConfig, match.keyword, searchSource);
    if (!results || results.length === 0) return { code: 404, url: null };
    // 2. 匹配
    let matched = null;
    for (const item of results) {
      const name = item.name || item.songName || item.title || "";
      const artist = item.artist || item.singer || "";
      const duration = item.duration || item.dt || 0;
      if (isSongMatch(name, artist, match, duration)) {
        matched = item;
        break;
      }
    }
    if (!matched) matched = results[0]; // 降级用第一个结果
    // 3. 获取播放 URL
    const songId = matched.id || matched.songId || matched.mid || matched.songmid;
    if (!songId) return { code: 404, url: null };
    const url = await getLxSourceUrl(sourceConfig, songId, searchSource);
    if (url) {
      console.log(`🔗 [${sourceConfig.name}] URL: ${url.substring(0, 80)}...`);
      return { code: 200, url };
    }
    return { code: 404, url: null };
  } catch (error) {
    console.error(`[${sourceConfig.name}] Error:`, error && error.message ? error.message : error);
    return { code: 404, url: null };
  }
};

const getNeteaseSongUrl = async (id) => {
  try {
    if (!id) return { code: 404, url: null };
    // 尝试多个备用 API
    const apis = [
      "https://music-api.gdstudio.xyz/api.php",
      "https://api.lolimi.cn/API/wydg/?msg=" + id,
    ];
    for (const apiUrl of apis) {
      try {
        const url = new URL(apiUrl);
        if (apiUrl.includes("gdstudio")) {
          url.searchParams.set("types", "url");
          url.searchParams.set("id", id);
        }
        const result = await fetchJson(url);
        if (result && result.url) {
          return { code: 200, url: result.url };
        }
      } catch {
        continue;
      }
    }
    return { code: 404, url: null };
  } catch (error) {
    console.error("Get NeteaseSongUrl Error:", error && error.message ? error.message : error);
    return { code: 404, url: null };
  }
};

// ================================================================
// ikun 音源适配器（号称最全，支持数字专辑）
// API: https://api.ikunshare.top:8000
// 来源: github.com/jeffernn/music-source
// ================================================================

const IKUN_API = "https://api.ikunshare.top:8000";
const IKUN_KEY = "public_source";

/** ikun 支持的音质（按优先级从高到低） */
const ikunQualities = ["flac24bit", "flac", "320k", "128k"];

/**
 * 通过 ikun API 获取歌曲播放 URL
 * 搜索用已有音源（kuwo/kg），URL 解析用 ikun
 * @param {Object} match - { keyword, songName, artist }
 * @param {string} source - 音源 ID（kw/kg/wy/tx）
 * @returns {{ code: number, url: string|null }}
 */
const getIkwUrl = async (match, source = "kw") => {
  try {
    if (!match.keyword) return { code: 404, url: null };
    // 1. 用已有搜索 API 获取 songId
    let songId = null;
    if (source === "kw") {
      songId = await getKuwoSongId(match);
    } else if (source === "kg") {
      const kgResult = await getKugouSongId(match);
      songId = kgResult?.hash || null;
    } else if (source === "tx") {
      const qqResult = await getQQSongId(match);
      songId = qqResult?.mid || null;
    }
    if (!songId) return { code: 404, url: null };
    // 2. 通过 ikun API 逐音质尝试获取播放 URL
    for (const quality of ikunQualities) {
      try {
        const url = `${IKUN_API}/url?source=${source}&songId=${songId}&quality=${quality}`;
        const result = await fetchJson(url, {
          headers: {
            "Content-Type": "application/json",
            "User-Agent": "SPlayer/1.0",
            "X-Request-Key": IKUN_KEY,
          },
        });
        if (result?.code === 200 && result?.data) {
          console.log(
            `🔗 [ikun] ${source}/${quality} URL: ${String(result.data).substring(0, 80)}...`,
          );
          return { code: 200, url: result.data };
        }
      } catch {
        continue;
      }
    }
    return { code: 404, url: null };
  } catch (error) {
    console.error("[ikun] Error:", error && error.message ? error.message : error);
    return { code: 404, url: null };
  }
};

// ================================================================
// Huibq/keep-alive 音源适配器（7.3k star，最活跃）
// API: https://lxmusicapi.onrender.com
// 来源: github.com/Huibq/keep-alive
// ================================================================

const HUIBQ_API = "https://lxmusicapi.onrender.com";
const HUIBQ_KEY = "share-v3";

/** Huibq 支持的音质 */
const huibqQualities = ["320k", "128k"];

/**
 * 通过 Huibq API 获取歌曲播放 URL
 * @param {Object} match - { keyword, songName, artist }
 * @param {string} source - 音源 ID（kw/kg/wy/tx/mg）
 * @returns {{ code: number, url: string|null }}
 */
const getHuibqUrl = async (match, source = "kw") => {
  try {
    if (!match.keyword) return { code: 404, url: null };
    // 1. 用已有搜索 API 获取 songId
    let songId = null;
    if (source === "kw") {
      songId = await getKuwoSongId(match);
    } else if (source === "kg") {
      const kgResult = await getKugouSongId(match);
      songId = kgResult?.hash || null;
    } else if (source === "tx") {
      const qqResult = await getQQSongId(match);
      songId = qqResult?.mid || null;
    }
    if (!songId) return { code: 404, url: null };
    // 2. 通过 Huibq API 逐音质尝试
    for (const quality of huibqQualities) {
      try {
        const url = `${HUIBQ_API}/url/${source}/${songId}/${quality}`;
        const result = await fetchJson(url, {
          headers: {
            "Content-Type": "application/json",
            "User-Agent": "SPlayer/1.0",
            "X-Request-Key": HUIBQ_KEY,
          },
        });
        // Huibq 返回 code=0 表示成功
        if (result?.code === 0 && result?.url) {
          console.log(`🔗 [Huibq] ${source}/${quality} URL: ${result.url.substring(0, 80)}...`);
          return { code: 200, url: result.url };
        }
      } catch {
        continue;
      }
    }
    return { code: 404, url: null };
  } catch (error) {
    console.error("[Huibq] Error:", error && error.message ? error.message : error);
    return { code: 404, url: null };
  }
};

// ========= Netease GD 音源（搜索 + 直链，基于 GD音乐台） =========
const getNeteaseGdSongId = async (match) => {
  try {
    const keyword = encodeURIComponent(match.keyword);
    // GD 音乐台搜索 API
    const apis = [
      `https://music-api.gdstudio.xyz/api.php?types=search&source=netease&keyword=${keyword}&count=10`,
      `https://music-api.gdstudio.xyz/api.php?types=search&source=tencent&keyword=${keyword}&count=10`,
    ];
    for (const apiUrl of apis) {
      try {
        const result = await fetchJson(apiUrl);
        const list = Array.isArray(result) ? result : result?.data || [];
        if (!list.length) continue;
        for (const item of list) {
          const id = item.id || item.songid;
          if (!id) continue;
          const name = item.name || item.songname || "";
          const artist = item.artist || item.singer || "";
          const duration = item.duration || item.dt || 0;
          if (isSongMatch(name, artist, match, duration)) return String(id);
        }
      } catch {
        continue;
      }
    }
    return null;
  } catch (error) {
    console.error("Get NeteaseGdSongId Error:", error && error.message ? error.message : error);
    return null;
  }
};

const getNeteaseGdSongUrl = async (match) => {
  try {
    if (!match.keyword) return { code: 404, url: null };
    const songId = await getNeteaseGdSongId(match);
    if (!songId) return { code: 404, url: null };
    // 通过 GD 音乐台获取播放链接
    const apis = [
      `https://music-api.gdstudio.xyz/api.php?types=url&id=${songId}&source=netease`,
      `https://music-api.gdstudio.xyz/api.php?types=url&id=${songId}&source=tencent`,
    ];
    for (const apiUrl of apis) {
      try {
        const result = await fetchJson(apiUrl);
        if (result && result.url) {
          console.log(`🔗 NeteaseGdSong URL: ${result.url.substring(0, 80)}...`);
          return { code: 200, url: result.url };
        }
      } catch {
        continue;
      }
    }
    return { code: 404, url: null };
  } catch (error) {
    console.error("Get NeteaseGdSongUrl Error:", error && error.message ? error.message : error);
    return { code: 404, url: null };
  }
};

// 酷我候选仅按标题、时长排序，最终由声音指纹证明是同一录音
const getKuwoSongIds = async (match) => {
  const variants = [
    match.keyword.replace(/[‘’′]/g, "'"),
    `${match.songName.replace(/[‘’′]/g, "'")} ${match.artist}`,
  ];
  const results = await Promise.allSettled(
    [...new Set(variants)].map((keyword) =>
      fetchJson(
        "http://search.kuwo.cn/r.s?&correct=1&vipver=1&stype=comprehensive&encoding=utf8&rformat=json&mobi=1&show_copyright_off=1&searchapi=6&all=" +
          encodeURIComponent(keyword),
      ),
    ),
  );
  const found = new Map();
  for (const result of results) {
    if (result.status !== "fulfilled") continue;
    const list = result.value?.content?.[1]?.musicpage?.abslist;
    if (!Array.isArray(list)) continue;
    for (const song of list) {
      if (!String(song.MUSICRID || "").startsWith("MUSIC_")) continue;
      const id = song.MUSICRID.slice(6);
      if (!found.has(id)) {
        found.set(id, {
          id,
          name: String(song.SONGNAME || ""),
          duration: Number(song.DURATION || 0) * 1000,
        });
      }
    }
  }
  const target = normalizeName(match.songName).replace(/[‘’′']/g, "");
  const rank = (name) => {
    const value = normalizeName(name).replace(/[‘’′']/g, "");
    return value === target ? 0 : value.includes(target) ? 1 : 2;
  };
  return [...found.values()]
    .sort(
      (a, b) =>
        rank(a.name) - rank(b.name) ||
        Math.abs(a.duration - match.durationMs) - Math.abs(b.duration - match.durationMs),
    )
    .slice(0, 8)
    .map((song) => song.id);
};

// ikun/huibq 的搜索ID入口保持兼容
const getKuwoSongId = async (match) => (await getKuwoSongIds(match))[0] || null;

const getKuwoSongUrl = async (match) => {
  try {
    if (!match.keyword) return { code: 404, url: null };
    const ids = await getKuwoSongIds(match);
    for (const songId of ids) {
      try {
        const query =
          "corp=kuwo&source=kwplayer_ar_5.1.0.0_B_jiakong_vh.apk&p2p=1&type=convert_url2&sig=0&format=mp3&rid=" +
          songId;
        const url = "http://mobi.kuwo.cn/mobi.s?f=kuwo&q=" + encryptQuery(query);
        const result = await fetchText(url, { headers: { "user-agent": "okhttp/3.10.0" } });
        const matchUrl =
          result.match(/^url=(https?:\/\/[^\s$"<>]+)/m) || result.match(/https?:\/\/[^\s$"<>]+/);
        if (!matchUrl) continue;
        const checked = await checkedResult({ code: 200, url: matchUrl[1] || matchUrl[0] }, match);
        if (checked.code === 200) return checked;
      } catch (error) {
        console.warn(`[Kuwo] 候选 ${songId} 获取失败：${error?.message || error}`);
      }
    }
    return { code: 404, url: null };
  } catch (error) {
    console.error("Get KuwoSongUrl Error:", error?.message || error);
    return { code: 404, url: null };
  }
};
/** 根据酷我候选 types 动态选择 1-based br 编号（支持无损 FLAC 与 MP3） */
const resolveSuyinBitrates = (types, preferredQuality) => {
  if (!Array.isArray(types) || !types.length) {
    if (preferredQuality === "lossless") return [1];
    if (preferredQuality === "exhigh") return [5, 1];
    if (preferredQuality === "standard") return [7, 5, 1];
    return [5, 7, 1];
  }
  const indexed = types.map((entry, idx) => ({
    br: idx + 1,
    format: String(entry?.format || "").toLowerCase(),
    bitrate: Number(entry?.bitrate || 0),
  }));
  const flacList = indexed.filter((item) => item.format === "flac").map((item) => item.br);
  const mp3High = indexed
    .filter((item) => item.format === "mp3" && item.bitrate >= 256)
    .map((item) => item.br);
  const mp3Std = indexed
    .filter((item) => item.format === "mp3" && item.bitrate >= 112 && item.bitrate < 256)
    .map((item) => item.br);
  const ordered =
    preferredQuality === "lossless"
      ? flacList
      : preferredQuality === "exhigh"
        ? [...mp3High, ...flacList]
        : preferredQuality === "standard"
          ? [...mp3Std, ...mp3High, ...flacList]
          : [...mp3High, ...mp3Std, ...flacList];
  return [...new Set(ordered)];
};

// 溯音酷我：兼容 data.items 新结构，支持无损 FLAC 与 MP3，并透传候选元信息
const getSuyinSongUrl = async (match) => {
  if (!match.id || !match.durationMs || !match.songName) return { code: 404, url: null };
  const keyword = `${match.songName.replace(/[‘’′]/g, "'")} ${match.artist || ""}`.trim();
  const deadline = Date.now() + 55_000;
  const base = "https://oiapi.net/api/Kuwo";
  try {
    const search = new URL(base);
    search.search = new URLSearchParams({
      msg: keyword,
      page: "1",
      limit: "12",
    }).toString();
    const result = await fetchJson(search.toString());
    const rawList = Array.isArray(result?.data)
      ? result.data
      : Array.isArray(result?.data?.items)
        ? result.data.items
        : null;
    if (!rawList) return { code: 404, url: null };
    const original = normalizeName(match.songName);
    const rank = (title) => {
      const versionPenalty = isVersionCompatible(title, match.songName) ? 0 : 10;
      const normalized = normalizeName(title);
      const titleRank = normalized === original ? 0 : normalized.includes(original) ? 1 : 2;
      return versionPenalty + titleRank;
    };
    const candidates = rawList
      .map((item, i) => ({
        index: i + 1,
        rid: String(item?.rid || "").replace(/^MUSIC_/i, ""),
        title: String(item?.song || ""),
        singer: String(item?.singer || ""),
        durationMs: Number(item?.time || 0) * 1000,
        types: Array.isArray(item?.types) ? item.types : [],
      }))
      .filter((item) => item.rid && item.title)
      .sort(
        (a, b) =>
          rank(a.title) - rank(b.title) ||
          Math.abs(a.durationMs - match.durationMs) - Math.abs(b.durationMs - match.durationMs),
      )
      .slice(0, 8);

    for (const item of candidates) {
      if (Date.now() >= deadline) return { code: 404, url: null };
      const levels = resolveSuyinBitrates(item.types, match.preferredQuality);
      for (const br of levels) {
        if (Date.now() >= deadline) return { code: 404, url: null };
        try {
          const detailUrl = new URL(base);
          detailUrl.search = new URLSearchParams({
            msg: keyword,
            page: "1",
            limit: "12",
            n: String(item.index),
            br: String(br),
          }).toString();
          const detail = await fetchJson(detailUrl.toString());
          const data = detail?.data;
          if (String(data?.id || data?.rid || "").replace(/^MUSIC_/i, "") !== item.rid) break;
          const fmt = String(data?.format || "").toLowerCase();
          if (!["mp3", "flac"].includes(fmt)) continue;
          const parsed = new URL(data?.url || "");
          if (
            !["http:", "https:"].includes(parsed.protocol) ||
            !parsed.hostname.endsWith(".kuwo.cn")
          )
            continue;
          const checked = await checkedResult(
            { code: 200, url: parsed.toString() },
            {
              ...match,
              candidateMeta: {
                title: String(data?.song || item.title),
                artist: String(data?.singer || item.singer),
              },
            },
          );
          if (checked.code === 200 && checked.verifiedSha256) {
            console.log(
              `[Suyin] 验证通过 ${match.id} / ${item.rid} / ${fmt}/${data?.bitrate || br}`,
            );
            return checked;
          }
        } catch (error) {
          console.warn(`[Suyin] 候选 ${item.rid} 失败：${error?.message || error}`);
        }
      }
    }
  } catch (error) {
    console.warn(`[Suyin] 搜索失败：${error?.message || error}`);
  }
  return { code: 404, url: null };
};

/** 通用目标音质档位列表 */
const getTargetLevels = (preferredQuality) =>
  preferredQuality === "lossless"
    ? ["lossless"]
    : preferredQuality === "exhigh"
      ? ["exhigh", "lossless"]
      : preferredQuality === "standard"
        ? ["standard", "exhigh", "lossless"]
        : ["exhigh", "standard", "lossless"];

/** 按网易云ID获取另一第三方解析录音，支持多档回退并经完整校验 */
const getJerrySongUrl = async (match) => {
  if (!Number.isSafeInteger(match.id) || match.id <= 0 || match.durationMs <= 0) {
    return { code: 404, url: null };
  }
  for (const level of getTargetLevels(match.preferredQuality)) {
    try {
      const endpoint = new URL("https://music-api.jerrynis.com/api/song/url/v1");
      endpoint.searchParams.set("id", String(match.id));
      endpoint.searchParams.set("level", level);
      const response = await fetchJson(endpoint.toString());
      const audio = response?.data?.[0]?.url;
      if (typeof audio !== "string") continue;
      const parsed = new URL(audio);
      const hostname = parsed.hostname.toLowerCase();
      if (
        !["http:", "https:"].includes(parsed.protocol) ||
        !(hostname.endsWith(".music.126.net") || hostname.endsWith(".music.163.com"))
      )
        continue;
      const checked = await checkedResult({ code: 200, url: parsed.toString() }, match);
      if (checked.code === 200 && checked.verifiedSha256) return checked;
    } catch (error) {
      console.warn("[Jerry] Failed:", level, error?.message || error);
    }
  }
  return { code: 404, url: null };
};

/** WZAPI 网页解析器：按 preferredQuality 选择档位，只接受通过完整校验的音频 */
const getWzapiSongUrl = async (match) => {
  const empty = { code: 404, url: null };
  if (!Number.isSafeInteger(match.id) || match.id <= 0 || match.durationMs <= 0) return empty;
  try {
    const endpoint = new URL("https://wzapi.com/api/wyy");
    endpoint.searchParams.set("id", String(match.id));
    const data = await fetchJson(endpoint.toString());
    if (
      data?.success !== true ||
      Number(data?.id) !== match.id ||
      Number(data?.song?.id) !== match.id ||
      !Array.isArray(data?.levels)
    )
      return empty;
    if (
      !Number.isFinite(Number(data.song.duration_ms)) ||
      Math.abs(Number(data.song.duration_ms) - match.durationMs) > 3500
    )
      return empty;
    const deadline = Date.now() + 55000;
    for (const level of getTargetLevels(match.preferredQuality)) {
      if (Date.now() > deadline) break;
      const candidate = data.levels.find((item) => item.level === level);
      if (typeof candidate?.url !== "string") continue;
      let url;
      try {
        url = new URL(candidate.url);
      } catch {
        continue;
      }
      const host = url.hostname.toLowerCase();
      if (
        !["http:", "https:"].includes(url.protocol) ||
        !(host.endsWith(".music.126.net") || host.endsWith(".music.163.com"))
      )
        continue;
      try {
        const result = await checkedResult({ code: 200, url: url.toString() }, match);
        if (result.code === 200 && result.verifiedSha256) return result;
      } catch {
        // 该档位未通过时尝试下一档
      }
    }
  } catch (error) {
    console.warn("[WZAPI] Failed:", error?.message || error);
  }
  return empty;
};

/** Odysphere 解析器：与桌面端对齐，支持多档音质回退 */
const getOdysphereSongUrl = async (match) => {
  const empty = { code: 404, url: null };
  if (!Number.isSafeInteger(match.id) || match.id <= 0 || match.durationMs <= 0) return empty;
  for (const level of getTargetLevels(match.preferredQuality)) {
    try {
      const endpoint = new URL("https://api.odysphere.tech/jiexi/wyy");
      endpoint.searchParams.set("ids", String(match.id));
      endpoint.searchParams.set("level", level);
      endpoint.searchParams.set("type", "json");
      const data = await fetchJson(endpoint.toString());
      if (data?.status !== 200 || typeof data?.url !== "string") continue;
      const parsed = new URL(data.url);
      const host = parsed.hostname.toLowerCase();
      if (
        !["http:", "https:"].includes(parsed.protocol) ||
        !(host.endsWith(".music.126.net") || host.endsWith(".music.163.com"))
      )
        continue;
      const checked = await checkedResult({ code: 200, url: parsed.toString() }, match);
      if (checked.code === 200 && checked.verifiedSha256) return checked;
    } catch (error) {
      console.warn("[Odysphere] Failed:", level, error?.message || error);
    }
  }
  return empty;
};

/** Byfuns 解析器：与桌面端对齐，支持多档音质回退 */
const getByfunsSongUrl = async (match) => {
  const empty = { code: 404, url: null };
  if (!Number.isSafeInteger(match.id) || match.id <= 0 || match.durationMs <= 0) return empty;
  for (const level of getTargetLevels(match.preferredQuality)) {
    try {
      const endpoint = new URL("https://api.byfuns.top/1/");
      endpoint.searchParams.set("id", String(match.id));
      endpoint.searchParams.set("level", level);
      const raw = await fetchText(endpoint.toString());
      const parsed = new URL(String(raw || "").trim());
      const host = parsed.hostname.toLowerCase();
      if (
        !["http:", "https:"].includes(parsed.protocol) ||
        !(host.endsWith(".music.126.net") || host.endsWith(".music.163.com"))
      )
        continue;
      const checked = await checkedResult({ code: 200, url: parsed.toString() }, match);
      if (checked.code === 200 && checked.verifiedSha256) return checked;
    } catch (error) {
      console.warn("[Byfuns] Failed:", level, error?.message || error);
    }
  }
  return empty;
};

const deviceId = String(Math.floor(Math.random() * 100000000001));

const generateSign = (value) => {
  const url = new URL(value);
  const withTimestamp = `${value}&timestamp=${Date.now()}`;
  const filteredChars = withTimestamp
    .substring(withTimestamp.indexOf("?") + 1)
    .replace(/[^a-zA-Z0-9]/g, "")
    .split("")
    .sort();
  const dataToEncrypt = `kuwotest${filteredChars.join("")}${url.pathname}`;
  const md5 = createHash("md5").update(dataToEncrypt).digest("hex");
  return `${withTimestamp}&sign=${md5}`;
};

const getBodianSongIds = async (match, text = match.keyword) => {
  const keyword = encodeURIComponent(text.replace(/[‘’′]/g, "'").replace(" - ", " "));
  const url =
    "http://search.kuwo.cn/r.s?&correct=1&vipver=1&stype=comprehensive&encoding=utf8" +
    "&rformat=json&mobi=1&show_copyright_off=1&searchapi=6&all=" +
    keyword;
  const result = await fetchJson(url);
  const rawList = result?.content?.[1]?.musicpage?.abslist;
  if (!Array.isArray(rawList)) return [];
  const normalized = (value) =>
    normalizeName(value)
      .normalize("NFKC")
      .replace(/[‘’′'\s]/g, "");
  const expected = normalized(match.songName);
  const rank = (value) => {
    const name = normalized(value);
    return name === expected ? 0 : name.includes(expected) ? 1 : 2;
  };
  return rawList
    .filter((song) => String(song.MUSICRID || "").startsWith("MUSIC_"))
    .map((song) => ({
      id: String(song.MUSICRID).slice(6),
      name: String(song.SONGNAME || ""),
      artist: String(song.ARTIST || ""),
      seconds: Number(song.DURATION || 0),
    }))
    .sort(
      (a, b) =>
        rank(a.name) - rank(b.name) ||
        Math.abs(a.seconds * 1000 - match.durationMs) -
          Math.abs(b.seconds * 1000 - match.durationMs),
    )
    .slice(0, 8);
};
const _sendBodianAdFreeRequest = async () => {
  try {
    await fetchText(
      "http://bd-api.kuwo.cn/api/service/advert/watch?uid=-1&token=&timestamp=1724306124436&sign=15a676d66285117ad714e8c8371691da",
      {
        method: "POST",
        headers: {
          "user-agent": "Dart/2.19 (dart:io)",
          plat: "ar",
          channel: "aliopen",
          devid: deviceId,
          ver: "3.9.0",
          host: "bd-api.kuwo.cn",
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({ type: 5, subType: 5, musicId: 0, adToken: "" }),
      },
    );
  } catch {
    // Non-fatal.
  }
};

const getBodianSongUrl = async (match) => {
  try {
    if (!match.keyword || !match.id || !match.durationMs) return { code: 404, url: null };
    const candidates = await getBodianSongIds(match);
    if (!candidates.length) return { code: 404, url: null };
    const headers = {
      "user-agent": "Dart/2.19 (dart:io)",
      plat: "ar",
      channel: "aliopen",
      devid: deviceId,
      ver: "3.9.0",
      host: "bd-api.kuwo.cn",
      "x-forwarded-for": "1.0.1.114",
    };
    await _sendBodianAdFreeRequest();
    const tried = new Set();
    const checkCandidates = async (items) => {
      for (const item of items) {
        if (tried.has(item.id) || tried.size >= 14) continue;
        tried.add(item.id);
        try {
          const audioUrl = generateSign(
            `http://bd-api.kuwo.cn/api/play/music/v2/audioUrl?&br=320kmp3&musicId=${item.id}`,
          );
          const response = await fetchJson(audioUrl, { headers });
          const url = response?.data?.audioUrl;
          if (!url) continue;
          const result = await checkedResult({ code: 200, url }, match);
          if (result.code === 200) return result;
        } catch (error) {
          console.warn(`[Bodian] 候选 ${item.id} 失败：${error?.message || error}`);
        }
      }
      return null;
    };

    const first = await checkCandidates(candidates);
    if (first) return first;
    const normalized = (value) =>
      normalizeName(value)
        .normalize("NFKC")
        .replace(/[‘’′'\s]/g, "");
    const alternates = [
      ...new Set(
        candidates
          .filter((item) => normalized(item.name) === normalized(match.songName))
          .flatMap((item) => item.artist.split(/[&,/、，;；]+/).map((value) => value.trim())),
      ),
    ].filter((artist) => artist && normalized(artist) !== normalized(match.artist));
    for (const artist of alternates.slice(0, 2)) {
      const more = await getBodianSongIds(match, `${match.songName} ${artist}`);
      const checked = await checkCandidates(more);
      if (checked) return checked;
    }
    return { code: 404, url: null };
  } catch (error) {
    console.error("Get BodianSongUrl Error:", error?.message || error);
    return { code: 404, url: null };
  }
};
// Kugou (酷狗) 音源 - 使用可靠的公开 API
const getKugouSongId = async (match) => {
  try {
    const keyword = encodeURIComponent(match.keyword);
    // 使用酷狗的移动端搜索 API
    const searchUrl = `http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=${keyword}&page=1&pagesize=10&showtype=1&plat=0`;
    const result = await fetchJson(searchUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.210 Mobile Safari/537.36",
      },
    });

    const list = result && result.data && result.data.info;
    if (!Array.isArray(list) || list.length === 0) return null;

    // 优先匹配歌手和歌名都匹配的
    for (const item of list) {
      if (!item.hash) continue;
      if (
        isSongMatch(item.songname || "", item.singername || item.author || "", match, item.duration)
      ) {
        return { hash: item.hash, fileName: item.fileName };
      }
    }

    // 降级：用宽松匹配找最接近的结果
    for (const item of list) {
      if (!item.hash) continue;
      if (isLooseMatch(item.songname || "", match.keyword)) {
        return { hash: item.hash, fileName: item.fileName };
      }
    }

    // 不返回第一个结果（可能是错误的歌），返回 null 让下一个源尝试
    console.log(`[kugou] 未匹配到: ${match.songName || match.keyword}`);
    return null;
  } catch (error) {
    console.error("Get KugouSongId Error:", error && error.message ? error.message : error);
    return null;
  }
};

const getKugouSongUrl = async (match) => {
  try {
    if (!match.keyword) return { code: 404, url: null };
    const songInfo = await getKugouSongId(match);
    if (!songInfo || !songInfo.hash) return { code: 404, url: null };

    // 通过多个 API 获取播放链接，优先级从高到低
    const apis = [
      // 方案1: 酷狗 trackercdn 播放 API
      async () => {
        const url = `http://trackercdn.kugou.com/i/v2/?cmd=23&pid=1&behavior=play&hash=${songInfo.hash}`;
        const result = await fetchJson(url, {
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
        });
        const urls = result && result.url && result.url[0] && result.url[0].url;
        return urls && urls.length > 0 ? urls[0] : null;
      },
      // 方案2: 酷狗 newplay API（v2 接口）
      async () => {
        const url = `http://trackercdn.kugou.com/i/v2/?cmd=25&pid=1&behavior=play&hash=${songInfo.hash}`;
        const result = await fetchJson(url, {
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
        });
        const urls = result && result.url && result.url[0] && result.url[0].url;
        return urls && urls.length > 0 ? urls[0] : null;
      },
      // 方案3: 酷狗 mobile API
      async () => {
        const url = `http://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=${songInfo.hash}`;
        const result = await fetchJson(url, {
          headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 14_6 like Mac OS X)" },
        });
        return result && result.url ? result.url : null;
      },
      // 方案4: 酷狗 web 播放 API
      async () => {
        const url = `https://wwwapi.kugou.com/yy/index.php?r=play/getdata&hash=${songInfo.hash}`;
        const result = await fetchJson(url, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            Cookie: "kg_mid=" + Math.random().toString(36).slice(2),
          },
        });
        return result && result.data && result.data.play_url ? result.data.play_url : null;
      },
      // 方案5: 酷狗播放链接 API（通过 fileName）
      async () => {
        if (!songInfo.fileName) return null;
        const keyword = encodeURIComponent(match.keyword);
        const url = `http://mobilecdn.kugou.com/api/v3/song/get?hash=${songInfo.hash}&keyword=${keyword}`;
        const result = await fetchJson(url, {
          headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36" },
        });
        return result && result.data && result.data.play_url ? result.data.play_url : null;
      },
    ];

    for (const apiFn of apis) {
      try {
        const url = await apiFn();
        if (url) {
          console.log(`🔗 KugouSong URL: ${url.substring(0, 80)}...`);
          return { code: 200, url };
        }
      } catch {
        continue;
      }
    }

    // 所有 API 都失败了，回退到 kuwo
    console.log("⚠️ Kugou all APIs failed, falling back to kuwo");
    return getKuwoSongUrl(match);
  } catch (error) {
    console.error("Get KugouSongUrl Error:", error && error.message ? error.message : error);
    return getKuwoSongUrl(match);
  }
};

// QQ 音乐音源（受限 - 仅免费歌曲可用，VIP 歌曲需登录 token）
const getQQSongId = async (match) => {
  try {
    const keyword = encodeURIComponent(match.keyword);
    const url = `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=${keyword}&format=json&p=1&n=10&cr=1`;
    const result = await fetchJson(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        Referer: "https://y.qq.com/",
      },
    });
    const list = result && result.data && result.data.song && result.data.song.list;
    if (!Array.isArray(list) || list.length === 0) return null;
    for (const item of list) {
      if (!item.songmid) continue;
      const artist = (item.singer || []).map((s) => s.name).join(" ");
      if (isSongMatch(item.songname || "", artist, match, item.interval || 0)) {
        return { mid: item.songmid, filename: item.songname };
      }
    }
    // 降级：宽松匹配
    for (const item of list) {
      if (!item.songmid) continue;
      if (isLooseMatch(item.songname || "", match.keyword)) {
        return { mid: item.songmid, filename: item.songname };
      }
    }
    return null;
  } catch (error) {
    console.error("Get QQSongId Error:", error && error.message ? error.message : error);
    return null;
  }
};

const getQQSongUrl = async (match) => {
  try {
    if (!match.keyword) return { code: 404, url: null };
    const songInfo = await getQQSongId(match);
    if (!songInfo || !songInfo.mid) return { code: 404, url: null };
    // 尝试多种格式获取播放链接
    const formats = ["M500", "C400", "M800"];
    for (const prefix of formats) {
      try {
        const filename = `${prefix}${songInfo.mid}.mp3`;
        const url = `https://c.y.qq.com/base/fcgi-bin/fcg_music_express_mobile3.fcg?format=json&platform=yqq&vid=0&filename=${filename}&songmid=${songInfo.mid}&guid=0`;
        const result = await fetchJson(url, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            Referer: "https://y.qq.com/",
          },
        });
        const items = result && result.data && result.data.items;
        if (items && items.length > 0 && items[0].vkey && items[0].purl) {
          const playUrl = `http://dl.stream.qqmusic.qq.com/${filename}?vkey=${items[0].vkey}&guid=0&fromtag=66`;
          return { code: 200, url: playUrl };
        }
      } catch {
        continue;
      }
    }
    // 所有格式都失败（VIP 歌曲常见），回退到 kuwo
    console.log("⚠️ QQ all formats failed (likely VIP), falling back to kuwo");
    return getKuwoSongUrl(match);
  } catch (error) {
    console.error("Get QQSongUrl Error:", error && error.message ? error.message : error);
    return { code: 404, url: null };
  }
};

// 咪咕音乐音源（多 API 回退）
const getMiguSongId = async (match) => {
  try {
    const keyword = encodeURIComponent(match.keyword);
    // 多个搜索 API，按稳定性排序
    const apis = [
      `https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/search_all.do?ua=Android_migu&version=5.0.1&text=${keyword}&pageNo=1&pageSize=10&searchSwitch={%22song%22:1}`,
      `https://m.music.migu.cn/migu/remoting/scr_search_tag?keyword=${keyword}&type=2&rows=20&pgc=1`,
      `https://pd.musicapp.migu.cn/MIGUM2.0/v1.0/content/search_all.do?ua=Android_migu&version=5.0.1&text=${keyword}&pageNo=1&pageSize=10&searchSwitch={%22song%22:1}`,
      `https://app.c.nf.migu.cn/MIGUM3.0/v1.0/content/search_all.do?ua=Android_migu&version=6.0.0&text=${keyword}&pageNo=1&pageSize=10&searchSwitch={%22song%22:1}`,
    ];
    for (const apiUrl of apis) {
      try {
        const result = await fetchJson(apiUrl, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36",
            Referer: "https://m.music.migu.cn/",
            channel: "0146831",
          },
        });
        // 兼容不同 API 格式
        const songResults =
          result?.songResultData?.result || result?.musics || result?.data?.list || [];
        if (!Array.isArray(songResults) || songResults.length === 0) continue;
        for (const item of songResults) {
          const id = item.id || item.copyrightId || item.songId;
          if (!id) continue;
          const name = item.name || item.songName || "";
          const artist = item.singer || item.singerName || "";
          const duration = item.duration || item.songLength || 0;
          if (isSongMatch(name, artist, match, duration)) {
            return {
              id,
              mp3: item.mp3 || item.mp3Url,
              hqUrl: item.hqUrl,
              sqUrl: item.sqUrl,
              copyrightId: item.copyrightId,
            };
          }
        }
        // 降级：宽松匹配
        for (const item of songResults) {
          const id = item.id || item.copyrightId || item.songId;
          if (!id) continue;
          const name = item.name || item.songName || "";
          if (isLooseMatch(name, match.keyword)) {
            return {
              id,
              mp3: item.mp3 || item.mp3Url,
              hqUrl: item.hqUrl,
              sqUrl: item.sqUrl,
              copyrightId: item.copyrightId,
            };
          }
        }
      } catch {
        continue;
      }
    }
    return null;
  } catch (error) {
    console.error("Get MiguSongId Error:", error && error.message ? error.message : error);
    return null;
  }
};

const getMiguSongUrl = async (match) => {
  try {
    if (!match.keyword) return { code: 404, url: null };
    const songInfo = await getMiguSongId(match);
    if (!songInfo || !songInfo.id) return { code: 404, url: null };

    // 多个播放 URL API，按音质从高到低
    const playApis = [
      // 方案1: 无损 SQ
      async () => {
        const url = `https://app.c.nf.migu.cn/MIGUM2.0/strategy/listen-url/v2.4?netType=01&resourceType=E&songId=${songInfo.id}&toneFlag=SQ`;
        const result = await fetchJson(url, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36",
            channel: "0146831",
          },
        });
        const u = result?.data?.url || result?.url;
        return u && !u.endsWith("null") && !u.includes("error") ? u : null;
      },
      // 方案2: 高品 HQ
      async () => {
        const url = `https://app.c.nf.migu.cn/MIGUM2.0/strategy/listen-url/v2.4?netType=01&resourceType=E&songId=${songInfo.id}&toneFlag=HQ`;
        const result = await fetchJson(url, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36",
            channel: "0146831",
          },
        });
        const u = result?.data?.url || result?.url;
        return u && !u.endsWith("null") && !u.includes("error") ? u : null;
      },
      // 方案3: 标准
      async () => {
        const url = `https://app.c.nf.migu.cn/MIGUM2.0/strategy/listen-url/v2.4?netType=01&resourceType=E&songId=${songInfo.id}&toneFlag=P`;
        const result = await fetchJson(url, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36",
            channel: "0146831",
          },
        });
        const u = result?.data?.url || result?.url;
        return u && !u.endsWith("null") && !u.includes("error") ? u : null;
      },
      // 方案4: MIGUM3.0 API
      async () => {
        const url = `https://app.c.nf.migu.cn/MIGUM3.0/v1.0/content/sub/listenSong.do?songId=${songInfo.id}&toneFlag=HQ&netType=01&userId=&copyrightId=${songInfo.copyrightId || songInfo.id}`;
        const result = await fetchJson(url, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36",
            channel: "0146831",
          },
        });
        const u = result?.data?.url || result?.url;
        return u && !u.endsWith("null") && !u.includes("error") ? u : null;
      },
    ];

    for (const apiFn of playApis) {
      try {
        const url = await apiFn();
        if (url) {
          console.log(`🔗 MiguSong URL: ${url.substring(0, 80)}...`);
          return { code: 200, url };
        }
      } catch {
        continue;
      }
    }

    // 回退到搜索结果中的直接 URL
    if (songInfo.sqUrl && !songInfo.sqUrl.includes("null"))
      return { code: 200, url: songInfo.sqUrl };
    if (songInfo.hqUrl && !songInfo.hqUrl.includes("null"))
      return { code: 200, url: songInfo.hqUrl };
    if (songInfo.mp3 && !songInfo.mp3.includes("null")) return { code: 200, url: songInfo.mp3 };
    return { code: 404, url: null };
  } catch (error) {
    console.error("Get MiguSongUrl Error:", error && error.message ? error.message : error);
    return { code: 404, url: null };
  }
};

// 音频流代理：DNS 钉扎防 SSRF、全跳转统一 20s 建连上限、原生管道背压与空闲超时
const MAX_STREAM_BYTES = 512 * 1024 * 1024;
const STREAM_CONNECT_TIMEOUT_MS = 20000;
const STREAM_IDLE_TIMEOUT_MS = 30000;
const STREAM_CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "Range, Content-Type",
  "access-control-expose-headers": "Content-Length, Content-Range, Accept-Ranges",
};

const pickAudioReferer = (host) => {
  if (/(^|\.)kugou\.com$/.test(host)) return "https://www.kugou.com/";
  if (/(^|\.)kuwo\.cn$/.test(host)) return "https://www.kuwo.cn/";
  if (/(^|\.)(qq\.com|tencent\.com)$/.test(host)) return "https://y.qq.com/";
  if (/(^|\.)migu\.cn$/.test(host)) return "https://music.migu.cn/";
  if (/(^|\.)(126\.net|163\.com)$/.test(host)) return "https://music.163.com/";
  return undefined;
};

const openPinnedUpstream = (parsed, addresses, method, headers, timeoutMs, createPinnedLookup, onReq) =>
  new Promise((resolve, reject) => {
    const mod = parsed.protocol === "https:" ? https : http;
    let settled = false;
    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(res);
    };
    const upstreamReq = mod.request(
      parsed,
      {
        method,
        headers,
        lookup: createPinnedLookup(addresses),
      },
      (upstreamRes) => finish(null, upstreamRes),
    );
    onReq(upstreamReq);
    const timer = setTimeout(() => {
      const err = new Error("upstream stream timeout");
      err.code = "ETIMEDOUT";
      upstreamReq.destroy(err);
    }, timeoutMs);
    upstreamReq.on("error", (err) => finish(err));
    upstreamReq.end();
  });

const streamAudio = async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, STREAM_CORS_HEADERS);
    res.end();
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { ...STREAM_CORS_HEADERS, "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "method not allowed" }));
    return;
  }
  const url = new URL(req.url, "http://localhost");
  const targetUrl = url.searchParams.get("url");
  if (!targetUrl) {
    return json(res, 400, { error: "missing url parameter" });
  }
  let clientClosed = false;
  let activeUpstreamReq = null;
  let activeUpstreamRes = null;
  const onClientClose = () => {
    clientClosed = true;
    activeUpstreamReq?.destroy();
    activeUpstreamRes?.destroy();
  };
  req.on("aborted", onClientClose);
  res.on("close", () => {
    if (!res.writableEnded) onClientClose();
  });

  try {
    const { resolvePublicAudioUrl, createPinnedLookup } = await import("./docker-fingerprint.mjs");
    let next = targetUrl;
    let upstreamRes = null;
    const connectDeadline = Date.now() + STREAM_CONNECT_TIMEOUT_MS;

    for (let hop = 0; hop < 5; hop++) {
      if (clientClosed || res.destroyed) return;
      const remaining = connectDeadline - Date.now();
      if (remaining <= 0) {
        const err = new Error("upstream stream timeout");
        err.code = "ETIMEDOUT";
        throw err;
      }
      let dnsTimer = null;
      let resolved;
      try {
        resolved = await Promise.race([
          resolvePublicAudioUrl(next),
          new Promise((_, reject) => {
            dnsTimer = setTimeout(() => {
              const err = new Error("upstream stream timeout");
              err.code = "ETIMEDOUT";
              reject(err);
            }, remaining);
          }),
        ]);
      } finally {
        if (dnsTimer) {
          clearTimeout(dnsTimer);
          dnsTimer = null;
        }
      }
      const { parsed, addresses } = resolved;
      if (clientClosed || res.destroyed) return;
      const hopRemaining = connectDeadline - Date.now();
      if (hopRemaining <= 0) {
        const err = new Error("upstream stream timeout");
        err.code = "ETIMEDOUT";
        throw err;
      }

      const host = parsed.hostname.toLowerCase();
      const referer = pickAudioReferer(host);
      const reqHeaders = {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
        Accept: "*/*",
        ...(referer ? { Referer: referer } : {}),
      };
      if (req.headers.range) reqHeaders.Range = req.headers.range;

      upstreamRes = await openPinnedUpstream(
        parsed,
        addresses,
        req.method === "HEAD" ? "HEAD" : "GET",
        reqHeaders,
        hopRemaining,
        createPinnedLookup,
        (r) => {
          activeUpstreamReq = r;
        },
      );
      activeUpstreamRes = upstreamRes;
      const status = upstreamRes.statusCode || 0;
      if (status >= 300 && status < 400) {
        const loc = upstreamRes.headers.location;
        upstreamRes.destroy();
        upstreamRes = null;
        activeUpstreamRes = null;
        if (!loc) return json(res, 502, { error: "invalid upstream redirect" });
        next = new URL(loc, next).toString();
        continue;
      }
      break;
    }

    if (clientClosed || res.destroyed) {
      upstreamRes?.destroy();
      return;
    }
    if (!upstreamRes) {
      return json(res, 502, { error: "too many redirects" });
    }
    const status = upstreamRes.statusCode || 502;
    if (status === 416) {
      const contentRange = upstreamRes.headers["content-range"];
      upstreamRes.destroy();
      res.writeHead(416, {
        ...STREAM_CORS_HEADERS,
        "content-type": "application/json; charset=utf-8",
        ...(contentRange ? { "content-range": String(contentRange) } : {}),
      });
      res.end(JSON.stringify({ error: "range not satisfiable" }));
      return;
    }
    if ((status < 200 || status >= 300) && status !== 206) {
      upstreamRes.destroy();
      return json(res, status, { error: `upstream returned ${status}` });
    }
    const contentType = String(upstreamRes.headers["content-type"] || "audio/mpeg");
    if (/text\/html|application\/json/i.test(contentType)) {
      upstreamRes.destroy();
      return json(res, 502, { error: `upstream non-audio content-type: ${contentType}` });
    }
    const contentLength = Number(upstreamRes.headers["content-length"] || 0);
    if (contentLength > MAX_STREAM_BYTES) {
      upstreamRes.destroy();
      return json(res, 413, { error: "upstream audio too large" });
    }
    const contentRange = upstreamRes.headers["content-range"];
    const acceptRanges = upstreamRes.headers["accept-ranges"];
    res.writeHead(status, {
      ...STREAM_CORS_HEADERS,
      "content-type": contentType,
      "cache-control": "private, max-age=300",
      ...(acceptRanges ? { "accept-ranges": String(acceptRanges) } : {}),
      ...(contentLength > 0 ? { "content-length": String(contentLength) } : {}),
      ...(contentRange ? { "content-range": String(contentRange) } : {}),
    });
    if (req.method === "HEAD") {
      upstreamRes.destroy();
      res.end();
      return;
    }

    // 流式阶段使用空闲超时和原生 pipe 背压；异常中断时 destroy 响应而非伪造正常结束
    let streamed = 0;
    upstreamRes.setTimeout(STREAM_IDLE_TIMEOUT_MS, () => {
      upstreamRes.destroy(new Error("upstream stream idle timeout"));
    });
    upstreamRes.on("data", (chunk) => {
      streamed += chunk.byteLength;
      if (streamed > MAX_STREAM_BYTES) {
        upstreamRes.destroy(new Error("stream exceeded max bytes"));
      }
    });
    upstreamRes.on("error", () => {
      if (!res.destroyed) res.destroy();
    });
    upstreamRes.pipe(res);
  } catch (error) {
    activeUpstreamReq?.destroy();
    activeUpstreamRes?.destroy();
    if (clientClosed || res.destroyed) return;
    if (error && error.code === "ETIMEDOUT" && !res.headersSent) {
      return json(res, 504, { error: "upstream stream timeout" });
    }
    const msg = error && error.message ? error.message : String(error);
    console.error("Stream proxy error:", msg);
    if (!res.headersSent) {
      if (msg.includes("无效的音源地址")) {
        return json(res, 400, { error: "invalid target url" });
      }
      const status = msg.includes("本地网络") || msg.includes("协议无效") ? 403 : 502;
      return json(res, status, {
        error: status === 403 ? "forbidden target url" : "stream proxy failed",
      });
    }
    res.destroy();
  }
};

// 所有 Web 解锁源统一走声音指纹验证，无效或缺少原曲参考一律拒绝
const checkedResult = async (result, match) => {
  if (!result?.url) return { code: 404, url: null };
  if (result.verifiedSha256) return result;
  const { verify } = await import("./docker-fingerprint.mjs");
  return verify(result.url, match);
};

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, STREAM_CORS_HEADERS);
      res.end();
      return;
    }
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/unblock" || url.pathname === "/") {
      return json(res, 200, {
        name: "UnblockAPI",
        description: "SPlayer Docker UnblockAPI service",
      });
    }
    // 音频流代理端点（同时兼容直连 3001 的 /unblock/stream 路径）
    if (url.pathname === "/stream" || url.pathname === "/unblock/stream") {
      return await streamAudio(req, res);
    }
    if (url.pathname === "/unblock/netease" || url.pathname === "/netease") {
      const match = buildMatchInfo(url.searchParams);
      return json(res, 200, await checkedResult(await getNeteaseSongUrl(match.id), match));
    }
    if (url.pathname === "/unblock/netease-gd" || url.pathname === "/netease-gd") {
      const match = buildMatchInfo(url.searchParams);
      return json(res, 200, await checkedResult(await getNeteaseGdSongUrl(match), match));
    }
    if (url.pathname === "/unblock/kuwo" || url.pathname === "/kuwo") {
      const match = buildMatchInfo(url.searchParams);
      return json(res, 200, await checkedResult(await getKuwoSongUrl(match), match));
    }
    if (url.pathname === "/unblock/bodian" || url.pathname === "/bodian") {
      const match = buildMatchInfo(url.searchParams);
      return json(res, 200, await checkedResult(await getBodianSongUrl(match), match));
    }
    if (url.pathname === "/unblock/suyin" || url.pathname === "/suyin") {
      const match = buildMatchInfo(url.searchParams);
      return json(res, 200, await getSuyinSongUrl(match));
    }
    if (url.pathname === "/unblock/wzapi" || url.pathname === "/wzapi") {
      const match = buildMatchInfo(url.searchParams);
      return json(res, 200, await getWzapiSongUrl(match));
    }
    if (url.pathname === "/unblock/odysphere" || url.pathname === "/odysphere") {
      const match = buildMatchInfo(url.searchParams);
      return json(res, 200, await getOdysphereSongUrl(match));
    }
    if (url.pathname === "/unblock/byfuns" || url.pathname === "/byfuns") {
      const match = buildMatchInfo(url.searchParams);
      return json(res, 200, await getByfunsSongUrl(match));
    }
    if (url.pathname === "/unblock/jerry" || url.pathname === "/jerry") {
      const match = buildMatchInfo(url.searchParams);
      return json(res, 200, await getJerrySongUrl(match));
    }
    if (url.pathname === "/unblock/kugou" || url.pathname === "/kugou") {
      const match = buildMatchInfo(url.searchParams);
      return json(res, 200, await checkedResult(await getKugouSongUrl(match), match));
    }
    if (url.pathname === "/unblock/qq" || url.pathname === "/qq") {
      const match = buildMatchInfo(url.searchParams);
      return json(res, 200, await checkedResult(await getQQSongUrl(match), match));
    }
    if (url.pathname === "/unblock/migu" || url.pathname === "/migu") {
      const match = buildMatchInfo(url.searchParams);
      return json(res, 200, await checkedResult(await getMiguSongUrl(match), match));
    }
    // ikun 音源: /ikun?keyword=xxx-yyy&source=kw
    if (url.pathname === "/ikun" || url.pathname === "/unblock/ikun") {
      const source = url.searchParams.get("source") || "kw";
      const match = buildMatchInfo(url.searchParams);
      return json(res, 200, await checkedResult(await getIkwUrl(match, source), match));
    }
    // Huibq 音源: /huibq?keyword=xxx-yyy&source=kw
    if (url.pathname === "/huibq" || url.pathname === "/unblock/huibq") {
      const source = url.searchParams.get("source") || "kw";
      const match = buildMatchInfo(url.searchParams);
      return json(res, 200, await checkedResult(await getHuibqUrl(match, source), match));
    }
    // 第三方 LX 音源路由: /lx?source=kw&keyword=xxx-yyy
    if (url.pathname === "/lx" || url.pathname === "/unblock/lx") {
      const sourceName = url.searchParams.get("source") || "kw";
      const match = buildMatchInfo(url.searchParams);
      // 在已配置的第三方源中查找
      const configured = lxSources.find(
        (s) => s.name === sourceName || (s.sources && s.sources.includes(sourceName)),
      );
      if (configured) {
        return json(
          res,
          200,
          await checkedResult(await getThirdPartySongUrl(match, configured, sourceName), match),
        );
      }
      // 如果没有找到指定的第三方源，遍历所有第三方源尝试
      for (const src of lxSources) {
        const result = await getThirdPartySongUrl(match, src, sourceName);
        if (result.url) {
          const checked = await checkedResult(result, match);
          if (checked.code === 200) return json(res, 200, checked);
        }
      }
      return json(res, 200, { code: 404, url: null });
    }
    return json(res, 404, { code: 404, url: null, error: "not found" });
  } catch (error) {
    console.error("Unblock API Error:", error && error.message ? error.message : error);
    return json(res, 500, {
      code: 500,
      url: null,
      error: String(error && error.message ? error.message : error),
    });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`SPlayer Docker UnblockAPI listening on ${PORT}`);
});
