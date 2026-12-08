import type { SongMatchInfo } from "./unblock";

// 搜索与歌名匹配统一忽略不同样式的撇号
export const normalizeSongApostrophes = (text: string): string =>
  text.replace(/[\u2018\u2019\u2032']/g, "");

/**
 * 归一化歌名用于匹配：小写 + 去除括号及其内容
 */
export const normalizeName = (name: string): string => {
  return normalizeSongApostrophes(name)
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, "")
    .trim();
};

/**
 * 归一化艺术家名：小写 + 统一分隔符为空格
 */
export const normalizeArtist = (artist: string): string => {
  return artist
    .toLowerCase()
    .replace(/[&/、，,;；]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
};

// 版本后缀正则：用于拦截 DJ/Remix/Live/翻唱/伴奏等非原版结果
const VERSION_SUFFIX_RE =
  /(dj[\s版]*|remix|cover|live|弹唱|伴奏|串烧|广场舞|车载版?|重混|翻唱|纯音乐|伴奏版|加长版|现场版|钢琴版|吉他版|铃声|lofi|acoustic|instrumental|karaoke|重制版?|翻录|demo|a\s*cappella|unplugged|交响|交响乐|管弦|钢琴曲|吉他曲|纯伴奏|伴奏带|铃声版|铃声剪|剪辑版|片段|高潮版|30秒|60秒)/i;

/** 检测曲名是否包含特殊版本后缀 */
export const hasVersionSuffix = (name = ""): boolean => VERSION_SUFFIX_RE.test(String(name));

/** 版本兼容检查：原版无版本后缀时拒绝带特殊版本后缀的候选 */
export const isVersionCompatible = (resultName: string, originalName: string): boolean => {
  if (!originalName || !resultName) return true;
  if (!hasVersionSuffix(originalName) && hasVersionSuffix(resultName)) return false;
  return true;
};

/**
 * 校验搜索结果是否与原曲匹配（歌名 + 艺术家）
 * @param resultName 搜索结果歌名
 * @param resultArtist 搜索结果艺术家（可选）
 * @param match 原曲匹配信息
 */
export const isSongMatch = (
  resultName: string,
  resultArtist: string | undefined,
  match: SongMatchInfo,
): boolean => {
  if (!isVersionCompatible(resultName, match.songName)) return false;
  const normalizedResult = normalizeName(resultName);
  const normalizedOriginal = normalizeName(match.songName);
  // songName 为空时跳过歌名检查（保持旧行为：不传 songName 则不限制歌名匹配）
  // normalizedResult 为空则视为无效结果，直接拒绝
  if (!normalizedResult) return false;
  if (normalizedOriginal) {
    // 歌名：双向 includes（兼容一方带后缀的情况）
    if (
      !normalizedResult.includes(normalizedOriginal) &&
      !normalizedOriginal.includes(normalizedResult)
    ) {
      return false;
    }
  }
  // 艺术家：归一化分隔符后双向 includes
  if (resultArtist && match.artist) {
    const normalizedResultArtist = normalizeArtist(resultArtist);
    const normalizedOriginalArtist = normalizeArtist(match.artist);
    // 任一归一化后为空则跳过艺术家检查
    if (normalizedResultArtist && normalizedOriginalArtist) {
      if (
        !normalizedResultArtist.includes(normalizedOriginalArtist) &&
        !normalizedOriginalArtist.includes(normalizedResultArtist)
      ) {
        return false;
      }
    }
  }
  return true;
};
