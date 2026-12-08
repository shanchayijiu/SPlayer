import { scrobble } from "@/api/user";
import { useMusicStore, useSettingStore } from "@/stores";
import type { SongType } from "@/types/main";
import { isLogin } from "@/utils/auth";

interface NeteaseTrackSession {
  id: number;
  name: string;
  sourceId: number;
  durationSec: number;
  thresholdSec: number;
  accumulatedMs: number;
  playingStartedAt: number | null;
  hasScrobbled: boolean;
  inFlight: boolean;
}

/** 网易云官方听歌打卡器（仅统计实际播放时长，暂停不计时，每轮播放只上报一次） */
class NeteaseScrobbler {
  private session: NeteaseTrackSession | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  private isEnabled(): boolean {
    const settingStore = useSettingStore();
    return Boolean(settingStore.scrobbleSong) && isLogin() === 1;
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private resolveSourceId(song: SongType): number {
    const musicStore = useMusicStore();
    const playlistId = Number(musicStore.playPlaylistId || 0);
    // 排除 16 位本地歌单 ID，只向网易云传递合法来源 ID
    if (Number.isSafeInteger(playlistId) && playlistId > 0 && String(playlistId).length < 16) {
      return playlistId;
    }
    const albumId = typeof song.album === "object" && song.album ? Number(song.album.id || 0) : 0;
    return Number.isSafeInteger(albumId) && albumId > 0 ? albumId : 0;
  }

  private getPlayedSeconds(session: NeteaseTrackSession): number {
    const activeMs = session.playingStartedAt !== null ? Date.now() - session.playingStartedAt : 0;
    return Math.max(0, (session.accumulatedMs + activeMs) / 1000);
  }

  private pauseSessionClock(session: NeteaseTrackSession): void {
    if (session.playingStartedAt !== null) {
      session.accumulatedMs += Math.max(0, Date.now() - session.playingStartedAt);
      session.playingStartedAt = null;
    }
  }

  private scheduleTimer(): void {
    this.clearTimer();
    const current = this.session;
    if (!current || current.hasScrobbled || current.inFlight || current.playingStartedAt === null) {
      return;
    }
    const playedSec = this.getPlayedSeconds(current);
    const remainingMs = Math.max(0, Math.ceil((current.thresholdSec - playedSec) * 1000));
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.session === current) {
        void this.submit(current);
      }
    }, remainingMs);
  }

  private async submit(target: NeteaseTrackSession): Promise<void> {
    if (target.hasScrobbled || target.inFlight || !this.isEnabled()) return;
    target.inFlight = true;
    const rawSeconds = Math.round(this.getPlayedSeconds(target));
    const reportSeconds =
      target.durationSec > 0
        ? Math.max(1, Math.min(rawSeconds, Math.ceil(target.durationSec)))
        : Math.max(1, rawSeconds);
    try {
      const res = await scrobble(target.id, target.sourceId, reportSeconds);
      if (res?.code === 200) {
        target.hasScrobbled = true;
        console.info(
          `[NeteaseScrobble] 听歌打卡成功：${target.name} (ID:${target.id}, ${reportSeconds}s)`,
        );
      } else {
        console.warn(`[NeteaseScrobble] 听歌打卡未确认：ID:${target.id}, code=${res?.code}`);
      }
    } catch {
      console.warn(`[NeteaseScrobble] 听歌打卡请求失败：ID:${target.id}`);
    } finally {
      target.inFlight = false;
    }
  }

  /** 开始一首新歌曲的播放统计（会先结算上一首满足条件的曲目） */
  public startPlaying(song: SongType, isTrial = false, isPlaying = true): void {
    // 切歌前尝试结算上一首
    this.stop(false);

    if (!this.isEnabled() || isTrial) return;
    if (!song?.id || song.path || (song.type && song.type !== "song")) return;
    if (!Number.isSafeInteger(song.id) || song.id <= 0) return;

    const durationSec = song.duration > 0 ? song.duration / 1000 : 0;
    // 常规曲目满 50% 或 240s（至少 30s）触发；极短曲目（<30s）按 80%（至少 15s）触发
    const thresholdSec =
      durationSec >= 30
        ? Math.min(240, Math.max(30, Math.floor(durationSec * 0.5)))
        : durationSec > 0
          ? Math.max(15, Math.floor(durationSec * 0.8))
          : 60;

    this.session = {
      id: song.id,
      name: song.name || String(song.id),
      sourceId: this.resolveSourceId(song),
      durationSec,
      thresholdSec,
      accumulatedMs: 0,
      playingStartedAt: isPlaying ? Date.now() : null,
      hasScrobbled: false,
      inFlight: false,
    };

    if (isPlaying) {
      this.scheduleTimer();
    }
  }

  /** 暂停时冻结已播时长并清除定时器 */
  public pause(): void {
    this.clearTimer();
    if (this.session) {
      this.pauseSessionClock(this.session);
    }
  }

  /** 恢复播放时继续累计剩余打卡时间 */
  public resume(): void {
    if (!this.isEnabled() || !this.session || this.session.hasScrobbled) return;
    if (this.session.playingStartedAt === null) {
      this.session.playingStartedAt = Date.now();
    }
    this.scheduleTimer();
  }

  /** 结束或切歌时结算并清理会话 */
  public stop(naturalEnd = false): void {
    this.clearTimer();
    const current = this.session;
    this.session = null;
    if (!current || current.hasScrobbled || current.inFlight || !this.isEnabled()) return;
    this.pauseSessionClock(current);
    const playedSec = this.getPlayedSeconds(current);
    if (playedSec >= current.thresholdSec || (naturalEnd && playedSec >= 15)) {
      void this.submit(current);
    }
  }
}

const neteaseScrobbler = new NeteaseScrobbler();

export default neteaseScrobbler;
