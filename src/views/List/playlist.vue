<!-- 歌单列表 -->
<template>
  <div class="playlist-list">
    <ListDetail
      :detail-data="detailData?.id === playlistId ? detailData : null"
      :list-data="detailData?.id === playlistId ? listData : []"
      :loading="showLoading"
      :list-scrolling="listScrolling"
      :search-value="searchValue"
      :config="listConfig"
      :play-button-text="playButtonText"
      :more-options="moreOptions"
      :hide-comment-tab="isLocalPlaylist || detailData?.privacy === 10"
      @update:search-value="handleSearchUpdate"
      @play-all="playAllSongs"
      @tab-change="handleTabChange"
    >
      <template #action-buttons>
        <n-button
          v-if="isUserPlaylist || isLikePlaylist"
          :focusable="false"
          strong
          secondary
          round
          @click="updatePlaylist"
        >
          <template #icon>
            <SvgIcon name="EditNote" />
          </template>
          编辑歌单
        </n-button>
        <n-button
          v-if="(isUserPlaylist || isLikePlaylist) && !isLocalPlaylist && paidSongCount > 0"
          :focusable="false"
          strong
          secondary
          round
          type="warning"
          :loading="detectingPaid"
          :disabled="uploadingPaid"
          @click="!uploadingPaid && detectAndUploadPaidSongs()"
        >
          <template #icon>
            <SvgIcon name="Cloud" />
          </template>
          {{
            uploadingPaid ? `上传中... (${paidSongCount})` : `付费歌曲 (${paidSongCount}) → 云盘`
          }}
        </n-button>
        <n-button
          v-if="
            (isUserPlaylist || isLikePlaylist) &&
            !isLocalPlaylist &&
            paidSongCount === 0 &&
            !uploadingPaid
          "
          :focusable="false"
          strong
          secondary
          round
          :loading="detectingPaid"
          @click="() => detectPaidSongs()"
        >
          <template #icon>
            <SvgIcon name="Search" />
          </template>
          检测付费歌曲
        </n-button>
        <n-button
          v-if="!(isUserPlaylist || isLikePlaylist)"
          :focusable="false"
          strong
          secondary
          round
          @click="toLikePlaylist(playlistId, !isLikePlaylist)"
        >
          <template #icon>
            <SvgIcon :name="isLikePlaylist ? 'Favorite' : 'FavoriteBorder'" />
          </template>
          {{ isLikePlaylist ? "取消收藏" : "收藏歌单" }}
        </n-button>
        <n-tooltip v-if="(isUserPlaylist || isLikePlaylist) && !isLocalPlaylist">
          <template #trigger>
            <n-button
              quaternary
              circle
              :type="serverAutoDetectEnabled ? 'primary' : 'default'"
              :loading="togglingAutoDetect"
              @click="toggleServerAutoDetect"
              style="margin-left: 2px"
            >
              <template #icon>
                <SvgIcon :name="serverAutoDetectEnabled ? 'AutoFix' : 'Cloud'" />
              </template>
            </n-button>
          </template>
          服务端自动检测：{{
            serverAutoDetectEnabled ? "已开启 — 后台自动检测新增付费歌曲" : "开启后服务端自动检测"
          }}
        </n-tooltip>
      </template>
    </ListDetail>
    <!-- 歌曲列表 -->
    <template v-if="currentTab === 'songs'">
      <SongList
        v-if="!searchValue || searchData?.length"
        :data="detailData?.id === playlistId ? displayData : []"
        :loading="loading"
        :height="songListHeight"
        :playListId="playlistId"
        :draggable="canDragSort"
        :doubleClickAction="searchData?.length ? 'add' : 'all'"
        @scroll="handleListScroll"
        @removeSong="removeSong"
        @reorder="handleReorder"
      />
      <n-empty
        v-else
        :description="`搜不到关于 ${searchValue} 的任何歌曲呀`"
        style="margin-top: 60px"
        size="large"
      >
        <template #icon>
          <SvgIcon name="SearchOff" />
        </template>
      </n-empty>
    </template>
    <!-- 评论 -->
    <ListComment
      v-show="currentTab === 'comments'"
      :id="playlistId"
      :type="2"
      :height="songListHeight"
    />
  </div>
</template>

<script setup lang="ts">
import type { DropdownOption, MessageReactive } from "naive-ui";
import { SongType } from "@/types/main";
import { songDetail } from "@/api/song";
import {
  playlistDetail,
  playlistAllSongs,
  deletePlaylist,
  updatePlaylistPrivacy,
  songOrderUpdate,
} from "@/api/playlist";
import { formatCoverList, formatSongsList } from "@/utils/format";
import { renderIcon, copyData, getShareUrl } from "@/utils/helper";
import { getCookie } from "@/utils/cookie";
import { autoDetectFetch } from "@/utils/autoDetectApi";
import { isLogin, toLikePlaylist, updateUserLikePlaylist } from "@/utils/auth";
import { useDataStore, useLocalStore, useStatusStore } from "@/stores";
import { openBatchList, openUpdatePlaylist } from "@/utils/modal";
import { useListDetail } from "@/composables/List/useListDetail";
import { useListSearch } from "@/composables/List/useListSearch";
import { useListScroll } from "@/composables/List/useListScroll";
import { useListActions } from "@/composables/List/useListActions";
import { useListDataCache, type ListCacheData } from "@/composables/List/useListDataCache";
import { useSongMenu } from "@/composables/useSongMenu";
import { useSongManager } from "@/core/player/SongManager";

const router = useRouter();
const dataStore = useDataStore();
const localStore = useLocalStore();
const statusStore = useStatusStore();

const {
  detailData,
  listData,
  loading,
  getSongListHeight,
  setDetailData,
  setListData,
  appendListData,
  setLoading,
} = useListDetail();
const { searchValue, searchData, displayData, clearSearch, performSearch } =
  useListSearch(listData);
const { listScrolling, handleListScroll, resetScroll } = useListScroll();
const { playAllSongs: playAllSongsAction } = useListActions();
const { saveCache, loadCache, checkNeedsUpdate } = useListDataCache();
const { batchImportSongsToCloud } = useSongMenu();

// 付费歌曲检测
const detectingPaid = ref(false);
const uploadingPaid = ref(false);
const paidSongCount = ref(0);
const paidSongs = ref<SongType[]>([]);
const paidDetectUserId = ref<number | null>(null);

// 服务端自动检测
const serverAutoDetectEnabled = ref(false);
const togglingAutoDetect = ref(false);

const checkServerAutoDetect = async () => {
  try {
    const configRes = await autoDetectFetch("/config");
    if (!configRes.ok) {
      serverAutoDetectEnabled.value = false;
      return;
    }
    const config = await configRes.json();
    if (config.code === 200) {
      serverAutoDetectEnabled.value =
        config.data.enabled && config.data.playlists?.includes(playlistId.value);
    }
  } catch {
    serverAutoDetectEnabled.value = false;
  }
};

const toggleServerAutoDetect = async () => {
  togglingAutoDetect.value = true;
  try {
    // 读取当前配置
    const configRes = await autoDetectFetch("/config");
    if (configRes.status === 401) {
      window.$message.warning("请先在设置页填写服务端自动检测 API Key");
      return;
    }
    const configData = await configRes.json();
    if (configData.code !== 200) return;

    const playlists = configData.data.playlists || [];
    const hasPlaylist = playlists.includes(playlistId.value);
    const newPlaylists = hasPlaylist
      ? playlists.filter((id) => id !== playlistId.value)
      : [...playlists, playlistId.value];

    const payload: Record<string, unknown> = {
      enabled: true,
      playlists: newPlaylists,
    };
    const musicU = getCookie("MUSIC_U");
    if (musicU) {
      payload.cookie = `MUSIC_U=${musicU}; __csrf=${getCookie("__csrf") || ""}; NMTID=${getCookie("NMTID") || ""}; os=pc;`;
    }

    // 保存配置
    const saveRes = await autoDetectFetch("/config", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const saveData = await saveRes.json();
    if (saveData.code === 200) {
      serverAutoDetectEnabled.value = !hasPlaylist;
      window.$message.success(hasPlaylist ? "已关闭该歌单自动检测" : "已开启该歌单自动检测");
    } else {
      window.$message.error(saveData.message || "保存失败");
    }
  } catch {
    window.$message.error("操作失败，请检查服务");
  } finally {
    togglingAutoDetect.value = false;
  }
};

// 歌单 ID
const oldPlaylistId = ref<number>(0);
const playlistId = computed<number>(() => Number(router.currentRoute.value.query.id as string));

// 当前正在请求的歌单 ID，用于防止竞态条件
const currentRequestId = ref<number>(0);

// 加载提示
const loadingMsg = ref<MessageReactive | null>(null);

// 列表高度
const songListHeight = computed(() => getSongListHeight(listScrolling.value));

// 当前 tab
const currentTab = ref<"songs" | "comments">("songs");

// 是否为本地歌单
const isLocalPlaylist = computed(() => {
  return localStore.isLocalPlaylist(playlistId.value);
});

// 是否为用户歌单
const isUserPlaylist = computed(() => {
  if (isLocalPlaylist.value) return true;
  // 自建歌单 或 "我喜欢"歌单
  if (detailData.value?.creator?.id === dataStore.userData?.userId) return true;
  if (isLikePlaylist.value) return true;
  return false;
});

// 是否处于收藏歌单
const isLikePlaylist = computed(() => {
  return dataStore.userLikeData.playlists.some((playlist) => playlist.id === detailData.value?.id);
});

// 是否可拖拽排序（用户自建歌单 + 默认排序 + 非搜索模式）
const canDragSort = computed(() => {
  return isUserPlaylist.value && !searchValue.value && statusStore.listSortField === "default";
});

// 是否处于歌单页面
const isPlaylistPage = computed<boolean>(() => router.currentRoute.value.name === "playlist");

// 是否为相同歌单
const isSamePlaylist = computed<boolean>(() => oldPlaylistId.value === playlistId.value);

// 列表配置
const listConfig = computed(() => ({
  titleType: "normal" as const,
  showCoverMask: true,
  showPlayCount: !isLocalPlaylist.value,
  showArtist: false,
  showCreator: !isLocalPlaylist.value,
  showCount: false,
  searchAlign: "center" as const,
}));

// 是否显示加载状态
const showLoading = computed(() => listData.value.length === 0 && loading.value);

// 播放按钮文本
const playButtonText = computed(() => {
  if (showLoading.value) {
    if (isSamePlaylist.value) {
      return "更新中...";
    }
    const loaded =
      listData.value.length === (detailData.value?.count || 0) ? 0 : listData.value.length;
    return `加载中... (${loaded}/${detailData.value?.count || 0})`;
  }
  return "播放";
});

// 更多操作
const moreOptions = computed<DropdownOption[]>(() => [
  {
    label: "刷新缓存",
    key: "refresh",
    show: !isLocalPlaylist.value,
    props: {
      onClick: () => getPlaylistDetail(playlistId.value, { getList: true, refresh: true }),
    },
    icon: renderIcon("Refresh"),
  },
  {
    label: "公开隐私歌单",
    key: "privacy",
    show: !isLocalPlaylist.value && detailData.value?.privacy === 10,
    props: { onClick: openPrivacy },
    icon: renderIcon("ListLockOpen"),
  },
  {
    label: "删除歌单",
    key: "delete",
    show: isUserPlaylist.value,
    props: {
      onClick: () => toDeletePlaylist(),
    },
    icon: renderIcon("Delete"),
  },
  {
    label: "批量操作",
    key: "batch",
    props: {
      onClick: () =>
        openBatchList(
          displayData.value,
          isLocalPlaylist.value,
          isUserPlaylist.value ? playlistId.value : undefined,
        ),
    },
    icon: renderIcon("Batch"),
  },
  {
    label: "复制分享链接",
    key: "copy",
    show: !isLocalPlaylist.value,
    props: {
      onClick: () => copyData(getShareUrl("playlist", playlistId.value), "已复制分享链接到剪贴板"),
    },
    icon: renderIcon("Share"),
  },
  {
    label: "打开源页面",
    key: "open",
    show: !isLocalPlaylist.value,
    props: {
      onClick: () => {
        window.open(`https://music.163.com/#/playlist?id=${playlistId.value}`);
      },
    },
    icon: renderIcon("Link"),
  },
]);

// 获取歌单基础信息
const getPlaylistDetail = async (
  id: number,
  options: { getList: boolean; refresh: boolean } = { getList: true, refresh: false },
) => {
  if (!id) return;
  // 设置当前请求的歌单 ID，用于防止竞态条件
  currentRequestId.value = id;
  // 设置加载状态
  setLoading(true);
  const { getList, refresh } = options;
  // 清空数据
  clearSearch();
  if (!refresh && detailData.value?.id !== id) resetPlaylistData(getList);
  // 等待本地歌单加载
  if (id.toString().length === 16 && !localStore.isInitialized) {
    try {
      await localStore.readLocalPlaylists();
    } catch (e) {
      window.$message.error("获取本地歌单失败");
      console.error("Failed to init local playlists", e);
    }
  }
  // 判断是否为本地歌单，本地歌单 ID 为 16 位
  const isLocal = localStore.isLocalPlaylist(id);
  // 本地歌单
  if (isLocal) handleLocalPlaylist(id);
  // 在线歌单
  else {
    try {
      await handleOnlinePlaylist(id, getList, refresh);
    } catch (error) {
      console.error("Failed to load playlist", error);
      window.$message.error("获取歌单详情失败");
      setLoading(false);
      router.push("/");
    }
  }
};

// 重置歌单数据
const resetPlaylistData = (getList: boolean) => {
  setDetailData(null);
  paidSongCount.value = 0;
  paidSongs.value = [];
  uploadingPaid.value = false;
  paidDetectUserId.value = null;
  if (getList) {
    setListData([]);
    resetScroll();
  }
};

// 获取本地歌单
const handleLocalPlaylist = (id: number) => {
  const result = localStore.getLocalPlaylistDetail(id);
  if (!result) {
    window.$message.error("本地歌单不存在");
    setLoading(false);
    return;
  }
  const { playlist, songs } = result;
  // 获取封面：优先使用歌单封面，否则取第一首歌曲的封面
  let cover = playlist.cover;
  if (!cover && songs.length > 0) {
    cover = songs[0].cover;
  }
  // 转换为 CoverType 格式
  setDetailData({
    id: playlist.id,
    name: playlist.name,
    cover: cover || "/images/album.jpg?asset",
    description: playlist.description,
    count: playlist.songs.length,
    createTime: playlist.createTime,
    updateTime: playlist.updateTime,
  });
  setListData(songs);
  setLoading(false);
};

// 获取在线歌单
const handleOnlinePlaylist = async (id: number, getList: boolean, refresh: boolean) => {
  // 1. 尝试读取缓存
  if (!refresh && getList) {
    const cached = await loadCache("playlist", id);
    if (cached) {
      setDetailData(cached.detail);
      setListData(cached.songs);
      setLoading(false);

      // 后台检查更新
      backgroundCheck(id, cached);
      return;
    }
  }

  // 获取歌单详情
  const detail = await playlistDetail(id);
  // 检查是否仍然是当前请求的歌单
  if (currentRequestId.value !== id) return;
  setDetailData(formatCoverList(detail.playlist)[0]);
  const count = detailData.value?.count || 0;
  // 不需要获取列表或无歌曲
  if (!getList || count === 0) {
    setLoading(false);
    return;
  }
  // 如果已登录且歌曲数量少于 800，直接加载所有歌曲
  if (isLogin() === 1 && count === detail.privileges?.length && count < 800) {
    const ids = detail.privileges.map((song: any) => song.id as number);
    const result = await songDetail(ids);
    // 检查是否仍然是当前请求的歌单
    if (currentRequestId.value !== id) return;
    const songs = formatSongsList(result.songs);
    setListData(songs);
    // 保存缓存
    saveCache("playlist", id, detailData.value!, songs);
  } else {
    if (!refresh) setListData([]);
    await getPlaylistAllSongs(id, count, refresh);
  }
  // 检查是否仍然是当前请求的歌单
  if (currentRequestId.value !== id) return;
  setLoading(false);
};

// 后台检查更新
const backgroundCheck = async (id: number, cached: ListCacheData) => {
  try {
    const detail = await playlistDetail(id);
    if (currentRequestId.value !== id) return;

    const latestDetail = formatCoverList(detail.playlist)[0];

    if (checkNeedsUpdate(cached, latestDetail)) {
      console.log("Cache expired, refreshing...");
      handleOnlinePlaylist(id, true, true);
    }
  } catch (e) {
    console.error("Background check failed", e);
  }
};

// 获取歌单全部歌曲
const getPlaylistAllSongs = async (
  id: number,
  count: number,
  // 是否为刷新列表
  refresh: boolean = false,
) => {
  setLoading(true);
  // 加载提示
  loadingMsgShow(!refresh, count);
  // 循环获取
  let offset: number = 0;
  const limit: number = 500;
  const listDataArray: SongType[] = [];
  do {
    // 检查是否仍然是当前请求的歌单
    if (currentRequestId.value !== id) {
      loadingMsgShow(false);
      return;
    }
    const result = await playlistAllSongs(id, limit, offset);
    // 再次检查是否仍然是当前请求的歌单（请求完成后）
    if (currentRequestId.value !== id) {
      loadingMsgShow(false);
      return;
    }
    const songData = formatSongsList(result.songs);
    listDataArray.push(...songData);
    if (!refresh) {
      appendListData(songData);
    }
    // 更新数据
    offset += limit;
  } while (offset < count && isPlaylistPage.value && currentRequestId.value === id);
  // 最终检查是否仍然是当前请求的歌单
  if (currentRequestId.value !== id) {
    loadingMsgShow(false);
    return;
  }
  if (refresh) setListData(listDataArray);
  // 保存缓存
  if (detailData.value && listDataArray.length > 0) {
    saveCache("playlist", id, detailData.value, listDataArray);
  }

  // 关闭加载
  loadingMsgShow(false);
};

// 处理搜索更新
const handleSearchUpdate = (val: string) => {
  searchValue.value = val;
  performSearch(val);
};

// 处理 tab 切换
const handleTabChange = (value: "songs" | "comments") => {
  currentTab.value = value;
};

// 播放全部歌曲
const playAllSongs = useDebounceFn(() => {
  if (!detailData.value || !displayData.value?.length) return;
  playAllSongsAction(displayData.value, playlistId.value);
}, 300);

// 加载提示
const loadingMsgShow = (show: boolean = true, count?: number) => {
  if (show) {
    if (count && count <= 800) return;
    loadingMsg.value?.destroy();
    loadingMsg.value = window.$message.loading("该歌单歌曲数量过多，请稍等", {
      duration: 0,
      closable: true,
    });
  } else {
    loadingMsg.value?.destroy();
    loadingMsg.value = null;
  }
};

// 删除歌单
const toDeletePlaylist = async () => {
  if (!detailData.value || !playlistId.value) return;
  window.$dialog.warning({
    title: "删除歌单",
    content: "确认删除这个歌单？该操作无法撤销！",
    positiveText: "删除",
    negativeText: "取消",
    onPositiveClick: async () => {
      // 本地歌单
      if (isLocalPlaylist.value) {
        const success = await localStore.deleteLocalPlaylist(playlistId.value);
        if (success) {
          window.$message.success("本地歌单删除成功");
          router.back();
        } else {
          window.$message.error("删除失败");
        }
        return;
      }
      // 在线歌单
      const result = await deletePlaylist(playlistId.value);
      if (result.code === 200) {
        window.$message.success("歌单删除成功");
        // 更新用户歌单
        if (dataStore.userData.createdPlaylistCount) {
          dataStore.userData.createdPlaylistCount -= 1;
          await updateUserLikePlaylist();
        }
      }
    },
  });
};

// 删除指定索引歌曲
const removeSong = async (ids: number[]) => {
  if (!listData.value) return;
  // 如果是本地歌单，同步删除存储中的数据
  if (isLocalPlaylist.value) {
    const songIds = ids.map((id) => id.toString());
    const success = await localStore.removeSongsFromLocalPlaylist(playlistId.value, songIds);
    if (!success) {
      window.$message.error("删除失败");
      return;
    }
  }
  setListData(listData.value.filter((song) => !ids.includes(song.id)));
};

// 拖拽重排序
const handleReorder = async (fromIndex: number, toIndex: number) => {
  if (fromIndex === toIndex) return;

  // 乐观更新视图
  const newList = [...listData.value];
  const [moved] = newList.splice(fromIndex, 1);
  newList.splice(toIndex, 0, moved);
  setListData(newList);

  if (isLocalPlaylist.value) {
    // 本地歌单持久化
    const success = await localStore.reorderSongsInLocalPlaylist(
      playlistId.value,
      fromIndex,
      toIndex,
    );
    if (!success) {
      window.$message.error("排序失败");
      handleLocalPlaylist(playlistId.value);
    }
  } else {
    // 在线歌单持久化
    try {
      const ids = newList.map((s) => s.id);
      const result = await songOrderUpdate(playlistId.value, ids);
      if (result.code !== 200) {
        window.$message.error("保存排序失败");
        getPlaylistDetail(playlistId.value, { getList: true, refresh: true });
      } else {
        // 更新缓存
        if (detailData.value) {
          saveCache("playlist", playlistId.value, detailData.value, newList);
        }
      }
    } catch (error) {
      console.error("Failed to update song order:", error);
      window.$message.error("保存排序失败，请重试");
      getPlaylistDetail(playlistId.value, { getList: true, refresh: true });
    }
  }
};

// 编辑歌单
const updatePlaylist = () => {
  if (!detailData.value || !playlistId.value) return;
  openUpdatePlaylist(
    playlistId.value,
    detailData.value,
    () => getPlaylistDetail(playlistId.value, { getList: false, refresh: false }),
    isLocalPlaylist.value,
  );
};

// 检测付费歌曲
const detectPaidSongs = async (autoUpload = false) => {
  if (!listData.value.length) {
    window.$message.info("歌单暂无歌曲");
    return;
  }
  detectingPaid.value = true;
  try {
    const songManager = useSongManager();
    const paid: SongType[] = [];
    for (const song of listData.value) {
      if (!song.id || song.path || song.pc) continue;
      try {
        const { url, isTrial } = await songManager.getOnlineUrl(song.id, !!song.pc);
        // 无法免费播放 = 付费歌曲
        if (!url || isTrial) {
          paid.push(song);
        }
      } catch {
        // 获取失败也视为付费
        paid.push(song);
      }
    }
    paidSongs.value = paid;
    paidSongCount.value = paid.length;
    // 记录检测时的用户 ID，防止切号后上传到错误账号
    paidDetectUserId.value = dataStore.userData?.userId ?? null;
    if (paid.length === 0) {
      window.$message.success("太好了，歌单中没有付费歌曲");
    } else {
      window.$message.info(`检测到 ${paid.length} 首付费歌曲`);
      if (autoUpload) {
        await autoUploadPaidSongs(paid);
      }
    }
  } finally {
    detectingPaid.value = false;
  }
};

// 批量上传付费歌曲（禁止对非幂等 POST 盲目自动重试，防止云盘重复落盘）
const autoUploadPaidSongs = async (songs: SongType[]) => {
  uploadingPaid.value = true;
  try {
    const failed = await batchImportSongsToCloud(songs);
    if (failed.length > 0) {
      paidSongs.value = failed;
      paidSongCount.value = failed.length;
      window.$message.warning(`${failed.length} 首歌曲未完成上传，请先核对云盘后再决定是否重试`);
    } else {
      paidSongs.value = [];
      paidSongCount.value = 0;
    }
  } finally {
    uploadingPaid.value = false;
  }
};

// 手动检测并上传付费歌曲到云盘
const detectAndUploadPaidSongs = () => {
  if (paidSongs.value.length === 0) {
    window.$message.info("没有需要上传的付费歌曲");
    return;
  }
  // 检查是否切换了账号
  const currentUserId = dataStore.userData?.userId;
  if (paidDetectUserId.value && currentUserId && paidDetectUserId.value !== currentUserId) {
    window.$message.warning("账号已切换，请重新检测付费歌曲");
    paidSongs.value = [];
    paidSongCount.value = 0;
    paidDetectUserId.value = null;
    return;
  }
  window.$dialog.warning({
    title: "上传付费歌曲到云盘",
    content: `检测到 ${paidSongs.value.length} 首付费歌曲，是否全部上传到云盘？`,
    positiveText: "全部上传",
    negativeText: "取消",
    onPositiveClick: () => autoUploadPaidSongs(paidSongs.value),
  });
};

// 公开隐私歌单
const openPrivacy = async () => {
  if (detailData.value?.privacy !== 10) return;
  window.$dialog.warning({
    title: "公开隐私歌单",
    content: "确认公开这个歌单？该操作无法撤销！",
    positiveText: "公开",
    negativeText: "取消",
    onPositiveClick: async () => {
      const result = await updatePlaylistPrivacy(playlistId.value);
      if (result.code !== 200) return;
      if (detailData.value) detailData.value.privacy = 0;
      window.$message.success("歌单公开成功");
    },
  });
};

onBeforeRouteUpdate((to) => {
  const id = Number(to.query.id as string);
  if (id) {
    currentTab.value = "songs";
    oldPlaylistId.value = id;
    getPlaylistDetail(id);
  }
});

onActivated(() => {
  // 是否为首次进入
  if (oldPlaylistId.value === 0) {
    oldPlaylistId.value = playlistId.value;
  } else {
    oldPlaylistId.value = playlistId.value;
    // 刷新歌单
    getPlaylistDetail(playlistId.value, { getList: true, refresh: false });
  }
});

onDeactivated(() => loadingMsgShow(false));
onUnmounted(() => loadingMsgShow(false));
onMounted(() => {
  getPlaylistDetail(playlistId.value);
  checkServerAutoDetect();
});
</script>
