import { keywords, regexes } from "@/assets/data/exclude";
import { SongUnlockServer } from "@/core/player/SongManager";
import { defaultAMLLDbServer } from "@/utils/meta";
import type { SettingState } from "../setting";

/**
 * 当前设置 Schema 版本号
 */
export const CURRENT_SETTING_SCHEMA_VERSION = 18;

/**
 * 迁移函数类型
 * 迁移函数只需返回需要更新的字段，系统会自动合并到原有状态
 */
export type MigrationFunction = (state: Partial<SettingState>) => Partial<SettingState>;

/**
 * 迁移脚本映射表
 * key: 目标版本号
 * value: 从上一版本迁移到该版本的函数
 */
export const settingMigrations: Record<number, MigrationFunction> = {
  3: () => {
    return {
      // ttml 同步
      enableTTMLLyric: false,
      amllDbServer: defaultAMLLDbServer,
    };
  },
  4: () => {
    return {
      songUnlockServer: [
        { key: SongUnlockServer.BODIAN, enabled: true },
        { key: SongUnlockServer.NETEASE, enabled: true },
        { key: SongUnlockServer.KUWO, enabled: false },
      ],
    };
  },
  5: (state) => {
    // 迁移排除歌词关键字和正则表达式到用户自定义字段
    // 如果旧字段存在且不为空，则迁移到新字段
    // 定义旧版本的设置状态类型（包含已废弃的字段）
    interface OldSettingState extends Partial<SettingState> {
      excludeKeywords?: string[];
      excludeRegexes?: string[];
    }

    const oldState = state as OldSettingState;
    const oldKeywords = oldState.excludeKeywords;
    const oldRegexes = oldState.excludeRegexes;

    // 如果旧字段包含默认值，则只保留用户自定义的部分
    const userKeywords: string[] = [];
    const userRegexes: string[] = [];

    if (oldKeywords && Array.isArray(oldKeywords)) {
      // 过滤掉默认关键字，只保留用户自定义的
      oldKeywords.forEach((keyword) => {
        if (!keywords.includes(keyword)) {
          userKeywords.push(keyword);
        }
      });
    }

    if (oldRegexes && Array.isArray(oldRegexes)) {
      // 过滤掉默认正则，只保留用户自定义的
      oldRegexes.forEach((regex) => {
        if (!regexes.includes(regex)) {
          userRegexes.push(regex);
        }
      });
    }

    return {
      // 这些字段在 Schema Version 8 时被重命名，导致类型检查报错
      excludeUserKeywords: userKeywords,
      excludeUserRegexes: userRegexes,
    } as Partial<SettingState>;
  },
  6: (state) => {
    interface OldSettingState extends Partial<SettingState> {
      enableTTMLLyric?: boolean;

      hideDiscover?: boolean;
      hidePersonalFM?: boolean;
      hideRadioHot?: boolean;
      hideLike?: boolean;
      hideCloud?: boolean;
      hideDownload?: boolean;
      hideLocal?: boolean;
      hideHistory?: boolean;
      hideUserPlaylists?: boolean;
      hideLikedPlaylists?: boolean;
      hideHeartbeatMode?: boolean;
    }
    const oldState = state as OldSettingState;

    return {
      enableOnlineTTMLLyric: oldState.enableTTMLLyric,

      sidebarHide: {
        hideDiscover: oldState.hideDiscover || false,
        hidePersonalFM: oldState.hidePersonalFM || false,
        hideRadioHot: oldState.hideRadioHot || false,
        hideLike: oldState.hideLike || false,
        hideCloud: oldState.hideCloud || false,
        hideDownload: oldState.hideDownload || false,
        hideLocal: oldState.hideLocal || false,
        hideHistory: oldState.hideHistory || false,
        hideUserPlaylists: oldState.hideUserPlaylists || false,
        hideLikedPlaylists: oldState.hideLikedPlaylists || false,
        hideHeartbeatMode: oldState.hideHeartbeatMode || false,
      },
    };
  },
  7: (state) => {
    interface OldSettingState extends Omit<Partial<SettingState>, "discordRpc"> {
      discordRpc?: {
        enabled: boolean;
        showWhenPaused: boolean;
        displayMode: string;
      };
    }

    const oldState = state as OldSettingState;
    const oldRpc = oldState.discordRpc;

    if (!oldRpc || !oldRpc.displayMode) {
      return {};
    }

    const modeMap: Record<string, "Name" | "State" | "Details"> = {
      name: "Name",
      state: "State",
      details: "Details",
    };

    const currentMode = oldRpc.displayMode;

    if (Object.hasOwn(modeMap, currentMode)) {
      return {
        discordRpc: {
          enabled: oldRpc.enabled,
          showWhenPaused: oldRpc.showWhenPaused,
          displayMode: modeMap[currentMode],
        },
      };
    }

    return {};
  },
  8: (state) => {
    interface OldSettingState extends Partial<SettingState> {
      enableExcludeTTML?: boolean;
      enableExcludeLocalLyrics?: boolean;
      excludeUserKeywords?: string[];
      excludeUserRegexes?: string[];
    }

    const oldState = state as OldSettingState;

    return {
      enableExcludeLyricsTTML: oldState.enableExcludeTTML,
      enableExcludeLyricsLocal: oldState.enableExcludeLocalLyrics,
      excludeLyricsUserKeywords: oldState.excludeUserKeywords,
      excludeLyricsUserRegexes: oldState.excludeUserRegexes,
    };
  },
  9: (state) => {
    interface OldSettingState extends Partial<SettingState> {
      preferQQMusicLyric?: boolean;
    }
    const oldState = state as OldSettingState;
    const preferQM = oldState.preferQQMusicLyric ?? false;

    return {
      enableQQMusicLyric: preferQM,
      lyricPriority: preferQM ? "qm" : "auto",
    };
  },
  10: (state) => {
    interface OldSettingState extends Partial<SettingState> {
      clearSearchOnBlur?: boolean;
    }
    const oldState = state as OldSettingState;
    return oldState.clearSearchOnBlur === true ? { searchInputBehavior: "clear" } : {};
  },
  11: () => {
    return {
      uncensorMaskedProfanity: false,
    };
  },
  12: (state) => {
    // 移除已废弃的 gequbao 解锁源，清理老用户持久化设置中残留的条目
    const servers = state.songUnlockServer;
    if (!Array.isArray(servers)) return {};
    return {
      songUnlockServer: servers.filter((s) => (s.key as string) !== "gequbao"),
    };
  },
  13: (state) => {
    // 旧用户保留已设音源启用状态和排序，只追加新的经实测音源
    const existing = Array.isArray(state.songUnlockServer) ? [...state.songUnlockServer] : [];
    if (existing.some((item) => item.key === SongUnlockServer.SUYIN)) return {};
    const bodianIndex = existing.findIndex((item) => item.key === SongUnlockServer.BODIAN);
    existing.splice(bodianIndex >= 0 ? bodianIndex + 1 : existing.length, 0, {
      key: SongUnlockServer.SUYIN,
      enabled: true,
    });
    return { songUnlockServer: existing };
  },
  14: (state) => {
    // 备用解析源需真实声纹验证，保留用户自定义开关/次序
    const existing = Array.isArray(state.songUnlockServer) ? [...state.songUnlockServer] : [];
    if (existing.some((item) => item.key === SongUnlockServer.JERRY)) return {};
    const sourceIndex = existing.findIndex((item) => item.key === SongUnlockServer.SUYIN);
    existing.splice(sourceIndex >= 0 ? sourceIndex + 1 : existing.length, 0, {
      key: SongUnlockServer.JERRY,
      enabled: true,
    });
    return { songUnlockServer: existing };
  },
  15: (state) => {
    const existing = Array.isArray(state.songUnlockServer) ? [...state.songUnlockServer] : [];
    if (existing.some((item) => item.key === SongUnlockServer.WZAPI)) return {};
    const index = existing.findIndex((item) => item.key === SongUnlockServer.SUYIN);
    existing.splice(index >= 0 ? index + 1 : existing.length, 0, {
      key: SongUnlockServer.WZAPI,
      enabled: true,
    });
    return { songUnlockServer: existing };
  },
  16: (state) => {
    // 只从用户设置中移除四条实测均不可用的旧来源；保留剩余开关/排序
    const obsolete = new Set([
      SongUnlockServer.KUGOU,
      SongUnlockServer.KUWO,
      SongUnlockServer.QQ,
      SongUnlockServer.MIGU,
    ]);
    const servers = Array.isArray(state.songUnlockServer)
      ? state.songUnlockServer.filter((item) => !obsolete.has(item.key))
      : [];
    for (const source of [SongUnlockServer.ODYS, SongUnlockServer.BYFUNS]) {
      if (servers.some((item) => item.key === source)) continue;
      const previous =
        source === SongUnlockServer.BYFUNS ? SongUnlockServer.ODYS : SongUnlockServer.WZAPI;
      const index = servers.findIndex((item) => item.key === previous);
      servers.splice(index < 0 ? servers.length : index + 1, 0, {
        key: source,
        enabled: true,
      });
    }
    return { songUnlockServer: servers, cloudUploadQuality: state.cloudUploadQuality || "exhigh" };
  },
  17: (state) => {
    // 波点在代表性完整曲目与付费标记曲目共4次实测均未提供有效音源，
    // 保留桌面API兼容旧调用，但从用户自动解锁候选列表移除，减少无效等待。
    const servers = Array.isArray(state.songUnlockServer) ? state.songUnlockServer : [];
    return {
      songUnlockServer: servers.filter((item) => item.key !== SongUnlockServer.BODIAN),
    };
  },
  18: () => {
    // 此前网易云听歌打卡未接入且默认关闭，升级后默认开启以同步官方播放记录
    return {
      scrobbleSong: true,
    };
  },
};
