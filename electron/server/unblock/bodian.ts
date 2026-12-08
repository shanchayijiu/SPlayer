import type { SongMatchInfo, SongUrlResult } from "./unblock";
import { normalizeName, normalizeSongApostrophes } from "./match";
import { verifyRemoteAudioFingerprint } from "./verify";
import { serverLog } from "../../main/logger";
import { createHash } from "crypto";
import axios from "axios";

/**
 * 生成随机设备 ID
 * @returns 随机设备 ID
 */
const getRandomDeviceId = () => {
  const min = 0;
  const max = 100000000000;
  const randomNum = Math.floor(Math.random() * (max - min + 1)) + min;
  return randomNum.toString();
};

/** 随机设备 ID */
const deviceId = getRandomDeviceId();

/**
 * 格式化歌曲信息
 * @param song 歌曲信息
 * @returns 格式化后的歌曲信息
 */
const format = (song: any) => ({
  id: song.MUSICRID.split("_").pop(),
  name: song.SONGNAME,
  duration: song.DURATION * 1000,
  album: { id: song.ALBUMID, name: song.ALBUM },
  artists: song.ARTIST.split("&").map((name: any, index: any) => ({
    id: index ? null : song.ARTISTID,
    name,
  })),
});

/**
 * 生成签名
 * @param str 请求字符串
 * @returns 包含签名的请求字符串
 */
const generateSign = (str: string) => {
  const url = new URL(str);

  const currentTime = Date.now();
  str += `&timestamp=${currentTime}`;

  const filteredChars = str
    .substring(str.indexOf("?") + 1)
    .replace(/[^a-zA-Z0-9]/g, "")
    .split("")
    .sort();

  const dataToEncrypt = `kuwotest${filteredChars.join("")}${url.pathname}`;
  const md5 = createHash("md5").update(dataToEncrypt).digest("hex");
  return `${str}&sign=${md5}`;
};

/**
 * 搜索歌曲
 * @param match 原曲匹配信息
 * @returns 歌曲 ID 或 null
 */
const search = async (
  match: SongMatchInfo,
  keywordText: string = match.keyword,
): Promise<Array<ReturnType<typeof format>>> => {
  try {
    const keyword = encodeURIComponent(normalizeSongApostrophes(keywordText).replace(" - ", " "));
    const url =
      "http://search.kuwo.cn/r.s?&correct=1&vipver=1&stype=comprehensive&encoding=utf8" +
      "&rformat=json&mobi=1&show_copyright_off=1&searchapi=6&all=" +
      keyword;
    const result = await axios.get(url, { timeout: 15000, signal: match.signal });
    const found = result.data?.content?.[1]?.musicpage?.abslist;
    if (!Array.isArray(found)) return [];

    const targetName = normalizeName(match.songName);
    const rank = (name: string) => {
      const normalized = normalizeName(name);
      return normalized === targetName ? 0 : normalized.includes(targetName) ? 1 : 2;
    };
    return found
      .map(format)
      .filter((song: ReturnType<typeof format>) => !!song.id)
      .sort(
        (a: ReturnType<typeof format>, b: ReturnType<typeof format>) =>
          rank(a.name) - rank(b.name) ||
          Math.abs(a.duration - match.durationMs) - Math.abs(b.duration - match.durationMs),
      )
      .slice(0, 8);
  } catch (error) {
    serverLog.error("❌ Get BodianSongId Error:", error);
    return [];
  }
}; /**
 * 发送广告免费请求
 * @returns 包含广告免费响应的 Promise
 */
const sendAdFreeRequest = async () => {
  try {
    const adurl =
      "http://bd-api.kuwo.cn/api/service/advert/watch?uid=-1&token=&timestamp=1724306124436&sign=15a676d66285117ad714e8c8371691da";

    const headers = {
      "user-agent": "Dart/2.19 (dart:io)",
      plat: "ar",
      channel: "aliopen",
      devid: deviceId,
      ver: "3.9.0",
      host: "bd-api.kuwo.cn",
      qimei36: "1e9970cbcdc20a031dee9f37100017e1840e",
      "content-type": "application/json; charset=utf-8",
    };

    const data = JSON.stringify({
      type: 5,
      subType: 5,
      musicId: 0,
      adToken: "",
    });
    await axios.post(adurl, data, { headers, timeout: 8000 });
  } catch (error) {
    serverLog.warn(`[Unlock] 波点广告状态请求失败，继续获取播放音源：${String(error)}`);
  }
};

/**
 * 获取波点音乐歌曲 URL
 * @param match 原曲匹配信息
 * @returns 包含歌曲 URL 的结果对象
 */
const getBodianSongUrl = async (match: SongMatchInfo): Promise<SongUrlResult> => {
  try {
    if (!match.keyword) return { code: 404, url: null };
    const initial = await search(match);
    if (!initial.length) return { code: 404, url: null };

    const headers = {
      "user-agent": "Dart/2.19 (dart:io)",
      plat: "ar",
      channel: "aliopen",
      devid: deviceId,
      ver: "3.9.0",
      host: "bd-api.kuwo.cn",
      "X-Forwarded-For": "1.0.1.114",
    };
    await sendAdFreeRequest();
    const tried = new Set<string>();
    const verifyCandidates = async (candidates: typeof initial) => {
      for (const item of candidates) {
        if (match.signal?.aborted) return null;
        if (tried.has(item.id) || tried.size >= 14) continue;
        tried.add(item.id);
        try {
          let audioUrl = `http://bd-api.kuwo.cn/api/play/music/v2/audioUrl?&br=320kmp3&musicId=${item.id}`;
          audioUrl = generateSign(audioUrl);
          const result = await axios.get(audioUrl, {
            headers,
            timeout: 15000,
            signal: match.signal,
          });
          const url = result.data?.data?.audioUrl;
          if (!url) continue;
          const checked = await verifyRemoteAudioFingerprint(url, {
            ...match,
            candidateMeta: {
              title: item.name,
              artist: item.artists.map((artist: { name: string }) => artist.name).join(" / "),
            },
          });
          if (checked.code === 200) return checked;
        } catch (error) {
          serverLog.warn(`[Unlock] 波点候选 ${item.id} 获取失败：${String(error)}`);
        }
      }
      return null;
    };

    // 先验证原搜索结果；候选中出现异文艺人名时，继续用该名称搜索遗漏版本
    const first = await verifyCandidates(initial);
    if (first) return first;
    const alternateArtists = [
      ...new Set(
        initial
          .filter((item) => normalizeName(item.name) === normalizeName(match.songName))
          .flatMap((item) => item.artists.map((artist: { name: string }) => artist.name)),
      ),
    ].filter((artist) => artist.toLowerCase() !== match.artist.toLowerCase());
    for (const artist of alternateArtists.slice(0, 2)) {
      const extra = await search(match, `${match.songName} ${artist}`);
      const verified = await verifyCandidates(extra);
      if (verified) return verified;
    }
    return { code: 404, url: null };
  } catch (error) {
    serverLog.error("❌ Get BodianSong URL Error:", error);
    return { code: 404, url: null };
  }
};

export default getBodianSongUrl;
