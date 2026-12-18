import { deviceAudioFromHeaders, getDeviceDownloadUrl, normalizeDownloadQuality as qualityOf, type DeviceAudioProcessing, type DeviceSourceAudio } from "../../utils/deviceAudio";
import { downloadKey, downloadTransaction, listDownloads, readDownload } from "./offlineDatabase";
import { isAndroidTauriRuntime, isDesktopRuntime } from "../desktop/desktopRuntime";
import { androidTrackArtworkUrls, downloadOfflineArtwork } from "./offlineArtwork";
import { IncrementalSha256, sha256BlobStreaming } from "./streamingSha256";
import {
  desktopOfflineFileVersion, desktopOfflineLocation, desktopOfflinePlaybackUrl, readDesktopOfflineFile, removeDesktopOfflineFile, writeDesktopOfflineFile,
  type DesktopOfflineFile,
} from "./desktopOfflineFiles";
import {
  ANDROID_APP_RESUMED_EVENT,
  ANDROID_NETWORK_AVAILABLE_EVENT,
  isInNetworkResumeGrace,
  isTransientNetworkError,
} from "../networkResume";
import { TrackEquivalenceIndex, type TrackLike } from "../../utils/trackIdentity";

export interface DownloadTrack {
  id: string | number;
  title?: string;
  artist?: string;
  album?: string;
  albumId?: string | null;
  duration?: number | null;
  [key: string]: unknown;
}
export interface OfflineManifest {
  key: string;
  owner: string;
  track_id: string;
  track: DownloadTrack;
  file_size: number;
  bitrate: number | null;
  processing?: DeviceAudioProcessing;
  sourceAudio?: DeviceSourceAudio;
  quality: string;
  downloaded_at: string;
  checksum: string;
  content_type: string;
  status: "verified" | "corrupt" | "missing";
}
interface MediaRecord { key: string; owner: string; blob?: Blob; desktopFile?: DesktopOfflineFile; artwork?: Blob }
type VerifiedTrack = OfflineManifest & { blob: Blob; trackId: string; size: number; artwork?: Blob;
  desktopFile?: DesktopOfflineFile; desktopVersion?: string | null };
type VerifiedUrl = { url: string; checksum: string; downloadedAt: string; size: number;
  desktopFile?: DesktopOfflineFile; desktopVersion?: string | null };
interface PendingDesktopRemoval { key: string; owner: string; removeDesktopFile: DesktopOfflineFile }
export interface DownloadJob {
  key: string;
  owner: string;
  track: DownloadTrack;
  quality: string;
  automatic: boolean;
  state: "queued" | "downloading" | "failed";
  received: number;
  total: number | null;
  partial?: Blob;
  validator?: string;
  contentType?: string;
  attempts: number;
  retryAt: number;
  leaseUntil: number;
  token: string;
  error?: string;
}
export interface OfflineCollection {
  key: string; owner: string; id: string; kind: "album" | "playlist" | "favorites";
  name: string; trackIds: string[]; trackCount?: number;
}
export interface DownloadSnapshot { tracks: OfflineManifest[]; jobs: DownloadJob[]; collections: OfflineCollection[]; error: string | null }
export interface StorageBoundary { mode: "web" | "desktop"; usage: number | null; quota: number | null; persistent: boolean; directory?: string }
const EMPTY: DownloadSnapshot = { tracks: [], jobs: [], collections: [], error: null };
const MAX_TRACK_BYTES_WEB = 1024 * 1024 * 1024;
const MAX_TRACK_BYTES_ANDROID = 2 * 1024 * 1024 * 1024;
const MAX_TRACK_BYTES_DESKTOP = 4 * 1024 * 1024 * 1024;
function maxTrackBytes(): number {
  if (isDesktopRuntime()) return MAX_TRACK_BYTES_DESKTOP;
  if (isAndroidTauriRuntime()) return MAX_TRACK_BYTES_ANDROID;
  return MAX_TRACK_BYTES_WEB;
}
const MAX_ACTIVE_OBJECT_URLS = 8;
const LEASE_MS = 90_000;
const CHECKPOINT_BYTES = 2 * 1024 * 1024;
const CHECKPOINT_INTERVAL_MS = 2_500;
const RESUME_STALL_WATCHDOG_MS = 3_000;
const ANDROID_BRIDGE_THROTTLE_MS = 500;
interface DownloadChunkRecord {
  key: string;
  owner: string;
  jobKey: string;
  index: number;
  blob: Blob;
}
function chunkRecordKey(jobKey: string, index: number): string {
  return `${jobKey}#${String(index).padStart(8, "0")}`;
}
function deleteJobChunksInTx(tx: IDBTransaction, jobKey: string): void {
  if (!tx.objectStoreNames.contains("chunks")) return;
  const cursorReq = tx.objectStore("chunks").index("jobKey").openKeyCursor(jobKey);
  cursorReq.onsuccess = () => {
    const cursor = cursorReq.result;
    if (!cursor) return;
    tx.objectStore("chunks").delete(cursor.primaryKey);
    cursor.continue();
  };
}
function revokeIfBlobUrl(url: string): void {
  if (url.startsWith("blob:")) URL.revokeObjectURL(url);
}
export const DOWNLOADS_CHANGED = "musicdeck:downloads-changed";
export const AUTO_SYNC_TAG = "musicdeck-auto-downloads";
const isOffline = () => navigator.onLine === false;
export const messageOf = (error: unknown): string => {
  if (error instanceof DOMException && error.name === "QuotaExceededError") return "Browser storage is full. Remove downloads or free device space, then retry.";
  if (error instanceof TypeError) return "Network connection was interrupted. Check your connection and retry.";
  if (error instanceof Error && /^(?:Failed to fetch|network error|Load failed|NetworkError\b)/i.test(error.message.trim())) {
    return "Network connection was interrupted. Check your connection and retry.";
  }
  return error instanceof Error ? error.message : "Offline storage could not complete the operation.";
};

type AndroidDownloadBridgePort = { postMessage(message: string): void };
function androidDownloadsBridge(): AndroidDownloadBridgePort | undefined {
  if (typeof window === "undefined") return undefined;
  const bridge = (window as Window & { musicdeckAndroidDownloads?: AndroidDownloadBridgePort }).musicdeckAndroidDownloads;
  return typeof bridge?.postMessage === "function" ? bridge : undefined;
}
export async function checksumBlob(blob: Blob): Promise<string> {
  return sha256BlobStreaming(blob);
}
type Connection = EventTarget & { type?: string; saveData?: boolean; metered?: boolean };
export interface AndroidNetworkState {
  metered?: boolean;
  type?: "wifi" | "ethernet" | "cellular" | "other" | "none" | string;
}
export const ANDROID_NETWORK_CHANGED_EVENT = "musicdeck:android-network-changed";
export function androidNetworkState(): AndroidNetworkState | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { __musicdeckAndroidNetwork?: AndroidNetworkState }).__musicdeckAndroidNetwork;
}
export function networkConnection(): Connection | undefined {
  return (navigator as Navigator & { connection?: Connection }).connection;
}
/** effectiveType describes speed, not billing. Unknown cost is never assumed unmetered. */
export function permitsAutomaticDownload(allowUnknown = false): boolean {
  if (navigator.onLine === false) return false;
  const androidNet = androidNetworkState();
  if (androidNet) {
    if (androidNet.metered === true || androidNet.type === "cellular" || androidNet.type === "none") return false;
    if (androidNet.metered === false || androidNet.type === "wifi" || androidNet.type === "ethernet") return true;
  }
  const connection = networkConnection();
  if (connection?.saveData || connection?.metered || connection?.type === "cellular") return false;
  return connection?.type === "wifi" || connection?.type === "ethernet" || connection?.metered === false || allowUnknown;
}
export async function storageBoundary(): Promise<StorageBoundary> {
  const [estimateResult, persistentResult, desktopResult] = await Promise.allSettled([
    navigator.storage?.estimate?.() ?? Promise.resolve({} as StorageEstimate),
    navigator.storage?.persisted?.() ?? Promise.resolve(false),
    desktopOfflineLocation(),
  ]);
  const estimate = estimateResult.status === "fulfilled" ? estimateResult.value : {} as StorageEstimate;
  const persistent = persistentResult.status === "fulfilled" ? persistentResult.value : false;
  const directory = desktopResult.status === "fulfilled" ? desktopResult.value?.directory : undefined;
  return { mode: directory ? "desktop" : "web", directory: directory ?? undefined, usage: estimate.usage ?? null, quota: estimate.quota ?? null, persistent };
}

function queueDesktopRemoval(tx: IDBTransaction, media: MediaRecord | undefined): void {
  if (!media?.desktopFile) return;
  const file = media.desktopFile;
  tx.objectStore("settings").put({ key: `desktop-offline-removal:${file.fileId}`, owner: media.owner,
    removeDesktopFile: file } satisfies PendingDesktopRemoval);
}

async function finishDesktopRemovals(owner: string): Promise<void> {
  const records = await listDownloads<PendingDesktopRemoval>("settings", owner);
  let pending = false;
  for (const record of records) {
    if (!record.removeDesktopFile) continue;
    try {
      await removeDesktopOfflineFile(record.removeDesktopFile);
      await downloadTransaction<void>(["settings"], "readwrite", tx => { tx.objectStore("settings").delete(record.key); });
    } catch { pending = true; }
  }
  if (pending) throw new Error("Some audio files could not be removed from disk. Reconnect their storage drive and reopen MusicDeck to finish the removal.");
}

/** IndexedDB owns the download queue and metadata. Desktop can store completed audio in a selected folder. */
export class OfflineDownloadEngine {
  private owner: string | null = null;
  private networkEnabled = false;
  private epoch = 0;
  private activationReady = true;
  private running: Promise<void> | null = null;
  private wakeRequested = false;
  private snapshot = EMPTY;
  private verifiedIndexSnapshot: DownloadSnapshot | null = null;
  private verifiedIndex = new TrackEquivalenceIndex<OfflineManifest>();
  private listeners = new Set<() => void>();
  private controllers = new Map<string, AbortController>();
  private abortReasons = new Map<string, "cancelled" | "timeout" | "resume-stall">();
  private activeTransfers = new Map<string, { lastProgressAt: number; stallTimer: ReturnType<typeof setTimeout> | null }>();
  private urls = new Map<string, VerifiedUrl>();
  private channel: BroadcastChannel | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private automaticAllowed: () => boolean = () => permitsAutomaticDownload();
  private refreshId = 0;
  private lifecycleAttached = false;
  private androidBridgeActive = false;
  private androidBridgeLastSentAt = 0;
  private androidBridgeLastKey = "";
  getOwner = (): string | null => this.owner;
  getSnapshot = (): DownloadSnapshot => this.snapshot;
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };

  private abortController(key: string, reason: "cancelled" | "timeout" | "resume-stall"): void {
    const controller = this.controllers.get(key);
    if (!controller || controller.signal.aborted) return;
    this.abortReasons.set(key, reason);
    controller.abort();
  }

  private clearStallTimer(key: string): void {
    const entry = this.activeTransfers.get(key);
    if (entry?.stallTimer) {
      clearTimeout(entry.stallTimer);
      entry.stallTimer = null;
    }
  }

  private handleOffline = (): void => {
    this.syncAndroidDownloadBridge(null, true);
  };

  private handleVisibilityChange = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      this.handleNetworkResume();
    }
  };

  private handleNetworkResume = (): void => {
    void this.resumePendingDownloads();
  };

  private handleAndroidNetworkChange = (): void => {
    this.listeners.forEach((listener) => listener());
    if (this.automaticAllowed()) {
      void this.resumePendingDownloads();
    }
  };

  private attachLifecycleListeners(): void {
    if (this.lifecycleAttached || typeof window === "undefined") return;
    this.lifecycleAttached = true;
    window.addEventListener("online", this.handleNetworkResume);
    window.addEventListener("offline", this.handleOffline);
    window.addEventListener(ANDROID_NETWORK_AVAILABLE_EVENT, this.handleNetworkResume);
    window.addEventListener(ANDROID_NETWORK_CHANGED_EVENT, this.handleAndroidNetworkChange);
    window.addEventListener(ANDROID_APP_RESUMED_EVENT, this.handleNetworkResume);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.handleVisibilityChange);
    }
  }

  private detachLifecycleListeners(): void {
    if (!this.lifecycleAttached || typeof window === "undefined") return;
    this.lifecycleAttached = false;
    window.removeEventListener("online", this.handleNetworkResume);
    window.removeEventListener("offline", this.handleOffline);
    window.removeEventListener(ANDROID_NETWORK_AVAILABLE_EVENT, this.handleNetworkResume);
    window.removeEventListener(ANDROID_NETWORK_CHANGED_EVENT, this.handleAndroidNetworkChange);
    window.removeEventListener(ANDROID_APP_RESUMED_EVENT, this.handleNetworkResume);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.handleVisibilityChange);
    }
  }

  private syncAndroidDownloadBridge(
    liveProgress?: { receivedBytes: number; totalBytes: number | null; currentTitle?: string } | null,
    force = false,
  ): void {
    const bridge = androidDownloadsBridge();
    if (!bridge) return;
    const eligible = this.snapshot.jobs.filter((job) => job.state !== "failed" && (!job.automatic || this.automaticAllowed()));
    const active = Boolean(this.owner && this.networkEnabled && !isOffline() && (this.controllers.size > 0 || eligible.length > 0));
    if (!active) {
      if (this.androidBridgeActive || force) {
        this.androidBridgeActive = false;
        this.androidBridgeLastKey = "";
        this.androidBridgeLastSentAt = Date.now();
        try { bridge.postMessage(JSON.stringify({ active: false })); } catch { /* Ignore detached bridge. */ }
      }
      return;
    }
    const current = eligible.find((job) => job.state === "downloading") ?? eligible[0];
    const remainingCount = Math.max(eligible.length, this.controllers.size);
    const downloadingCount = Math.max(
      eligible.filter((job) => job.state === "downloading").length,
      this.controllers.size,
    );
    const currentTitle = liveProgress?.currentTitle ?? current?.track?.title ?? undefined;
    const receivedBytes = liveProgress?.receivedBytes ?? current?.received ?? 0;
    const totalBytes = liveProgress ? liveProgress.totalBytes : (current?.total ?? null);
    const key = `${remainingCount}|${downloadingCount}|${currentTitle ?? ""}`;
    const now = Date.now();
    if (!force && this.androidBridgeActive && key === this.androidBridgeLastKey &&
        now - this.androidBridgeLastSentAt < ANDROID_BRIDGE_THROTTLE_MS) {
      return;
    }
    this.androidBridgeActive = true;
    this.androidBridgeLastKey = key;
    this.androidBridgeLastSentAt = now;
    try {
      bridge.postMessage(JSON.stringify({
        active: true,
        remainingCount,
        downloadingCount,
        currentTitle,
        receivedBytes,
        totalBytes,
      }));
    } catch { /* Ignore detached bridge. */ }
  }

  private async releasePendingDelays(owner: string, reclaimOrphanedLeases: boolean): Promise<boolean> {
    const epoch = this.epoch;
    return downloadTransaction<boolean>(["queue"], "readwrite", (tx, done) => {
      const store = tx.objectStore("queue");
      const request = store.index("owner").openCursor(owner);
      let updated = false;
      done(false);
      request.onsuccess = () => {
        if (epoch !== this.epoch || owner !== this.owner || isOffline()) return;
        const cursor = request.result;
        if (!cursor) { done(updated); return; }
        const job: DownloadJob = cursor.value;
        if (job.state === "queued" && (job.retryAt > 0 || job.error)) {
          cursor.update({ ...job, retryAt: 0, error: undefined });
          updated = true;
        } else if (reclaimOrphanedLeases && job.state === "downloading" && !this.controllers.has(job.key)) {
          cursor.update({ ...job, state: "queued", leaseUntil: 0, retryAt: 0, error: undefined });
          updated = true;
        }
        cursor.continue();
      };
    });
  }

  async resumePendingDownloads(stallWatchdogMs = RESUME_STALL_WATCHDOG_MS): Promise<void> {
    const owner = this.owner;
    const epoch = this.epoch;
    if (!owner || !this.networkEnabled || isOffline()) return;
    const resumedAt = Date.now();
    for (const [key, entry] of this.activeTransfers.entries()) {
      this.clearStallTimer(key);
      entry.stallTimer = setTimeout(() => {
        const current = this.activeTransfers.get(key);
        if (current && current.lastProgressAt < resumedAt) {
          this.abortController(key, "resume-stall");
        }
      }, stallWatchdogMs);
    }
    try {
      const updated = await this.releasePendingDelays(owner, isAndroidTauriRuntime());
      if (epoch !== this.epoch || owner !== this.owner) return;
      if (updated) await this.refresh();
    } catch {
      // Fall through and still attempt to wake the queue processor.
    }
    if (epoch === this.epoch && owner === this.owner) {
      if (this.timer) { clearTimeout(this.timer); this.timer = null; }
      this.kick();
    }
  }

  async activate(owner: string | null, networkEnabled = true, broadcastIdentity = true): Promise<void> {
    if (this.owner === owner && this.networkEnabled === networkEnabled) return;
    const epoch = ++this.epoch;
    this.activationReady = false;
    for (const key of Array.from(this.controllers.keys())) {
      this.clearStallTimer(key);
      this.abortController(key, "cancelled");
    }
    this.urls.forEach(({ url }) => URL.revokeObjectURL(url)); this.urls.clear();
    this.owner = owner; this.networkEnabled = networkEnabled;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (owner && networkEnabled) this.attachLifecycleListeners();
    else this.detachLifecycleListeners();
    this.publish(EMPTY);
    this.syncAndroidDownloadBridge(null, true);
    if (!this.channel && typeof BroadcastChannel !== "undefined") {
      this.channel = new BroadcastChannel(DOWNLOADS_CHANGED);
      this.channel.onmessage = (event) => {
        if (event.data?.type === "owner-change" && event.data.owner !== this.owner) {
          void this.activate(null, false, false);
          if (typeof window !== "undefined") window.dispatchEvent(new Event("musicdeck:downloads-account-invalidated"));
          return;
        }
        void this.refresh().then(() => this.kick());
      };
    }
    if (broadcastIdentity && (networkEnabled || owner === null)) this.channel?.postMessage({ type: "owner-change", owner });
    if (owner && networkEnabled && isAndroidTauriRuntime() && !isOffline()) {
      await this.releasePendingDelays(owner, true).catch(() => false);
    }
    if (epoch !== this.epoch) return;
    await this.refresh();
    if (epoch !== this.epoch) return;
    this.activationReady = true;
    if (owner && isDesktopRuntime()) void finishDesktopRemovals(owner).catch(() => undefined);
    if (networkEnabled) this.kick();
  }

  setAutomaticGate(gate: () => boolean): void { this.automaticAllowed = gate; }
  private requireOwner(): string {
    if (!this.owner) throw new Error("Sign in once on this device before saving offline music.");
    return this.owner;
  }
  private publish(snapshot: DownloadSnapshot): void {
    this.snapshot = snapshot;
    this.syncAndroidDownloadBridge();
    this.listeners.forEach((listener) => listener());
  }
  async refresh(): Promise<void> {
    const owner = this.owner, epoch = this.epoch, refresh = ++this.refreshId;
    if (!owner) { this.publish(EMPTY); return; }
    try {
      const [tracks, jobs, collections] = await Promise.all([
        listDownloads<OfflineManifest>("manifest", owner), listDownloads<DownloadJob>("queue", owner),
        listDownloads<OfflineCollection>("collections", owner),
      ]);
      if (epoch === this.epoch && refresh === this.refreshId) this.publish({ tracks, jobs, collections, error: null });
    } catch (error) { if (epoch === this.epoch && refresh === this.refreshId) this.publish({ ...this.snapshot, error: messageOf(error) }); }
  }
  private async changed(trackId?: string, purged = false, removedTrackIds?: readonly string[]): Promise<void> {
    await this.refresh();
    this.channel?.postMessage({ owner: this.owner });
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(purged ? "musicdeck:offline-purged" : "musicdeck:offline-download",
        { detail: { trackId, removedTrackIds } }));
      window.dispatchEvent(new Event(DOWNLOADS_CHANGED));
    }
  }

  async enqueueDownload(track: DownloadTrack, quality = "320kbps", automatic = false): Promise<void> {
    return this.enqueueDownloads([track], quality, automatic);
  }

  /** Persist an explicit batch atomically, so navigation cannot leave half the selection unqueued. */
  async enqueueDownloads(tracks: DownloadTrack[], quality = "320kbps", automatic = false): Promise<void> {
    const owner = this.requireOwner();
    if (tracks.some((track) => track.id === undefined || track.id === null || !String(track.id))) throw new Error("A track ID is required.");
    const copies: DownloadTrack[] = [...new Map(tracks.map((track) => [String(track.id), JSON.parse(JSON.stringify(track)) as DownloadTrack])).values()];
    quality = qualityOf(quality);
    const enqueued = await downloadTransaction<boolean>(["queue", "manifest"], "readwrite", (tx, done) => {
      done(false);
      for (const copy of copies) {
        const key = downloadKey(owner, String(copy.id));
        const manifest = tx.objectStore("manifest").get(key);
        manifest.onsuccess = () => {
          if (manifest.result?.status === "verified" && manifest.result.quality === quality) return;
          const queue = tx.objectStore("queue"), existing = queue.get(key);
          existing.onsuccess = () => {
            const job: DownloadJob | undefined = existing.result;
            if (job && job.state !== "failed" && job.quality === quality) {
              if (!automatic && job.automatic) { queue.put({ ...job, automatic: false }); done(true); }
              return;
            }
            queue.put({ key, owner, track: copy, quality, automatic, state: "queued",
              received: 0, total: null, attempts: 0, retryAt: 0, leaseUntil: 0, token: "" } satisfies DownloadJob);
            done(true);
          };
        };
      }
    });
    if (enqueued) await this.changed(); this.kick();
  }

  async enqueueCollection(collection: Omit<OfflineCollection, "key" | "owner">, tracks: DownloadTrack[], quality = "320kbps"): Promise<void> {
    const owner = this.requireOwner(), normalizedQuality = qualityOf(quality);
    const copies: DownloadTrack[] = JSON.parse(JSON.stringify(tracks));
    if (copies.some((track) => track.id === undefined || track.id === null || !String(track.id))) throw new Error("A collection contains a track without an ID.");
    await downloadTransaction<void>(["collections", "queue", "manifest"], "readwrite", (tx) => {
      tx.objectStore("collections").put({ ...collection, owner, key: downloadKey(owner, `${collection.kind}:${collection.id}`) });
      for (const track of copies) {
        const key = downloadKey(owner, String(track.id)), manifest = tx.objectStore("manifest").get(key);
        manifest.onsuccess = () => {
          if (manifest.result?.status === "verified" && manifest.result.quality === normalizedQuality) return;
          const queue = tx.objectStore("queue"), existing = queue.get(key);
          existing.onsuccess = () => {
            const job: DownloadJob | undefined = existing.result;
            if (job && job.state !== "failed" && job.quality === normalizedQuality) { if (job.automatic) queue.put({ ...job, automatic: false }); return; }
            queue.put({ key, owner, track, quality: normalizedQuality, automatic: false, state: "queued", received: 0,
              total: null, attempts: 0, retryAt: 0, leaseUntil: 0, token: "" } satisfies DownloadJob);
          };
        };
      }
    });
    await this.changed(); this.kick();
  }

  /** Cancellation removes the persistent job first. A stale worker cannot commit it. */
  async cancelDownload(trackId: string): Promise<void> {
    const key = downloadKey(this.requireOwner(), trackId);
    this.abortController(key, "cancelled");
    await downloadTransaction<void>(["queue", "chunks"], "readwrite", (tx) => {
      tx.objectStore("queue").delete(key);
      deleteJobChunksInTx(tx, key);
    });
    await this.changed();
  }
  async purgeDownloadedTrack(trackId: string): Promise<void> {
    return this.purgeDownloadedTracks([trackId]);
  }
  async purgeDownloadedTracks(trackIds: readonly string[]): Promise<void> {
    const owner = this.requireOwner();
    const ids = [...new Set(trackIds.map(String))];
    const keys = ids.map((trackId) => downloadKey(owner, trackId));
    if (!keys.length) return;
    for (const key of keys) this.abortController(key, "cancelled");
    await downloadTransaction<void>(["queue", "media", "manifest", "collections", "settings", "chunks"], "readwrite", (tx) => {
      for (const key of keys) {
        const media = tx.objectStore("media").get(key);
        media.onsuccess = () => queueDesktopRemoval(tx, media.result);
        for (const name of ["queue", "media", "manifest"]) tx.objectStore(name).delete(key);
        deleteJobChunksInTx(tx, key);
      }
      const remaining = new Set<string>();
      let manifestsDone = false;
      let jobsDone = false;
      const pruneCollections = () => {
        if (!manifestsDone || !jobsDone) return;
        const colCursor = tx.objectStore("collections").index("owner").openCursor(owner);
        colCursor.onsuccess = () => {
          const cursor = colCursor.result;
          if (!cursor) return;
          const collection = cursor.value as OfflineCollection;
          const hasActiveTrack = (collection.trackIds || []).some((id) => remaining.has(String(id)));
          if (!hasActiveTrack) cursor.delete();
          cursor.continue();
        };
      };
      const manifestCursor = tx.objectStore("manifest").index("owner").openCursor(owner);
      manifestCursor.onsuccess = () => {
        const cursor = manifestCursor.result;
        if (!cursor) { manifestsDone = true; pruneCollections(); return; }
        remaining.add(String((cursor.value as OfflineManifest).track_id));
        cursor.continue();
      };
      const jobCursor = tx.objectStore("queue").index("owner").openCursor(owner);
      jobCursor.onsuccess = () => {
        const cursor = jobCursor.result;
        if (!cursor) { jobsDone = true; pruneCollections(); return; }
        remaining.add(String((cursor.value as DownloadJob).track.id));
        cursor.continue();
      };
    });
    for (const key of keys) {
      const url = this.urls.get(key);
      if (url) URL.revokeObjectURL(url.url);
      this.urls.delete(key);
    }
    await this.changed(undefined, true, ids);
    if (isDesktopRuntime()) await finishDesktopRemovals(owner);
  }
  async removeCollection(kind: OfflineCollection["kind"], id: string): Promise<void> {
    const owner = this.requireOwner();
    const key = downloadKey(owner, `${kind}:${id}`);
    const existing = await readDownload<OfflineCollection>("collections", key);
    if (existing?.trackIds?.length) {
      await this.purgeDownloadedTracks(existing.trackIds);
    }
    await downloadTransaction<void>(["collections"], "readwrite", (tx) => {
      tx.objectStore("collections").delete(key);
    });
    await this.changed(undefined, true);
  }
  async purgeAll(): Promise<number> {
    const owner = this.requireOwner();
    for (const key of Array.from(this.controllers.keys())) this.abortController(key, "cancelled");
    const count = await downloadTransaction<number>(["queue", "media", "manifest", "collections", "settings"], "readwrite", (tx, done) => {
      const removed = { count: 0 };
      for (const name of ["queue", "media", "manifest", "collections"]) {
        const request = tx.objectStore(name).index("owner").openCursor(owner);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) { if (name === "manifest") done(removed.count); return; }
          if (name === "manifest") removed.count++;
          if (name === "media") queueDesktopRemoval(tx, cursor.value);
          cursor.delete(); cursor.continue();
        };
      }
    });
    this.urls.forEach(({ url }) => URL.revokeObjectURL(url)); this.urls.clear();
    await this.changed(undefined, true);
    if (isDesktopRuntime()) await finishDesktopRemovals(owner);
    return count;
  }
  async saveCollection(collection: Omit<OfflineCollection, "owner" | "key">): Promise<void> {
    const owner = this.requireOwner();
    await downloadTransaction<void>(["collections"], "readwrite", (tx) => {
      tx.objectStore("collections").put({ ...collection, owner, key: downloadKey(owner, `${collection.kind}:${collection.id}`) });
    });
    await this.changed();
  }

  /** Explicit adoption of an older, unscoped local audio file. Existing records win. */
  async importLocalBlob(track: DownloadTrack, blob: Blob, quality: string, downloadedAt?: string): Promise<void> {
    const owner = this.requireOwner(), epoch = this.epoch, key = downloadKey(owner, String(track.id));
    if (!blob.size || blob.size > maxTrackBytes()) throw new Error("The older audio file is empty or exceeds the supported offline download limit.");
    const checksum = await checksumBlob(blob);
    if (epoch !== this.epoch) throw new Error("The offline account changed during import.");
    const normalizedQuality = qualityOf(quality);
    await downloadTransaction<void>(["media", "manifest"], "readwrite", (tx) => {
      const store = tx.objectStore("manifest"), request = store.get(key);
      request.onsuccess = () => {
        if (request.result) return;
        tx.objectStore("media").put({ key, owner, blob } satisfies MediaRecord);
        store.put({ key, owner, track_id: String(track.id), track, file_size: blob.size,
          bitrate: null, quality: normalizedQuality,
          downloaded_at: downloadedAt && Number.isFinite(Date.parse(downloadedAt)) ? downloadedAt : new Date().toISOString(),
          checksum, content_type: blob.type || "audio/mpeg", status: "verified" } satisfies OfflineManifest);
      };
    });
    await this.changed(String(track.id));
  }

  /** Lightweight presence & header check used by OfflineAuditor (avoids full-file SHA-256 & Desktop RAM copies). */
  async readTrackForAudit(trackId: string): Promise<{ trackId: string; quality?: string; size?: number; expectedSize?: number; blob?: Blob; nativeVerified?: boolean } | null> {
    const owner = this.owner;
    if (!owner) return null;
    const key = downloadKey(owner, trackId);
    const { manifest, media } = await downloadTransaction<{ manifest?: OfflineManifest; media?: MediaRecord }>(["manifest", "media"], "readonly", (tx, done) => {
      const result: { manifest?: OfflineManifest; media?: MediaRecord } = {};
      const manifestReq = tx.objectStore("manifest").get(key), mediaReq = tx.objectStore("media").get(key);
      manifestReq.onsuccess = () => { result.manifest = manifestReq.result; done(result); };
      mediaReq.onsuccess = () => { result.media = mediaReq.result; done(result); };
    });
    if (!manifest || manifest.status !== "verified") return null;
    if (media?.desktopFile) {
      try {
        const version = await desktopOfflineFileVersion(media.desktopFile);
        if (!version || manifest.file_size <= 0) return null;
        return {
          trackId,
          quality: manifest.quality,
          size: manifest.file_size,
          expectedSize: manifest.file_size,
          nativeVerified: true,
        };
      } catch {
        return null;
      }
    }
    return {
      trackId,
      quality: manifest.quality,
      size: manifest.file_size,
      expectedSize: manifest.file_size,
      blob: media?.blob,
    };
  }

  /** Single-transaction batch presence check for DownloadsView (avoids N sequential IDB txns). */
  async hasReadableTracks(trackIds: readonly string[]): Promise<Set<string>> {
    const readable = new Set<string>();
    if (!trackIds.length) return readable;
    if (trackIds.length === 1) {
      if (await this.hasReadableTrack(trackIds[0])) readable.add(trackIds[0]);
      return readable;
    }
    const owner = this.owner;
    if (!owner) return readable;
    const mediaKeys = await downloadTransaction<IDBValidKey[]>(["media"], "readonly", (tx, done) => {
      const req = tx.objectStore("media").getAllKeys();
      req.onsuccess = () => done(req.result || []);
    });
    const present = new Set<string>(mediaKeys.map((key) => String(key)));
    const verifiedById = new Map(
      this.snapshot.tracks
        .filter((track) => track.status === "verified" && track.file_size > 0)
        .map((track) => [track.track_id, track]),
    );
    for (const trackId of trackIds) {
      if (verifiedById.has(trackId) && present.has(downloadKey(owner, trackId))) {
        readable.add(trackId);
      }
    }
    return readable;
  }

  /** Lightweight presence & header check used by DownloadsView on mount (avoids full SHA-256 re-hashing). */
  async hasReadableTrack(trackId: string): Promise<boolean> {
    const owner = this.owner;
    if (!owner) return false;
    const key = downloadKey(owner, trackId);
    const { manifest, media } = await downloadTransaction<{ manifest?: OfflineManifest; media?: MediaRecord }>(["manifest", "media"], "readonly", (tx, done) => {
      const result: { manifest?: OfflineManifest; media?: MediaRecord } = {};
      const manifestReq = tx.objectStore("manifest").get(key), mediaReq = tx.objectStore("media").get(key);
      manifestReq.onsuccess = () => { result.manifest = manifestReq.result; done(result); };
      mediaReq.onsuccess = () => { result.media = mediaReq.result; done(result); };
    });
    if (!manifest || manifest.status !== "verified") return false;
    if (media?.desktopFile) {
      return Boolean(media.desktopFile.fileId && manifest.file_size > 0);
    }
    const blob = media?.blob;
    if (!blob || !blob.size || blob.size !== manifest.file_size) return false;
    try {
      const probe = await blob.slice(0, Math.min(16, blob.size)).arrayBuffer();
      return probe.byteLength > 0;
    } catch {
      return false;
    }
  }

  async readVerifiedTrack(trackId: string, options?: { verifyChecksum?: boolean }): Promise<VerifiedTrack | null> {
    const owner = this.owner, epoch = this.epoch; if (!owner) return null;
    const key = downloadKey(owner, trackId);
    const verifyChecksum = options?.verifyChecksum ?? true;
    const { manifest, media } = await downloadTransaction<{ manifest?: OfflineManifest; media?: MediaRecord }>(["manifest", "media"], "readonly", (tx, done) => {
      const result: { manifest?: OfflineManifest; media?: MediaRecord } = {};
      const manifest = tx.objectStore("manifest").get(key), media = tx.objectStore("media").get(key);
      manifest.onsuccess = () => { result.manifest = manifest.result; done(result); };
      media.onsuccess = () => { result.media = media.result; done(result); };
    });
    if (!manifest) return null;
    let blob = media?.blob;
    const desktopFile = media?.desktopFile;
    let desktopVersion: string | null = null;
    if (desktopFile) {
      try {
        desktopVersion = await desktopOfflineFileVersion(desktopFile).catch(() => null);
        blob = await readDesktopOfflineFile(desktopFile, manifest.content_type) ?? undefined;
        if (desktopVersion && await desktopOfflineFileVersion(desktopFile).catch(() => null) !== desktopVersion) return null;
      }
      catch { return null; } // The selected drive can be temporarily unavailable.
    }
    let status: OfflineManifest["status"] = "verified";
    if (!blob) status = "missing";
    else {
      try {
        if (blob.size !== manifest.file_size || !blob.size) {
          status = "corrupt";
        } else if (verifyChecksum) {
          if (await checksumBlob(blob) !== manifest.checksum) status = "corrupt";
        } else {
          // Fast 16-byte head readability check on playback; full streaming SHA-256 runs on download & verifyIntegrity().
          const head = await blob.slice(0, Math.min(16, blob.size)).arrayBuffer();
          if (head.byteLength === 0) status = "corrupt";
        }
      } catch { status = "corrupt"; }
    }
    if (epoch !== this.epoch) return null;
    const latest = await readDownload<OfflineManifest>("manifest", key);
    if (epoch !== this.epoch || !latest || latest.checksum !== manifest.checksum || latest.downloaded_at !== manifest.downloaded_at) return null;
    if (status !== manifest.status) {
      await downloadTransaction<void>(["manifest"], "readwrite", (tx) => {
        const store = tx.objectStore("manifest"), request = store.get(key);
        request.onsuccess = () => {
          if (epoch === this.epoch && request.result?.checksum === manifest.checksum &&
              request.result.downloaded_at === manifest.downloaded_at) store.put({ ...request.result, status });
        };
      });
      if (epoch !== this.epoch) return null;
      await this.changed();
    }
    if (epoch !== this.epoch || status !== "verified" || !blob) return null;
    return { ...manifest, status, blob, trackId, size: manifest.file_size, artwork: media?.artwork, desktopFile, desktopVersion };
  }
  async verifyIntegrity(): Promise<{ verified: number; damaged: number }> {
    const owner = this.requireOwner();
    const tracks = await listDownloads<OfflineManifest>("manifest", owner);
    let verified = 0, damaged = 0;
    for (const track of tracks) {
      if (owner !== this.owner) throw new Error("The offline account changed during verification.");
      if (await this.readVerifiedTrack(track.track_id, { verifyChecksum: true })) verified++; else damaged++;
    }
    await this.changed(); return { verified, damaged };
  }

  async readPlaybackArtwork(owner: string, trackId: string): Promise<Blob | undefined> {
    if (owner !== this.owner) return undefined;
    const epoch = this.epoch;
    const media = await readDownload<MediaRecord>("media", downloadKey(owner, trackId));
    return epoch === this.epoch ? media?.artwork : undefined;
  }

  async readVerifiedManifest(trackId: string): Promise<OfflineManifest | null> {
    const owner = this.owner, epoch = this.epoch;
    if (!owner) return null;
    const manifest = await readDownload<OfflineManifest>("manifest", downloadKey(owner, trackId));
    return epoch === this.epoch && manifest?.owner === owner && manifest.status === "verified" ? manifest : null;
  }
  private getVerifiedIndex(): TrackEquivalenceIndex<OfflineManifest> {
    if (this.verifiedIndexSnapshot !== this.snapshot) {
      const index = new TrackEquivalenceIndex<OfflineManifest>();
      for (const manifest of this.snapshot.tracks) {
        if (manifest.status !== "verified") continue;
        index.add({ ...manifest.track, id: manifest.track_id }, manifest);
      }
      this.verifiedIndex = index;
      this.verifiedIndexSnapshot = this.snapshot;
    }
    return this.verifiedIndex;
  }

  /**
   * Resolves a verified offline manifest by exact `track_id` first, then by
   * canonical recording equivalence (MBID -> ISRC -> normalized title/artist +
   * version signature + duration within 3s).
   */
  resolveVerifiedManifest(
    trackOrId: DownloadTrack | TrackLike | string | number | null | undefined,
  ): OfflineManifest | null {
    if (trackOrId === null || trackOrId === undefined) return null;
    return this.getVerifiedIndex().find(trackOrId) ?? null;
  }

  /** Returns the stored verified `track_id` for a direct or equivalent track. */
  resolveOfflineTrackId(
    trackOrId: DownloadTrack | TrackLike | string | number | null | undefined,
  ): string | null {
    return this.resolveVerifiedManifest(trackOrId)?.track_id ?? null;
  }

  async localPlaybackUrl(trackOrId: string | TrackLike): Promise<string | null> {
    if (!this.owner) return null;
    const directId = typeof trackOrId === "string"
      ? trackOrId
      : (trackOrId?.id != null ? String(trackOrId.id) : "");
    const resolvedId = this.resolveOfflineTrackId(trackOrId) ?? directId;
    if (!resolvedId) return null;
    const key = downloadKey(this.owner, resolvedId);
    const epoch = this.epoch;
    let cached = this.urls.get(key);
    if (cached) {
      const { desktopFile, desktopVersion } = cached;
      const versionMatches = !desktopFile || Boolean(desktopVersion &&
        await desktopOfflineFileVersion(desktopFile).catch(() => null) === desktopVersion);
      const manifest = await readDownload<OfflineManifest>("manifest", key);
      if (epoch !== this.epoch) return null;
      if (versionMatches && this.urls.get(key) === cached && manifest?.status === "verified" &&
          manifest.checksum === cached.checksum && manifest.file_size === cached.size &&
          manifest.downloaded_at === cached.downloadedAt) {
        // Refresh LRU position.
        this.urls.delete(key);
        this.urls.set(key, cached);
        return cached.url;
      }
      if (this.urls.get(key) === cached) {
        revokeIfBlobUrl(cached.url);
        this.urls.delete(key);
      }
    }
    // Fast path for Desktop offline files: stream directly from local loopback proxy with Range/206
    // instead of reading a multi-hundred-MB .wav into JS RAM.
    const directDesktop = await downloadTransaction<{ manifest?: OfflineManifest; media?: MediaRecord }>(["manifest", "media"], "readonly", (tx, done) => {
      const result: { manifest?: OfflineManifest; media?: MediaRecord } = {};
      const mReq = tx.objectStore("manifest").get(key), fReq = tx.objectStore("media").get(key);
      mReq.onsuccess = () => { result.manifest = mReq.result; done(result); };
      fReq.onsuccess = () => { result.media = fReq.result; done(result); };
    });
    if (epoch !== this.epoch) return null;
    if (directDesktop.manifest?.status === "verified" && directDesktop.media?.desktopFile) {
      const streamUrl = desktopOfflinePlaybackUrl(directDesktop.media.desktopFile, directDesktop.manifest.content_type);
      if (streamUrl) {
        const version = await desktopOfflineFileVersion(directDesktop.media.desktopFile).catch(() => null);
        if (epoch !== this.epoch) return null;
        if (version) {
          const entry: VerifiedUrl = {
            url: streamUrl,
            checksum: directDesktop.manifest.checksum,
            downloadedAt: directDesktop.manifest.downloaded_at,
            size: directDesktop.manifest.file_size,
            desktopFile: directDesktop.media.desktopFile,
            desktopVersion: version,
          };
          this.urls.set(key, entry);
          return entry.url;
        }
      }
    }
    const record = await this.readVerifiedTrack(resolvedId);
    if (!record || epoch !== this.epoch) return null;
    cached = this.urls.get(key);
    if (cached && (cached.checksum !== record.checksum || cached.downloadedAt !== record.downloaded_at ||
        cached.desktopVersion !== record.desktopVersion)) {
      revokeIfBlobUrl(cached.url); this.urls.delete(key); cached = undefined;
    }
    if (!cached) {
      // Evict oldest blob: ObjectURL entries when at capacity so large .wav Blobs are released.
      let blobUrlCount = 0;
      for (const v of this.urls.values()) {
        if (v.url.startsWith("blob:")) blobUrlCount += 1;
      }
      if (blobUrlCount >= MAX_ACTIVE_OBJECT_URLS) {
        for (const [oldKey, oldVal] of this.urls.entries()) {
          if (oldVal.url.startsWith("blob:")) {
            revokeIfBlobUrl(oldVal.url);
            this.urls.delete(oldKey);
            blobUrlCount -= 1;
            if (blobUrlCount < MAX_ACTIVE_OBJECT_URLS) break;
          }
        }
      }
      cached = { url: URL.createObjectURL(record.blob), checksum: record.checksum, downloadedAt: record.downloaded_at,
        size: record.size, desktopFile: record.desktopFile, desktopVersion: record.desktopVersion };
      this.urls.set(key, cached);
    }
    return cached.url;
  }
  cachedPlaybackUrl(trackOrId: string | TrackLike): string | null {
    if (!this.owner) return null;
    const directId = typeof trackOrId === "string"
      ? trackOrId
      : (trackOrId?.id != null ? String(trackOrId.id) : "");
    const resolvedId = this.resolveOfflineTrackId(trackOrId) ?? directId;
    if (!resolvedId) return null;
    const key = downloadKey(this.owner, resolvedId), cached = this.urls.get(key);
    return cached && !cached.desktopFile && this.snapshot.tracks.some((track) => track.key === key &&
      track.status === "verified" && track.checksum === cached.checksum && track.downloaded_at === cached.downloadedAt &&
      track.file_size === cached.size) ? cached.url : null;
  }

  /** One processor per instance; durable leases serialize processors across tabs and workers. */
  kick = (): void => {
    if (this.running) { this.wakeRequested = true; return; }
    if (!this.owner || !this.activationReady || !this.networkEnabled || navigator.onLine === false) return;
    this.running = this.processQueue().catch((error) => this.publish({ ...this.snapshot, error: messageOf(error) })).finally(() => {
      this.running = null;
      if (this.wakeRequested) { this.wakeRequested = false; this.kick(); }
    });
  };
  async drain(): Promise<void> { this.kick(); while (this.running) await this.running; }
  private async processQueue(): Promise<void> {
    const owner = this.requireOwner(), epoch = this.epoch;
    const jobs = await listDownloads<DownloadJob>("queue", owner);
    let nextWake = Infinity;
    for (const candidate of jobs) {
      if (epoch !== this.epoch || !this.networkEnabled || navigator.onLine === false) break;
      if (candidate.state === "failed" || (candidate.automatic && !this.automaticAllowed())) continue;
      if (Math.max(candidate.retryAt, candidate.leaseUntil) > Date.now()) {
        nextWake = Math.min(nextWake, Math.max(candidate.retryAt, candidate.leaseUntil)); continue;
      }
      const job = await downloadTransaction<DownloadJob | null>(["queue"], "readwrite", (tx, done) => {
        const store = tx.objectStore("queue"), request = store.get(candidate.key);
        done(null);
        request.onsuccess = () => {
          const current: DownloadJob | undefined = request.result;
          if (!current || current.state === "failed" || Math.max(current.retryAt, current.leaseUntil) > Date.now()) return;
          const claimed: DownloadJob = {
            ...current,
            state: "downloading",
            error: undefined,
            token: typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-")}`,
            leaseUntil: Date.now() + LEASE_MS,
          };
          store.put(claimed); done(claimed);
        };
      });
      if (!job) continue;
      const controller = new AbortController();
      this.controllers.set(job.key, controller);
      this.abortReasons.delete(job.key);
      this.activeTransfers.set(job.key, { lastProgressAt: Date.now(), stallTimer: null });
      await this.refresh(); this.channel?.postMessage({ owner });
      this.syncAndroidDownloadBridge({
        receivedBytes: job.received,
        totalBytes: job.total,
        currentTitle: job.track.title,
      }, true);
      try { await this.download(job, controller); }
      catch (error) {
        const abortReason = this.abortReasons.get(job.key);
        const cancelled = abortReason === "cancelled" || (controller.signal.aborted && epoch !== this.epoch);
        const resumeStall = abortReason === "resume-stall";
        const timeoutStall = abortReason === "timeout";
        const quotaError = error instanceof Error && ["QuotaExceededError", "NS_ERROR_DOM_QUOTA_REACHED"].includes(error.name);
        if (quotaError) { job.partial = undefined; job.received = 0; job.validator = undefined; }
        const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
        const transient = resumeStall || timeoutStall || isTransientNetworkError(error) ||
          (error instanceof Error && /Download interrupted before the complete audio file arrived/i.test(error.message));
        const preserveAttempt = cancelled || resumeStall || isOffline() ||
          (transient && (hidden || isInNetworkResumeGrace()));
        const attempts = quotaError ? 4 : job.attempts + (preserveAttempt ? 0 : 1);
        const failed = attempts >= 4;
        const retryDelay = resumeStall
          ? 250
          : transient && isInNetworkResumeGrace()
            ? 1_000
            : Math.min(60_000, 2000 * 2 ** attempts);
        const retryAt = failed ? 0 : Date.now() + retryDelay;
        await this.updateClaim(job, {
          ...job,
          attempts,
          retryAt,
          leaseUntil: 0,
          state: failed ? "failed" : "queued",
          error: failed ? messageOf(error) : undefined,
        });
        if (!failed) nextWake = Math.min(nextWake, retryAt);
      } finally {
        this.clearStallTimer(job.key);
        this.activeTransfers.delete(job.key);
        this.abortReasons.delete(job.key);
        this.controllers.delete(job.key);
        await this.changed(String(job.track.id));
      }
    }
    this.syncAndroidDownloadBridge(null, true);
    if (Number.isFinite(nextWake) && epoch === this.epoch) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(this.kick, Math.max(250, nextWake - Date.now()));
    }
  }
  private async loadJobChunks(jobKey: string): Promise<DownloadChunkRecord[]> {
    const rows = await downloadTransaction<DownloadChunkRecord[]>(["chunks"], "readonly", (tx, done) => {
      const req = tx.objectStore("chunks").index("jobKey").getAll(jobKey);
      req.onsuccess = () => done((req.result as DownloadChunkRecord[]) ?? []);
    });
    return rows.sort((a, b) => a.index - b.index);
  }
  private async clearJobChunks(jobKey: string): Promise<void> {
    await downloadTransaction<void>(["chunks"], "readwrite", (tx) => {
      deleteJobChunksInTx(tx, jobKey);
    });
  }
  private updateClaimWithChunk(
    job: DownloadJob,
    updated: DownloadJob,
    chunk?: DownloadChunkRecord,
  ): Promise<boolean> {
    const stores: ("queue" | "chunks")[] = chunk ? ["queue", "chunks"] : ["queue"];
    return downloadTransaction(stores, "readwrite", (tx, done) => {
      const store = tx.objectStore("queue"), request = store.get(job.key); done(false);
      request.onsuccess = () => {
        if (request.result?.token === job.token) {
          store.put(updated);
          if (chunk) tx.objectStore("chunks").put(chunk);
          done(true);
        }
      };
    });
  }
  private updateClaim(job: DownloadJob, updated: DownloadJob): Promise<boolean> {
    return this.updateClaimWithChunk(job, updated);
  }
  private async download(job: DownloadJob, controller: AbortController): Promise<void> {
    const signal = controller.signal;
    const maxBytes = maxTrackBytes();
    const assertActive = () => {
      if (signal.aborted || job.owner !== this.owner) {
        const reason = this.abortReasons.get(job.key);
        if (reason === "resume-stall") throw new Error("Connection resumed; reconnecting download.");
        if (reason === "timeout") throw new Error("Download timed out; reconnecting.");
        throw new DOMException("Download cancelled.", "AbortError");
      }
      if (job.automatic && !this.automaticAllowed()) throw new Error("Auto-download paused until an unmetered connection is available.");
    };
    assertActive();
    // Resume only with a strong validator. Unvalidated partial bytes are discarded.
    const assembledParts: Blob[] = [];
    let nextChunkIndex = 0;
    let committedBytes = 0;
    if (job.validator) {
      const savedChunks = await this.loadJobChunks(job.key);
      if (savedChunks.length > 0) {
        for (const row of savedChunks) {
          assembledParts.push(row.blob);
          committedBytes += row.blob.size;
          nextChunkIndex = Math.max(nextChunkIndex, row.index + 1);
        }
      } else if (job.partial && job.partial.size > 0) {
        assembledParts.push(job.partial);
        committedBytes = job.partial.size;
        nextChunkIndex = 1;
      }
    } else {
      await this.clearJobChunks(job.key).catch(() => undefined);
    }
    const headers: Record<string, string> = {};
    if (committedBytes > 0) { headers.Range = `bytes=${committedBytes}-`; headers["If-Range"] = job.validator!; }
    const resetTimeout = () => { clearTimeout(timeout); timeout = setTimeout(() => this.abortController(job.key, "timeout"), 45_000); };
    let timeout = setTimeout(() => this.abortController(job.key, "timeout"), 45_000);
    try {
      const url = getDeviceDownloadUrl(job.track.id, job.quality);
      if (!url) throw new Error("This track has no downloadable stream.");
      const response = await fetch(url, { headers, signal, credentials: "include", cache: "no-store" });
      assertActive();
      if (response.status !== 200 && response.status !== 206) {
        if ([401, 403, 404].includes(response.status)) job.attempts = 4;
        throw new Error([401, 403].includes(response.status) ? "Sign in again to download this track."
          : response.status === 404 ? "This track is no longer on the server." : `Download failed (HTTP ${response.status}).`);
      }
      const type = (response.headers.get("content-type") || "application/octet-stream").split(";")[0];
      if (!/^(audio\/|video\/(mp4|webm)|application\/(ogg|octet-stream|x-flac))/.test(type)) {
        job.attempts = 4; throw new Error("The server returned a non-audio file.");
      }
      let total: number | null = null;
      if (response.status === 206) {
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") || "");
        if (!range || Number(range[1]) !== committedBytes || Number(range[2]) < Number(range[1]) || Number(range[2]) >= Number(range[3]) ||
          (job.validator?.startsWith('"') && response.headers.get("etag") && response.headers.get("etag") !== job.validator)) {
          job.partial = undefined; job.validator = undefined; job.received = 0;
          await this.clearJobChunks(job.key).catch(() => undefined);
          throw new Error("The server returned an invalid resume range. Retrying from the beginning.");
        }
        total = Number(range[3]);
      } else {
        assembledParts.length = 0;
        committedBytes = 0;
        nextChunkIndex = 0;
        job.partial = undefined;
        await this.clearJobChunks(job.key).catch(() => undefined);
        const length = Number(response.headers.get("content-length"));
        if (!response.headers.get("content-encoding") && length > 0) total = length;
      }
      if (response.headers.get("content-encoding") && response.status === 206) throw new Error("Encoded byte ranges cannot be resumed safely.");
      if (total !== null && total > maxBytes) {
        job.attempts = 4;
        const limitMiB = Math.round(maxBytes / (1024 * 1024));
        throw new Error(`This track exceeds the download size limit of ${limitMiB} MiB.`);
      }
      const etag = response.headers.get("etag");
      job.validator = etag && !etag.startsWith("W/") ? etag : response.headers.get("last-modified") || undefined;
      job.contentType = type; job.total = total;
      let streamHasher: IncrementalSha256 | null = committedBytes === 0 ? new IncrementalSha256() : null;
      let pendingParts: BlobPart[] = [], buffered = 0, lastCheckpoint = Date.now();
      const persistPendingChunk = async (force: boolean) => {
        if (!force && buffered < CHECKPOINT_BYTES && Date.now() - lastCheckpoint < CHECKPOINT_INTERVAL_MS) return;
        let chunkRecord: DownloadChunkRecord | undefined;
        if (buffered > 0) {
          const chunkBlob = new Blob(pendingParts, { type });
          pendingParts = [];
          buffered = 0;
          assembledParts.push(chunkBlob);
          committedBytes += chunkBlob.size;
          if (job.validator) {
            const idx = nextChunkIndex++;
            chunkRecord = {
              key: chunkRecordKey(job.key, idx),
              owner: job.owner,
              jobKey: job.key,
              index: idx,
              blob: chunkBlob,
            };
          }
        }
        // Keep queue records lightweight: partial audio lives in append-only `chunks` records.
        Object.assign(job, { partial: undefined, received: committedBytes, leaseUntil: Date.now() + LEASE_MS });
        assertActive();
        if (!await this.updateClaimWithChunk(job, job, chunkRecord)) {
          throw new DOMException("Download cancelled in another tab.", "AbortError");
        }
        lastCheckpoint = Date.now(); await this.refresh(); this.channel?.postMessage({ owner: job.owner });
        this.syncAndroidDownloadBridge({
          receivedBytes: committedBytes,
          totalBytes: total,
          currentTitle: job.track.title,
        });
      };
      const reader = response.body?.getReader();
      try {
        if (reader) {
          for (;;) {
            assertActive(); resetTimeout();
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              const bytes = value as Uint8Array<ArrayBuffer>;
              streamHasher?.update(bytes);
              pendingParts.push(bytes);
              buffered += bytes.byteLength;
              const transfer = this.activeTransfers.get(job.key);
              if (transfer) {
                transfer.lastProgressAt = Date.now();
                this.clearStallTimer(job.key);
              }
              this.syncAndroidDownloadBridge({
                receivedBytes: committedBytes + buffered,
                totalBytes: total,
                currentTitle: job.track.title,
              });
            }
            if (committedBytes + buffered > maxBytes || (total !== null && committedBytes + buffered > total)) {
              job.attempts = 4; throw new Error("Audio size exceeded the declared or supported download size.");
            }
            await persistPendingChunk(false);
          }
        } else {
          streamHasher = null;
          const body = await response.blob();
          pendingParts.push(body);
          buffered += body.size;
        }
        await persistPendingChunk(true);
      } catch (streamError) {
        // Preserve already-received validated bytes in an append-only chunk so resume continues cleanly.
        if (buffered > 0 && job.validator && committedBytes + buffered <= maxBytes && (total === null || committedBytes + buffered <= total)) {
          const tailBlob = new Blob(pendingParts, { type });
          pendingParts = [];
          buffered = 0;
          committedBytes += tailBlob.size;
          const idx = nextChunkIndex++;
          const tailRecord: DownloadChunkRecord = {
            key: chunkRecordKey(job.key, idx),
            owner: job.owner,
            jobKey: job.key,
            index: idx,
            blob: tailBlob,
          };
          job.partial = undefined;
          job.received = committedBytes;
          await this.updateClaimWithChunk(job, job, tailRecord).catch(() => undefined);
        } else if (!job.validator) {
          job.partial = undefined;
          job.received = 0;
          await this.clearJobChunks(job.key).catch(() => undefined);
        }
        throw streamError;
      } finally { if (reader) { await reader.cancel().catch(() => undefined); reader.releaseLock(); } }
      const blob = new Blob(assembledParts, { type });
      if (!blob.size || blob.size > maxBytes || (total !== null && blob.size !== total)) throw new Error("Download interrupted before the complete audio file arrived.");
      clearTimeout(timeout);
      const checksum = streamHasher ? streamHasher.digestHex() : await checksumBlob(blob);
      assertActive();
      const manifest: OfflineManifest = { key: job.key, owner: job.owner, track_id: String(job.track.id), track: job.track,
        file_size: blob.size, ...deviceAudioFromHeaders(response.headers), quality: job.quality,
        downloaded_at: new Date().toISOString(), checksum, content_type: type, status: "verified" };
      await this.publishDownload(job, signal, manifest, blob);
    } finally { clearTimeout(timeout); }
  }

  private async publishDownload(job: DownloadJob, signal: AbortSignal, manifest: OfflineManifest, blob: Blob): Promise<void> {
    const artwork = isAndroidTauriRuntime()
      ? await downloadOfflineArtwork(job.owner, androidTrackArtworkUrls(job.track), signal)
      : undefined;
    const desktopFile = await writeDesktopOfflineFile(blob);
    const media: MediaRecord = { key: job.key, owner: job.owner, ...(desktopFile ? { desktopFile } : { blob }) };
    // Only publish the media and manifest once the native write and the queue claim have both succeeded.
    const publish = (record: MediaRecord) =>
      downloadTransaction<boolean>(["queue", "media", "manifest", "settings", "chunks"], "readwrite", (tx, done) => {
        const queue = tx.objectStore("queue"), claimed = queue.get(job.key), files = tx.objectStore("media");
        done(false);
        claimed.onsuccess = () => {
          if (claimed.result?.token !== job.token || signal.aborted) {
            queueDesktopRemoval(tx, media);
            deleteJobChunksInTx(tx, job.key);
            done(Boolean(desktopFile));
            return;
          }
          const previous = files.get(job.key);
          previous.onsuccess = () => {
            if (signal.aborted) {
              queueDesktopRemoval(tx, media);
              deleteJobChunksInTx(tx, job.key);
              done(Boolean(desktopFile));
              return;
            }
            queueDesktopRemoval(tx, previous.result);
            done(Boolean(previous.result?.desktopFile));
            files.put(record);
            tx.objectStore("manifest").put(manifest);
            queue.delete(job.key);
            deleteJobChunksInTx(tx, job.key);
          };
        };
      });
    let cleanupNeeded: boolean;
    try {
      cleanupNeeded = await publish(artwork ? { ...media, artwork } : media).catch(error => {
        if (artwork && error instanceof DOMException && error.name === "QuotaExceededError") return publish(media);
        throw error;
      });
    } catch (error) {
      if (desktopFile) await removeDesktopOfflineFile(desktopFile).catch(() => undefined);
      throw error;
    }
    if (cleanupNeeded) await finishDesktopRemovals(job.owner).catch(() => undefined);
  }
}
export const offlineDownloadEngine = new OfflineDownloadEngine();
