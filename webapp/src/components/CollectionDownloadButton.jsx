import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import { deleteOfflineTrack, downloadToDevice } from "../utils/downloadManager";
import { offlineDownloadEngine, messageOf } from "../services/storage/OfflineDownloadEngine";
import { offlineAuditor } from "../services/storage/OfflineAuditor";
import { useCollectionDownloadStatus } from "../hooks/useOfflineDownloadStatus";
import { DOWNLOAD_BADGE_LABELS, OfflineDownloadGlyph } from "./OfflineAvailabilityBadge";
import SettingsConfirmation from "./settings/SettingsConfirmation";

const EMPTY_TRACKS = [];
const isAvailableOnServer = (track) => track.isDownloaded || track.availability?.libraryAvailable || track.source?.kind === "library";

function CollectionDownloadButton({
  tracks = EMPTY_TRACKS, quality = "320kbps", label = "collection", collectionId, collectionName, trackCount,
}) {
  const kind = label === "album" ? "album" : label === "liked songs" ? "favorites" : "playlist";
  const membership = useMemo(() => tracks.filter((track) => track?.id != null && String(track.id)), [tracks]);
  const trackIds = useMemo(() => membership.map((track) => String(track.id)), [membership]);
  const eligible = useMemo(() => [...new Map(membership.filter(isAvailableOnServer)
    .map((track) => [String(track.id), track])).values()], [membership]);
  const summary = useCollectionDownloadStatus(kind, collectionId, trackCount, trackIds, membership);
  const [legacyCopies, setLegacyCopies] = useState([]);
  const [working, setWorking] = useState(false);
  const [confirmation, setConfirmation] = useState(null);
  const [error, setError] = useState("");
  const titleId = useId();
  const owner = useSyncExternalStore(offlineDownloadEngine.subscribe, offlineDownloadEngine.getOwner, () => null);
  const downloaded = owner ? summary.downloaded : legacyCopies.filter((id) => trackIds.includes(id)).length;
  const status = owner ? summary.status : !downloaded ? null : downloaded === summary.total ? "downloaded" : "partial";
  const busy = working || status === "queued" || status === "downloading";
  const shownStatus = working && !confirmation && !status ? "downloading" : status;
  const title = shownStatus === "partial" ? "Partially downloaded — download remaining"
    : shownStatus ? DOWNLOAD_BADGE_LABELS[shownStatus] : "Download";
  const accessibleLabel = status === "downloaded" ? `${label} downloaded to this device`
    : status === "queued" ? `Queued for download: ${label}, ${downloaded} of ${summary.total} downloaded`
    : busy ? `Downloading ${label}: ${downloaded} of ${summary.total}`
    : status === "partial" ? `Download remaining tracks in ${label}` : `Download ${label} to this device`;

  useEffect(() => {
    if (owner) return undefined;
    const clearLegacyCopies = () => setLegacyCopies([]);
    window.addEventListener("musicdeck:offline-purged", clearLegacyCopies);
    return () => window.removeEventListener("musicdeck:offline-purged", clearLegacyCopies);
  }, [owner]);

  async function handleClick() {
    if (busy) return;
    setError("");
    if (status === "downloaded") {
      setConfirmation({ owner, trackIds });
      return;
    }
    setWorking(true);
    try {
      if (owner && collectionId != null) {
        const savedIds = new Set(offlineDownloadEngine.getSnapshot().tracks
          .filter((track) => track.status === "verified").map((track) => track.track_id));
        const hasVerifiedCopy = (track) => savedIds.has(String(track.id))
          || Boolean(typeof offlineDownloadEngine.resolveVerifiedManifest === "function" && offlineDownloadEngine.resolveVerifiedManifest(track));
        await offlineDownloadEngine.enqueueCollection({
          kind, id: String(collectionId), name: collectionName || label, trackIds, trackCount,
        }, eligible.filter((track) => !hasVerifiedCopy(track)), quality);
      } else {
        for (const track of eligible) {
          if (offlineDownloadEngine.getOwner() !== owner) return;
          await downloadToDevice(track.id, quality, track);
          if (!owner) setLegacyCopies((ids) => [...new Set([...ids, String(track.id)])]);
        }
      }
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setWorking(false);
    }
  }

  async function removeCopies() {
    if (working || !confirmation || confirmation.owner !== offlineDownloadEngine.getOwner()) return;
    setWorking(true);
    setError("");
    try {
      if (confirmation.owner) {
        await offlineDownloadEngine.purgeDownloadedTracks(confirmation.trackIds);
      } else {
        for (const id of new Set(confirmation.trackIds)) {
          await deleteOfflineTrack(id);
          offlineAuditor.forget(id);
          setLegacyCopies((ids) => ids.filter((saved) => saved !== id));
        }
      }
      setConfirmation(null);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setWorking(false);
    }
  }

  return <>
    <button type="button" className="detail-secondary-action collection-download-action"
      aria-label={accessibleLabel} title={title} aria-haspopup={status === "downloaded" ? "dialog" : undefined}
      data-download-busy={busy || undefined} disabled={busy || (!eligible.length && status !== "downloaded")}
      onClick={handleClick}>
      <OfflineDownloadGlyph button status={shownStatus} progress={summary.progress} />
    </button>
    {!confirmation && error && <span className="collection-download-error" role="alert">{error}</span>}
    {confirmation && <SettingsConfirmation titleId={titleId} busy={working} onCancel={() => setConfirmation(null)}>
      <h3 id={titleId}>Remove offline copies?</h3>
      <p>This removes the downloaded tracks in {collectionName || `this ${label}`} from this device, including copies shared with other playlists.</p>
      {error && <p role="alert">{error}</p>}
      <div className="settings-confirmation-actions">
        <button type="button" className="secondary-button" disabled={working} onClick={() => setConfirmation(null)}>Cancel</button>
        <button type="button" className="danger-btn" disabled={working} onClick={removeCopies}>
          {working ? "Removing…" : "Remove offline copies"}
        </button>
      </div>
    </SettingsConfirmation>}
  </>;
}

export default CollectionDownloadButton;
