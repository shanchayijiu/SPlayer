import { personalFm, personalFmToTrash } from "@/api/rec";
import { songQuality, songUrl, unlockSongUrl } from "@/api/song";
import { useLyricManager } from "@/core/player/LyricManager";
import {
  useDataStore,
  useMusicStore,
  useSettingStore,
  useStatusStore,
  useStreamingStore,
} from "@/stores";
import { QualityType, type SongType, type AudioSourceType } from "@/types/main";
import { isLogin } from "@/utils/auth";
import { isElectron } from "@/utils/env";
import { formatSongsList } from "@/utils/format";
import { toFileUrl } from "@/utils/fileUrl";
import { AI_AUDIO_LEVELS } from "@/utils/meta";
import { handleSongQuality } from "@/utils/helper";
import type { CloudUploadQuality } from "@/utils/cloudUploadQuality";
import { openUserLogin } from "@/utils/modal";

/**
 * 歌曲解锁服务器
 */
export enum SongUnlockServer {
  NETEASE = "netease",
  BODIAN = "bodian",
  SUYIN = "suyin",
  WZAPI = "wzapi",
  ODYS = "odysphere",
  BYFUNS = "byfuns",
  JERRY = "jerry",
  KUWO = "kuwo",
  KUGOU = "kugou",
  QQ = "qq",
  MIGU = "migu",
}

/** 歌曲播放地址信息 */
export type AudioSource = {
  /** 歌曲id */
  id: number;
  /** 歌曲播放地址 */
  url?: string;
  /** 是否解锁 */
  isUnlocked?: boolean;
  /** 是否为试听 */
  isTrial?: boolean;
  /** 音质 */
  quality?: QualityType;
  /** 音源 */
  source?: AudioSourceType;
  /** 服务端已确认声音指纹的完整音频 SHA-256 */
  /** 仅手动云盘上传：已验证的整曲音频临时领取令牌 */
  verifiedAudioToken?: string;
  verifiedSha256?: string;
};

/**
 * 歌曲管理器
 * 负责歌曲的获取、缓存、预加载等操作
 */
class SongManager {
  /** 预载下一首歌曲播放信息 */
  private nextPrefetch: AudioSource | undefined;

  public peekPrefetch(id: number): AudioSource | undefined {
    if (!this.nextPrefetch) return;
    if (this.nextPrefetch.id !== id) return;
    return this.nextPrefetch;
  }

  public async getMusicCachePath(
    id: number | string,
    quality?: QualityType | string,
  ): Promise<string | null> {
    const settingStore = useSettingStore();
    if (!isElectron || !settingStore.cacheEnabled || !settingStore.songCacheEnabled) return null;
    try {
      return await window.electron.ipcRenderer.invoke("music-cache-check", id, quality);
    } catch {
      return null;
    }
  }

  public async ensureMusicCachePath(
    id: number | string,
    url: string | undefined,
    quality?: QualityType | string,
  ): Promise<string | null> {
    const existing = await this.getMusicCachePath(id, quality);
    if (existing) return existing;
    if (!url) return null;

    const settingStore = useSettingStore();
    if (!isElectron || !settingStore.cacheEnabled || !settingStore.songCacheEnabled) return null;
    try {
      const result: unknown = await window.electron.ipcRenderer.invoke(
        "music-cache-download",
        id,
        url,
        quality || "standard",
      );
      if (result && typeof result === "object") {
        const record = result as Record<string, unknown>;
        if (record.success === true && typeof record.path === "string") {
          return record.path;
        }
      }
    } catch {
      return null;
    }
    return await this.getMusicCachePath(id);
  }

  /**
   * 预加载封面图片
   * @param song 歌曲信息
   */
  private prefetchCover(song: SongType): void {
    if (!song || song.path) return; // 本地歌曲跳过

    const coverUrls: string[] = [];

    // 收集需要预加载的封面 URL
    if (song.coverSize) {
      // 优先预加载大尺寸封面
      if (song.coverSize.xl) coverUrls.push(song.coverSize.xl);
      if (song.coverSize.l) coverUrls.push(song.coverSize.l);
    }
    if (song.cover && !coverUrls.includes(song.cover)) {
      coverUrls.push(song.cover);
    }
    // 预加载图片
    coverUrls.forEach((url) => {
      if (!url || !url.startsWith("http")) return;
      const img = new Image();
      // 清理
      const cleanup = () => {
        img.onload = null;
        img.onerror = null;
      };
      img.onload = cleanup;
      img.onerror = cleanup;
      img.src = url;
    });
  }

  /**
   * 检查本地缓存
   * @param id 歌曲id
   * @param quality 音质
   * @param md5 歌曲文件md5
   */
  private checkLocalCache = async (
    id: number,
    quality?: QualityType,
    md5?: string,
  ): Promise<string | null> => {
    const settingStore = useSettingStore();
    if (isElectron && settingStore.cacheEnabled && settingStore.songCacheEnabled) {
      try {
        const cachePath = await window.electron.ipcRenderer.invoke(
          "music-cache-check",
          id,
          quality,
          md5,
        );
        if (cachePath) {
          console.log(`🚀 [${id}] 由本地音乐缓存提供`);
          return toFileUrl(cachePath);
        }
      } catch (e) {
        console.error(`❌ [${id}] 检查缓存失败:`, e);
      }
    }
    return null;
  };

  /**
   * 触发缓存下载
   * @param id 歌曲id
   * @param url 下载地址
   * @param quality 音质
   */
  private triggerCacheDownload = (id: number, url: string, quality?: QualityType | string) => {
    const settingStore = useSettingStore();
    if (isElectron && settingStore.cacheEnabled && settingStore.songCacheEnabled && url) {
      window.electron.ipcRenderer.invoke("music-cache-download", id, url, quality || "standard");
    }
  };

  /** 当前 Web 环境是否需要走 WebAudio 音频图谱（频谱、EQ 或流体背景低频律动） */
  private needsWebAudio(): boolean {
    const settingStore = useSettingStore();
    const statusStore = useStatusStore();
    return Boolean(
      settingStore.showSpectrums ||
        statusStore.eqEnabled ||
        (settingStore.playerBackgroundLowFreqVolume &&
          settingStore.playerBackgroundType === "animation"),
    );
  }

  /**
   * 判断 Web 端是否可直接走网易云国内 HTTPS CDN 直连，避免经过海外部署节点中转导致卡顿
   * 仅当无需 WebAudio 跨域解码且目标为 *.music.126.net 时直连
   */
  private resolveWebPlayUrl(
    rawUrl: string,
    allowCustomServer: boolean = false,
    forceProxy: boolean = false,
  ): string {
    if (!rawUrl || rawUrl.startsWith("blob:") || rawUrl.startsWith("data:")) {
      return rawUrl;
    }
    if (rawUrl.startsWith("/") && !rawUrl.startsWith("//")) {
      return rawUrl;
    }
    const normalized = rawUrl.startsWith("//") ? `https:${rawUrl}` : rawUrl;
    if (!forceProxy && !this.needsWebAudio()) {
      try {
        const parsed = new URL(normalized);
        if (/(^|\.)music\.126\.net$/i.test(parsed.hostname)) {
          return normalized.replace(/^http:/i, "https:");
        }
      } catch {
        // URL 异常时交由下方代理逻辑处理
      }
    }
    return this.buildWebStreamProxyUrl(normalized, allowCustomServer);
  }

  /**
   * 为 Web 端构造音频流代理地址，避免第三方源缺少 CORS 头或 Mixed Content 导致播放失败
   * 官方免费歌、云盘和电台强制走同源 /api/unblock/stream，不绑定外部自定义 unblockApiServer
   */
  private buildWebStreamProxyUrl(rawUrl: string, allowCustomServer: boolean = false): string {
    if (!rawUrl || rawUrl.startsWith("blob:") || rawUrl.startsWith("data:")) {
      return rawUrl;
    }
    if (rawUrl.startsWith("/") && !rawUrl.startsWith("//")) {
      return rawUrl;
    }
    const normalized = rawUrl.startsWith("//") ? `https:${rawUrl}` : rawUrl;
    const settingStore = useSettingStore();
    const customBase = allowCustomServer ? (settingStore.unblockApiServer || "").trim() : "";
    const base = customBase && !isElectron ? customBase.replace(/\/+$/, "") : "/api/unblock";
    return `${base}/stream?url=${encodeURIComponent(normalized)}`;
  }

  /**
   * 获取在线播放链接
   * @param id 歌曲id
   * @returns 在线播放信息
   */
  public getOnlineUrl = async (id: number, isPc: boolean = false): Promise<AudioSource> => {
    const settingStore = useSettingStore();
    let level: string = isPc ? "exhigh" : settingStore.songLevel;

    // Fuck AI Mode: 如果开启，且请求的 level 是 AI 音质，降级为 hires
    if (settingStore.disableAiAudio && AI_AUDIO_LEVELS.includes(level)) {
      level = "hires";
    }

    // 如果请求杜比音质，先检查歌曲是否支持
    if (level === "dolby") {
      try {
        const qualityRes = await songQuality(id);
        const hasDb = qualityRes.data?.db && Number(qualityRes.data.db.br) > 0;
        // 如果不支持杜比，降级到最高可用音质
        if (!hasDb) {
          console.log(`🔽 [${id}] 歌曲不支持杜比音质，自动降级`);
          // 按优先级降级：hires -> lossless -> exhigh
          if (qualityRes.data?.hr && Number(qualityRes.data.hr.br) > 0) {
            level = "hires";
          } else if (qualityRes.data?.sq && Number(qualityRes.data.sq.br) > 0) {
            level = "lossless";
          } else {
            level = "exhigh";
          }
        }
      } catch (e) {
        console.error(`检查杜比音质支持失败，降级到极高音质:`, e);
        level = "exhigh";
      }
    }

    const res = await songUrl(id, level as any);
    // 兼容新旧接口的数据结构
    const songData = Array.isArray(res.data) ? res.data[0] : res.data?.[0];
    // 登录后的播放响应可能含临时签名URL，不输出完整响应对象
    console.info(`[SongUrl] ${id} level=${level} usable=${Boolean(songData?.url)}`);

    // 是否有播放地址
    if (!songData || !songData?.url) return { id, url: undefined };
    // 是否仅能试听
    const isTrial = songData?.freeTrialInfo != null;
    // 返回歌曲地址：Web 端优先直连国内网易云 HTTPS CDN，必要时（开启频谱/EQ 或非 126.net）走同源代理
    const normalizedUrl = isElectron
      ? songData.url
      : this.resolveWebPlayUrl(songData.url, false, false);
    // 若为试听且未开启试听播放，则将 url 置为空，仅标记为试听
    const finalUrl = isTrial && !settingStore.playSongDemo ? null : normalizedUrl;

    // 获取音质：如果请求的是杜比，直接使用杜比音质，否则从返回数据判断
    let quality: QualityType | undefined;
    if (level === "dolby") {
      // 请求的是杜比音质，直接标记为杜比
      quality = QualityType.Dolby;
    } else {
      // 其他音质从返回数据判断
      quality = handleSongQuality(songData, "online");
    }

    // 检查本地缓存
    if (finalUrl && quality) {
      const cachedUrl = await this.checkLocalCache(id, quality, songData?.md5);
      if (cachedUrl) {
        return { id, url: cachedUrl, isTrial, quality };
      }
    }
    // 缓存对应音质音乐
    if (finalUrl) {
      this.triggerCacheDownload(id, finalUrl, quality);
    }
    return { id, url: finalUrl, isTrial, quality };
  };

  /**
   * 获取解锁播放链接
   * @param songData 歌曲数据
   * @param specificSource 指定解锁源
   * @returns
   */
  public getUnlockSongUrl = async (
    song: SongType,
    specificSource?: string,
    preferredQuality?: CloudUploadQuality,
  ): Promise<AudioSource> => {
    const settingStore = useSettingStore();
    const songId = song.id;
    // 解锁必须重新取得经过声音指纹验证的音源，不能先返回历史缓存
    const artistName = Array.isArray(song.artists)
      ? song.artists.map((a) => a.name).join(" & ")
      : song.artists;
    const keyWord = song.name + "-" + artistName;
    if (!songId || !keyWord) {
      return { id: songId, url: undefined };
    }

    // 获取音源列表
    let servers: SongUnlockServer[] = [];
    if (specificSource && specificSource !== "auto") {
      servers = [specificSource as SongUnlockServer];
    } else {
      servers = settingStore.songUnlockServer
        .filter((s) => s.enabled)
        .map((s) => s.key as SongUnlockServer);
    }

    if (servers.length === 0) {
      return { id: songId, url: undefined };
    }

    // 跨平台酷我源(SUYIN)与网易云解析源(WZAPI)并列第一梯队，避免灰歌干等
    servers = [...new Set(servers)];
    const sourceDelays = new Map<SongUnlockServer, number>([
      [SongUnlockServer.WZAPI, 0],
      [SongUnlockServer.SUYIN, 500],
      [SongUnlockServer.ODYS, 2000],
      [SongUnlockServer.BYFUNS, 3000],
      [SongUnlockServer.JERRY, 5000],
      [SongUnlockServer.NETEASE, 7000],
    ]);
    const fallbackDelay = 10000;
    // 只配置单一或少量音源时，首个候选也立即启动，不能强制等额外数秒。
    const firstDelay = Math.min(
      ...servers.map((server) => sourceDelays.get(server) ?? fallbackDelay),
    );
    // Promise.any只决定首胜，不会自行停止已发出的HTTP/声纹下载。
    // 为每个候选保留独立取消信号，胜者出现后断开其余Fastify请求。
    const controllers = new Map<SongUnlockServer, AbortController>();
    let settled = false;
    // 只等待最先通过声音指纹的音源，不再被其他超时或失效音源拖住
    let verified: { server: SongUnlockServer; result: Awaited<ReturnType<typeof unlockSongUrl>> };
    try {
      verified = await Promise.any(
        servers.map(async (server) => {
          const controller = new AbortController();
          controllers.set(server, controller);
          const delay = (sourceDelays.get(server) ?? fallbackDelay) - firstDelay;
          if (delay) {
            await new Promise((resolve) => setTimeout(resolve, delay));
            if (settled || controller.signal.aborted)
              throw new Error("已有音源通过校验，取消剩余候选");
          }
          try {
            const result = await unlockSongUrl(
              songId,
              keyWord,
              server,
              song.name,
              String(artistName || ""),
              song.duration,
              preferredQuality,
              controller.signal,
            );
            if (
              result.code !== 200 ||
              !result.url ||
              !/^[a-f0-9]{64}$/i.test(result.verifiedSha256 || "")
            ) {
              throw new Error(`接口未返回经过声纹验证的完整音频（code=${result.code}）`);
            }
            return { server, result };
          } catch (error) {
            if (!controller.signal.aborted) {
              console.warn(
                `[Unlock] ${songId} 音源 ${server} 失败：`,
                error instanceof Error ? error.message : String(error),
              );
            }
            throw error;
          }
        }),
      );
    } catch {
      console.warn(`[Unlock] ${songId} 的 ${servers.length} 个已启用音源均未通过验证`);
      return { id: songId, url: undefined };
    } finally {
      settled = true;
      // 有效胜者已返回：主动断开其他HTTP，服务器通过reply.close中止实际候选下载。
      for (const controller of controllers.values()) controller.abort();
    }

    const rawUrl = verified.result.url;
    let quality = QualityType.HQ;
    if (rawUrl.includes(".flac") || rawUrl.includes(".wav")) quality = QualityType.SQ;
    // 上传模式（含 preferredQuality）需浏览器 fetch 读取音频字节，强制走代理避免 CORS；普通播放可直连 126.net
    const playUrl = !isElectron
      ? this.resolveWebPlayUrl(rawUrl, true, Boolean(preferredQuality))
      : rawUrl;
    console.info(`[Unlock] ${songId} 通过音源 ${verified.server} 的声音指纹验证`);
    return {
      id: songId,
      url: playUrl,
      isUnlocked: true,
      quality,
      source: verified.server,
      verifiedSha256: verified.result.verifiedSha256,
      verifiedAudioToken: preferredQuality ? verified.result.verifiedAudioToken : undefined,
    };
  };

  /**
   * 预载下一首歌曲
   * @returns 预载数据
   */
  public prefetchNextSong = async (): Promise<AudioSource | undefined> => {
    try {
      const dataStore = useDataStore();
      const statusStore = useStatusStore();
      const settingStore = useSettingStore();
      const lyricManager = useLyricManager();
      const musicStore = useMusicStore();
      // 私人FM模式：预载FM列表中的下一首
      if (statusStore.personalFmMode) {
        const fmList = musicStore.personalFM.list;
        const fmIndex = musicStore.personalFM.playIndex;
        // 当前批次已是最后一首，提前拉取下一批追加到列表
        if (fmIndex >= fmList.length - 1) {
          try {
            const res = await personalFm();
            const newList = formatSongsList(res.data);
            if (newList?.length) {
              musicStore.personalFM.list = [...fmList, ...newList];
            }
          } catch (e) {
            console.warn("⚠️ 预拉取下一批私人FM失败", e);
            return;
          }
        }
        const nextSong = musicStore.personalFM.list[fmIndex + 1];
        if (!nextSong?.id) return;
        this.prefetchCover(nextSong);
        lyricManager.prefetchLyric(nextSong);
        const { url, isTrial, quality } = await this.getOnlineUrl(nextSong.id, false);
        if (url && !isTrial) {
          this.nextPrefetch = {
            id: nextSong.id,
            url,
            isUnlocked: false,
            quality,
            source: "official",
          };
          return this.nextPrefetch;
        }
        return;
      }
      // 无播放列表直接跳过
      const playList = dataStore.playList;
      if (!playList?.length) {
        return;
      }
      // 计算下一首（循环到首）
      let nextIndex = statusStore.playIndex + 1;
      if (nextIndex >= playList.length) nextIndex = 0;
      const nextSong = playList[nextIndex];
      if (!nextSong) return;
      // 预加载封面图片
      this.prefetchCover(nextSong);
      // 预加载歌词
      lyricManager.prefetchLyric(nextSong);
      // 本地歌曲
      if (nextSong.path) {
        // 预分析音频 (Automix)
        if (isElectron && settingStore.enableAutomix) {
          window.electron.ipcRenderer.invoke("analyze-audio-head", nextSong.path).catch((e) => {
            console.warn("[Prefetch] Analysis failed:", e);
          });
        }
        return;
      }
      // 流媒体歌曲
      if (nextSong.type === "streaming" && nextSong.streamUrl) {
        this.nextPrefetch = {
          id: nextSong.id,
          url: nextSong.streamUrl,
          isUnlocked: false,
          quality: QualityType.SQ,
        };
        return this.nextPrefetch;
      }

      // 免费歌和已上传云盘歌曲只使用官方；仅普通 VIP/EP 歌曲需要解锁
      const songId = nextSong.type === "radio" ? nextSong.dj?.id : nextSong.id;
      if (!songId) return;
      const isPaidSong =
        nextSong.type !== "radio" && (nextSong.free === 1 || nextSong.free === 4) && !nextSong.pc;
      const canUnlock = isPaidSong && settingStore.useSongUnlock;

      if (canUnlock) {
        // 付费歌：优先 unlock
        const unlockUrl = await this.getUnlockSongUrl(nextSong);
        if (unlockUrl.url) {
          this.nextPrefetch = {
            id: songId,
            url: unlockUrl.url,
            isUnlocked: true,
            quality: unlockUrl.quality,
            source: unlockUrl.source,
          };
          return this.nextPrefetch;
        }
        // unlock 失败再试官方
        const { url: officialUrl, isTrial, quality } = await this.getOnlineUrl(songId, false);
        if (officialUrl && !isTrial) {
          this.nextPrefetch = {
            id: songId,
            url: officialUrl,
            isUnlocked: false,
            isTrial: false,
            quality,
            source: "official",
          };
          return this.nextPrefetch;
        } else if (officialUrl && settingStore.playSongDemo) {
          this.nextPrefetch = {
            id: songId,
            url: officialUrl,
            isUnlocked: false,
            isTrial: true,
            quality,
            source: "official",
          };
          return this.nextPrefetch;
        }
        return;
      }

      // 免费歌 / 云盘歌：只预载官方音源，官方不可用时不请求第三方
      const { url: officialUrl, isTrial, quality } = await this.getOnlineUrl(songId, !!nextSong.pc);
      if (officialUrl && (!isTrial || settingStore.playSongDemo)) {
        this.nextPrefetch = {
          id: songId,
          url: officialUrl,
          isUnlocked: false,
          isTrial,
          quality,
          source: "official",
        };
        return this.nextPrefetch;
      }
      return;
    } catch (error) {
      console.error("❌ 预加载下一首歌曲地址失败", error);
      return;
    }
  };

  /**
   * 清除预加载缓存
   */
  public clearPrefetch() {
    this.nextPrefetch = undefined;
    console.log("🧹 已清除歌曲 URL 缓存");
  }

  /**
   * 获取音频源
   * 始终从此方法获取对应歌曲播放信息
   * @param song 歌曲
   * @returns 音频源
   */
  public getAudioSource = async (song: SongType, forceSource?: string): Promise<AudioSource> => {
    const settingStore = useSettingStore();

    // 本地文件直接返回
    if (song.path && song.type !== "streaming") {
      // 检查本地文件是否存在
      const result = await window.electron.ipcRenderer.invoke("file-exists", song.path);
      if (!result) {
        this.nextPrefetch = undefined;
        console.error("❌ 本地文件不存在");
        return { id: song.id, url: undefined };
      }
      const fileUrl = toFileUrl(song.path);
      return { id: song.id, url: fileUrl, source: "local" };
    }

    // Stream songs (Subsonic / Jellyfin)
    if (song.type === "streaming" && song.streamUrl) {
      const streamingStore = useStreamingStore();
      const finalUrl = streamingStore.getSongUrl(song);
      console.log(`🔄 [${song.id}] Stream URL:`, finalUrl);
      return {
        id: song.id,
        url: finalUrl,
        isUnlocked: false,
        quality: song.quality || QualityType.SQ,
        source: "streaming",
      };
    }

    // 在线歌曲
    const songId = song.type === "radio" ? song.dj?.id : song.id;
    if (!songId) return { id: 0, url: undefined, quality: undefined, isUnlocked: false };
    // 仅普通 VIP/EP 歌曲允许播放时使用第三方；免费及云盘歌曲只走官方
    const isPaidSong = song.type !== "radio" && (song.free === 1 || song.free === 4) && !song.pc;
    const canUnlock = isPaidSong && settingStore.useSongUnlock;

    // 检查缓存并返回
    if (
      !forceSource &&
      this.nextPrefetch &&
      this.nextPrefetch.id === songId &&
      settingStore.useNextPrefetch
    ) {
      const cachedSource = this.nextPrefetch;
      this.nextPrefetch = undefined;
      // 同一歌曲可能在其他上下文预载过第三方：非付费歌只能复用官方预载
      // 若用户中途开启了 WebAudio 特效，丢弃先前预载的直连 CDN 地址以便改走同源代理
      const staleDirectForWebAudio =
        !isElectron &&
        this.needsWebAudio() &&
        Boolean(cachedSource.url && /^https?:\/\/[^/]*music\.126\.net\//i.test(cachedSource.url));
      if (
        !staleDirectForWebAudio &&
        (cachedSource.source === "official" || (isPaidSong && settingStore.useSongUnlock))
      ) {
        console.log(`🚀 [${songId}] 使用预加载缓存播放`);
        return cachedSource;
      }
      console.info(`[Source] ${songId} 忽略非官方预载，重新请求官方音源`);
    }

    // 在线获取
    try {
      // 只有付费且允许解锁的歌曲，才响应手动指定的第三方源
      if (forceSource && forceSource !== "auto" && canUnlock) {
        const unlockUrl = await this.getUnlockSongUrl(song, forceSource);
        if (unlockUrl.url) {
          console.info(`[Unlock] ${songId} 指定音源 ${forceSource} 已通过校验`);
          return unlockUrl;
        } else {
          // 指定源失败，不回退
          return { id: songId, url: undefined };
        }
      }

      // 付费歌：优先 unlock
      if ((!forceSource || forceSource === "auto") && canUnlock) {
        console.log(`🔓 [${songId}] 付费歌曲，优先 unlock`);
        const unlockUrl = await this.getUnlockSongUrl(song);
        if (unlockUrl.url) {
          console.info(`[Unlock] ${songId} 音源 ${unlockUrl.source || "unknown"} 已通过校验`);
          return unlockUrl;
        }
        // unlock 失败再回退官方（可能是试听）
        const { url: officialUrl, isTrial, quality } = await this.getOnlineUrl(songId, !!song.pc);
        if (officialUrl && (!isTrial || (isTrial && settingStore.playSongDemo))) {
          if (isTrial) window.$message.warning("当前歌曲仅可试听");
          return {
            id: songId,
            url: officialUrl,
            quality,
            isUnlocked: false,
            isTrial,
            source: "official",
          };
        }
      } else {
        // 免费歌 / 云盘：只使用官方，不在失败或试听时请求第三方
        const { url: officialUrl, isTrial, quality } = await this.getOnlineUrl(songId, !!song.pc);
        if (officialUrl && (!isTrial || settingStore.playSongDemo)) {
          if (isTrial) window.$message.warning("当前歌曲仅可试听");
          return {
            id: songId,
            url: officialUrl,
            quality,
            isUnlocked: false,
            isTrial,
            source: "official",
          };
        }
      }
      // 最后的兜底：检查本地是否有缓存（不区分音质）
      if (canUnlock && (!forceSource || forceSource === "auto")) {
        const fallbackUrl = await this.checkLocalCache(songId);
        if (fallbackUrl) {
          console.info(`[Cache] ${songId} 使用本地缓存兜底`);
          return {
            id: songId,
            url: fallbackUrl,
            isUnlocked: true,
            source: "local",
            quality: QualityType.HQ,
          };
        }
      }
      // 无可用源
      return { id: songId, url: undefined, quality: undefined, isUnlocked: false };
    } catch {
      console.error(`[Song] ${songId} 获取音频源异常，尝试本地缓存兜底`);
      // 异常时的兜底：检查本地是否有缓存
      if (canUnlock && (!forceSource || forceSource === "auto")) {
        const fallbackUrl = await this.checkLocalCache(songId);
        if (fallbackUrl) {
          console.log(`🚀 [${songId}] 获取异常，使用本地缓存兜底`);
          return {
            id: songId,
            url: fallbackUrl,
            isUnlocked: true,
            source: "local",
            quality: QualityType.HQ,
          };
        }
      }
      return {
        id: songId,
        url: undefined,
        quality: undefined,
        isUnlocked: false,
      };
    }
  };

  /**
   * 初始化/播放私人 FM
   * @param playNext 是否播放下一首
   * @returns 是否成功
   */
  public async initPersonalFM(playNext: boolean = false) {
    const musicStore = useMusicStore();
    const statusStore = useStatusStore();

    try {
      const fetchFM = async () => {
        const res = await personalFm();
        musicStore.personalFM.list = formatSongsList(res.data);
        musicStore.personalFM.playIndex = 0;
      };

      // 若列表为空或已播放到最后，获取新列表
      if (musicStore.personalFM.list.length === 0) await fetchFM();
      // 如果需要播放下一首
      if (playNext) {
        statusStore.personalFmMode = true;
        // 如果当前列表还没播完
        if (musicStore.personalFM.playIndex < musicStore.personalFM.list.length - 1) {
          musicStore.personalFM.playIndex++;
        } else {
          // 列表播完了，获取新的
          await fetchFM();
        }
      }
    } catch (error) {
      console.error("❌ 私人 FM 初始化失败", error);
    }
  }

  /**
   * 私人 FM 垃圾桶
   */
  public async personalFMTrash(id: number, onSuccess?: () => void) {
    if (!isLogin()) {
      openUserLogin(true);
      return;
    }
    const statusStore = useStatusStore();
    statusStore.personalFmMode = true;
    try {
      await personalFmToTrash(id);
      window.$message.success("已移至垃圾桶");
      onSuccess?.();
    } catch (error) {
      window.$message.error("移至垃圾桶失败，请重试");
      console.error("❌ 私人 FM 垃圾桶失败", error);
    }
  }

  /**
   * 刷新私人 FM
   */
  public async refreshPersonalFM() {
    const musicStore = useMusicStore();
    if (!isLogin()) {
      window.$message.error("请先登录");
      return;
    }
    try {
      const res = await personalFm();
      const newList = formatSongsList(res.data);
      if (!newList || newList.length === 0) {
        throw new Error("加载私人漫游列表失败");
      }
      musicStore.personalFM.list = newList;
      musicStore.personalFM.playIndex = 0;
      window.$message.success("刷新成功");
    } catch (error) {
      console.error("❌ 刷新私人 FM 失败", error);
      window.$message.error("刷新失败，请重试");
    }
  }
}

let instance: SongManager | null = null;

/**
 * 获取 SongManager 实例
 * @returns SongManager
 */
export const useSongManager = (): SongManager => {
  if (!instance) instance = new SongManager();
  return instance;
};
