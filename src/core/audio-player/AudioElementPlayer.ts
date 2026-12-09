import {
  AUDIO_EVENTS,
  AudioErrorCode,
  BaseAudioPlayer,
  type AudioEventType,
} from "./BaseAudioPlayer";
import type { EngineCapabilities, FadeCurve, PlayOptions } from "./IPlaybackEngine";
import { useSettingStore } from "@/stores";
import { isElectron } from "@/utils/env";

const clampVolume = (value: number): number => {
  if (!Number.isFinite(value)) return 1;
  return Math.max(0, Math.min(1, value));
};

/** 仅允许受控网易云 CDN 域名走 Web 跨源直连与代理回退，避免误伤 Subsonic/自定义流媒体 */
const isDirectNeteaseCdnUrl = (url: string): boolean => {
  if (typeof window === "undefined" || !url) return false;
  try {
    const parsed = new URL(url, window.location.href);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.origin !== window.location.origin &&
      /(^|\.)music\.126\.net$/i.test(parsed.hostname)
    );
  } catch {
    return false;
  }
};

/**
 * 基于 HTMLAudioElement 的播放器实现
 *
 * 使用双 Audio 元素：
 * - corsAudioElement：设置 crossOrigin="anonymous" 并接入 Web Audio 图谱（Electron、同源流代理、EQ/频谱）
 * - directAudioElement：不设置 crossOrigin 且不接入 Web Audio，供 Web 端直连国内网易云 HTTPS CDN（避免无 CORS 头报错或静音，彻底消除海外中转卡顿）
 */
export class AudioElementPlayer extends BaseAudioPlayer {
  /** 接入 Web Audio 的 CORS Audio 元素 */
  private corsAudioElement: HTMLAudioElement;
  /** Web 跨源直连 CDN 专用 Audio 元素（不经 MediaElementSource） */
  private directAudioElement: HTMLAudioElement;
  /** 当前活动的 Audio 元素 */
  private activeElement: HTMLAudioElement;
  /** 当前是否处于跨源直连模式 */
  private isDirectMode = false;
  /** MediaElementAudioSourceNode 用于连接 Web Audio API */
  private sourceNode: MediaElementAudioSourceNode | null = null;

  /** Seek 锁，用于在 seek 过程中返回稳定的 currentTime */
  private isInternalSeeking = false;
  /** 目标时间缓存，用于在 seek 过程中返回稳定的 currentTime */
  private targetSeekTime = 0;
  /** 直连模式音量渐变定时器句柄（使用 setInterval 避免后台标签页 rAF 冻结静音） */
  private directFadeInterval: ReturnType<typeof setInterval> | null = null;
  /** 加载代数标识，用于屏蔽过期回退异步任务与旧元数据监听 */
  private loadGeneration = 0;
  /** 是否正在执行直连播放（用于区分 autoPlay=false 静默预加载与真实播放） */
  private wantPlayOnFallback = false;
  /** 最近一次加载的原始 URL，用于直连异常时自动回退同源流代理 */
  private lastLoadedUrl = "";
  /** 当前曲目是否已尝试过从直连回退到流代理 */
  private directFallbackAttempted = false;
  /** 直连回退期间创建的代理播放 Promise，供 doPlay 接管而非误报失败 */
  private activeFallbackPlayPromise: Promise<void> | null = null;
  /** 待清理的回退 loadedmetadata 监听器 */
  private pendingFallbackMetaHandler: (() => void) | null = null;
  /** 已设置的输出设备 ID（null 表示未设置，"" 表示显式切回默认设备） */
  private currentSinkId: string | null = null;
  /** 当前倍速与音高保持设置，切换元素时同步 */
  private currentRate = 1;
  private currentPreservesPitch = true;

  /** 引擎能力描述 */
  public override readonly capabilities: EngineCapabilities = {
    supportsRate: true,
    supportsSinkId: true,
    supportsEqualizer: true,
    supportsSpectrum: true,
  };

  constructor() {
    super();
    this.corsAudioElement = new Audio();
    this.corsAudioElement.crossOrigin = "anonymous";
    this.corsAudioElement.preload = "auto";

    this.directAudioElement = new Audio();
    this.directAudioElement.preload = "auto";

    this.activeElement = this.corsAudioElement;
    this.bindInternalEvents(this.corsAudioElement);
    this.bindInternalEvents(this.directAudioElement);
  }

  /** 取消直连模式下的音量渐变定时器 */
  private cancelDirectFade(): void {
    if (this.directFadeInterval !== null) {
      clearInterval(this.directFadeInterval);
      this.directFadeInterval = null;
    }
  }

  /** 清理尚未触发的回退元数据监听，避免切歌后误把新歌 seek 到旧歌进度 */
  private clearFallbackListeners(): void {
    if (this.pendingFallbackMetaHandler) {
      this.corsAudioElement.removeEventListener(
        "loadedmetadata",
        this.pendingFallbackMetaHandler,
      );
      this.pendingFallbackMetaHandler = null;
    }
  }

  /** 将倍速、音高保持与输出设备同步到当前活动元素 */
  private syncElementSettings(el: HTMLAudioElement): void {
    el.playbackRate = this.currentRate;
    el.defaultPlaybackRate = this.currentRate;
    if ("preservesPitch" in el) {
      (el as HTMLAudioElement & { preservesPitch: boolean }).preservesPitch =
        this.currentPreservesPitch;
    }
    if (this.currentSinkId !== null && typeof el.setSinkId === "function") {
      el.setSinkId(this.currentSinkId).catch(() => {});
    }
  }

  /**
   * 当音频图谱初始化完成时调用
   * 仅将 corsAudioElement 连接到 Web Audio 图谱，绝不绑定 directAudioElement
   */
  protected onGraphInitialized(): void {
    if (!this.audioCtx || !this.inputNode) return;

    try {
      if (!this.sourceNode) {
        this.sourceNode = this.audioCtx.createMediaElementSource(this.corsAudioElement);
      } else {
        this.sourceNode.disconnect();
      }

      // 连接: Source -> Input
      this.sourceNode.connect(this.inputNode);
      if (this.currentSinkId !== null && typeof this.audioCtx.setSinkId === "function") {
        this.audioCtx.setSinkId(this.currentSinkId).catch(() => {});
      }
    } catch (error) {
      console.error("[AudioElementPlayer] SourceNode 创建失败", error);
    }
  }

  /**
   * 加载音频资源
   * @param url 音频地址
   */
  public async load(url: string): Promise<void> {
    this.loadGeneration++;
    this.lastLoadedUrl = url;
    this.directFallbackAttempted = false;
    this.activeFallbackPlayPromise = null;
    this.wantPlayOnFallback = false;
    this.isInternalSeeking = false;
    this.cancelDirectFade();
    this.clearFallbackListeners();

    const nextDirect = !isElectron && isDirectNeteaseCdnUrl(url);
    if (nextDirect !== this.isDirectMode) {
      const prevElement = this.activeElement;
      // 先切换活动指针，使旧元素清理时触发的 pause/emptied 事件被忽略
      this.isDirectMode = nextDirect;
      this.activeElement = nextDirect ? this.directAudioElement : this.corsAudioElement;
      prevElement.pause();
      prevElement.removeAttribute("src");
      prevElement.load();
    }

    this.syncElementSettings(this.activeElement);
    if (this.isDirectMode) {
      this.directAudioElement.volume = clampVolume(this.volume * this.replayGain);
    } else {
      this.corsAudioElement.volume = 1;
      // 切回 WebAudio 模式前同步当前增益值，避免旧 gainNode 值造成瞬态跳变
      if (this.gainNode && this.audioCtx) {
        this.gainNode.gain.cancelScheduledValues(this.audioCtx.currentTime);
        this.gainNode.gain.setValueAtTime(
          this.volume * this.replayGain,
          this.audioCtx.currentTime,
        );
      }
    }

    this.activeElement.src = url;
    this.activeElement.load();
  }

  /**
   * 播放音频：先取消待定淡出暂停，再在 load 之后按需置零直连音量以支持平滑淡入
   */
  public override async play(url?: string, options: PlayOptions = {}): Promise<void> {
    this.cancelPendingPause();
    const shouldPlay = options.autoPlay ?? true;
    if (url) {
      await this.load(url);
    }
    this.wantPlayOnFallback = shouldPlay;
    if (this.isDirectMode && shouldPlay && options.fadeIn && !document.hidden) {
      this.cancelDirectFade();
      this.directAudioElement.volume = 0;
    }
    await super.play(undefined, options);
  }

  /**
   * 应用音量渐变：直连模式在后台标签页直接到位、前台使用 setInterval 驱动原生 volume（避免 rAF 暂停静音）
   */
  protected override applyFadeTo(
    targetValue: number,
    duration: number,
    curve: FadeCurve = "linear",
  ): void {
    if (!this.isDirectMode) {
      super.applyFadeTo(targetValue, duration, curve);
      return;
    }

    this.cancelDirectFade();
    const target = clampVolume(targetValue);
    if (duration <= 0 || (typeof document !== "undefined" && document.hidden)) {
      this.directAudioElement.volume = target;
      return;
    }

    const startVal = clampVolume(this.directAudioElement.volume);
    const startTime = performance.now();
    const durationMs = duration * 1000;
    this.directFadeInterval = setInterval(() => {
      if (!this.isDirectMode) {
        this.cancelDirectFade();
        return;
      }
      const progress = Math.min(1, (performance.now() - startTime) / durationMs);
      let nextVol: number;
      if (curve === "equalPower") {
        if (target > startVal) {
          nextVol = startVal + (target - startVal) * Math.sin((progress * Math.PI) / 2);
        } else {
          nextVol = target + (startVal - target) * Math.cos((progress * Math.PI) / 2);
        }
      } else {
        nextVol = startVal + (target - startVal) * progress;
      }
      this.directAudioElement.volume = clampVolume(nextVol);
      if (progress >= 1 || (typeof document !== "undefined" && document.hidden)) {
        this.directAudioElement.volume = target;
        this.cancelDirectFade();
      }
    }, 16);
  }

  /**
   * 执行底层播放：若直连首播触发了自动代理回退，接管回退 Promise 而不是把旧元素 rejection 抛给上层
   */
  protected async doPlay(): Promise<void> {
    const gen = this.loadGeneration;
    try {
      await this.activeElement.play();
    } catch (error) {
      if (
        gen === this.loadGeneration &&
        this.directFallbackAttempted &&
        this.activeElement === this.corsAudioElement &&
        this.activeFallbackPlayPromise
      ) {
        return await this.activeFallbackPlayPromise;
      }
      throw error;
    }
  }

  /**
   * 执行底层暂停
   */
  protected doPause(): void {
    this.wantPlayOnFallback = false;
    this.activeElement.pause();
  }

  /**
   * 跳转到指定时间
   * @param time 目标时间（秒）
   */
  public async seek(time: number): Promise<void> {
    this.isInternalSeeking = true;
    this.targetSeekTime = time;

    this.cancelPendingPause();
    if (this.isDirectMode) {
      this.cancelDirectFade();
      if (!this.paused) {
        this.directAudioElement.volume = clampVolume(this.volume * this.replayGain);
      }
    }
    this.doSeek(time);
  }

  /**
   * 停止播放并清理当前音频源
   * 彻底移除 src，防止旧链接后续继续触发 canplay 等事件
   */
  public stop(): void {
    this.loadGeneration++;
    this.lastLoadedUrl = "";
    this.directFallbackAttempted = false;
    this.activeFallbackPlayPromise = null;
    this.wantPlayOnFallback = false;
    this.isInternalSeeking = false;
    this.cancelDirectFade();
    this.clearFallbackListeners();
    super.stop();
    this.corsAudioElement.pause();
    this.corsAudioElement.removeAttribute("src");
    this.corsAudioElement.load();
    this.directAudioElement.pause();
    this.directAudioElement.removeAttribute("src");
    this.directAudioElement.load();
  }

  /**
   * 销毁引擎，清理动画、定时器与双 Audio 元素
   */
  public override destroy(): void {
    this.loadGeneration++;
    this.lastLoadedUrl = "";
    this.directFallbackAttempted = false;
    this.activeFallbackPlayPromise = null;
    this.wantPlayOnFallback = false;
    this.isInternalSeeking = false;
    this.cancelPendingPause();
    this.cancelDirectFade();
    this.clearFallbackListeners();
    this.corsAudioElement.pause();
    this.corsAudioElement.removeAttribute("src");
    this.corsAudioElement.load();
    this.directAudioElement.pause();
    this.directAudioElement.removeAttribute("src");
    this.directAudioElement.load();
    super.destroy();
  }

  /**
   * 执行底层 Seek
   * @param time 目标时间（秒）
   */
  protected doSeek(time: number): void {
    if (Number.isFinite(time)) {
      this.activeElement.currentTime = time;
    }
  }

  /**
   * 设置播放速率
   * @param value 速率值 (0.5 - 2.0)
   */
  public setRate(value: number): void {
    this.currentRate = value;
    this.activeElement.playbackRate = value;
    this.activeElement.defaultPlaybackRate = value;
  }

  /**
   * 设置音高偏移
   * @param semitones 半音偏移量
   */
  public setPitchShift(semitones: number): void {
    this.currentPreservesPitch = semitones === 0;
    if ("preservesPitch" in this.activeElement) {
      const el = this.activeElement as HTMLAudioElement & { preservesPitch: boolean };
      el.preservesPitch = this.currentPreservesPitch;
    }
  }

  /**
   * 获取当前播放速率
   * @returns 当前速率值
   */
  public getRate(): number {
    return this.activeElement.playbackRate;
  }

  /**
   * 设置输出设备：同时同步到 AudioContext 与直连 Audio 元素，防止跨模式切换设备错乱
   */
  public override async setSinkId(deviceId: string): Promise<void> {
    const sinkTarget = deviceId === "default" ? "" : deviceId;
    this.currentSinkId = sinkTarget;
    if (this.audioCtx && typeof this.audioCtx.setSinkId === "function") {
      try {
        await this.audioCtx.setSinkId(sinkTarget);
      } catch (e) {
        console.warn("AudioContext setSinkId 失败", e);
      }
    }
    if (typeof this.directAudioElement.setSinkId === "function") {
      await this.directAudioElement.setSinkId(sinkTarget).catch(() => {});
    }
    if (!this.audioCtx && typeof this.corsAudioElement.setSinkId === "function") {
      await this.corsAudioElement.setSinkId(sinkTarget).catch(() => {});
    }
  }

  /**
   * 设置音频输出设备
   * @param deviceId 设备 ID
   */
  protected async doSetSinkId(deviceId: string): Promise<void> {
    const sinkTarget = deviceId === "default" ? "" : deviceId;
    if (typeof this.activeElement.setSinkId === "function") {
      await this.activeElement.setSinkId(sinkTarget);
    }
  }

  /** 获取当前音频源地址 */
  public get src(): string {
    return this.activeElement.src || "";
  }

  /** 获取音频总时长（秒） */
  public get duration(): number {
    return this.activeElement.duration || 0;
  }

  /**
   * 获取当前播放时间（秒）
   * 如果正在 Seek，返回目标时间以避免进度跳回
   */
  public get currentTime(): number {
    if (this.isInternalSeeking) {
      return this.targetSeekTime;
    }
    const settingStore = useSettingStore();
    const isPlayback = settingStore.audioLatencyHint === "playback";

    let autoLatency = 0;
    if (!this.isDirectMode && isPlayback && this.audioCtx) {
      autoLatency = (this.audioCtx.outputLatency || 0) + (this.audioCtx.baseLatency || 0);
    }
    const manualCompensation = isPlayback ? this.audioDelayCompensation / 1000 : 0;
    // 基础时间 - 自动延迟补偿 + 手动延迟补偿
    return (this.activeElement.currentTime || 0) - autoLatency + manualCompensation;
  }

  /** 获取是否暂停状态 */
  public get paused(): boolean {
    return this.activeElement.paused;
  }

  /**
   * 获取错误码
   * @returns 错误码 (0: 无错误, 1: ABORTED, 2: NETWORK, 3: DECODE, 4: SRC_NOT_SUPPORTED)
   */
  public getErrorCode(): number {
    if (!this.activeElement.error) return 0;
    switch (this.activeElement.error.code) {
      case MediaError.MEDIA_ERR_ABORTED:
        return AudioErrorCode.ABORTED;
      case MediaError.MEDIA_ERR_NETWORK:
        return AudioErrorCode.NETWORK;
      case MediaError.MEDIA_ERR_DECODE:
        return AudioErrorCode.DECODE;
      case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
        return AudioErrorCode.SRC_NOT_SUPPORTED;
      default:
        return 0;
    }
  }

  /** 直连网易云 CDN 异常时自动回退到同源 /api/unblock/stream 代理（保留 HTTP 兼容边缘节点） */
  private tryFallbackDirectToProxy(): boolean {
    if (!this.isDirectMode || this.directFallbackAttempted || !this.lastLoadedUrl) {
      return false;
    }
    const rawUrl = this.lastLoadedUrl;
    if (!isDirectNeteaseCdnUrl(rawUrl)) return false;

    const gen = this.loadGeneration;
    this.directFallbackAttempted = true;
    this.isInternalSeeking = false;
    this.clearFallbackListeners();
    const resumeTime = Number.isFinite(this.directAudioElement.currentTime)
      ? this.directAudioElement.currentTime
      : 0;
    // 服务端代理使用 http:// 兼容仅支持 HTTP 的网易云边缘节点
    const upstreamTarget = rawUrl.replace(/^https:/i, "http:");
    const proxyUrl = `/api/unblock/stream?url=${encodeURIComponent(upstreamTarget)}`;
    console.warn("[AudioElementPlayer] 直连 CDN 播放异常，自动回退同源流代理");

    this.cancelDirectFade();
    this.isDirectMode = false;
    this.activeElement = this.corsAudioElement;
    this.directAudioElement.pause();
    this.directAudioElement.removeAttribute("src");
    this.directAudioElement.load();

    this.syncElementSettings(this.corsAudioElement);
    this.corsAudioElement.volume = 1;
    if (!this.isInitialized) this.init();
    if (this.gainNode && this.audioCtx) {
      this.gainNode.gain.cancelScheduledValues(this.audioCtx.currentTime);
      this.gainNode.gain.setValueAtTime(
        this.volume * this.replayGain,
        this.audioCtx.currentTime,
      );
    }
    this.corsAudioElement.src = proxyUrl;
    this.corsAudioElement.load();
    if (resumeTime > 0) {
      const handler = () => {
        this.pendingFallbackMetaHandler = null;
        if (gen === this.loadGeneration && this.activeElement === this.corsAudioElement) {
          this.corsAudioElement.currentTime = resumeTime;
        }
      };
      this.pendingFallbackMetaHandler = handler;
      this.corsAudioElement.addEventListener("loadedmetadata", handler, { once: true });
    }
    if (this.wantPlayOnFallback) {
      this.activeFallbackPlayPromise = (async () => {
        if (this.audioCtx?.state === "suspended") {
          await this.audioCtx.resume().catch(() => {});
        }
        if (
          gen !== this.loadGeneration ||
          this.activeElement !== this.corsAudioElement ||
          !this.wantPlayOnFallback
        ) {
          return;
        }
        await this.corsAudioElement.play();
      })();
      this.activeFallbackPlayPromise.catch((err) => {
        if (gen !== this.loadGeneration || this.activeElement !== this.corsAudioElement) return;
        const name = err instanceof Error ? err.name : "";
        if (name === "AbortError") return;
        this.dispatch(AUDIO_EVENTS.ERROR, {
          originalEvent: new Event("error"),
          errorCode: this.getErrorCode() || AudioErrorCode.NETWORK,
        });
      });
    }
    return true;
  }

  /**
   * 监听原生 DOM 事件并转发为标准事件
   * 仅转发当前活动元素的事件，屏蔽非活动元素清理时的噪声事件
   */
  private bindInternalEvents(el: HTMLAudioElement) {
    const events: AudioEventType[] = Object.values(AUDIO_EVENTS);

    el.addEventListener("seeked", () => {
      if (el === this.activeElement) {
        this.isInternalSeeking = false;
      }
    });

    events.forEach((eventType) => {
      el.addEventListener(eventType, (e) => {
        if (el !== this.activeElement) return;
        if (eventType === AUDIO_EVENTS.ERROR) {
          const code = this.getErrorCode();
          if (
            (code === AudioErrorCode.NETWORK || code === AudioErrorCode.SRC_NOT_SUPPORTED) &&
            this.tryFallbackDirectToProxy()
          ) {
            return;
          }
          this.dispatch(AUDIO_EVENTS.ERROR, {
            originalEvent: e,
            errorCode: code,
          });
        } else {
          this.dispatch(eventType);
        }
      });
    });
  }
}
