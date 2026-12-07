import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import {
  offlineDownloadEngine, type DownloadSnapshot, type DownloadTrack, type OfflineCollection,
} from "../services/storage/OfflineDownloadEngine";
import { offlineDisplayStatus, useOfflineAudit } from "../services/storage/OfflineAuditor";
import { isDeviceDownloadPending, subscribeDeviceDownload } from "../utils/downloadManager";
import { toAlbumRouteIdFromApiId, toTrackAlbumRouteId } from "../utils/idResolver";

type CollectionKind = OfflineCollection["kind"];
export type DownloadBadgeStatus = "queued" | "downloading" | "partial" | "downloaded";

type TrackDownload = { status: Exclude<DownloadBadgeStatus, "partial"> | "needs-redownload"; progress: number; savedAt?: number };
type CollectionDownload = { status: DownloadBadgeStatus | null; downloaded: number; total: number; progress: number };
const EMPTY: CollectionDownload = { status: null, downloaded: 0, total: 0, progress: 0 };

function collectionKey(kind: CollectionKind, id: string | number) {
  return `${kind}:${kind === "album" ? toAlbumRouteIdFromApiId(id) : id}`;
}

function indexSnapshot(snapshot: DownloadSnapshot) {
  const tracks = new Map<string, TrackDownload>();
  const albums = new Map<string, Set<string>>();
  function rememberAlbum(track: DownloadTrack) {
    const albumId = toTrackAlbumRouteId(track);
    if (!albumId) return;
    const ids = albums.get(albumId) ?? new Set<string>();
    ids.add(String(track.id));
    albums.set(albumId, ids);
  }
  for (const track of snapshot.tracks) {
    const verified = track.status === "verified";
    tracks.set(track.track_id, verified
      ? { status: "downloaded", progress: 1, savedAt: Date.parse(track.downloaded_at) }
      : { status: "needs-redownload", progress: 0 });
    if (verified) rememberAlbum(track.track);
  }
  for (const job of snapshot.jobs) {
    if (job.state === "failed") continue;
    tracks.set(String(job.track.id), {
      status: job.state,
      progress: job.total ? Math.min(1, job.received / job.total) : 0,
    });
    rememberAlbum(job.track);
  }
  const collections = new Map(snapshot.collections.map((item) => [collectionKey(item.kind, item.id), item]));
  return { tracks, albums, collections };
}

let indexedSnapshot: DownloadSnapshot | undefined;
let index: ReturnType<typeof indexSnapshot>;
function getIndex() {
  const snapshot = offlineDownloadEngine.getSnapshot();
  if (indexedSnapshot !== snapshot) {
    index = indexSnapshot(snapshot);
    indexedSnapshot = snapshot;
  }
  return index;
}

const noSubscription = () => () => undefined;
const notPending = () => false;

export function useTrackOfflineStatus(trackId: string | number) {
  const id = String(trackId);
  const getStatus = useCallback(() => getIndex().tracks.get(id)?.status, [id]);
  const status = useSyncExternalStore(offlineDownloadEngine.subscribe, getStatus, () => undefined);
  const owned = useSyncExternalStore(offlineDownloadEngine.subscribe, offlineDownloadEngine.getOwner, () => null);
  const legacySubscribe = useCallback((listener: () => void) => subscribeDeviceDownload(id, listener), [id]);
  const legacyPending = useCallback(() => isDeviceDownloadPending(id), [id]);
  const pending = useSyncExternalStore(owned ? noSubscription : legacySubscribe, owned ? notPending : legacyPending, notPending);
  const hasVerifiedManifest = Boolean(owned && status === "downloaded");
  const audit = useOfflineAudit(!owned || hasVerifiedManifest ? id : null, undefined, hasVerifiedManifest);
  if (!owned) return offlineDisplayStatus(audit, pending);
  const savedAt = getIndex().tracks.get(id)?.savedAt;
  if (status === "downloaded" && audit.checkedAt >= (savedAt ?? 0)) {
    if (audit.status === "corrupt" || audit.status === "missing" || audit.status === "absent") return "needs-redownload";
    if (audit.status === "unknown") return "not-downloaded";
  }
  return status ?? "not-downloaded";
}

function summarize(tracks: Map<string, TrackDownload>, ids: Set<string>, total: number): CollectionDownload {
  let downloaded = 0;
  let progress = 0;
  let queued = false;
  let downloading = false;
  for (const id of ids) {
    const track = tracks.get(id);
    if (!track) continue;
    if (track.status === "downloaded") downloaded++;
    if (track.status === "queued") queued = true;
    if (track.status === "downloading") downloading = true;
    progress += track.progress;
  }
  const status = downloading ? "downloading" : queued ? "queued"
    : downloaded === 0 ? null : downloaded === total ? "downloaded" : "partial";
  return { status, downloaded, total, progress: total ? Math.round((progress / total) * 100) : 0 };
}

export function useCollectionDownloadStatus(
  kind: CollectionKind, id?: string | number, trackCount?: number, trackIds?: readonly string[],
) {
  const explicitIds = useMemo(() => trackIds && new Set(trackIds), [trackIds]);
  const key = id == null ? null : collectionKey(kind, id);
  const albumId = kind === "album" && id != null ? toAlbumRouteIdFromApiId(id) : null;
  const last = useRef(EMPTY);
  const getStatus = useCallback(() => {
    const { collections, albums, tracks } = getIndex();
    const saved = key ? collections.get(key) : undefined;
    const observed = albumId ? albums.get(albumId) : undefined;
    const membership = trackIds ?? saved?.trackIds;
    const ids = explicitIds ?? (membership ? new Set(membership) : observed);
    if (!ids?.size) return EMPTY;
    const count = trackCount ?? (trackIds ? undefined : saved?.trackCount);
    // Unknown album size is sufficient for partial status, never for a completed badge.
    const total = ids.size + (membership
      ? Math.max(0, (count ?? 0) - membership.length)
      : Math.max(0, (count || ids.size + 1) - ids.size));
    const next = summarize(tracks, ids, total);
    const previous = last.current;
    if (next.status === previous.status && next.downloaded === previous.downloaded
      && next.total === previous.total && next.progress === previous.progress) return previous;
    last.current = next;
    return next;
  }, [albumId, explicitIds, key, trackCount, trackIds]);
  return useSyncExternalStore(offlineDownloadEngine.subscribe, getStatus, () => EMPTY);
}
