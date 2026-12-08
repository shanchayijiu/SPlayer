import { encryptQuery } from "./kwDES";
import type { SongMatchInfo, SongUrlResult } from "./unblock";
import { normalizeName } from "./match";
import { verifyRemoteAudioFingerprint } from "./verify";
import { serverLog } from "../../main/logger";
import axios from "axios";

// 搜索名称只用于候选召回，使用原样撇号避免漏掉同名韩文曲目
const getKuwoSongIds = async (
  match: SongMatchInfo,
): Promise<Array<{ id: string; name: string; artist: string; durationMs: number }>> => {
  try {
    const variants = [
      match.keyword.replace(/[‘’′]/g, "'"),
      `${match.songName.replace(/[‘’′]/g, "'")} ${match.artist}`,
    ];
    const results = await Promise.allSettled(
      [...new Set(variants)].map((keyword) =>
        axios.get("http://search.kuwo.cn/r.s", {
          params: {
            correct: 1,
            vipver: 1,
            stype: "comprehensive",
            encoding: "utf8",
            rformat: "json",
            mobi: 1,
            show_copyright_off: 1,
            searchapi: 6,
            all: keyword,
          },
          timeout: 12000,
          signal: match.signal,
        }),
      ),
    );
    const found = new Map<
      string,
      { id: string; name: string; artist: string; durationMs: number }
    >();
    for (const result of results) {
      if (result.status !== "fulfilled") continue;
      const list = result.value.data?.content?.[1]?.musicpage?.abslist;
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item?.MUSICRID?.startsWith("MUSIC_")) continue;
        const id = item.MUSICRID.slice("MUSIC_".length);
        if (!found.has(id)) {
          found.set(id, {
            id,
            name: String(item.SONGNAME || ""),
            artist: String(item.ARTIST || ""),
            durationMs: Number(item.DURATION || 0) * 1000,
          });
        }
      }
    }
    const targetName = normalizeName(match.songName);
    const rank = (name: string) => {
      const normalized = normalizeName(name);
      return normalized === targetName ? 0 : normalized.includes(targetName) ? 1 : 2;
    };
    return [...found.values()]
      .sort(
        (a, b) =>
          rank(a.name) - rank(b.name) ||
          Math.abs(a.durationMs - match.durationMs) - Math.abs(b.durationMs - match.durationMs),
      )
      .slice(0, 8);
  } catch (error) {
    serverLog.error("❌ Get KuwoSongId Error:", error);
    return [];
  }
}; // 获取酷我音乐歌曲 URL
const getKuwoSongUrl = async (match: SongMatchInfo): Promise<SongUrlResult> => {
  try {
    if (!match.keyword) return { code: 404, url: null };
    const candidates = await getKuwoSongIds(match);
    const packageName = "kwplayer_ar_5.1.0.0_B_jiakong_vh.apk";
    if (match.signal?.aborted) return { code: 404, url: null };
    for (const item of candidates) {
      if (match.signal?.aborted) return { code: 404, url: null };
      try {
        const url =
          "http://mobi.kuwo.cn/mobi.s?f=kuwo&q=" +
          encryptQuery(
            `corp=kuwo&source=${packageName}&p2p=1&type=convert_url2&sig=0&format=mp3&rid=${item.id}`,
          );
        const result = await axios.get(url, {
          headers: { "User-Agent": "okhttp/3.10.0" },
          timeout: 15000,
          signal: match.signal,
        });
        const candidateUrl =
          typeof result.data === "string"
            ? result.data.match(/https?:\/\/[^\s$"<>]+/i)?.[0]
            : undefined;
        if (!candidateUrl) continue;
        const checked = await verifyRemoteAudioFingerprint(candidateUrl, {
          ...match,
          candidateMeta: { title: item.name, artist: item.artist },
        });
        if (checked.code === 200) return checked;
      } catch (error) {
        serverLog.warn(`[Unlock] 酷我候选 ${item.id} 获取失败：${String(error)}`);
      }
    }
    return { code: 404, url: null };
  } catch (error) {
    serverLog.error("❌ Get KuwoSong URL Error:", error);
    return { code: 404, url: null };
  }
};

export default getKuwoSongUrl;
