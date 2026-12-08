import request from "@/utils/request";

// 获取云盘数据
export const userCloud = (limit: number = 50, offset: number = 0) => {
  return request({
    url: "/user/cloud",
    params: {
      limit,
      offset,
      timestamp: Date.now(),
    },
  });
};

// 云盘歌曲删除
export const deleteCloudSong = (id: number) => {
  return request({
    url: "/user/cloud/del",
    // 删除实际是非幂等写请求，尽管上游使用 GET 也绝不能自动重试
    "axios-retry": { retries: 0 },
    params: {
      id,
      timestamp: Date.now(),
    },
  });
};

/**
 * 云盘歌曲信息匹配纠正
 * @param {string} uid - 用户 id
 * @param {string} sid - 原歌曲 id
 * @param {string} asid - 要匹配的歌曲 id
 */
export const matchCloudSong = (uid: number, sid: number, asid: number) => {
  return request({
    url: "/cloud/match",
    // 原曲纠正实际会改写云盘，禁用网络错误后默认的 3 次 GET 重试
    "axios-retry": { retries: 0 },
    params: {
      uid,
      sid,
      asid,
      timestamp: Date.now(),
    },
  });
};

// 上传歌曲到云盘
export const uploadCloudSong = (file: File, manualUpload = false) => {
  const formData = new FormData();
  // 仅右键手动上传使用真实码率，其他调用保持原行为
  if (manualUpload) formData.append("manualUpload", "1");
  formData.append("songFile", file);
  return request({
    url: "/cloud",
    method: "post",
    data: formData,
    timeout: 120000, // 大文件上传不能使用通用15秒超时；POST不可盲目重试
    "axios-retry": { retries: 0 }, // 显式禁用全局请求重试：避免上传成功但响应丢失时重复POST
    params: {
      timestamp: Date.now(),
    },
  });
};

/**
 * 云盘导入歌曲
 * @param {number} id - 歌曲 id
 * @param {string} song - 歌曲名称
 * @param {string} fileType - 歌曲格式
 * @param {number} fileSize - 歌曲大小
 * @param {number} bitrate - 歌曲比特率（kbps，云盘秒传接口使用此单位）
 * @param {string} md5 - 歌曲 md5
 * @param {string} artist - 歌手
 * @param {string} album - 专辑
 */
export const importCloudSong = (
  song: string,
  fileType: string,
  fileSize: number,
  bitrate: number,
  md5: string,
  id?: number,
  artist?: string,
  album?: string,
) => {
  return request({
    url: "/cloud/import",
    method: "POST",
    "axios-retry": { retries: 0 }, // 云盘导入不是幂等请求
    params: { id, song, fileType, fileSize, bitrate, md5, artist, album, timestamp: Date.now() },
  });
};
