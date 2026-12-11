import { useCollectionDownloadStatus, useTrackOfflineStatus, type DownloadBadgeStatus } from "../hooks/useOfflineDownloadStatus";
import type { OfflineCollection } from "../services/storage/OfflineDownloadEngine";
import type { TrackLike } from "../utils/trackIdentity";
import "../styles/offline-download-status.css";

export const DOWNLOAD_BADGE_LABELS = {
  queued: "Queued for download",
  downloading: "Downloading...",
  partial: "Partially downloaded",
  downloaded: "Downloaded",
};

type Props = {
  status?: DownloadBadgeStatus | "needs-redownload" | "not-downloaded" | null;
  button?: boolean;
  progress?: number;
};

export function OfflineDownloadGlyph({ status, button = false, progress }: Props) {
  const state = status && status in DOWNLOAD_BADGE_LABELS ? status as DownloadBadgeStatus : null;
  if (!state && !button) return null;
  const label = state ? DOWNLOAD_BADGE_LABELS[state] : undefined;
  const busy = state === "downloading" || state === "queued";

  return <svg viewBox="0 0 24 24"
    className={`offline-download-glyph${button ? " offline-download-glyph--button" : ""}`}
    data-status={state ?? "idle"} aria-hidden={button || undefined} role={button ? undefined : "img"}
    aria-label={button ? undefined : label}>
    {!button && <title>{label}</title>}
    {state && <circle className="offline-glyph-disc" cx="12" cy="12" r="10.25" />}
    {busy && state === "downloading" && <circle className="offline-glyph-spinner" cx="12" cy="12" r="10.25" />}
    {button && busy && !!progress && <circle className="offline-glyph-progress" cx="12" cy="12" r="10.25"
      pathLength="100" strokeDasharray={`${progress} 100`} />}
    {state === "queued" && !button
      ? <path className="offline-glyph-mark" d="M12 7.5v4.75l3 2" />
      : (!busy || button) && <path className="offline-glyph-mark" d="M12 6.5v10m-4-4 4 4 4-4" />}
  </svg>;
}

export function TrackOfflineBadge({ trackId, track }: { trackId: string | number; track?: TrackLike | null }) {
  return <OfflineDownloadGlyph status={useTrackOfflineStatus(trackId, track)} />;
}

export function CollectionOfflineBadge({ kind, id, trackCount }: {
  kind: OfflineCollection["kind"];
  id: string | number;
  trackCount?: number;
}) {
  const { status } = useCollectionDownloadStatus(kind, id, trackCount);
  return <OfflineDownloadGlyph status={status} />;
}

export function AlbumOfflineBadge({ albumId, trackCount }: { albumId: string | number; trackCount?: number }) {
  return <CollectionOfflineBadge kind="album" id={albumId} trackCount={trackCount} />;
}
