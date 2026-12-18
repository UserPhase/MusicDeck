import type { RemoteAudioOutput, RemoteAudioSnapshot } from "./remoteOutput";
import type { CrossfadeCurve, LoadOptions, PlayableTrack, TrackAudioSettings, TransitionMode } from "./types";
import type { LocalQueue, PersistedQueueEntry, QueueCheckpoint } from "../storage/QueueDatabase";
import { offlineDownloadEngine } from "../storage/OfflineDownloadEngine";
import { androidArtworkUrls, androidTrackArtworkUrls, cachedOfflineArtwork } from "../storage/offlineArtwork";

type Repeat = "off" | "all" | "one";
type NativePort = Pick<MessagePort, "onmessage" | "postMessage">;
type LocalAudio = { checksum: string; size: number };
type NativeItem = { key: string; src: string | null; metadata: NonNullable<PlayableTrack["nativeMetadata"]>;
  offlineTrackId?: string; local?: LocalAudio; artworkReady?: boolean; fallback?: { src: string; gain: number };
  duration?: number | null; end?: number | null; gain?: number; start?: number; silence?: PlayableTrack["silenceTrim"];
  unshuffledIndex?: number; albumPlaybackId?: string; albumTrackIndex?: number };
export type NativeQueueContext = Pick<QueueCheckpoint, "context" | "shuffle" | "shuffleMode" | "shuffleSeed" | "albumAware" | "loopPlaylistId">;
export type NativeAudioSettings = { mode: TransitionMode; seconds: number; curve: CrossfadeCurve; albumAware: boolean };
export type NativeSleepPlan = { mode: "duration"; deadline: number } | { mode: "track" | "album"; keys: readonly string[] };
type NativeReply = { id?: number; snapshot?: AndroidPlaybackSnapshot; error?: string; ready?: boolean };
export type AndroidPlaybackSnapshot = RemoteAudioSnapshot & {
  volume?: number;
  owner?: string; items?: NativeItem[]; repeat?: Repeat; error?: string; context?: NativeQueueContext;
  queueOrder?: string[]; offlineKeys?: string[]; unpreparedEntries?: PersistedQueueEntry[];
  trimStart?: number;
  visit?: number;
  session?: string;
  revision?: number;
  current?: NativeItem; index?: number; queueApplied?: boolean; sleep?: { plan: NativeSleepPlan | null; fading: boolean; ended?: boolean };
};

const empty: AndroidPlaybackSnapshot = { key: null, state: "idle", position: 0, duration: 0 };
const STREAM_PATH = /^\/api\/(?:tracks\/[^/]+\/stream|playback\/(?:normalized\/[a-f0-9]{64}|preview))$/;
const MAX_PLAYBACK_MESSAGE = 16_000_000;
const MAX_FILE_MESSAGE = 1_401_000;
const NATIVE_QUEUE_WINDOW_RADIUS = 100;
const NATIVE_QUEUE_REFILL_MARGIN = 25;
let nextCommandId = 0;

function gatewayUrl(raw: string | null | undefined, path: RegExp): string | undefined {
  if (!raw) return;
  try {
    const url = new URL(raw, window.location.origin);
    if (url.origin === window.location.origin && !url.username && !url.password && !url.hash && path.test(url.pathname)) {
      return url.href;
    }
  } catch { /* The browser output remains available for other sources. */ }
}

function nativeItem(track: PlayableTrack, local?: LocalAudio, resolvedOfflineTrackId?: string): NativeItem | null {
  const src = track.offlineOnly ? null : gatewayUrl(track.src, STREAM_PATH) ?? null;
  const metadata = track.nativeMetadata;
  if ((!src && !local) || !metadata) return null;
  const fallback = src && gatewayUrl(track.nativeFallback?.src, STREAM_PATH);
  const { artworkCandidates, artwork, ...info } = metadata;
  const covers = androidArtworkUrls([artwork, ...(artworkCandidates ?? [])]);
  return { key: track.key, src, local, offlineTrackId: resolvedOfflineTrackId ?? track.offlineTrackId,
    fallback: fallback && track.nativeFallback ? { src: fallback, gain: track.nativeFallback.gain } : undefined,
    metadata: { ...info, artwork: covers[0], artworkCandidates: covers },
    duration: track.durationHint, end: track.trimEnd, start: track.trimStart, gain: track.gain, silence: track.silenceTrim,
    unshuffledIndex: track.unshuffledIndex, albumPlaybackId: track.albumPlaybackId, albumTrackIndex: track.albumTrackIndex };
}

function restoreTrack(item: NativeItem): PlayableTrack {
  return { key: item.key, src: item.src ?? "", offlineTrackId: item.offlineTrackId, offlineOnly: !item.src,
    nativeFallback: item.fallback, nativeMetadata: item.metadata, durationHint: item.duration, trimEnd: item.end, trimStart: item.start,
    silenceTrim: item.silence, gain: item.gain, unshuffledIndex: item.unshuffledIndex, albumPlaybackId: item.albumPlaybackId,
    albumTrackIndex: item.albumTrackIndex };
}

export function restoreNativeQueueEntries(snapshot: AndroidPlaybackSnapshot, saved: LocalQueue | null): PersistedQueueEntry[] {
  const savedQueue = saved?.head.owner === snapshot.owner ? saved : null;
  const savedEntries = savedQueue?.content.entries ?? [];
  const savedByKey = new Map(savedEntries.map(entry => [entry.entryId, entry]));
  const playable = (snapshot.items ?? []).map(item => ({
    entryId: item.key,
    track: { ...item.metadata.track, ...(!item.src ? { offlineOnly: true } : {}) },
    unshuffledIndex: item.unshuffledIndex,
  }));
  // Occurrence keys can be reused after a cold launch. A saved entry may fill
  // a gap in an older snapshot only if the live track and any overlap agree.
  const canExtendSaved = playable.some(entry => entry.entryId === snapshot.key && savedByKey.get(entry.entryId)?.track.id === entry.track.id)
    && playable.every(entry => !savedByKey.has(entry.entryId) || savedByKey.get(entry.entryId)?.track.id === entry.track.id);
  const byKey = new Map(canExtendSaved ? savedByKey : []);
  for (const entry of [...(snapshot.unpreparedEntries ?? []), ...playable]) {
    const savedEntry = savedByKey.get(entry.entryId);
    byKey.set(entry.entryId, {
      ...entry,
      track: { ...(savedEntry?.track.id === entry.track.id ? savedEntry.track : {}), ...entry.track },
    });
  }
  const offline = new Set(snapshot.offlineKeys);
  const downloads = snapshot.context?.context?.type === "downloads";
  let order = snapshot.key && snapshot.queueOrder?.includes(snapshot.key) ? snapshot.queueOrder : undefined;
  if (!order) {
    // Older builds omit the order. Reuse a saved downloads queue when it contains
    // the native slice at the same occurrence.
    const start = savedEntries.findIndex(entry => entry.entryId === snapshot.key) -
      playable.findIndex(entry => entry.entryId === snapshot.key);
    const containsSlice = canExtendSaved && start >= 0 &&
      playable.every((entry, index) => savedEntries[start + index]?.entryId === entry.entryId);
    order = downloads && savedQueue?.head.checkpoint.context?.type === "downloads" && containsSlice
      ? savedEntries.map(entry => entry.entryId) : playable.map(entry => entry.entryId);
  }
  if (downloads && snapshot.offlineKeys === undefined) order.forEach(key => offline.add(key));
  return order.flatMap(key => {
    const entry = byKey.get(key);
    return entry ? [{ ...entry, track: { ...entry.track, ...(offline.has(key) ? { offlineOnly: true } : {}) } }] : [];
  });
}

function blobData(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export class AndroidAudioOutput implements RemoteAudioOutput {
  private commands = new Map<number, { resolve(value: NativeReply): void; reject(error: Error): void; timeout: number }>();
  private listeners = new Set<(value: AndroidPlaybackSnapshot) => void>();
  private commandTail: Promise<unknown> = Promise.resolve();
  private closed = false;
  private snapshot = empty;
  private owner: string | null = null;
  private tracks = new Map<string, PlayableTrack>();
  private staged = new Map<string, LocalAudio>();
  private artwork = new Map<string, { reference: LocalAudio; ready: boolean }>();
  private fileTail: Promise<unknown> = Promise.resolve();
  private warmSequence = 0;
  private repeat: Repeat = "off";
  private loadSequence = 0;
  private pendingLoad = 0;
  private volume = 1;
  private queueContext: NativeQueueContext | undefined;
  private queueVersion = 0;
  private syncedVersion = 0;
  private queueSyncing = false;
  private syncedWindowStart = 0;
  private syncedWindowEnd = 0;
  private warmFlushTimer: number | undefined;
  private audioSettings?: NativeAudioSettings;
  private pendingNativeCommands = new Set<number>();
  private settingsRevision = 0;
  private operationGeneration = 0;
  private pendingSleep: NativeSleepPlan | null | undefined;
  private watchedOwner: string | null = null;

  constructor(private readonly port: NativePort, private readonly offlinePort?: NativePort) {
    const receive = (event: MessageEvent) => {
      try {
        const reply = JSON.parse(event.data) as NativeReply;
        if (typeof reply.id === "number") {
          const entry = this.commands.get(reply.id);
          if (!entry) return;
          this.commands.delete(reply.id);
          window.clearTimeout(entry.timeout);
          if (reply.error) entry.reject(new Error(reply.error));
          else entry.resolve(reply);
        } else if (reply.snapshot && this.pendingLoad === 0) {
          this.applySnapshot(reply.snapshot);
        } else if (reply.error && this.snapshot.key) {
          this.applySnapshot({ ...this.snapshot, error: reply.error });
        }
      } catch { /* Ignore malformed messages. */ }
    };
    port.onmessage = receive;
    if (offlinePort) offlinePort.onmessage = receive;
  }

  private request(port: NativePort, action: string, args: object, signal?: AbortSignal): Promise<NativeReply> {
    return new Promise((resolve, reject) => {
      if (this.closed) { reject(new Error("Android playback UI closed.")); return; }
      const id = ++nextCommandId;
      const mediaCommand = port === this.port;
      const period = mediaCommand ? 8000 : 30_000;
      const deadline = Date.now() + period;
      if (mediaCommand) this.pendingNativeCommands.add(id);
      const cancel = (reason: string) => {
        this.commands.delete(id);
        window.clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
        if (this.pendingNativeCommands.delete(id)) this.cancelCommand(id);
        reject(new Error(reason));
      };
      const abort = () => cancel("Android playback command cancelled.");
      const timeout = window.setTimeout(() => cancel("Android playback did not respond."), period);
      const finish = () => { this.pendingNativeCommands.delete(id); signal?.removeEventListener("abort", abort); };
      this.commands.set(id, {
        resolve: reply => { finish(); resolve(reply); },
        reject: error => { finish(); reject(error); }, timeout,
      });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        const message = JSON.stringify({ id, action, ...args, deadline });
        if (message.length > (mediaCommand ? MAX_PLAYBACK_MESSAGE : MAX_FILE_MESSAGE)) {
          throw new Error(mediaCommand ? "The Android playback queue is too large to send. Try a smaller queue."
            : "The offline audio chunk was too large.");
        }
        port.postMessage(message);
        if (mediaCommand) this.watchedOwner = (args as { owner: string }).owner;
      }
      catch (error) {
        window.clearTimeout(timeout);
        this.commands.delete(id);
        finish();
        reject(error);
      }
    });
  }

  private cancelCommand(command: number) {
    try { this.port.postMessage(JSON.stringify({ action: "cancel", command })); }
    catch { /* The native deadline independently expires pending requests. */ }
  }

  private send(action: string, args: object = {}, owner = this.owner, signal?: AbortSignal): Promise<AndroidPlaybackSnapshot> {
    const generation = this.operationGeneration;
    const result = this.commandTail.then(async () => {
      if (!owner || (action !== "stop" && action !== "snapshot" && owner !== this.owner)) {
        throw new Error("Android playback account changed.");
      }
      if (signal?.aborted || (action !== "stop" && action !== "snapshot" && generation !== this.operationGeneration)) {
        throw new Error("Android playback command cancelled.");
      }
      const reply = await this.request(this.port, action, { ...args, owner }, signal);
      if (!reply.snapshot) throw new Error("Android playback did not confirm the command.");
      if (action !== "snapshot" && (reply.snapshot.key || reply.snapshot.owner !== undefined) && reply.snapshot.owner !== owner) {
        throw new Error("Android playback confirmed a different account.");
      }
      return reply.snapshot;
    });
    this.commandTail = result.catch(() => undefined);
    return result;
  }

  private applySnapshot(value: AndroidPlaybackSnapshot, owner = this.owner) {
    if (!owner || owner !== this.owner || ((value.key || value.owner !== undefined) && value.owner !== owner)) return;
    if (value.session && value.session === this.snapshot.session && value.revision !== undefined &&
        this.snapshot.revision !== undefined && value.revision < this.snapshot.revision) return;
    if (value.current?.key === value.key && !this.tracks.has(value.current.key)) {
      const entries = Array.from(this.tracks.entries());
      entries.splice(value.index ?? entries.length, 0, [value.current.key, restoreTrack(value.current)]);
      this.tracks = new Map(entries);
    }
    this.snapshot = value;
    if (value.key && this.tracks.size > NATIVE_QUEUE_WINDOW_RADIUS * 2 + 1) {
      const keys = Array.from(this.tracks.keys());
      const activeIdx = keys.indexOf(value.key);
      if (activeIdx >= 0) {
        const nearStart = this.syncedWindowStart > 0 && activeIdx - this.syncedWindowStart < NATIVE_QUEUE_REFILL_MARGIN;
        const nearEnd = this.syncedWindowEnd < keys.length && this.syncedWindowEnd - 1 - activeIdx < NATIVE_QUEUE_REFILL_MARGIN;
        if (nearStart || nearEnd) {
          ++this.queueVersion;
          this.flushQueueLater();
        }
      }
    }
    for (const listener of this.listeners) listener(value);
  }

  private resolveOfflineTrackId(track: PlayableTrack): string | null {
    const metadataTrack = track.nativeMetadata?.track;
    const candidate = metadataTrack
      ? { ...metadataTrack, id: metadataTrack.id ?? track.offlineTrackId }
      : track.offlineTrackId;
    if (candidate && typeof offlineDownloadEngine.resolveOfflineTrackId === "function") {
      const resolved = offlineDownloadEngine.resolveOfflineTrackId(candidate);
      if (resolved) return resolved;
    }
    return track.offlineTrackId ?? null;
  }

  private localFor(track: PlayableTrack) {
    const resolvedId = this.resolveOfflineTrackId(track);
    const local = resolvedId && this.staged.get(resolvedId);
    return local && offlineDownloadEngine.getSnapshot().tracks.some(item =>
      item.track_id === resolvedId && item.owner === this.owner &&
      item.status === "verified" && item.checksum === local.checksum && item.file_size === local.size) ? local : undefined;
  }

  private itemFor(track: PlayableTrack) {
    const local = this.localFor(track);
    const trackId = this.resolveOfflineTrackId(track);
    const item = nativeItem(track, local, trackId ?? undefined);
    const artwork = trackId ? this.artwork.get(trackId) : undefined;
    if (item && local && artwork?.reference === local && artwork.ready) item.artworkReady = true;
    return item;
  }

  hasLocalPlayback() { return Boolean(this.offlinePort && this.owner); }

  canPlay(track: PlayableTrack) {
    const local = this.localFor(track);
    return Boolean(this.owner && nativeItem(track, local, this.resolveOfflineTrackId(track) ?? undefined) && (local || navigator.onLine !== false));
  }

  async prepareDownload(track: PlayableTrack, isCurrent: () => boolean): Promise<boolean> {
    const port = this.offlinePort;
    const owner = this.owner;
    const trackId = this.resolveOfflineTrackId(track);
    if (!port || !owner || !trackId || !track.nativeMetadata) return false;
    const generation = this.operationGeneration;
    const ownsSession = () => !this.closed && owner === this.owner && generation === this.operationGeneration;
    const current = () => ownsSession() && isCurrent();
    const manifest = await offlineDownloadEngine.readVerifiedManifest(trackId).catch(() => null);
    if (!manifest || manifest.owner !== owner || !current()) return false;
    const prior = this.localFor(track);
    const reference = prior?.checksum === manifest.checksum && prior.size === manifest.file_size
      ? prior : { checksum: manifest.checksum, size: manifest.file_size };
    const matchesDownload = () => offlineDownloadEngine.getSnapshot().tracks.some(item =>
      item.track_id === trackId && item.owner === owner && item.status === "verified" &&
      item.checksum === reference.checksum && item.file_size === reference.size);
    const audioReady = (cover?: Blob) => {
      if (!current() || !matchesDownload()) return false;
      this.staged.set(trackId, reference);
      if (this.artwork.get(trackId)?.reference !== reference) {
        const artwork = { reference, ready: false };
        this.artwork.set(trackId, artwork);
        const stillStaged = () => ownsSession() && this.artwork.get(trackId) === artwork && matchesDownload();
        void (async () => {
          const urls = androidArtworkUrls([track.nativeMetadata?.artwork, ...(track.nativeMetadata?.artworkCandidates ?? [])]);
          const blob = cover ?? await offlineDownloadEngine.readPlaybackArtwork(owner, trackId) ??
            await cachedOfflineArtwork(owner, [...urls, ...androidTrackArtworkUrls(manifest.track, true)]);
          if (!blob || !stillStaged()) return;
          const data = await blobData(blob);
          if (!stillStaged()) return;
          await this.request(port, "artwork", { owner, reference, trackId, data });
          if (!stillStaged()) return;
          artwork.ready = true;
          ++this.queueVersion;
          this.flushQueueLater();
        })().catch(() => { /* An artwork failure leaves the verified audio available. */ });
      }
      return true;
    };

    // Probe and read outside the serialized upload so a superseded warmup
    // cannot make the selected track wait for its IndexedDB checksum.
    const probe = await this.request(port, "probe", { owner, reference }).catch(() => null);
    if (!current()) return false;
    if (probe?.ready) return audioReady();
    if (this.staged.get(trackId) === prior) this.staged.delete(trackId);
    if (this.artwork.get(trackId)?.reference === prior) this.artwork.delete(trackId);
    const record = await offlineDownloadEngine.readVerifiedTrack(trackId).catch(() => null);
    if (!record || record.owner !== owner || record.checksum !== reference.checksum ||
        record.blob.size !== reference.size || !current()) return false;

    const stage = async () => {
      if (!current() || !matchesDownload()) return false;
      try {
        const { ready } = await this.request(port, "begin", { owner, reference });
        if (!ready) {
          for (let offset = 0; offset < record.blob.size; offset += 1024 * 1024) {
            if (!current()) break;
            const data = await blobData(record.blob.slice(offset, offset + 1024 * 1024));
            if (!current()) break;
            await this.request(port, "write", { data });
          }
          if (!current()) {
            if (!this.closed) await this.request(port, "abort", {});
            return false;
          }
          await this.request(port, "commit", {});
        }
        return audioReady(record.artwork);
      } catch {
        if (!this.closed) await this.request(port, "abort", {}).catch(() => undefined);
        return false;
      }
    };
    const result = this.fileTail.then(stage).catch(() => false);
    this.fileTail = result;
    return result;
  }

  cancelQueuePreparation() { ++this.warmSequence; }

  trackFor(key: string) { return this.tracks.get(key); }

  private queueWindowBounds(activeKey: string): { start: number; end: number; tracks: PlayableTrack[] } {
    const allTracks = Array.from(this.tracks.values());
    const activeIdx = allTracks.findIndex(track => track.key === activeKey);
    if (activeIdx < 0) return { start: 0, end: 0, tracks: [] };
    const start = Math.max(0, activeIdx - NATIVE_QUEUE_WINDOW_RADIUS);
    const end = Math.min(allTracks.length, activeIdx + NATIVE_QUEUE_WINDOW_RADIUS + 1);
    return { start, end, tracks: allTracks.slice(start, end) };
  }

  private queueItems(activeKey: string) {
    const { tracks: windowedTracks } = this.queueWindowBounds(activeKey);
    const items = windowedTracks.flatMap(track => {
      const item = this.itemFor(track);
      return item || track.offlineOnly ? [item] : [];
    });
    const index = items.findIndex(item => item?.key === activeKey);
    if (index < 0) return [];
    // Keep an unprepared offline entry from being skipped by the native queue.
    const before = items.slice(0, index).reverse();
    const after = items.slice(index + 1);
    const contiguous = (list: typeof items) => list.slice(0, list.includes(null) ? list.indexOf(null) : list.length)
      .filter((item): item is NativeItem => item !== null);
    return [...contiguous(before).reverse(), items[index]!, ...contiguous(after)];
  }

  private async flushQueue() {
    const { owner, key } = this.snapshot;
    if (!key || !owner || owner !== this.owner || this.pendingLoad || this.queueSyncing || this.syncedVersion === this.queueVersion) return;
    const windowBounds = this.queueWindowBounds(key);
    const items = this.queueItems(key);
    if (!items.length) return;
    const version = this.queueVersion;
    this.queueSyncing = true;
    let updated = false;
    try {
      const snapshot = await this.send("queue", { key, items, repeat: this.queueRepeat(items),
        requestedRepeat: this.repeat, context: this.queueContext, ...this.queueIdentity(items, key) }, owner);
      if (owner !== this.owner || this.pendingLoad) return;
      this.syncedWindowStart = windowBounds.start;
      this.syncedWindowEnd = windowBounds.end;
      this.applySnapshot(snapshot, owner);
      if (snapshot.queueApplied !== false) this.syncedVersion = version;
      updated = true;
    } finally {
      this.queueSyncing = false;
      if (updated && (this.queueVersion !== version || this.snapshot.key !== key)) this.flushQueueLater();
    }
  }

  private flushQueueLater() {
    void this.flushQueue().catch(error => {
      if (this.snapshot.key && this.snapshot.owner === this.owner) {
        this.applySnapshot({ ...this.snapshot, error: error instanceof Error ? error.message : "Could not sync the Android queue." });
      }
    });
  }

  private queueRepeat(items: NativeItem[]): Repeat {
    if (this.repeat !== "all") return this.repeat;
    const keys = new Set(items.map(item => item.key));
    return Array.from(this.tracks.values()).some(track => track.offlineOnly && !keys.has(track.key)) ? "off" : "all";
  }

  private queueIdentity(items: readonly NativeItem[], activeKey?: string) {
    const tracks = [...this.tracks.values()];
    const windowed = activeKey ? this.queueWindowBounds(activeKey).tracks : tracks;
    const preparedKeys = new Set(items.map(item => item.key));
    const unpreparedEntries = windowed.flatMap(track => {
      if (preparedKeys.has(track.key) || !track.nativeMetadata) return [];
      return [{ entryId: track.key, track: track.nativeMetadata.track, unshuffledIndex: track.unshuffledIndex }];
    });
    return { queueOrder: tracks.map(track => track.key), offlineKeys: tracks.filter(track => track.offlineOnly).map(track => track.key),
      ...(unpreparedEntries.length ? { unpreparedEntries } : {}) };
  }

  private scheduleWarmFlush(immediate = false) {
    if (immediate) {
      if (this.warmFlushTimer !== undefined) {
        window.clearTimeout(this.warmFlushTimer);
        this.warmFlushTimer = undefined;
      }
      this.flushQueueLater();
      return;
    }
    if (this.warmFlushTimer !== undefined) return;
    this.warmFlushTimer = window.setTimeout(() => {
      this.warmFlushTimer = undefined;
      this.flushQueueLater();
    }, 300);
  }

  private warmQueue(owner: string) {
    if (!this.offlinePort || this.pendingLoad || this.snapshot.owner !== owner || !this.snapshot.key) return;
    const version = ++this.warmSequence;
    const { tracks: windowedTracks } = this.queueWindowBounds(this.snapshot.key);
    const index = windowedTracks.findIndex(track => track.key === this.snapshot.key);
    const current = () => version === this.warmSequence && owner === this.owner && !this.closed;
    const ordered = [...windowedTracks.slice(index + 1), ...windowedTracks.slice(0, Math.max(0, index))];
    void (async () => {
      let warmedCount = 0;
      for (const track of ordered) {
        if (!current()) return;
        const resolvedId = this.resolveOfflineTrackId(track);
        if (!resolvedId || this.localFor(track) || !offlineDownloadEngine.getSnapshot().tracks.some(item =>
          item.track_id === resolvedId && item.owner === owner && item.status === "verified")) continue;
        if (await this.prepareDownload(track, current) && current() && this.snapshot.key) {
          ++this.queueVersion;
          warmedCount += 1;
          this.scheduleWarmFlush(warmedCount === 1);
        }
      }
      if (warmedCount > 1 && current() && this.snapshot.key) {
        this.scheduleWarmFlush(true);
      }
    })();
  }

  bindOwner(owner: string | null) {
    if (owner !== this.owner) {
      this.cancelQueuePreparation();
      ++this.operationGeneration;
      this.staged.clear();
      this.artwork.clear();
      this.snapshot = empty;
      this.pendingLoad = 0;
      this.pendingSleep = undefined;
      this.tracks.clear();
      this.queueContext = undefined;
      for (const id of this.pendingNativeCommands) this.cancelCommand(id);
    }
    this.owner = owner;
  }

  setQueue(tracks: readonly PlayableTrack[], owner: string | null, repeat: Repeat, activeKey: string | null, context?: NativeQueueContext) {
    this.bindOwner(owner);
    this.tracks = new Map(tracks.map(track => [track.key, track]));
    this.repeat = repeat;
    this.queueContext = context;
    ++this.queueVersion;
    this.flushQueueLater();
    if (owner && activeKey && this.snapshot.key === activeKey) {
      this.warmQueue(owner);
    }
  }

  async load(track: PlayableTrack, options: LoadOptions) {
    const item = this.itemFor(track);
    const owner = this.owner;
    if (!item || !owner) throw new Error("This track is unavailable in Android playback.");
    this.tracks.set(track.key, track);
    const windowBounds = this.queueWindowBounds(item.key);
    const items = this.queueItems(item.key);
    const command = ++this.loadSequence;
    const version = this.queueVersion;
    this.pendingLoad = command;
    try {
      const settingsRevision = this.settingsRevision;
      const sleep = this.pendingSleep;
      const snapshot = await this.send("load", { items, key: item.key, repeat: this.queueRepeat(items),
        requestedRepeat: this.repeat, position: options.startAt ?? 0, autoplay: options.autoplay ?? true,
        volume: this.volume, context: this.queueContext, ...this.queueIdentity(items, item.key),
        settings: this.audioSettings, sleep }, owner);
      if (command === this.pendingLoad && owner === this.owner) {
        this.syncedVersion = version;
        this.syncedWindowStart = windowBounds.start;
        this.syncedWindowEnd = windowBounds.end;
        this.applySnapshot(snapshot, owner);
        if (settingsRevision !== this.settingsRevision && this.audioSettings) this.setAudioSettings(this.audioSettings);
        if (this.pendingSleep !== sleep && this.pendingSleep !== undefined) {
          this.report(this.control("sleep", { plan: this.pendingSleep }));
        }
        this.pendingSleep = undefined;
      }
    } finally {
      if (command === this.pendingLoad) {
        this.pendingLoad = 0;
        this.flushQueueLater();
        this.warmQueue(owner);
      }
    }
  }

  async restore(owner: string) {
    const generation = this.operationGeneration;
    const snapshot = await this.send("snapshot", {}, owner);
    return generation === this.operationGeneration && this.canAdopt(snapshot, owner) ? snapshot : null;
  }

  canAdopt(snapshot: AndroidPlaybackSnapshot, owner: string) {
    return owner === this.owner && owner === snapshot.owner && Boolean(snapshot.key &&
      snapshot.items?.some(item => item.key === snapshot.key));
  }

  adopt(snapshot: AndroidPlaybackSnapshot, owner: string) {
    if (!this.canAdopt(snapshot, owner)) return false;
    this.repeat = snapshot.repeat ?? "off";
    this.queueContext = snapshot.context;
    this.tracks = new Map((snapshot.items ?? []).map(item => {
      if (item.local && item.offlineTrackId) this.staged.set(item.offlineTrackId, item.local);
      return [item.key, restoreTrack(item)];
    }));
    this.applySnapshot(snapshot);
    return true;
  }

  private async control(action: string, args: object = {}, signal?: AbortSignal) {
    const owner = this.owner;
    const generation = this.operationGeneration;
    const state = await this.send(action, args, owner, signal);
    if (action === "stop" && (state.state !== "idle" || state.key || (state.owner !== undefined && state.owner !== owner))) {
      throw new Error("Android playback did not confirm that it stopped.");
    }
    if (generation === this.operationGeneration && !signal?.aborted) this.applySnapshot(state, owner);
  }
  async play(signal?: AbortSignal) { await this.control("play", {}, signal); }
  async pause(signal?: AbortSignal) { await this.control("pause", {}, signal); }
  async seek(position: number) {
    if (this.snapshot.seekable !== false) await this.control("seek", { position });
  }
  async seekConfirmed(position: number, signal?: AbortSignal) {
    if (this.snapshot.seekable !== true) throw new Error("The active stream is not seekable.");
    await this.control("seek", { position, requireSeekable: true }, signal);
  }
  async refresh(signal?: AbortSignal) { await this.control("state", {}, signal); }
  async stop() {
    this.cancelQueuePreparation();
    ++this.operationGeneration;
    for (const id of this.pendingNativeCommands) this.cancelCommand(id);
    await this.control("stop");
  }
  setAudioSettings(settings: NativeAudioSettings) {
    this.audioSettings = settings;
    ++this.settingsRevision;
    if (this.snapshot.key && !this.pendingLoad) this.report(this.control("settings", { settings }));
  }
  updateTrack(key: string, settings: TrackAudioSettings) {
    const track = this.tracks.get(key);
    if (!track) return;
    this.tracks.set(key, { ...track, ...settings });
    ++this.queueVersion;
    this.flushQueueLater();
  }
  setSleepPlan(plan: NativeSleepPlan | null) {
    if (!this.snapshot.key || this.pendingLoad) {
      this.pendingSleep = plan;
      return Promise.resolve();
    }
    return this.control("sleep", { plan });
  }
  private report(task: Promise<void>) {
    void task.catch(error => {
      if (this.snapshot.key) this.applySnapshot({ ...this.snapshot, error: error.message });
    });
  }
  async setVolume(volume: number) {
    this.volume = volume;
    if (this.snapshot.key) await this.control("volume", { volume });
  }
  async setVolumeConfirmed(volume: number, signal?: AbortSignal) {
    if (this.snapshot.key) await this.control("volume", { volume }, signal);
    if (signal?.aborted) throw new Error("Android playback command cancelled.");
    this.volume = volume;
  }
  getSnapshot() { return this.snapshot; }
  subscribe(listener: (snapshot: AndroidPlaybackSnapshot) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  destroy() {
    this.closed = true;
    if (this.warmFlushTimer !== undefined) {
      window.clearTimeout(this.warmFlushTimer);
      this.warmFlushTimer = undefined;
    }
    for (const id of this.pendingNativeCommands) this.cancelCommand(id);
    if (this.watchedOwner) {
      try { this.port.postMessage(JSON.stringify({ action: "unsubscribe", owner: this.watchedOwner })); }
      catch { /* The document listener also detaches on navigation. */ }
    }
    this.port.onmessage = null;
    if (this.offlinePort) {
      this.offlinePort.onmessage = null;
      try { this.offlinePort.postMessage(JSON.stringify({ id: ++nextCommandId, action: "abort" })); }
      catch { /* The native bridge clears unfinished files on detach. */ }
    }
    for (const command of this.commands.values()) {
      window.clearTimeout(command.timeout);
      command.reject(new Error("Android playback UI closed."));
    }
    this.commands.clear();
    this.listeners.clear();
  }
}

export function createAndroidAudioOutput() {
  const bridge = window as Window & { musicdeckAndroidSession?: NativePort; musicdeckAndroidOffline?: NativePort };
  return bridge.musicdeckAndroidSession ? new AndroidAudioOutput(bridge.musicdeckAndroidSession, bridge.musicdeckAndroidOffline) : undefined;
}
