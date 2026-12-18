import {
  MAX_STREAM_RECOVERY_ATTEMPTS,
  RECOVERY_LOAD_TIMEOUT_MS,
  STALL_RECOVERY_DELAY_MS,
  streamRecoveryBackoffMs,
} from "../../utils/streamRecovery";
import {
  CrossfadeTransition,
  DEFAULT_CROSSFADE_SECONDS,
  clampCrossfadeSeconds,
} from "./crossfadeTransition";
import { GaplessTransition } from "./gaplessTransition";
import { offlineDownloadEngine } from "../storage/OfflineDownloadEngine";
import { MEDIA_ERR_SRC_NOT_SUPPORTED, MediaStallRecovery } from "./mediaStallRecovery";
import {
  AudioGraph,
  BufferVoice,
  ElementVolumeGain,
  MediaDeck,
  clamp,
  createDefaultAudioContext,
  closeOwnedAudioContext,
  playableEnd,
  resumeAudioContext,
} from "./outputs";
import type { PlaybackOutput } from "./outputs";
import type { FetchLike } from "./resumableFetch";
import type { TransitionHost, TransitionTicket } from "./transitionHost";
import type { RemoteAudioOutput } from "./remoteOutput";
import type { AndroidAudioOutput, AndroidPlaybackSnapshot } from "./AndroidAudioOutput";
import { normalizeEqualizerSettings, readEqualizerSettings, saveEqualizerSettings, type EqualizerSettings } from "./EqualizerEngine";
import { SleepTimerService, type SleepMinutes } from "./SleepTimerService";
import type {
  CrossfadeCurve,
  EngineState,
  LoadOptions,
  PlayableTrack,
  PlaybackEngineEvent,
  PlaybackEngineEventMap,
  PlaybackEngineListener,
  PlaybackSnapshot,
  TrackAudioSettings,
  TransitionKind,
  TransitionMode,
} from "./types";

export {
  CROSSFADE_MAX_SECONDS,
  CROSSFADE_MIN_SECONDS,
  clampCrossfadeSeconds,
} from "./crossfadeTransition";
export type {
  CrossfadeCurve,
  EngineState,
  LoadOptions,
  PlayableTrack,
  PlaybackEngineEvent,
  PlaybackEngineEventMap,
  PlaybackEngineListener,
  PlaybackSnapshot,
  TrackAudioSettings,
  TransitionKind,
  TransitionMode,
} from "./types";

export interface PlaybackEngineOptions {
  nativeOutput?: AndroidAudioOutput;
  transitionMode?: TransitionMode;
  albumAware?: boolean;
  /** Clamped to 1–10 s. */
  crossfadeSeconds?: number;
  crossfadeCurve?: CrossfadeCurve;
  volume?: number;
  gaplessPrefetchRatio?: number;
  maxGaplessDecodeSeconds?: number;
  maxGaplessFetchBytes?: number;
  stallTimeoutMs?: number;
  recoveryLoadTimeoutMs?: number;
  maxRecoveryAttempts?: number;
  fetchImpl?: FetchLike;
  fetchInit?: Omit<RequestInit, "headers" | "signal">;
  fetchHeaders?: Record<string, string>;
  /**
   * `undefined` creates (and owns) an AudioContext when the browser supports one.
   * Pass `null` to force the HTMLAudioElement-only fallback, or an existing
   * context to share it (the engine will not close a shared context).
   */
  audioContext?: AudioContext | null;
  createAudioElement?: () => HTMLAudioElement;
  /** Required for Web Audio routing when streams are served from another origin. */
  crossOrigin?: "anonymous" | "use-credentials" | null;
}

/** The subset the queue store depends on; lets tests substitute a fake engine. */
export interface QueuePlaybackEngine {
  readonly nativeOutput?: AndroidAudioOutput;
  stopNativePlayback?(): Promise<void> | void;
  load(track: PlayableTrack, options?: LoadOptions): Promise<void>;
  setUpcoming(track: PlayableTrack | null): void;
  play(): Promise<void>;
  pause(): void;
  seek(seconds: number): void;
  getPosition(): number;
  on<K extends PlaybackEngineEvent>(event: K, listener: PlaybackEngineListener<K>): () => void;
}

const PROGRESS_TICK_MS = 250;
/** Emitted with `error` when autoplay policy rejects `play()`; a user gesture can retry. */
export const PLAYBACK_BLOCKED_MESSAGE = "The browser blocked playback. Press play to start.";
const DEFAULT_PREFETCH_RATIO = 0.9;
const DEFAULT_MAX_DECODE_SECONDS = 20 * 60;
const DEFAULT_MAX_FETCH_BYTES = 150 * 1024 * 1024;
const DESKTOP_MAX_DECODED_PCM_BYTES = 128 * 1024 * 1024;
const MOBILE_MAX_DECODED_PCM_BYTES = 48 * 1024 * 1024;
function defaultMaxDecodedPcmBytes(): number {
  if (typeof navigator !== "undefined" && /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent)) {
    return MOBILE_MAX_DECODED_PCM_BYTES;
  }
  return DESKTOP_MAX_DECODED_PCM_BYTES;
}
const GAPLESS_SCHEDULE_LEAD_SECONDS = 1.5;
const CROSSFADE_PRELOAD_LEAD_SECONDS = 8;
const MEDIA_ERR_ABORTED = 1;
const MEDIA_ERR_DECODE = 3;
const HAVE_METADATA = 1;

type AnyListener = (payload: unknown) => void;

function errorName(error: unknown): string {
  return error && typeof error === "object" && "name" in error
    ? String((error as { name: unknown }).name)
    : "";
}

function mediaErrorMessage(code: number | undefined): string {
  if (code === MEDIA_ERR_DECODE) return "This track could not be decoded.";
  if (code === MEDIA_ERR_ABORTED) return "Loading this track was interrupted.";
  return "This track could not be played.";
}

/**
 * Owns all audio output for MusicDeck: two HTMLAudioElement decks (streaming,
 * crossfade, stall recovery) plus decoded Web Audio voices (gapless).
 *
 * Exactly one transition path runs per track change. `beginTransition` only
 * issues a ticket to the handler matching the current mode and only while no
 * other ticket exists; mode changes requested mid-transition are staged until
 * it commits or is cancelled.
 */
export class PlaybackEngine implements QueuePlaybackEngine {
  readonly nativeOutput?: AndroidAudioOutput;
  private nativeEndedKey: string | null = null;
  private nativeError: string | undefined;
  private nativeStopPending: Promise<void> | null = null;
  private nativeSleepEnded = false;
  private nativeVisit: number | undefined;
  private loadSequence = 0;
  readonly sleepTimer: SleepTimerService;
  private equalizerSettings = readEqualizerSettings();
  private sleepStoppedKey: string | null = null;
  private fallbackFade: { start: number; end: number; from: number; to: number } | null = null;
  private fallbackFadeTimer: ReturnType<typeof setTimeout> | undefined;
  private graph: AudioGraph | null = null;
  private createAudioContext: (() => AudioContext | null) | null;
  private pendingAudioContext: AudioContext | null;
  private resumingAudioContext: AudioContext | null = null;
  private readonly ownsAudioContext: boolean;
  private readonly decks: readonly [MediaDeck, MediaDeck];
  private readonly detachers: Array<() => void> = [];
  private readonly listeners = new Map<PlaybackEngineEvent, Set<AnyListener>>();
  private readonly recovery: MediaStallRecovery;
  private readonly gapless: GaplessTransition;
  private readonly crossfade: CrossfadeTransition;
  private active: PlaybackOutput | null = null;
  private upcoming: PlayableTrack | null = null;
  private mode: TransitionMode;
  private albumAware: boolean;
  private activeSourceTrack: PlayableTrack | null = null;
  private upcomingSourceTrack: PlayableTrack | null = null;
  private offlineLookup: symbol | null = null;
  private offlineStartAt: number | undefined;
  private retryOnReconnect = false;
  private upcomingOfflineLookup: symbol | null = null;
  private stagedMode: TransitionMode | null = null;
  private crossfadeSeconds: number;
  private crossfadeCurve: CrossfadeCurve;
  private volume: number;
  private leaseDeadline: number | null = null;
  private wantsPlayback = false;
  private state: EngineState = "idle";
  private transition: TransitionTicket | null = null;
  private ticketSequence = 0;
  private pendingStartAt: { deck: MediaDeck; seconds: number } | null = null;
  /** The streamed output whose trimmed end already ended it, so it ends only once. */
  private trimEndedOutput: PlaybackOutput | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private destroyed = false;
  private remoteOutput: RemoteAudioOutput | null = null;
  private detachRemote: (() => void) | null = null;
  private remoteGeneration = 0;

  constructor(options: PlaybackEngineOptions = {}) {
    this.nativeOutput = options.nativeOutput;
    this.mode = options.transitionMode ?? "off";
    this.albumAware = options.albumAware ?? false;
    this.crossfadeSeconds = clampCrossfadeSeconds(
      options.crossfadeSeconds ?? DEFAULT_CROSSFADE_SECONDS
    );
    this.crossfadeCurve = options.crossfadeCurve ?? "equal-power";
    this.volume = clamp(options.volume ?? 1, 0, 1);

    this.ownsAudioContext = options.audioContext === undefined;
    this.createAudioContext = this.ownsAudioContext ? createDefaultAudioContext : null;
    this.pendingAudioContext = options.audioContext ?? null;

    const createElement = options.createAudioElement ?? (() => new Audio());
    const masterVolume = () => this.volume * this.fallbackSleepLevel() *
      Number(this.leaseDeadline === null || this.leaseDeadline > performance.now());
    const makeDeck = () => {
      const element = createElement();
      if (options.crossOrigin) element.crossOrigin = options.crossOrigin;
      const deck = new MediaDeck(element, null, masterVolume, (skippedDeck) => {
        if (this.active !== skippedDeck) return;
        this.emit("silenceSkipped", { key: skippedDeck.key });
        this.emitTime();
      });
      deck.gain.reset();
      return deck;
    };
    this.decks = [makeDeck(), makeDeck()];
    this.decks.forEach((deck) => this.attachDeck(deck));

    this.recovery = new MediaStallRecovery(
      {
        wantsPlayback: () => this.wantsPlayback,
        recoverySource: (key) => {
          const track = this.activeSourceTrack;
          if (track?.key !== key) return null;
          if (track.normalizedFallback && this.active instanceof MediaDeck && this.active.src === track.src) {
            const fallback = track.normalizedFallback();
            this.activeSourceTrack = { ...track, ...fallback, normalizedFallback: undefined };
            this.updateTrack(key, { gain: fallback.gain });
            return fallback.src;
          }
          const resolvedOfflineId = this.resolveVerifiedOfflineTrackId(track);
          if (!resolvedOfflineId) return null;
          return offlineDownloadEngine.localPlaybackUrl(resolvedOfflineId);
        },
        onStall: (info) => {
          this.cancelTransition("stall");
          this.setState("stalled");
          this.emit("bufferStall", info);
        },
        onRecovered: (info) => {
          if (info.streamUrl && this.activeSourceTrack?.key === info.key) {
            this.activeSourceTrack = { ...this.activeSourceTrack, src: info.streamUrl };
          }
          this.emit("streamRecovered", info);
          this.setState(this.wantsPlayback ? "playing" : "paused");
          this.emitTime();
        },
        onFailed: (info) => {
          this.retryOnReconnect = this.wantsPlayback;
          this.wantsPlayback = false;
          this.setState("error");
          this.emit("recoveryFailed", info);
          this.emit("error", {
            key: info.key,
            message: "Lost connection to the server. Playback will retry when your connection returns.",
          });
        },
      },
      {
        stallTimeoutMs: options.stallTimeoutMs ?? STALL_RECOVERY_DELAY_MS,
        loadTimeoutMs: options.recoveryLoadTimeoutMs ?? RECOVERY_LOAD_TIMEOUT_MS,
        maxAttempts: options.maxRecoveryAttempts ?? MAX_STREAM_RECOVERY_ATTEMPTS,
        backoffMs: streamRecoveryBackoffMs,
      }
    );
    if (typeof window !== "undefined") {
      const reconnect = () => {
        if (this.destroyed || this.remoteOutput || !this.retryOnReconnect || !this.recovery.hasFailed()) return;
        this.retryOnReconnect = false;
        this.wantsPlayback = true;
        this.recovery.retryNow();
      };
      window.addEventListener("online", reconnect);
      window.addEventListener("musicdeck:android-network-available", reconnect);
      this.detachers.push(() => {
        window.removeEventListener("online", reconnect);
        window.removeEventListener("musicdeck:android-network-available", reconnect);
      });
    }

    const host = this.createTransitionHost();
    this.gapless = new GaplessTransition(host, {
      prefetchRatio: options.gaplessPrefetchRatio ?? DEFAULT_PREFETCH_RATIO,
      maxDecodeSeconds: options.maxGaplessDecodeSeconds ?? DEFAULT_MAX_DECODE_SECONDS,
      maxFetchBytes: options.maxGaplessFetchBytes ?? DEFAULT_MAX_FETCH_BYTES,
      maxDecodedPcmBytes: defaultMaxDecodedPcmBytes(),
      scheduleLeadSeconds: GAPLESS_SCHEDULE_LEAD_SECONDS,
      maxFetchRetries: options.maxRecoveryAttempts ?? MAX_STREAM_RECOVERY_ATTEMPTS,
      backoffMs: streamRecoveryBackoffMs,
      fetchImpl: options.fetchImpl,
      fetchInit: options.fetchInit ?? { credentials: "same-origin" },
      fetchHeaders: options.fetchHeaders,
    });
    this.crossfade = new CrossfadeTransition(host, {
      seconds: () => this.crossfadeSeconds,
      curve: () => this.crossfadeCurve,
      canPlan: () => this.wantsPlayback && (this.state === "playing" || this.state === "loading") &&
        this.effectiveMode() === "crossfade" &&
        !this.recovery.isRecovering() && !this.recovery.hasFailed() &&
        !(this.active instanceof MediaDeck && (this.active.element.seeking || this.pendingStartAt)),
      preloadLeadSeconds: CROSSFADE_PRELOAD_LEAD_SECONDS,
    });
    this.sleepTimer = new SleepTimerService({
      fade: (delay, duration) => this.setSleepEnvelope(0, delay, duration),
      restore: () => this.setSleepEnvelope(1, 0, 0.08),
      stop: () => {
        this.sleepStoppedKey = this.activeSourceTrack?.key ?? this.active?.key ?? null;
        this.pause();
        this.stopTicker();
        this.emit("sleepStop", { key: this.sleepStoppedKey });
      },
    });
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibilityChange);
      this.detachers.push(() => document.removeEventListener("visibilitychange", this.onVisibilityChange));
    }
    if (this.pendingAudioContext?.state === "running") this.initializeAudioGraph();
  }

  private readonly onVisibilityChange = () => {
    this.realignSleepClock();
    const context = this.graph?.ctx;
    if (document.visibilityState === "visible" && this.wantsPlayback && !this.remoteOutput && context) {
      this.requestContextResume(context);
    }
  };

  private readonly realignSleepClock = () => {
    this.sleepTimer.realignClock();
    this.sleepTimer.resetBoundaryFade();
    this.updateSleepBoundary();
  };

  private watchAudioClock(ctx: AudioContext): void {
    const onStateChange = () => {
      this.graph?.setLeaseFence(this.remainingLease());
      if (ctx.state !== "running" && this.wantsPlayback) {
        this.cancelTransition("audio-context-suspended");
        this.requestContextResume(ctx);
      }
      this.realignSleepClock();
      this.crossfade.replan();
    };
    ctx.addEventListener?.("statechange", onStateChange);
    this.detachers.push(() => ctx.removeEventListener?.("statechange", onStateChange));
  }

  private initializeAudioGraph(fromGesture = false): void {
    if (this.graph || this.destroyed || this.remoteOutput) return;
    // Keep the current audio path through a transition or a sleep fade.
    if (this.transition || this.active?.isPlaying() ||
      (this.fallbackFade && (this.fallbackFade.to !== 1 || this.fallbackFade.end > Date.now())) ||
      !this.decks.every(deck => deck.canAttachGraph())) return;

    if (!this.pendingAudioContext && this.createAudioContext &&
      (fromGesture || (typeof navigator !== "undefined" && navigator.userActivation?.hasBeenActive))) {
      this.pendingAudioContext = this.createAudioContext();
      this.createAudioContext = null;
    }
    const context = this.pendingAudioContext;
    if (!context || context.state === "closed") return;
    // Capturing an element with createMediaElementSource is permanent. Keep
    // playing directly until its context is running and neither deck is fading.
    if (context.state !== "running") {
      this.requestContextResume(context);
      return;
    }
    this.pendingAudioContext = null;
    let graph: AudioGraph | undefined;
    try {
      graph = new AudioGraph(context, this.ownsAudioContext);
      graph.setVolume(this.volume);
      graph.setLeaseFence(this.remainingLease());
      graph.equalizer?.setSettings(this.equalizerSettings);
    } catch {
      if (graph) graph.dispose();
      else if (this.ownsAudioContext) void closeOwnedAudioContext(context);
      return;
    }
    this.graph = graph;
    this.decks.forEach(deck => deck.attachGraph(graph));
    this.watchAudioClock(context);
    this.realignSleepClock();
  }

  private requestContextResume(context: AudioContext): void {
    if (context.state === "running" || context.state === "closed" || this.resumingAudioContext === context) return;
    this.resumingAudioContext = context;
    void resumeAudioContext(context).then(() => {
      if (this.resumingAudioContext === context) this.resumingAudioContext = null;
      if (this.pendingAudioContext === context && context.state === "running") this.initializeAudioGraph();
    }).catch(() => undefined);
  }

  get equalizerAvailable(): boolean {
    return Boolean(this.graph?.equalizer && !this.remoteOutput && !(this.active?.gain instanceof ElementVolumeGain));
  }

  getEqualizerSettings(): EqualizerSettings {
    return this.equalizerSettings;
  }

  getEqualizerAnalyser(): AnalyserNode | null {
    return this.equalizerAvailable ? this.graph?.equalizer?.getAnalyser() ?? null : null;
  }

  setEqualizerSettings(settings: EqualizerSettings): boolean {
    this.equalizerSettings = normalizeEqualizerSettings(settings);
    this.graph?.equalizer?.setSettings(this.equalizerSettings);
    return saveEqualizerSettings(this.equalizerSettings);
  }

  startSleepTimer(choice: SleepMinutes | "track" | "album", albumKeys: readonly string[] = []): void {
    if (this.destroyed || this.isRemoteOutput) throw new Error("Sleep timer needs a local player.");
    if (typeof choice === "number") {
      this.sleepTimer.armDuration(choice);
      return;
    }
    const key = this.isNativeOutput ? this.activeSourceTrack?.key : this.active?.key;
    if (!key) throw new Error("Start playback to select a track or album boundary.");
    const keys = choice === "track" ? [key] : albumKeys;
    if (keys[0] !== key) throw new Error("The active album changed. Try again.");
    this.sleepTimer.armBoundary(choice, keys);
    if (this.sleepTimer.blocksTransition(key)) {
      this.cancelTransition("sleep-boundary");
      this.gapless.discardPrepared();
      this.crossfade.discardPrepared();
    }
    this.updateSleepBoundary();
  }

  private fallbackSleepLevel(): number {
    const fade = this.fallbackFade;
    if (!fade) return 1;
    const now = Date.now();
    if (now < fade.start) return fade.from;
    if (now >= fade.end) return fade.to;
    return fade.from + (fade.to - fade.from) * (now - fade.start) / (fade.end - fade.start);
  }

  private setSleepEnvelope(to: number, delay: number, duration: number): void {
    this.graph?.setSleepGain(to, delay, duration);
    clearTimeout(this.fallbackFadeTimer);
    const decks = this.decks.filter(deck => deck.gain instanceof ElementVolumeGain);
    if (!decks.length) return;
    const start = Date.now() + delay * 1000;
    this.fallbackFade = { start, end: start + duration * 1000, from: delay > 0 ? 1 : this.fallbackSleepLevel(), to };
    const refresh = () => {
      for (const deck of decks) {
        if (deck.gain instanceof ElementVolumeGain) deck.gain.refresh();
      }
    };
    const tick = () => {
      refresh();
      if (Date.now() < start + duration * 1000) this.fallbackFadeTimer = setTimeout(tick, 40);
    };
    if (delay > 0) {
      refresh();
      this.fallbackFadeTimer = setTimeout(tick, delay * 1000);
    }
    else tick();
  }

  get usesWebAudio(): boolean {
    return this.graph !== null;
  }

  // ---------------------------------------------------------------- events

  on<K extends PlaybackEngineEvent>(event: K, listener: PlaybackEngineListener<K>): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const stored = listener as AnyListener;
    set.add(stored);
    return () => {
      set?.delete(stored);
    };
  }

  onTrackEnd(listener: PlaybackEngineListener<"trackEnd">): () => void {
    return this.on("trackEnd", listener);
  }

  onBufferStall(listener: PlaybackEngineListener<"bufferStall">): () => void {
    return this.on("bufferStall", listener);
  }

  onStreamRecovered(listener: PlaybackEngineListener<"streamRecovered">): () => void {
    return this.on("streamRecovered", listener);
  }

  // ---------------------------------------------------------------- commands

  get isRemoteOutput(): boolean { return this.remoteOutput !== null && this.remoteOutput !== this.nativeOutput; }
  get isNativeOutput(): boolean { return this.remoteOutput !== null && this.remoteOutput === this.nativeOutput; }

  private attachNativeOutput(output: AndroidAudioOutput, restored?: AndroidPlaybackSnapshot) {
    this.recovery.cancel();
    this.cancelTransition("native-output");
    this.gapless.discardPrepared(); this.crossfade.discardPrepared();
    this.stopTicker();
    this.active?.release(); this.active = null;
    this.pendingStartAt = null;
    this.upcoming = null;
    this.remoteOutput = output;
    const accept = (snapshot: AndroidPlaybackSnapshot) => {
      if (this.remoteOutput !== output || this.offlineLookup) return;
      if (snapshot.sleep) {
        this.sleepTimer.syncDelegated(snapshot.sleep.plan, snapshot.sleep.fading, snapshot.sleep.ended);
        if (snapshot.sleep.ended && !this.nativeSleepEnded) this.emit("sleepStop", { key: snapshot.key });
        this.nativeSleepEnded = Boolean(snapshot.sleep.ended);
      }
      if (!snapshot.key) {
        if (this.nativeStopPending) return;
        if (snapshot.state === "idle" && this.activeSourceTrack) {
          this.activeSourceTrack = null;
          this.wantsPlayback = false;
          this.setState("idle");
          this.emit("nativeStop", undefined);
        }
        return;
      }
      const restarted = snapshot.key === this.activeSourceTrack?.key && snapshot.visit !== undefined &&
        this.nativeVisit !== undefined && this.nativeVisit !== snapshot.visit;
      this.nativeVisit = snapshot.visit;
      if (snapshot.key !== this.activeSourceTrack?.key || restarted) {
        const track = output.trackFor(snapshot.key);
        if (!track) return;
        this.activeSourceTrack = track;
        this.emit("nativeTrackChange", {
          key: snapshot.key, state: snapshot.state, ...(restarted ? { restarted: true } : {}),
          ...(snapshot.current && snapshot.index !== undefined && track.nativeMetadata ? {
            entry: { track: { ...track.nativeMetadata.track, ...(track.offlineOnly ? { offlineOnly: true } : {}) },
              index: snapshot.index, unshuffledIndex: track.unshuffledIndex },
          } : {}),
        });
      }
      this.wantsPlayback = ["playing", "loading", "buffering", "stalled", "transitioning"].includes(snapshot.state);
      this.setState(snapshot.state);
      this.emit("timeUpdate", { key: snapshot.key, position: snapshot.position, duration: snapshot.duration });
      if (snapshot.error && snapshot.error !== this.nativeError) this.emit("error", { key: snapshot.key, message: snapshot.error });
      this.nativeError = snapshot.error;
      // Let the restored queue enter React state before asking it to continue.
      if (snapshot !== restored) {
        if (snapshot.ended && this.nativeEndedKey !== snapshot.key) this.emit("trackEnd", { key: snapshot.key });
        this.nativeEndedKey = snapshot.ended ? snapshot.key : null;
      }
    };
    this.detachRemote = output.subscribe(accept);
    this.sleepTimer.setDelegate(plan => {
      void output.setSleepPlan(plan).catch(error => {
        this.sleepTimer.syncDelegated(null, false);
        this.emit("error", { key: this.activeSourceTrack?.key ?? null, message: error.message });
      });
    }, !restored);
    if (restored) accept(restored);
    this.syncNativeAudioSettings();
    if (restored?.volume === undefined) void output.setVolume(this.volume).catch(() => undefined);
  }

  adoptNativePlayback(snapshot: AndroidPlaybackSnapshot, owner: string) {
    if (!this.nativeOutput || this.remoteOutput || !this.nativeOutput.adopt(snapshot, owner)) return false;
    this.attachNativeOutput(this.nativeOutput, snapshot);
    return true;
  }

  stopNativePlayback() {
    this.offlineLookup = null;
    this.retryOnReconnect = false;
    ++this.loadSequence;
    this.nativeOutput?.cancelQueuePreparation();
    return this.releaseNativePlayback();
  }

  private releaseNativePlayback() {
    if (!this.nativeOutput || this.remoteOutput !== this.nativeOutput) return;
    if (this.nativeStopPending) return this.nativeStopPending;
    const output = this.nativeOutput;
    this.nativeStopPending = output.stop().then(() => {
      this.detachRemote?.(); this.detachRemote = null;
      this.remoteOutput = null;
      this.activeSourceTrack = null;
      this.wantsPlayback = false;
      this.sleepTimer.setDelegate(null);
      this.setState("idle");
    }).catch(error => {
      this.emit("error", { key: this.activeSourceTrack?.key ?? null, message: error.message });
      throw error;
    }).finally(() => { this.nativeStopPending = null; });
    return this.nativeStopPending;
  }

  async setRemoteOutput(output: RemoteAudioOutput | null): Promise<void> {
    if (this.destroyed) return;
    if (this.remoteOutput === output) {
      if (output && this.activeSourceTrack && output.getSnapshot().disconnected) {
        await this.load(this.activeSourceTrack, { startAt: this.getPosition(), autoplay: false });
      }
      return;
    }
    const track = this.activeSourceTrack;
    if (output) this.sleepTimer.cancel();
    const position = this.getPosition();
    const autoplay = this.state === "playing" || this.wantsPlayback;
    this.offlineLookup = null;
    const previous = this.remoteOutput;
    if (previous && previous === this.nativeOutput) {
      await this.releaseNativePlayback();
      this.activeSourceTrack = track;
    } else if (previous) await previous.pause();
    this.detachRemote?.(); this.detachRemote = null;
    const generation = ++this.remoteGeneration;
    this.offlineLookup = null;
    this.retryOnReconnect = false;
    this.upcomingOfflineLookup = null;
    this.cancelTransition("output-changed");
    this.recovery.cancel();
    this.gapless.discardPrepared(); this.crossfade.discardPrepared();
    this.stopTicker();
    this.active?.release(); this.active = null;
    this.decks.forEach((deck) => deck.release());
    this.pendingStartAt = null;
    this.remoteOutput = output;
    this.upcoming = output ? null : this.upcomingSourceTrack ? this.albumTrack(this.upcomingSourceTrack) : null;
    if (output) {
      this.detachRemote = output.subscribe((snapshot) => {
        if (!snapshot.key || this.remoteOutput !== output || snapshot.key !== this.activeSourceTrack?.key) return;
        if (snapshot.disconnected) {
          // Never auto-resume locally after a receiver loss: it may still be audible.
          this.wantsPlayback = false;
          this.setState("paused");
          return;
        }
        this.setState(snapshot.state);
        this.emit("timeUpdate", { key: snapshot.key, position: snapshot.position, duration: snapshot.duration });
        if (snapshot.ended) {
          this.wantsPlayback = false;
          this.emit("trackEnd", { key: snapshot.key });
        }
      });
      await output.setVolume(this.volume);
    }
    if (track && generation === this.remoteGeneration && track.key === this.activeSourceTrack?.key) {
      await this.load(this.activeSourceTrack, { startAt: position, autoplay: output ? autoplay : false });
    }
  }

  /** Called after the receiver has been stopped, or a lost session has been acknowledged. */
  async releaseRemoteOutput(expected?: RemoteAudioOutput): Promise<void> {
    if (!this.isRemoteOutput || !this.remoteOutput || (expected && expected !== this.remoteOutput)) return;
    this.detachRemote?.(); this.detachRemote = null;
    const track = this.activeSourceTrack;
    const position = this.getPosition();
    this.remoteOutput = null; ++this.remoteGeneration;
    this.upcoming = this.upcomingSourceTrack ? this.albumTrack(this.upcomingSourceTrack) : null;
    this.wantsPlayback = false;
    if (track) await this.load(track, { startAt: position, autoplay: false });
  }

  private remoteFailure(error: unknown): void {
    console.error("Remote audio output failed:", error instanceof Error ? error.message : "Receiver operation failed");
    this.wantsPlayback = false;
    this.setState("error");
    this.emit("error", { key: this.activeSourceTrack?.key ?? null,
      message: error instanceof Error ? error.message : "The remote audio operation failed." });
  }

  private resolveVerifiedOfflineTrackId(track: PlayableTrack | null | undefined): string | null {
    if (!track) return null;
    const metadataTrack = track.nativeMetadata?.track;
    const candidate = metadataTrack
      ? { ...metadataTrack, id: metadataTrack.id ?? track.offlineTrackId }
      : track.offlineTrackId;
    if (!candidate) return null;
    if (typeof offlineDownloadEngine.resolveOfflineTrackId === "function") {
      const resolved = offlineDownloadEngine.resolveOfflineTrackId(candidate);
      if (resolved) return resolved;
    }
    if (!track.offlineTrackId) return null;
    return offlineDownloadEngine.getSnapshot().tracks.some(
      (item) => item.track_id === track.offlineTrackId && item.status === "verified",
    )
      ? track.offlineTrackId
      : null;
  }

  async load(track: PlayableTrack, options: LoadOptions = {}): Promise<void> {
    if (this.destroyed) return;
    const sequence = ++this.loadSequence;
    if (this.nativeStopPending) {
      await this.nativeStopPending;
      if (this.destroyed || sequence !== this.loadSequence) return;
    }
    this.offlineLookup = null;
    this.retryOnReconnect = false;
    this.sleepStoppedKey = null;
    this.sleepTimer.updateBoundary(track.key, null, false);
    const native = this.nativeOutput;
    native?.cancelQueuePreparation();
    this.activeSourceTrack = track;
    let local: string | null = null;
    const resolvedOfflineId = !this.isRemoteOutput ? this.resolveVerifiedOfflineTrackId(track) : null;
    if (resolvedOfflineId) {
      // Gain and trim updates can replace the track object during verification.
      // Only a newer load or an output change can supersede this selection.
      const request = Symbol();
      this.offlineLookup = request;
      this.offlineStartAt = options.startAt;
      this.wantsPlayback = options.autoplay ?? true;
      this.cancelTransition("superseded");
      this.recovery.cancel();
      if (this.isNativeOutput && native?.getSnapshot().key !== track.key) void native?.pause().catch(() => undefined);
      if (this.active && this.active.key !== track.key) {
        const previous = this.active;
        this.active = null;
        this.pendingStartAt = null;
        this.recovery.watch(null);
        this.stopTicker();
        previous.release();
      }
      this.setState(this.wantsPlayback ? "loading" : "paused");
      let nativeLocal = false;
      let readError: unknown;
      try {
        if (native?.hasLocalPlayback()) {
          nativeLocal = await native.prepareDownload(track, () => !this.destroyed && this.offlineLookup === request);
        }
        if (!nativeLocal && this.offlineLookup === request) local = await offlineDownloadEngine.localPlaybackUrl(resolvedOfflineId);
      } catch (error) {
        readError = error;
      }
      if (this.destroyed || this.offlineLookup !== request) return;
      this.offlineLookup = null;
      track = this.activeSourceTrack ?? track;
      options = { startAt: this.offlineStartAt, autoplay: this.wantsPlayback };
      if (!local && !nativeLocal && (track.offlineOnly || navigator.onLine === false)) {
        if (this.isNativeOutput) await this.releaseNativePlayback();
        if (this.destroyed || sequence !== this.loadSequence) return;
        this.active?.pause();
        this.wantsPlayback = false;
        this.setState("error");
        this.emit("error", { key: track.key, message: readError instanceof Error ? readError.message
          : "This track has no verified offline audio. Download it again when connected." });
        return;
      }
    } else if (!this.isRemoteOutput && (track.offlineOnly || (track.offlineTrackId && navigator.onLine === false))) {
      if (this.isNativeOutput) await this.releaseNativePlayback();
      if (this.destroyed || sequence !== this.loadSequence) return;
      this.active?.pause(); this.wantsPlayback = false; this.setState("error");
      this.emit("error", { key: track.key, message: "Open Downloads for this device before playing saved audio." }); return;
    }
    if (native && (!this.remoteOutput || this.remoteOutput === native)) {
      if (!local && native.canPlay(track)) {
        if (!this.remoteOutput) this.attachNativeOutput(native);
      } else if (this.remoteOutput === native) {
        await this.releaseNativePlayback();
        if (this.destroyed || sequence !== this.loadSequence) return;
        this.activeSourceTrack = track;
      }
    }
    if (this.remoteOutput) {
      const output = this.remoteOutput;
      const generation = ++this.remoteGeneration;
      this.wantsPlayback = options.autoplay ?? true;
      this.nativeEndedKey = null;
      this.nativeVisit = undefined;
      this.nativeError = undefined;
      this.setState("loading");
      try { await output.load(track, options); }
      catch (error) { if (generation === this.remoteGeneration && sequence === this.loadSequence) this.remoteFailure(error); }
      return;
    }
    if (local) track = { ...track, src: local };
    track = this.albumTrack(track);
    const startAt = Math.max(0, options.startAt ?? 0);
    const autoplay = options.autoplay ?? true;
    this.cancelTransition("superseded");

    const previous = this.active;
    const recoveryBroken = this.recovery.isRecovering() || this.recovery.hasFailed();
    if (
      previous && previous.key === track.key && previous.src === track.src &&
      !recoveryBroken && previous.isSeekable()
    ) {
      previous.configure(track);
      this.trimEndedOutput = null;
      // Restarting from 0 still skips leading silence.
      previous.seek(startAt > 0 ? startAt : previous.trim().start);
      this.wantsPlayback = autoplay;
      if (autoplay) {
        await this.startOutput(previous);
      } else {
        previous.pause();
        this.setState("paused");
      }
      this.emitTime();
      return;
    }

    this.recovery.cancel();
    const adopted = this.adoptPrepared(track);
    this.gapless.discardPrepared();
    this.crossfade.discardPrepared();
    if (previous && previous !== adopted) previous.release();
    if (autoplay) this.initializeAudioGraph();

    let output: PlaybackOutput;
    if (adopted) {
      // The prepared copy may predate settings that resolved since.
      adopted.configure(track);
      output = adopted;
    } else {
      const deck = previous === this.decks[0] ? this.decks[1] : this.decks[0];
      deck.load(track, "auto");
      output = deck;
    }

    this.setActive(output);
    this.wantsPlayback = autoplay;
    if (startAt > 0) {
      if (output instanceof MediaDeck && output.element.readyState < HAVE_METADATA) {
        this.pendingStartAt = { deck: output, seconds: startAt };
      } else {
        output.seek(startAt);
      }
    }

    if (autoplay) {
      this.setState("loading");
      await this.startOutput(output);
    } else {
      this.setState("paused");
    }
  }

  async play(): Promise<void> {
    this.retryOnReconnect = false;
    if (this.offlineLookup) {
      this.wantsPlayback = true;
      this.setState("loading");
      return;
    }
    if (this.remoteOutput) {
      this.wantsPlayback = true;
      try { await this.remoteOutput.play(); } catch (error) { this.remoteFailure(error); }
      return;
    }
    const output = this.active;
    if (!output || this.destroyed) return;
    if (this.sleepStoppedKey === output.key) {
      this.sleepStoppedKey = null;
      const end = playableEnd(output);
      if (end !== null && output.position() >= end - 0.05) output.seek(output.trim().start);
    }
    this.wantsPlayback = true;
    if (this.graph) this.requestContextResume(this.graph.ctx);
    if (this.recovery.retryNow() || this.recovery.isRecovering()) {
      this.setState("stalled");
      return;
    }

    if (!output.isPlaying()) this.setState(this.transition ? "transitioning" : "loading");
    await this.startOutput(output);
  }

  async unlock(): Promise<void> {
    this.initializeAudioGraph(true);
    if (this.graph) this.requestContextResume(this.graph.ctx);
  }

  isReadyForResume(): boolean {
    if (this.remoteOutput && this.remoteOutput === this.nativeOutput) {
      const snapshot = this.remoteOutput.getSnapshot();
      return snapshot.key === this.activeSourceTrack?.key && snapshot.state === "paused" &&
        snapshot.prepared === true && snapshot.seekable === true && snapshot.duration > 0;
    }
    if (this.remoteOutput) return false;
    const output = this.active;
    if (!output || this.pendingStartAt) return false;
    return output instanceof BufferVoice || (output instanceof MediaDeck &&
      output.element.readyState >= 3 && !output.element.seeking &&
      output.element.duration > 0 && output.isSeekable());
  }

  async pauseAndConfirm(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error("Playback command cancelled.");
    if (!this.remoteOutput) { this.pause(); return; }
    this.retryOnReconnect = false;
    this.wantsPlayback = false;
    if (this.offlineLookup) this.active?.pause();
    if (this.remoteOutput === this.nativeOutput && this.nativeOutput) {
      await this.nativeOutput.pause(signal);
      const { state } = this.nativeOutput.getSnapshot();
      if (state !== "paused" && state !== "idle" && state !== "error") {
        throw new Error("Android did not confirm that playback paused.");
      }
      if (this.offlineLookup) this.setState("paused");
    } else {
      await this.remoteOutput.pause();
    }
  }

  async seekAndConfirm(seconds: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error("Playback command cancelled.");
    const snapshot = this.getSnapshot();
    if (!snapshot.key || !Number.isFinite(seconds) || !Number.isFinite(snapshot.duration) ||
        snapshot.duration <= 0 || !this.isSeekable()) throw new Error("The active stream is not seekable.");
    const target = clamp(seconds, 0, Math.max(0, snapshot.duration - 0.05));
    if (this.isNativeOutput) await this.nativeOutput!.seekConfirmed(target, signal);
    else this.seek(target);
    await this.waitForOutput(snapshot.key, current => {
      const landed = Math.abs(current.position - target) < .25;
      if (this.isNativeOutput) return landed && this.nativeOutput!.getSnapshot().prepared === true;
      return landed && !(this.active instanceof MediaDeck && this.active.element.seeking);
    }, "The player could not complete the seek in time.", signal);
  }

  async playAndConfirm(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error("Playback command cancelled.");
    const { key } = this.getSnapshot();
    if (!key) throw new Error("The selected device has no loaded track.");
    if (this.isNativeOutput) {
      this.retryOnReconnect = false;
      this.wantsPlayback = true;
      await this.nativeOutput!.play(signal);
    } else {
      await this.play();
    }
    const state = this.getSnapshot().state;
    if (state === "paused" || state === "idle") throw new Error(PLAYBACK_BLOCKED_MESSAGE);
    await this.waitForOutput(key, snapshot => snapshot.state === "playing" || snapshot.state === "transitioning",
      "The selected device did not start playing in time.", signal);
  }

  private waitForOutput(key: string, matches: (snapshot: PlaybackSnapshot) => boolean, timeoutMessage: string, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      const request = new AbortController();
      let next: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: Error) => {
        if (request.signal.aborted) return;
        request.abort();
        clearTimeout(timeout);
        clearTimeout(next);
        signal?.removeEventListener("abort", cancel);
        if (error) reject(error); else resolve();
      };
      const cancel = () => finish(new Error("Playback command cancelled."));
      const timeout = setTimeout(() => finish(new Error(timeoutMessage)), 8000);
      const check = () => {
        if (request.signal.aborted) return;
        const snapshot = this.getSnapshot();
        if (snapshot.key !== key || snapshot.state === "error") {
          finish(new Error("Playback changed or the stream failed before the command completed."));
        } else if (matches(snapshot)) {
          finish();
        } else {
          next = setTimeout(async () => {
            try {
              if (this.isNativeOutput) await this.nativeOutput?.refresh(request.signal);
              check();
            } catch (error) { finish(error instanceof Error ? error : new Error(timeoutMessage)); }
          }, 100);
        }
      };
      if (signal?.aborted) cancel();
      else {
        signal?.addEventListener("abort", cancel, { once: true });
        check();
      }
    });
  }

  pause(): void {
    this.retryOnReconnect = false;
    this.wantsPlayback = false;
    if (this.offlineLookup) {
      this.active?.pause();
      if (this.isNativeOutput) void this.nativeOutput?.pause().catch(() => undefined);
      this.setState("paused");
      return;
    }
    if (this.remoteOutput) {
      void this.remoteOutput.pause().catch((error) => this.remoteFailure(error));
      return;
    }
    this.active?.pause();
    this.cancelTransition("paused");
    this.setState(this.active || this.offlineLookup ? "paused" : "idle");
  }

  seek(seconds: number): void {
    if (this.offlineLookup && Number.isFinite(seconds)) {
      this.offlineStartAt = Math.max(0, seconds);
      return;
    }
    if (this.remoteOutput && Number.isFinite(seconds)) {
      void this.remoteOutput.seek(Math.max(0, seconds)).catch((error) => this.remoteFailure(error));
      return;
    }
    const output = this.active;
    if (!output || !Number.isFinite(seconds)) return;
    this.sleepTimer.resetBoundaryFade();
    if (this.recovery.isRecovering() || this.recovery.hasFailed()) {
      if (output instanceof MediaDeck) output.rememberSeek(Math.max(0, seconds));
      this.recovery.updatePosition(seconds);
      return;
    }
    this.cancelTransition("seek");
    this.crossfade.abort();
    this.trimEndedOutput = null;
    if (output instanceof MediaDeck && this.pendingStartAt?.deck === output) {
      this.pendingStartAt = { deck: output, seconds: Math.max(0, seconds) };
      return;
    }
    output.seek(seconds);
    this.emitTime();
    this.crossfade.replan();
  }

  /** Tells the engine which entry follows the active one; `null` at the end of the queue. */
  setUpcoming(track: PlayableTrack | null): void {
    this.upcomingOfflineLookup = null;
    this.upcomingSourceTrack = track;
    if (this.remoteOutput) { this.upcoming = null; return; }
    const upcomingOfflineId = this.resolveVerifiedOfflineTrackId(track);
    if (upcomingOfflineId) {
      const cached = offlineDownloadEngine.cachedPlaybackUrl(upcomingOfflineId);
      if (cached) { this.installUpcoming({ ...track!, src: cached }); return; }
      const request = Symbol();
      this.upcomingOfflineLookup = request;
      this.installUpcoming(null);
      void offlineDownloadEngine.localPlaybackUrl(upcomingOfflineId).catch(() => null).then((local) => {
        if (this.destroyed || this.upcomingOfflineLookup !== request) return;
        this.upcomingOfflineLookup = null;
        const upcoming = this.upcomingSourceTrack;
        if (!upcoming) return;
        this.installUpcoming(local ? { ...upcoming, src: local } : upcoming.offlineOnly || navigator.onLine === false ? null : upcoming);
      });
      return;
    }
    this.installUpcoming(track);
  }

  private installUpcoming(track: PlayableTrack | null): void {
    if (track) track = this.albumTrack(track);
    const current = this.upcoming;
    if (current?.key === track?.key && current?.src === track?.src) {
      this.upcoming = track;
      return;
    }
    this.upcoming = track;
    if (this.transition && this.transition.toKey !== track?.key) {
      this.cancelTransition("upcoming-changed");
    }
    this.gapless.discardPrepared();
    this.crossfade.discardPrepared();
    this.crossfade.replan();
  }

  setTransitionMode(mode: TransitionMode): void {
    if (this.transition && mode !== "off") {
      this.stagedMode = mode === this.mode ? null : mode;
      return;
    }
    if (mode === "off") {
      this.stagedMode = null;
      this.cancelTransition("transition-off");
    }
    this.applyMode(mode);
    this.syncNativeAudioSettings();
  }

  setAlbumAware(enabled: boolean): void {
    if (this.albumAware === enabled) return;
    this.albumAware = enabled;
    this.syncNativeAudioSettings();
    this.cancelTransition("album-mode-changed");
    this.gapless.discardPrepared();
    this.crossfade.discardPrepared();
    this.upcoming = this.upcomingSourceTrack ? this.albumTrack(this.upcomingSourceTrack) : null;
    if (this.activeSourceTrack) this.active?.configure(this.albumTrack(this.activeSourceTrack));
    this.trimEndedOutput = null;
    this.crossfade.replan();
  }

  private albumTrack(track: PlayableTrack): PlayableTrack {
    return this.albumAware && track.albumPlaybackId ? { ...track, trimStart: 0, trimEnd: null, silenceTrim: null } : track;
  }

  private effectiveMode(): TransitionMode {
    if (this.sleepTimer.blocksTransition(this.active?.key ?? null) ||
      (this.graph && this.graph.ctx.state !== "running")) return "off";
    const current = this.activeSourceTrack;
    return this.albumAware && current?.albumPlaybackId && current.albumPlaybackId === this.upcoming?.albumPlaybackId &&
      current.albumTrackIndex !== undefined && this.upcoming?.albumTrackIndex === current.albumTrackIndex + 1
      ? "gapless" : this.mode;
  }

  /**
   * Applies gain/trim values that resolved after a queue entry was handed to
   * the engine (loudness or silence analysis). Reaches the active output, the
   * upcoming entry and anything already prepared for it. A trim change on
   * either side of an in-flight transition cancels it so it is re-planned
   * against the new boundary.
   */
  updateTrack(key: string, settings: TrackAudioSettings): void {
    if (this.destroyed || !key) return;
    if (this.activeSourceTrack?.key === key) this.activeSourceTrack = { ...this.activeSourceTrack, ...settings };
    if (this.upcomingSourceTrack?.key === key) this.upcomingSourceTrack = { ...this.upcomingSourceTrack, ...settings };
    if (this.isNativeOutput && this.nativeOutput && this.activeSourceTrack) this.nativeOutput.updateTrack(key, settings);
    if (this.albumAware && ((this.active?.key === key && this.activeSourceTrack?.albumPlaybackId) ||
      (this.upcoming?.key === key && this.upcoming.albumPlaybackId))) {
      settings = { ...settings, trimStart: undefined, trimEnd: undefined, silenceTrim: undefined };
    }
    if (this.upcoming?.key === key) this.upcoming = { ...this.upcoming, ...settings };
    const trimChanged = settings.trimStart !== undefined || settings.trimEnd !== undefined || settings.silenceTrim !== undefined;
    const transition = this.transition;
    if (trimChanged && transition && (transition.fromKey === key || transition.toKey === key)) {
      this.cancelTransition("track-updated");
    }
    const outputs = new Set<PlaybackOutput>(this.decks);
    if (this.active) outputs.add(this.active);
    const scheduled = this.gapless.scheduledVoice();
    if (scheduled) outputs.add(scheduled);
    outputs.forEach((output) => {
      if (output.key === key) output.configure(settings);
    });
    if (trimChanged) {
      if (this.active?.key === key) this.trimEndedOutput = null;
      this.crossfade.replan();
    }
  }

  setCrossfadeSeconds(seconds: number): void {
    this.crossfadeSeconds = clampCrossfadeSeconds(seconds);
    this.syncNativeAudioSettings();
    this.crossfade.replan();
  }

  setCrossfadeCurve(curve: CrossfadeCurve): void {
    this.crossfadeCurve = curve;
    this.syncNativeAudioSettings();
  }

  private syncNativeAudioSettings() {
    if (!this.isNativeOutput) return;
    this.nativeOutput?.setAudioSettings({ mode: this.mode, seconds: this.crossfadeSeconds,
      curve: this.crossfadeCurve, albumAware: this.albumAware });
  }

  isSeekable(): boolean | undefined {
    if (this.remoteOutput) return this.remoteOutput.getSnapshot().seekable;
    if (this.active instanceof MediaDeck && this.active.element.readyState < HAVE_METADATA) return undefined;
    return this.active?.isSeekable();
  }

  setVolume(volume: number): void {
    this.applyVolume(volume);
    if (this.remoteOutput) {
      void this.remoteOutput.setVolume(this.volume).catch((error) => this.remoteFailure(error));
    }
  }

  private remainingLease() {
    return this.leaseDeadline === null ? null : Math.max(0, this.leaseDeadline - performance.now());
  }

  /** Gate rendered audio even if a background tab delays its JavaScript timer. */
  setPlaybackLeaseDeadline(deadline: number | null): void {
    this.leaseDeadline = deadline;
    this.graph?.setLeaseFence(this.remainingLease());
    for (const deck of this.decks) {
      if (deck.gain instanceof ElementVolumeGain) deck.gain.refresh();
    }
  }

  canFenceBackgroundOutput(): boolean {
    return this.isNativeOutput || !this.active?.isPlaying() || this.active instanceof BufferVoice ||
      (this.active instanceof MediaDeck && this.active.routedThroughWebAudio);
  }

  async setVolumeAndConfirm(volume: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error("Playback command cancelled.");
    if (this.isNativeOutput) await this.nativeOutput!.setVolumeConfirmed(volume, signal);
    else if (this.remoteOutput) await this.remoteOutput.setVolume(volume);
    if (signal?.aborted) throw new Error("Playback command cancelled.");
    this.applyVolume(volume);
  }

  private applyVolume(volume: number) {
    this.volume = clamp(Number.isFinite(volume) ? volume : 1, 0, 1);
    this.graph?.setVolume(this.volume);
    for (const deck of this.decks) {
      if (deck.gain instanceof ElementVolumeGain) deck.gain.refresh();
    }
  }

  getPosition(): number {
    if (this.offlineLookup) return this.offlineStartAt ?? 0;
    if (this.remoteOutput) return this.remoteOutput.getSnapshot().position;
    const saved = this.recovery.savedPosition();
    if (saved !== null) return saved;
    return this.active?.position() ?? 0;
  }

  getTrimmedStart(): number {
    if (this.isNativeOutput) return this.nativeOutput?.getSnapshot().trimStart ?? 0;
    return this.active?.trim().start ?? 0;
  }

  getSnapshot(): PlaybackSnapshot {
    if (this.remoteOutput) {
      const remote = this.remoteOutput.getSnapshot();
      return { key: this.activeSourceTrack?.key ?? null, state: this.state,
        position: remote.position, duration: remote.duration, seekable: remote.seekable,
        mode: this.isNativeOutput ? this.mode : "off", transition: this.isNativeOutput && this.state === "transitioning" ? "crossfade" : null };
    }
    const duration = this.active?.duration() ?? Number.NaN;
    return {
      key: this.active?.key ?? null,
      state: this.state,
      position: this.getPosition(),
      duration: Number.isFinite(duration) ? duration : 0,
      mode: this.stagedMode ?? this.mode,
      transition: this.transition?.kind ?? null,
    };
  }

  getAudioDiagnostics() {
    const graph = this.graph && this.active && !(this.active.gain instanceof ElementVolumeGain) ? this.graph : null;
    const level = this.active?.gain.getLevel() ?? 1;
    return {
      path: graph ? "Web Audio" as const : "HTML Audio" as const,
      sampleRateHz: graph ? graph.ctx.sampleRate : null,
      outputChannels: graph ? graph.ctx.destination.channelCount : null,
      outputDeviceType: "Not exposed by browser",
      gainDb: level > 0 ? 20 * Math.log10(level) : null,
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.cancelTransition("destroyed");
    this.detachRemote?.(); this.detachRemote = null;
    this.remoteOutput = null; ++this.remoteGeneration;
    this.nativeOutput?.destroy();
    this.destroyed = true;
    this.wantsPlayback = false;
    this.sleepTimer.dispose();
    clearTimeout(this.fallbackFadeTimer);
    this.stopTicker();
    this.recovery.dispose();
    this.gapless.dispose();
    this.crossfade.dispose();
    if (this.active instanceof BufferVoice) this.active.release();
    this.active = null;
    this.upcoming = null;
    this.activeSourceTrack = null;
    this.upcomingSourceTrack = null;
    this.detachers.splice(0).forEach((detach) => detach());
    this.decks.forEach((deck) => deck.dispose());
    this.graph?.dispose();
    const pendingContext = this.pendingAudioContext;
    this.pendingAudioContext = null;
    this.resumingAudioContext = null;
    if (pendingContext && this.ownsAudioContext) void closeOwnedAudioContext(pendingContext);
    this.listeners.clear();
  }

  // ---------------------------------------------------------------- internals

  private emit<K extends PlaybackEngineEvent>(event: K, payload: PlaybackEngineEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of Array.from(set)) {
      try {
        listener(payload);
      } catch (error) {
        console.error(`PlaybackEngine "${event}" listener failed:`, error);
      }
    }
  }

  private setState(state: EngineState): void {
    if (this.state === state || this.destroyed) return;
    this.state = state;
    this.updateSleepBoundary();
    const key = (this.remoteOutput || this.offlineLookup ? this.activeSourceTrack?.key : this.active?.key) ?? null;
    this.emit("stateChange", { key, state });
    this.crossfade.replan();
  }

  private emitTime(): void {
    const output = this.active;
    if (!output) return;
    this.updateSleepBoundary();
    const duration = output.duration();
    this.emit("timeUpdate", {
      key: output.key,
      position: this.getPosition(),
      duration: Number.isFinite(duration) ? duration : 0,
    });
  }

  private applyMode(mode: TransitionMode): void {
    this.stagedMode = null;
    if (mode === this.mode) return;
    this.mode = mode;
    if (mode !== "gapless") this.gapless.discardPrepared();
    if (mode !== "crossfade") this.crossfade.discardPrepared();
    else this.crossfade.replan();
  }

  private adoptPrepared(track: PlayableTrack): PlaybackOutput | null {
    // Preparation always targets `upcoming`; a different URL for the same entry
    // (e.g. a normalized stream that became ready) makes it stale.
    if (this.upcoming?.key === track.key && this.upcoming.src !== track.src) return null;
    const gapless = this.gapless.takePrepared(track.key);
    if (gapless && "buffer" in gapless) {
      return this.graph?.ctx.state === "running" ? new BufferVoice(this.graph, track, gapless.buffer) : null;
    }
    if (gapless) return gapless.deck;
    return this.crossfade.takePrepared(track.key);
  }

  private setActive(output: PlaybackOutput): void {
    const previous = this.active;
    if (previous instanceof BufferVoice && previous !== output) previous.onEnded = null;
    this.active = output;
    this.sleepTimer.updateBoundary(output.key, null, false);
    this.pendingStartAt = null;
    this.trimEndedOutput = null;
    if (output instanceof BufferVoice) {
      output.onEnded = (voice) => this.handleOutputEnded(voice);
    }
    this.recovery.watch(output instanceof MediaDeck ? output : null);
    this.stopTicker();
    if (output instanceof BufferVoice) this.startTicker();
  }

  private async startOutput(output: PlaybackOutput): Promise<void> {
    const key = output.key;
    this.initializeAudioGraph();
    if (this.graph) this.requestContextResume(this.graph.ctx);
    try {
      await output.play();
      if (output === this.active && output.key === key && !this.wantsPlayback) output.pause();
    } catch (error) {
      if (output !== this.active || output.key !== key || this.destroyed ||
        !this.wantsPlayback || this.recovery.isRecovering() || this.recovery.hasFailed()) return;
      const name = errorName(error);
      if (name === "AbortError") return;
      if (output instanceof MediaDeck && name !== "NotAllowedError" && this.recoverMediaError(output,
        output.element.error?.code ?? (name === "NotSupportedError" ? MEDIA_ERR_SRC_NOT_SUPPORTED : undefined))) return;
      this.wantsPlayback = false;
      this.setState("paused");
      this.emit("error", {
        key: output.key,
        message: name === "NotAllowedError"
          ? PLAYBACK_BLOCKED_MESSAGE
          : "This track could not be played.",
      });
      return;
    }
    if (output !== this.active || output.key !== key || !this.wantsPlayback || this.recovery.isRecovering()) return;
    if (output instanceof BufferVoice) this.startTicker();
    if (output.isPlaying()) this.setState(this.transition ? "transitioning" : "playing");
  }

  private recoverMediaError(deck: MediaDeck, code: number | undefined): boolean {
    const track = this.activeSourceTrack;
    const prepared = track?.key === deck.key && track.normalizedFallback && deck.src === track.src;
    const retryAtStart = Boolean(prepared || (track?.key === deck.key && track.offlineTrackId && !track.offlineOnly &&
      deck.src && !/^(blob:|data:|asset:|file:)/i.test(deck.src)));
    const pending = this.pendingStartAt?.deck === deck ? this.pendingStartAt : null;
    const retryCode = prepared ? MEDIA_ERR_SRC_NOT_SUPPORTED : code;
    if (!this.wantsPlayback || !this.recovery.notifyError(retryCode, retryAtStart, pending?.seconds)) return false;
    if (pending) this.pendingStartAt = null;
    return true;
  }

  private handleProgress(output: PlaybackOutput): void {
    if (output !== this.active) return;
    this.emitTime();
    if (!this.upcoming || !this.wantsPlayback) return;
    if (this.recovery.isRecovering() || this.recovery.hasFailed()) return;
    if (this.effectiveMode() === "gapless") this.gapless.onProgress();
    else if (this.effectiveMode() === "crossfade") this.crossfade.onProgress();
  }

  private handleOutputEnded(output: PlaybackOutput): void {
    if (output !== this.active || this.destroyed || !output.key || !this.wantsPlayback) return;
    if (this.sleepStoppedKey === output.key || this.sleepTimer.endBoundary(output.key)) return;
    if (this.transition?.kind === "crossfade" && this.crossfade.onActiveEnded()) return;
    if (this.effectiveMode() === "gapless" && this.gapless.onActiveEnded()) return;
    this.stopTicker();
    this.wantsPlayback = false;
    this.emit("trackEnd", { key: output.key });
    if (this.active === output) this.setState("paused");
  }

  private updateSleepBoundary(): void {
    const { mode } = this.sleepTimer.getSnapshot();
    if (mode !== "track" && mode !== "album") return;
    const output = this.active;
    if (!output) return;
    const end = playableEnd(output);
    const playing = this.wantsPlayback && (this.state === "playing" || this.state === "transitioning")
      && !(output instanceof MediaDeck && output.element.seeking);
    this.sleepTimer.updateBoundary(output.key, end === null ? null : Math.max(0, end - output.position()), playing);
  }

  /**
   * Streamed decks have no clock-scheduled stop, so a trimmed end is detected
   * from `timeupdate` and treated exactly like the element's `ended` event.
   */
  private endAtTrim(deck: MediaDeck): void {
    const end = deck.trim().end;
    if (end === null || this.trimEndedOutput === deck || deck.element.seeking || deck.position() < end) return;
    if (!deck.isPlaying() || !this.wantsPlayback) return;
    this.trimEndedOutput = deck;
    this.handleOutputEnded(deck);
    // No transition took over: silence the trailing audio instead of playing it.
    if (this.active === deck && !this.wantsPlayback) deck.pause();
  }

  private startTicker(): void {
    if (this.ticker !== null) return;
    this.ticker = setInterval(() => {
      const output = this.active;
      if (output instanceof BufferVoice && output.isPlaying()) this.handleProgress(output);
    }, PROGRESS_TICK_MS);
  }

  private stopTicker(): void {
    if (this.ticker !== null) clearInterval(this.ticker);
    this.ticker = null;
  }

  private cancelTransition(reason: string, ticket: TransitionTicket | null = this.transition): void {
    if (!ticket || ticket !== this.transition) return;
    this.transition = null;
    if (ticket.kind === "gapless") this.gapless.abort();
    else this.crossfade.abort();
    this.emit("transitionCancel", {
      kind: ticket.kind,
      fromKey: ticket.fromKey,
      toKey: ticket.toKey,
      reason,
    });
    if (this.stagedMode !== null) this.applyMode(this.stagedMode);
    if (this.state === "transitioning") this.setState(this.wantsPlayback ? "playing" : "paused");
  }

  private createTransitionHost(): TransitionHost {
    const engine = this;
    return {
      get graph() { return engine.graph; },
      activeOutput: () => this.active,
      upcomingTrack: () => this.upcoming,
      idleDeck: () => (this.active === this.decks[0] ? this.decks[1] : this.decks[0]),
      wantsPlayback: () => this.wantsPlayback,
      beginTransition: (kind, toKey) => this.beginTransition(kind, toKey),
      isCurrentTicket: (ticket) => ticket === this.transition,
      commitTransition: (ticket, incoming, options) =>
        this.commitTransition(ticket, incoming, options?.start === true),
      cancelTransition: (ticket, reason) => this.cancelTransition(reason, ticket),
    };
  }

  private beginTransition(kind: TransitionKind, toKey: string): TransitionTicket | null {
    const from = this.active;
    if (!from || this.destroyed || this.transition || kind !== this.effectiveMode()) return null;
    if (this.upcoming?.key !== toKey) return null;
    const ticket: TransitionTicket = {
      id: ++this.ticketSequence,
      kind,
      fromKey: from.key,
      toKey,
    };
    this.transition = ticket;
    this.emit("transitionStart", { kind, fromKey: ticket.fromKey, toKey });
    this.setState("transitioning");
    return ticket;
  }

  private commitTransition(
    ticket: TransitionTicket,
    incoming: PlaybackOutput,
    start: boolean
  ): void {
    if (ticket !== this.transition) {
      if (incoming !== this.active) incoming.release();
      return;
    }
    const outgoing = this.active;
    this.transition = null;
    this.activeSourceTrack = this.upcomingSourceTrack?.key === ticket.toKey ? this.upcomingSourceTrack : null;
    this.setActive(incoming);
    if (outgoing && outgoing !== incoming) outgoing.release();
    if (this.upcoming?.key === ticket.toKey) {
      this.upcoming = null;
      this.upcomingSourceTrack = null;
    }
    this.emit("transitionCommit", { kind: ticket.kind, fromKey: ticket.fromKey, toKey: ticket.toKey });
    if (this.stagedMode !== null) this.applyMode(this.stagedMode);
    if (start) {
      this.setState("loading");
      void this.startOutput(incoming);
    } else {
      this.setState(this.wantsPlayback ? "playing" : "paused");
    }
    this.emitTime();
  }

  private attachDeck(deck: MediaDeck): void {
    const element = deck.element;
    const listen = (type: string, handler: () => void) => {
      element.addEventListener(type, handler);
      this.detachers.push(() => element.removeEventListener(type, handler));
    };

    listen("timeupdate", () => {
      if (deck !== this.active) return;
      this.recovery.notifyProgress();
      if (this.recovery.isRecovering()) return;
      this.handleProgress(deck);
      this.endAtTrim(deck);
    });
    listen("seeking", () => {
      if (deck !== this.active) return;
      this.recovery.notifyProgress();
      this.sleepTimer.resetBoundaryFade();
      this.crossfade.replan();
    });
    listen("seeked", () => {
      if (deck !== this.active) return;
      this.updateSleepBoundary();
      this.crossfade.replan();
    });
    listen("durationchange", () => {
      if (deck === this.active) this.crossfade.replan();
    });
    listen("ratechange", () => {
      if (deck === this.active) this.crossfade.replan();
    });
    listen("loadedmetadata", () => {
      const pending = this.pendingStartAt;
      if (deck !== this.active || this.recovery.isRecovering()) return;
      if (pending?.deck === deck) {
        this.pendingStartAt = null;
        deck.seek(pending.seconds);
        this.emitTime();
      }
      this.crossfade.replan();
    });
    listen("playing", () => {
      if (deck !== this.active || this.recovery.isRecovering() || !this.wantsPlayback) return;
      this.setState(this.transition ? "transitioning" : "playing");
    });
    listen("waiting", () => {
      if (deck !== this.active || this.recovery.isRecovering() || !this.wantsPlayback) return;
      // The outgoing media clock stopped. Avoid fading or handing off on its old deadline.
      this.cancelTransition("buffering");
      if (this.state !== "loading") this.setState("buffering");
      this.recovery.notifyWaiting();
    });
    listen("stalled", () => {
      // `stalled` only means the fetch is idle; playback may continue from buffer.
      if (deck !== this.active || this.recovery.isRecovering()) return;
      this.recovery.notifyWaiting();
    });
    listen("pause", () => {
      // External pauses (OS media keys, headphones unplugged) keep engine intent in sync.
      if (deck !== this.active || this.recovery.isRecovering() || this.recovery.hasFailed()) return;
      if (!this.wantsPlayback || element.ended || element.error || !deck.isLoaded()) return;
      this.wantsPlayback = false;
      this.cancelTransition("paused");
      this.setState("paused");
    });
    listen("ended", () => {
      if (deck === this.active) this.handleOutputEnded(deck);
      else this.crossfade.onDeckEnded(deck);
    });
    listen("error", () => {
      if (deck !== this.active) {
        this.gapless.onPreparedDeckError(deck);
        this.crossfade.onDeckError(deck);
        return;
      }
      if (!deck.isLoaded() || this.recovery.isRecovering() || this.recovery.hasFailed()) return;
      if (this.recoverMediaError(deck, element.error?.code)) return;
      this.cancelTransition("error");
      this.wantsPlayback = false;
      this.setState("error");
      this.emit("error", { key: deck.key, message: mediaErrorMessage(element.error?.code) });
    });
  }
}
