import { DropdownOption } from "naive-ui";
import { SongType } from "@/types/main";
import {
  useStatusStore,
  useDataStore,
  useMusicStore,
  useSettingStore,
  useLocalStore,
} from "@/stores";
import { useDownloadManager } from "@/core/resource/DownloadManager";
import { usePlayerController } from "@/core/player/PlayerController";
import { useSongManager } from "@/core/player/SongManager";

import { renderIcon, copyData, getShareUrl } from "@/utils/helper";
import {
  deleteCloudSong,
  importCloudSong,
  matchCloudSong,
  uploadCloudSong,
  userCloud,
} from "@/api/cloud";
import {
  openCloudMatch,
  openCopySongInfo,
  openDownloadSong,
  openPlaylistAdd,
  openSongInfoEditor,
} from "@/utils/modal";
import { deleteSongs, isLogin } from "@/utils/auth";
import { dailyRecommendDislike } from "@/api/rec";
import { formatSongsList } from "@/utils/format";
import { isElectron } from "@/utils/env";
import { CLOUD_UPLOAD_QUALITY_OPTIONS, meetsCloudUploadQuality } from "@/utils/cloudUploadQuality";
import { sha256Hex } from "@/utils/sha256";

/** 全局防重复提交：多个菜单/批量任务不会并发上传同一歌曲 */
const cloudImportsInProgress = new Set<number>();
/** 云盘删除是写入操作，防止多个确认弹窗并发删除同一首歌 */
const cloudDeletesInProgress = new Set<number>();

/** 歌曲菜单 */
export const useSongMenu = () => {
  const router = useRouter();
  const dataStore = useDataStore();
  const musicStore = useMusicStore();
  const statusStore = useStatusStore();
  const settingStore = useSettingStore();
  const player = usePlayerController();
  const downloadManager = useDownloadManager();
  const localStore = useLocalStore();

  // 删除本地歌曲
  const deleteLocalSong = (song: SongType, emit?: (event: "removeSong", args: any[]) => void) => {
    if (emit === undefined) return;
    if (!song.path) return;
    window.$dialog.warning({
      title: "确认删除",
      content: () =>
        h("div", { style: { marginTop: "20px" } }, [
          h("div", { style: { marginBottom: "10px", opacity: 0.8, fontSize: "12px" } }, song.path),
          h("div", null, [
            `确认从本地磁盘中删除 `,
            h("strong", null, song.name),
            `？该操作无法撤销！`,
          ]),
        ]),
      positiveText: "删除",
      negativeText: "取消",
      onPositiveClick: async () => {
        const result = await window.electron.ipcRenderer.invoke("delete-file", song.path);
        if (result) {
          emit("removeSong", [song.id]);
          const currentPlayList = dataStore.playList;
          const songToRemoveIndex = currentPlayList.findIndex(
            (playSong) => playSong.id === song.id,
          );
          if (songToRemoveIndex !== -1) {
            player.removeSongIndex(songToRemoveIndex);
          }
          window.$message.success(`${song.name} 删除成功`);
        } else {
          window.$message.error(`${song.name} 删除失败，请重试`);
        }
      },
    });
  };

  // 删除云盘歌曲
  const deleteCloudSongData = (song: SongType, index: number) => {
    window.$dialog.warning({
      title: "确认删除",
      content: `确认从云盘中删除 ${song.name}？该操作无法撤销！`,
      positiveText: "删除",
      negativeText: "取消",
      onPositiveClick: async () => {
        if (cloudDeletesInProgress.has(song.id)) {
          window.$message.warning("正在删除该云盘歌曲，请勿重复操作");
          return;
        }
        cloudDeletesInProgress.add(song.id);
        try {
          const result = await deleteCloudSong(song.id);
          if (result?.code === 200) {
            dataStore.cloudPlayList.splice(index, 1);
            dataStore.setCloudPlayList(dataStore.cloudPlayList);
            const currentPlayList = dataStore.playList;
            const songToRemoveIndex = currentPlayList.findIndex(
              (playSong) => playSong.id === song.id,
            );
            if (songToRemoveIndex !== -1) {
              player.removeSongIndex(songToRemoveIndex);
            }
            window.$message.success("删除成功");
          } else {
            window.$message.error("删除未确认，请刷新云盘检查后再决定是否重试");
          }
        } catch {
          window.$message.error("删除请求结果不确定，请刷新云盘确认后再操作");
        } finally {
          cloudDeletesInProgress.delete(song.id);
        }
      },
    });
  };

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /** 试听文件通常约 30s / 很小，拒绝上传避免污染云盘 */
  const MIN_UPLOAD_BYTES = 800_000; // ~0.8MB，低于此按试听处理

  const getCloudSongId = (item: any): number | undefined => {
    const id = Number(item?.simpleSong?.id ?? item?.songInfo?.id ?? item?.id ?? item?.songId);
    return Number.isFinite(id) && id > 0 ? id : undefined;
  };

  /** 查询全部云盘歌曲，避免只看前100首就重复上传（该账号目前超过600首） */
  const getCloudSnapshot = async (full = true) => {
    const pageSize = 200;
    const all: any[] = [];
    let offset = 0;
    const maxPages = full ? 80 : 1;
    for (let page = 0; page < maxPages; page++) {
      const response = await userCloud(pageSize, offset);
      if (response?.code !== 200 || !Array.isArray(response.data)) {
        throw new Error("获取云盘歌曲列表失败，已停止上传以避免重复文件");
      }
      const batch = response.data as any[];
      all.push(...batch);
      offset += batch.length;
      const total = Number(response.count);
      // 上游若声称没有下一页但 count 仍未读完，必须失败关闭，不能漏扫后重复上传
      if (
        full &&
        Number.isFinite(total) &&
        total > offset &&
        (batch.length === 0 || response.hasMore === false)
      ) {
        throw new Error("云盘歌曲列表分页不完整，已停止上传以避免重复文件");
      }
      if (
        batch.length === 0 ||
        response.hasMore === false ||
        (Number.isFinite(total) && total > 0 && offset >= total) ||
        (!Number.isFinite(total) && batch.length < pageSize)
      )
        break;
      if (page === maxPages - 1 && full) {
        throw new Error("云盘歌曲数量超出安全扫描范围，已停止上传");
      }
    }
    return {
      raw: all,
      ids: new Set(
        all.map(getCloudSongId).filter((id): id is number => Number.isFinite(id as number)),
      ),
    };
  };

  /** 刷新云盘缓存时保留全部数据，而不是错误地裁剪为100条 */
  const refreshCloudSongs = async () => {
    const snapshot = await getCloudSnapshot();
    dataStore.setCloudPlayList(formatSongsList(snapshot.raw));
  };

  /** 校验下载内容是否与服务端声纹验证过的完整文件一致 */
  const verifyUnlockAudio = async (
    song: SongType,
    audioBytes: Uint8Array<ArrayBuffer>,
    verifiedSha256?: string,
  ) => {
    if (!verifiedSha256 || !/^[a-f0-9]{64}$/i.test(verifiedSha256)) {
      throw new Error("尚未获得可信的音频指纹验证结果，已拒绝上传");
    }
    const actualHash = await sha256Hex(audioBytes);
    if (actualHash !== verifiedSha256.toLowerCase()) {
      throw new Error("下载文件与声纹验证过的音频不同，已拒绝上传");
    }

    let duration = 0;
    let container = "";
    let bitrate: number | undefined;
    let lossless: boolean | undefined;
    try {
      const { parseBuffer } = await import("music-metadata");
      // 不能信任上游 Content-Type；按文件字节识别真正的MP3/FLAC容器
      const metadata = await parseBuffer(audioBytes, undefined, {
        duration: true,
        skipCovers: true,
      });
      duration = metadata.format.duration ?? 0;
      container = String(metadata.format.container || "").toLowerCase();
      bitrate = metadata.format.bitrate;
      lossless = metadata.format.lossless;
    } catch {
      throw new Error("无法读取下载文件的实际时长，已拒绝上传");
    }
    if (!duration || song.duration <= 0 || Math.abs(duration - song.duration / 1000) > 4.0) {
      throw new Error(
        `音源时长不匹配（实际：${duration.toFixed(1)} 秒，原曲：${(song.duration / 1000).toFixed(1)} 秒），已拒绝上传`,
      );
    }
    // 由实际领取或下载的音频字节确认真实码率/无损属性，不信任URL后缀或音质标签
    if (
      !meetsCloudUploadQuality({ container, bitrate, lossless }, settingStore.cloudUploadQuality)
    ) {
      throw new Error("没有达到所选的手动上传音质，已拒绝上传（不会伪造码率）");
    }
    // 上游有时把 FLAC 错误标为 MP3，上传时以真实容器格式为准
    if (container.includes("flac")) return "flac";
    if (container.includes("mpeg")) return "mp3";
    if (container.includes("wave")) return "wav";
    if (container.includes("mp4")) return "m4a";
    if (container.includes("ogg")) return "ogg";
    return "";
  };
  /** 下载音频并验证其内容，再允许上传至云盘 */
  const downloadUnlockAudioFile = async (song: SongType): Promise<{ file: File; size: number }> => {
    const songManager = useSongManager();
    // 上传独立获取音源，不使用可能已误匹配的本地缓存
    const unlock = await songManager.getUnlockSongUrl(
      song,
      undefined,
      settingStore.cloudUploadQuality,
    );
    if (!unlock.url) {
      throw new Error("没有找到同时符合原曲声纹和所选上传音质的完整音源，已停止上传");
    }

    let audioBytes: Uint8Array<ArrayBuffer>;
    if (isElectron) {
      let bytes: ArrayBuffer | ArrayLike<number> | null = null;
      if (unlock.verifiedAudioToken && unlock.verifiedSha256) {
        try {
          bytes = await window.electron.ipcRenderer.invoke(
            "take-verified-upload-audio",
            unlock.verifiedAudioToken,
            song.id,
            unlock.verifiedSha256,
          );
        } catch {
          // 缓存超时/不可用时沿用原来的安全下载，不重复发起云盘上传
        }
      }
      if (!bytes) {
        // 不记录签名URL/令牌；仅标记回退，便于发现缓存失效导致的额外网络消耗
        console.info(`[CloudUpload] ${song.id} 音频缓存未命中，安全重新下载`);
        bytes = await window.electron.ipcRenderer.invoke("fetch-remote-audio", unlock.url);
      } else {
        console.info(`[CloudUpload] ${song.id} 复用已通过声纹验证的音频字节`);
      }
      audioBytes = new Uint8Array(bytes as ArrayBuffer | ArrayLike<number>);
    } else {
      let response: Response | null = null;
      const customBase = (settingStore.unblockApiServer || "").trim().replace(/\/+$/, "");
      const streamBase = customBase || "/api/unblock";
      if (unlock.verifiedAudioToken && unlock.verifiedSha256) {
        const tokenParams = new URLSearchParams({
          token: unlock.verifiedAudioToken,
          songId: String(song.id),
          sha256: unlock.verifiedSha256,
        });
        const cachedRes = await fetch(`${streamBase}/stream?${tokenParams.toString()}`).catch(
          () => null,
        );
        if (cachedRes?.ok) response = cachedRes;
      }
      if (!response) {
        // Web 端 fetch 读取音频字节必须经流代理；若已是 stream 代理地址则避免双重套娃
        const alreadyProxied =
          unlock.url.startsWith(`${streamBase}/stream?`) ||
          unlock.url.startsWith("/api/unblock/stream?");
        const fetchUrl =
          !alreadyProxied && /^https?:\/\//i.test(unlock.url)
            ? `${streamBase}/stream?url=${encodeURIComponent(unlock.url)}`
            : unlock.url;
        response = await fetch(fetchUrl);
      }
      if (!response.ok) throw new Error("下载解锁文件失败");
      audioBytes = new Uint8Array(await response.arrayBuffer());
    }
    if (audioBytes.byteLength < MIN_UPLOAD_BYTES) {
      throw new Error(
        `解锁文件过小（${(audioBytes.byteLength / 1024).toFixed(0)}KB），疑似试听片段，已拒绝上传`,
      );
    }
    // 无论缓存命中还是网络回退，始终逐字节重核 SHA、时长和真实音质
    const actualType = await verifyUnlockAudio(song, audioBytes, unlock.verifiedSha256);
    if (!actualType) throw new Error("无法识别音频的实际容器格式，已拒绝上传");
    const file = new File([audioBytes], `song_${song.id}.${actualType}`, {
      type: `audio/${actualType === "mp3" ? "mpeg" : actualType}`,
    });
    return { file, size: audioBytes.byteLength };
  };

  /** 只有云盘文件身份可确认时，才纠正新上传歌曲的原曲 ID */
  const matchUploadedCloudSong = async (
    song: SongType,
    file: File,
    beforeSnapshot: Awaited<ReturnType<typeof getCloudSnapshot>>,
    fromCloudImport = false,
  ): Promise<boolean> => {
    const userId = dataStore.userData.userId;
    if (!userId) return false;

    const normalizeFileName = (name: unknown): string =>
      typeof name === "string" ? name.normalize("NFC").trim().toLowerCase() : "";
    const expectedNames = new Set([normalizeFileName(file.name)]);
    if (fromCloudImport) {
      // /cloud/import 使用歌曲名，部分上游会把导入文件后缀固定为 .mp3
      const extension = file.name.split(".").pop() || "mp3";
      expectedNames.add(normalizeFileName(`${song.name}.${extension}`));
      expectedNames.add(normalizeFileName(`${song.name}.mp3`));
    }

    for (let attempt = 0; attempt < 8; attempt++) {
      if (attempt > 0) await wait(1500);
      // 新上传的文件位于云盘前列，只需扫描最新一页；上传前基线必须包含全部歌曲
      const afterSnapshot = await getCloudSnapshot(false);
      const addedSongs = afterSnapshot.raw.filter((item: any) => {
        const cloudSongId = getCloudSongId(item);
        return cloudSongId && !beforeSnapshot.ids.has(cloudSongId);
      });

      // 仅相同文件大小可能误认并发上传的其他歌曲，必须同时核对文件身份
      const candidates = addedSongs.filter((item: any) => {
        if (Number(item?.fileSize) !== file.size) return false;
        if (getCloudSongId(item) === song.id) return true;
        const name = normalizeFileName(item?.fileName ?? item?.filename);
        return name !== "" && expectedNames.has(name);
      });
      const cloudSong = candidates.length === 1 ? candidates[0] : undefined;
      const cloudSongId = getCloudSongId(cloudSong);
      if (!cloudSongId) continue;

      if (cloudSongId === song.id) {
        await refreshCloudSongs().catch(() => {});
        return true;
      }
      const matchResult = await matchCloudSong(userId, cloudSongId, song.id);
      if (matchResult?.code === 200) {
        await refreshCloudSongs().catch(() => {});
        return true;
      }
      // 匹配是非幂等写操作。非200/未知结果不能在后续轮询中再次提交
      await refreshCloudSongs().catch(() => {});
      return false;
    }

    await refreshCloudSongs().catch(() => {});
    return false;
  };

  /** MD5去重命中但网易云拒绝归档时，走已有云盘秒传接口，不重新POST音频 */
  const importExistingCloudAudio = async (song: SongType, file: File) => {
    const { default: md5Hash } = await import("md5");
    const { parseBuffer } = await import("music-metadata");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const md5 = md5Hash(bytes);
    const metadata = await parseBuffer(bytes, undefined, { skipCovers: true });
    // /cloud/import 要求 kbps；普通 /cloud 上传的码率单位是 bps
    const bitrateBps = metadata.format.bitrate || (file.size * 8) / (song.duration / 1000);
    const bitrate = Math.floor(bitrateBps / 1000);
    if (!Number.isFinite(bitrate) || bitrate <= 0) {
      throw new Error("无法确认秒传文件的实际码率，已停止云盘导入");
    }
    const artist = Array.isArray(song.artists)
      ? song.artists.map((item) => item.name).join(" / ")
      : String(song.artists || "");
    const album = typeof song.album === "string" ? song.album : song.album?.name || "";
    return importCloudSong(
      song.name,
      file.name.split(".").pop() || "mp3",
      file.size,
      bitrate,
      md5,
      song.id,
      artist,
      album,
    );
  };

  type CloudUploadOutcome = "already" | "matched" | "unmatched";

  /** 云盘上传非幂等：网络响应丢失后绝不能自动重传同一文件 */
  const uploadAndMatchSong = async (
    song: SongType,
    sharedSnapshot?: Awaited<ReturnType<typeof getCloudSnapshot>>,
  ): Promise<CloudUploadOutcome> => {
    if (cloudImportsInProgress.has(song.id)) throw new Error("该歌曲正在上传，请勿重复提交");
    cloudImportsInProgress.add(song.id);
    try {
      const beforeSnapshot = sharedSnapshot ?? (await getCloudSnapshot());
      if (beforeSnapshot.ids.has(song.id)) return "already";

      const { file } = await downloadUnlockAudioFile(song);
      let result: any;
      try {
        result = await uploadCloudSong(file, true);
      } catch (error) {
        const response = (
          error as { response?: { data?: { errorCode?: string; code?: number; msg?: string } } }
        )?.response?.data;
        const rawMsg = typeof response?.msg === "string" ? response.msg : "";
        // 同时兼容 Electron 409 归一化错误码与 Docker/Web 直连 NCM 的原始 404 归档失败响应
        const canImportExisting =
          response?.errorCode === "CLOUD_DEDUP_ARCHIVE_FAILED" ||
          (response?.code === 404 &&
            /uploadStatus:\s*9\b/.test(rawMsg) &&
            /objectKey:\s*null\b/i.test(rawMsg));
        let alreadyMatched = false;
        try {
          alreadyMatched = await matchUploadedCloudSong(song, file, beforeSnapshot);
        } catch {
          throw new Error("无法确认云盘是否已有文件，已停止后续写入以避免重复上传");
        }
        if (alreadyMatched) {
          beforeSnapshot.ids.add(song.id);
          return "matched";
        }
        if (canImportExisting) {
          const imported = await importExistingCloudAudio(song, file).catch(() => {
            // 秒传请求未知状态不可再次写入，且不得透传上游可能包含签名URL的异常
            throw new Error("云盘秒传状态不确定，请刷新云盘核对后再决定是否重试");
          });
          if (imported?.code !== 200) {
            throw new Error("云盘秒传未确认成功，请刷新云盘核对后再决定是否重试");
          }
          // 秒传成功后若云盘列表/匹配请求超时，不得误报秒传失败
          const matched = await matchUploadedCloudSong(song, file, beforeSnapshot, true).catch(
            () => false,
          );
          if (matched) beforeSnapshot.ids.add(song.id);
          return matched ? "matched" : "unmatched";
        }
        // Axios 或上游异常消息可能包含签名URL/登录参数，不向界面透传原始异常
        throw new Error("上传请求状态不确定，请先检查云盘再决定是否重试");
      }
      if (result?.code !== 200 && result?.code !== 201) {
        if (await matchUploadedCloudSong(song, file, beforeSnapshot).catch(() => false)) {
          beforeSnapshot.ids.add(song.id);
          return "matched";
        }
        // 上游业务错误文案也可能包含请求参数，只显示固定且不暗示安全重传的提示
        throw new Error("上传未确认成功，已停止自动重传，请先核对云盘");
      }
      // HTTP 上传已成功，后续匹配失败只能提示待确认，避免用户因误报而重复上传
      const matched = await matchUploadedCloudSong(song, file, beforeSnapshot).catch(() => false);
      if (matched) beforeSnapshot.ids.add(song.id);
      return matched ? "matched" : "unmatched";
    } finally {
      cloudImportsInProgress.delete(song.id);
    }
  };

  // 导入至云盘（右键手动）
  const importSongToCloud = async (song: SongType) => {
    if (!song?.id) return;
    if (isLogin() !== 1) {
      window.$message.warning("请先登录");
      return;
    }

    const loadingMessage = window.$message.loading("正在解锁并上传至云盘...", { duration: 0 });
    try {
      const outcome = await uploadAndMatchSong(song);
      if (outcome === "already") {
        window.$message.info("这首歌已经在云盘中，无需重复上传");
      } else if (outcome === "matched") {
        window.$message.success("云盘上传成功，已匹配原曲");
      } else {
        window.$message.warning("文件已上传，但尚未确认歌曲匹配，请到云盘检查");
      }
    } catch (error) {
      // Axios异常包含请求Cookie，只记录安全的错误文本
      console.error("上传至云盘失败：", error instanceof Error ? error.message : "未知错误");
      window.$message.error(error instanceof Error ? error.message : "上传失败，请重试");
    } finally {
      loadingMessage.destroy();
    }
  };

  // 每日推荐 - 不感兴趣
  const dislikeSong = async (song: SongType, index: number) => {
    if (!song?.id) return;
    const loadingMessage = window.$message.loading("正在不感兴趣...", { duration: 0 });
    try {
      const result = await dailyRecommendDislike(song.id);
      loadingMessage.destroy();
      if (result.code === 200) {
        const currentList = [...musicStore.dailySongsData.list];
        currentList.splice(index, 1);
        if (result.data) {
          const formattedSong = formatSongsList([result.data])[0];
          currentList.splice(index, 0, formattedSong);
        }
        musicStore.dailySongsData = {
          list: currentList,
          timestamp: Date.now(),
        };
        window.$message.success("已标记为不感兴趣");
      } else {
        window.$message.error("操作失败，请重试");
      }
    } catch (error) {
      loadingMessage.destroy();
      window.$message.error("操作失败，请重试");
      console.error("不感兴趣操作失败：", error);
    }
  };

  // 判断两首歌是否相同
  const isSameSong = (song1: SongType, song2: SongType): boolean => {
    if (song1.id != null && song2.id != null) {
      return song1.id === song2.id;
    }
    if (song1.path && song2.path) {
      return song1.path === song2.path;
    }
    return false;
  };

  // 生成菜单选项
  const getMenuOptions = (
    song: SongType,
    index: number = -1,
    playListId: number = 0,
    isDailyRecommend: boolean = false,
    emit?: (event: "removeSong", args: any[]) => void,
  ): DropdownOption[] => {
    const userPlaylistsData = dataStore.userLikeData.playlists?.filter(
      (pl) => pl.userId === dataStore.userData.userId,
    );
    const type = song.type || "song";
    const isHasMv = !!song?.mv && song.mv !== 0;
    const isCloud = router.currentRoute.value.name === "cloud";
    const isLocal = !!song?.path;
    const isLoginNormal = isLogin() === 1;
    const isCurrent = isSameSong(musicStore.playSong, song);
    const isLocalPlaylist = localStore.isLocalPlaylist(playListId);
    const isUserPlaylist =
      (!!playListId && userPlaylistsData.some((pl) => pl.id === playListId)) || isLocalPlaylist;
    const isDownloading = dataStore.downloadingSongs.some((item) => item.song.id === song.id);

    return [
      {
        key: "play",
        label: "立即播放",
        show: settingStore.contextMenuOptions.play,
        props: {
          onClick: () => player.addNextSong(song, true),
        },
        icon: renderIcon("Play", { size: 18 }),
      },
      {
        key: "play-next",
        label: "下一首播放",
        show: settingStore.contextMenuOptions.playNext && !isCurrent && !statusStore.personalFmMode,
        props: {
          onClick: () => player.addNextSong(song, false),
        },
        icon: renderIcon("PlayNext", { size: 18 }),
      },
      {
        key: "playlist-add",
        label: "添加到歌单",
        show: settingStore.contextMenuOptions.addToPlaylist && type !== "streaming",
        props: {
          onClick: () => openPlaylistAdd([song], isLocal),
        },
        icon: renderIcon("AddList", { size: 18 }),
      },
      {
        key: "mv",
        label: "观看 MV",
        show: settingStore.contextMenuOptions.mv && type === "song" && isHasMv,
        props: {
          onClick: () => router.push({ name: "video", query: { id: song.mv, type: "mv" } }),
        },
        icon: renderIcon("Video", { size: 18 }),
      },
      {
        key: "comment",
        label: "查看评论",
        show: !isLocal && type !== "streaming",
        props: {
          onClick: () => {
            const commentType = type === "radio" ? 4 : 0;
            router.push({ name: "comment", query: { id: song.id, type: commentType } });
          },
        },
        icon: renderIcon("Message", { size: 18 }),
      },
      {
        key: "line-1",
        type: "divider",
        show:
          settingStore.contextMenuOptions.play ||
          settingStore.contextMenuOptions.playNext ||
          settingStore.contextMenuOptions.addToPlaylist ||
          settingStore.contextMenuOptions.mv,
      },
      {
        key: "dislike",
        label: "不感兴趣",
        show: settingStore.contextMenuOptions.dislike && isDailyRecommend && isLoginNormal,
        props: {
          onClick: () => dislikeSong(song, index),
        },
        icon: renderIcon("HeartBroken"),
      },
      {
        key: "more",
        label: "更多操作",
        show: settingStore.contextMenuOptions.more,
        icon: renderIcon("Menu", { size: 18 }),
        children: [
          {
            key: "code-name",
            label: `复制${type === "song" ? "歌曲" : type === "streaming" ? "流媒体" : "节目"}名称`,
            show: settingStore.contextMenuOptions.copyName,
            props: {
              onClick: () => copyData(song.name),
            },
            icon: renderIcon("Copy", { size: 18 }),
          },
          {
            key: "code-id",
            label: `复制${type === "song" ? "歌曲" : type === "streaming" ? "流媒体" : "节目"} ID`,
            show: !isLocal,
            props: {
              onClick: () => copyData(song.id),
            },
            icon: renderIcon("Copy", { size: 18 }),
          },
          {
            key: "copy-song-info",
            label: "复制更多信息",
            show: !isLocal && type === "song",
            props: {
              onClick: () => openCopySongInfo(song.id),
            },
            icon: renderIcon("FormatList", { size: 18 }),
          },
          {
            key: "share",
            label: `分享${type === "song" ? "歌曲" : "节目"}链接`,
            show: !isLocal && type !== "streaming",
            props: {
              onClick: () => copyData(getShareUrl(type, song.id), "已复制分享链接到剪贴板"),
            },
            icon: renderIcon("Share", { size: 18 }),
          },
          {
            key: "line-2",
            type: "divider",
            show: settingStore.contextMenuOptions.musicTagEditor && isLocal,
          },
          {
            key: "meta-edit",
            label: "音乐标签编辑",
            show: settingStore.contextMenuOptions.musicTagEditor && isLocal,
            props: {
              onClick: () => {
                if (song.path) openSongInfoEditor(song);
              },
            },
            icon: renderIcon("EditNote", { size: 20 }),
          },
        ],
      },
      {
        key: "line-two",
        type: "divider",
        show: settingStore.contextMenuOptions.dislike || settingStore.contextMenuOptions.more,
      },
      {
        key: "cloud-import",
        label: `导入至云盘（${CLOUD_UPLOAD_QUALITY_OPTIONS.find((option) => option.value === settingStore.cloudUploadQuality)?.label.split("（")[0] || "高品质"}）`,
        show:
          settingStore.contextMenuOptions.cloudImport &&
          !isCloud &&
          isLoginNormal &&
          type === "song" &&
          !isLocal,
        props: {
          onClick: () => importSongToCloud(song),
        },
        icon: renderIcon("Cloud"),
      },
      {
        key: "cloud-import-quality",
        label: "选择云盘上传音质",
        show:
          settingStore.contextMenuOptions.cloudImport &&
          !isCloud &&
          isLoginNormal &&
          type === "song" &&
          !isLocal,
        children: CLOUD_UPLOAD_QUALITY_OPTIONS.map((option) => ({
          key: `cloud-quality-${option.value}`,
          label: `${settingStore.cloudUploadQuality === option.value ? "✓ " : ""}${option.label}`,
          props: { onClick: () => (settingStore.cloudUploadQuality = option.value) },
        })),
      },
      {
        key: "delete-playlist",
        label: "从歌单中删除",
        show:
          settingStore.contextMenuOptions.deleteFromPlaylist &&
          emit !== undefined &&
          isUserPlaylist &&
          (isLocalPlaylist || isLoginNormal) &&
          !isCloud,
        props: {
          onClick: () =>
            deleteSongs(playListId!, [song.id], {
              callback: () => emit?.("removeSong", [song.id]),
              songName: song.name,
            }),
        },
        icon: renderIcon("Delete"),
      },
      {
        key: "delete-cloud",
        label: "从云盘中删除",
        show: settingStore.contextMenuOptions.deleteFromCloud && isCloud,
        props: {
          onClick: () => deleteCloudSongData(song, index),
        },
        icon: renderIcon("Delete"),
      },
      {
        key: "delete-local",
        label: "从本地磁盘中删除",
        show:
          settingStore.contextMenuOptions.deleteFromLocal &&
          emit !== undefined &&
          isLocal &&
          !isCurrent,
        props: {
          onClick: () => deleteLocalSong(song, emit),
        },
        icon: renderIcon("Delete"),
      },
      {
        key: "open-folder",
        label: "打开歌曲所在目录",
        show: settingStore.contextMenuOptions.openFolder && isLocal,
        props: {
          onClick: () => window.electron.ipcRenderer.send("open-folder", song.path),
        },
        icon: renderIcon("SnippetFolder"),
      },
      {
        key: "cloud-match",
        label: "云盘歌曲纠正",
        show: settingStore.contextMenuOptions.cloudMatch && isCloud,
        props: {
          onClick: () => openCloudMatch(song?.id, index),
        },
        icon: renderIcon("AutoFix"),
      },
      {
        key: "wiki",
        label: "音乐百科",
        show: settingStore.contextMenuOptions.wiki && type === "song" && !isLocal,
        props: {
          onClick: () => router.push({ name: "song-wiki", query: { id: song.id } }),
        },
        icon: renderIcon("Info"),
      },
      {
        key: "search",
        label: "同名搜索",
        show: settingStore.contextMenuOptions.search && settingStore.useOnlineService,
        props: {
          onClick: () => router.push({ name: "search", query: { keyword: song.name } }),
        },
        icon: renderIcon("Search"),
      },
      {
        key: "download",
        label: "下载歌曲",
        show:
          settingStore.contextMenuOptions.download &&
          statusStore.isDeveloperMode &&
          !isLocal &&
          type === "song" &&
          !isDownloading,
        props: { onClick: () => openDownloadSong(song) },
        icon: renderIcon("Download"),
      },
      {
        key: "retry-download",
        label: "重试下载",
        show:
          settingStore.contextMenuOptions.download && statusStore.isDeveloperMode && isDownloading,
        props: { onClick: () => downloadManager.retryDownload(song.id) },
        icon: renderIcon("Refresh"),
      },
    ];
  };

  /**
   * 批量导入歌曲到云盘
   * 原逻辑：先 getOnlineUrl，能免费完整播放则跳过；否则 unlock 完整文件 → 上传 → match
   * @returns 失败的歌曲列表
   */
  const batchImportSongsToCloud = async (songs: SongType[]): Promise<SongType[]> => {
    if (isLogin() !== 1) {
      window.$message.warning("请先登录");
      return [];
    }

    const targetSongs = songs.filter(
      (song) => song?.id && (song.type || "song") === "song" && !song.path && !song.pc,
    );

    if (!targetSongs.length) {
      window.$message.info("没有需要上传至云盘的歌曲");
      return [];
    }

    const songManager = useSongManager();
    const loadingMessage = window.$message.loading("正在读取云盘基线...", {
      duration: 0,
    });
    let batchSnapshot: Awaited<ReturnType<typeof getCloudSnapshot>>;
    try {
      // 批量任务复用单次全量云盘基线，避免每首重扫数百首触发网易云限流
      batchSnapshot = await getCloudSnapshot(true);
    } catch (error) {
      loadingMessage.destroy();
      window.$message.error(
        error instanceof Error ? error.message : "获取云盘歌曲列表失败，已停止批量上传",
      );
      return targetSongs;
    }

    let successCount = 0;
    let unconfirmedCount = 0;
    const failedSongs: SongType[] = [];
    let lastErrorReason = "";
    let skipCount = 0;
    let skipExistingCount = 0;

    for (const [index, song] of targetSongs.entries()) {
      try {
        if (batchSnapshot.ids.has(song.id)) {
          skipExistingCount++;
          continue;
        }
        loadingMessage.content = `正在检查 ${index + 1}/${targetSongs.length}：${song.name}`;
        const { url, isTrial } = await songManager.getOnlineUrl(song.id, !!song.pc);

        // 能直接免费播放的歌不上传
        if (url && !isTrial) {
          skipCount++;
          continue;
        }

        loadingMessage.content = `正在上传 ${index + 1}/${targetSongs.length}：${song.name}`;
        const outcome = await uploadAndMatchSong(song, batchSnapshot);
        if (outcome === "matched") successCount++;
        else if (outcome === "already") skipExistingCount++;
        else unconfirmedCount++;
      } catch (error) {
        failedSongs.push(song);
        const errMsg = error instanceof Error ? error.message : String(error);
        lastErrorReason = errMsg;
        console.error(`[批量上传] 失败 [${song.name}](ID:${song.id})：`, errMsg);
      }
    }

    loadingMessage.destroy();

    const summary = [
      `成功 ${successCount} 首`,
      unconfirmedCount ? `匹配未确认 ${unconfirmedCount} 首` : "",
      failedSongs.length ? `失败 ${failedSongs.length} 首` : "",
      skipCount ? `跳过 ${skipCount} 首可免费播放歌曲` : "",
      skipExistingCount ? `跳过 ${skipExistingCount} 首云盘已有歌曲` : "",
    ]
      .filter(Boolean)
      .join("，");

    const reasonSuffix =
      failedSongs.length && lastErrorReason ? `（最近原因：${lastErrorReason}）` : "";

    window.$message[failedSongs.length || unconfirmedCount ? "warning" : "success"](
      `批量上传完成：${summary}${reasonSuffix}`,
    );

    return failedSongs;
  };

  return { getMenuOptions, batchImportSongsToCloud };
};
