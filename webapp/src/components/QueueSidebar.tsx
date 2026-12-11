import {
  useEffect,
  useRef,
  useState,
} from "react";
import type { HTMLAttributes, KeyboardEvent, MouseEvent, Ref } from "react";
import type { Song } from "../context/PlayerContext";
import QueueManager from "./queues/QueueManager";
import { TrackOfflineBadge } from "./OfflineAvailabilityBadge";
import { useIsOfflineMode } from "./OfflineStatusBanner";
import { notifyTrackAction } from "./TrackActionFeedback";
import { useTrackOfflineStatus } from "../hooks/useOfflineDownloadStatus";
import { useVirtualWindow } from "../hooks/useVirtualWindow";
import { Link } from "react-router-dom";

import {
  usePlayer,
} from "../context/PlayerContext";

import {
  formatDuration,
} from "../utils/formatDuration";
import {
  getCoverUrl,
} from "../api/musicdeck";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useQueueReorder } from "../hooks/useQueueReorder";
import { QUEUE_PREVIEW_SIZE } from "../hooks/useQueueStore";

// Display caps only: playback still runs through the whole queue.
export const QUEUE_DISPLAY_LIMIT = QUEUE_PREVIEW_SIZE;
export const HISTORY_DISPLAY_LIMIT = 10;


function CompactTrackRow({
  song,
  index,
  variant = "queue",
  reorder,
  showHandle,
  onPlay,
  onRemove,
}: {
  song: Song;
  index: number;
  variant?: string;
  reorder?: { rowProps: HTMLAttributes<HTMLDivElement> } | null;
  showHandle?: boolean;
  onPlay?: () => void;
  onRemove?: () => void;
}) {
  const duration = song.duration ?? song.metadata?.durationSeconds;
  const coverUrl = song.coverUrl || getCoverUrl(song.coverArt, 64);
  const offlineMode = useIsOfflineMode();
  const offlineStatus = useTrackOfflineStatus(song.id, song);
  const offlineUnavailable = offlineMode && offlineStatus !== "downloaded" && !song.offlineOnly;
  const hasActions = Boolean(onRemove || (reorder && showHandle));
  const rowTitle = song.title || "Unknown title";

  function activate() {
    if (!onPlay) return;
    if (offlineUnavailable) {
      notifyTrackAction("This track isn't downloaded for offline playback.");
      return;
    }
    onPlay();
  }

  function handleClick(event: MouseEvent<HTMLDivElement>) {
    reorder?.rowProps?.onClick?.(event);
    if (event.defaultPrevented) return;
    if (event.target instanceof Element && event.target.closest("button, a, input")) return;
    activate();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    reorder?.rowProps?.onKeyDown?.(event);
    if (event.defaultPrevented || event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      activate();
    }
  }

  return (
    <div
      {...reorder?.rowProps}
      className={`queue-sidebar-track queue-sidebar-track-${variant}${reorder ? " queue-sidebar-track-sortable" : ""}${onPlay ? " queue-sidebar-track-playable" : ""}${hasActions ? " queue-sidebar-track-has-actions" : ""}${offlineUnavailable ? " queue-sidebar-track-offline-unavailable" : ""}`}
      role="listitem"
      tabIndex={reorder || onPlay ? 0 : undefined}
      data-offline-unavailable={offlineUnavailable ? "true" : undefined}
      title={offlineUnavailable ? "Not downloaded for offline playback" : undefined}
      aria-label={reorder ? `${rowTitle}, upcoming position ${index + 1}` : undefined}
      aria-describedby={reorder ? "queue-sidebar-reorder-instructions" : undefined}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
    >
      <span className="queue-sidebar-track-index">{index + 1}</span>
      <span className="queue-sidebar-track-cover" aria-hidden="true">
        {coverUrl ? <img src={coverUrl} alt="" width="32" height="32" loading="lazy" draggable={false} /> : <span>♫</span>}
      </span>
      <span className="queue-sidebar-track-info">
        <span className="queue-sidebar-track-title">{rowTitle}</span>
        <span className="queue-sidebar-track-artist offline-metadata">
          <TrackOfflineBadge trackId={song.id} />
          <span className="offline-metadata-text">{song.artist || "Unknown artist"}</span>
        </span>
        {variant === "queue" && song.recommendationGenerated && song.metadata?.recommendationReason && (
          <small className="queue-sidebar-track-reason">
            {song.autoplayGenerated ? "Autoplay: " : ""}{song.metadata.recommendationReason}
          </small>
        )}
      </span>
      <span className="queue-sidebar-track-duration">{formatDuration(duration)}</span>
      {hasActions && (
        <span className="queue-sidebar-track-actions">
          {onRemove && (
            <button
              type="button"
              className="queue-sidebar-remove"
              aria-label={`Remove ${rowTitle} from queue`}
              title="Remove from queue"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onRemove();
              }}
            >
              ×
            </button>
          )}
          {reorder && showHandle && (
            <button
              type="button"
              className="queue-sidebar-drag-handle"
              aria-label={`Reorder ${rowTitle}, position ${index + 1}`}
              aria-describedby="queue-sidebar-reorder-instructions"
              title="Drag to reorder, or use Arrow Up and Arrow Down"
            >
              <svg width="14" height="18" viewBox="0 0 14 18" fill="currentColor" aria-hidden="true">
                <circle cx="4" cy="4" r="1.5" /><circle cx="10" cy="4" r="1.5" />
                <circle cx="4" cy="9" r="1.5" /><circle cx="10" cy="9" r="1.5" />
                <circle cx="4" cy="14" r="1.5" /><circle cx="10" cy="14" r="1.5" />
              </svg>
            </button>
          )}
        </span>
      )}
    </div>
  );
}


function QueueSidebar({ id, isOpen, onClose, closeButtonRef }: {
  id?: string; isOpen: boolean; onClose(): void; closeButtonRef?: Ref<HTMLButtonElement>;
}) {
  const [activeTab, setActiveTab] = useState("queue");
  const [showFullQueue, setShowFullQueue] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const itemsRef = useRef<HTMLDivElement | null>(null);
  const touchCapable = useMediaQuery("(any-pointer: coarse)");
  const primaryTouch = useMediaQuery("(pointer: coarse)");
  const [lastPointerType, setLastPointerType] = useState<string | null>(null);
  const showTouchHandle = touchCapable && (lastPointerType ? lastPointerType !== "mouse" : primaryTouch);
  useEffect(() => {
    const update = (event: PointerEvent) => setLastPointerType(event.pointerType);
    window.addEventListener("pointerdown", update, true);
    return () => window.removeEventListener("pointerdown", update, true);
  }, []);
  const {
    queue = [],
    queueIndex = -1,
    playHistory = [],
    layoutDensity = "comfortable",
    playSong,
    playQueueSong,
    moveQueueItem,
    removeFromQueue,
    clearQueue,
    isRemotePlayback,
  } = usePlayer()!;

  const isQueueTab = activeTab === "queue";
  const reorderEnabled = typeof moveQueueItem === "function";
  const canRemove = isQueueTab && !isRemotePlayback && typeof removeFromQueue === "function";
  const canClear = isQueueTab && !isRemotePlayback && typeof clearQueue === "function";
  const { entries, drag, announcement, rowProps } = useQueueReorder({
    queue, queueIndex, moveQueueItem,
    enabled: Boolean(isOpen && isQueueTab && reorderEnabled), listRef,
    onMove: (to: number) => {
      if (to - queueIndex > QUEUE_DISPLAY_LIMIT) setShowFullQueue(true);
    },
  });

  const queueStart = Math.max(0, queueIndex + 1);
  const upcomingCount = Math.max(0, entries.length - queueStart);
  const trackCount = isQueueTab ? (showFullQueue ? upcomingCount : Math.min(upcomingCount, QUEUE_DISPLAY_LIMIT))
    : Math.min(playHistory.length, HISTORY_DISPLAY_LIMIT);
  const virtual = isQueueTab && trackCount > 100;
  const windowed = useVirtualWindow(itemsRef, isOpen && virtual ? trackCount : 0, 48, false, `${activeTab}:${isOpen}`);
  const first = virtual ? windowed.start : 0, end = virtual ? windowed.end : trackCount;
  if (!isOpen) return null;
  const visibleTracks = isQueueTab ? entries.slice(queueStart + first, queueStart + end)
    : playHistory.slice(first, end).map((song, index) => ({ song, key: `history-${first + index}` }));
  const emptyMessage = isQueueTab ? isRemotePlayback && !queue.length ? "Waiting for the active device’s queue." : "No tracks up next." : "Nothing played yet.";
  const sectionTitle = isQueueTab ? "Up next" : "Recently played";

  return (
    <aside id={id}
      className={`queue-sidebar sidebar-panel queue-sidebar-density-${layoutDensity}${showTouchHandle ? " queue-sidebar-touch-capable" : ""}${drag ? " queue-sidebar-is-dragging" : ""}`}
      aria-label="Playback queue"
    >
      <header className="sidebar-panel-header">
        <h2>Queue</h2>
        <button
          className="queue-sidebar-close"
          type="button"
          ref={closeButtonRef}
          onClick={onClose}
          aria-label="Close queue sidebar"
        >
          ×
        </button>
      </header>

      <div className="queue-sidebar-segmented" role="tablist" aria-label="Queue view">
        <button
          id="queue-sidebar-queue-tab"
          type="button"
          role="tab"
          aria-selected={isQueueTab}
          aria-controls="queue-sidebar-tabpanel"
          className={isQueueTab ? "active" : ""}
          onClick={() => setActiveTab("queue")}
        >
          Queue
        </button>
        <button
          id="queue-sidebar-history-tab"
          type="button"
          role="tab"
          aria-selected={!isQueueTab}
          aria-controls="queue-sidebar-tabpanel"
          className={!isQueueTab ? "active" : ""}
          onClick={() => setActiveTab("recent")}
        >
          Recently Played
        </button>
      </div>
      {isQueueTab && !isRemotePlayback && <QueueManager />}
      {isQueueTab && upcomingCount > QUEUE_DISPLAY_LIMIT && (
        <button
          type="button"
          className="queue-sidebar-expand"
          onClick={() => setShowFullQueue((value) => !value)}
        >
          {showFullQueue ? "Show fewer tracks" : "Show full queue"}
        </button>
      )}

      <section className="queue-sidebar-section queue-sidebar-up-next" aria-labelledby="queue-sidebar-list-title">
        <div className="queue-sidebar-section-header">
          <h3 id="queue-sidebar-list-title">{sectionTitle}</h3>
          {canClear && upcomingCount > 0 && (
            <button
              type="button"
              className="queue-sidebar-clear"
              aria-label="Clear queue"
              onClick={() => clearQueue()}
            >
              Clear
            </button>
          )}
        </div>
        <span className="queue-sidebar-announcement" role="status">{announcement}</span>
        <span id="queue-sidebar-reorder-instructions" className="queue-sidebar-announcement">
          Use Arrow Up or Arrow Down to move this upcoming song. Drag with a mouse,
          or use the handle on a touchscreen. Press Escape to cancel a drag.
        </span>
        <div
          id="queue-sidebar-tabpanel"
          className="queue-sidebar-list"
          role="tabpanel"
          aria-labelledby={isQueueTab ? "queue-sidebar-queue-tab" : "queue-sidebar-history-tab"}
          tabIndex={0}
          ref={listRef}
        >
          {trackCount === 0 ? (
            <p className="queue-sidebar-empty">{emptyMessage}</p>
          ) : (
            <div ref={itemsRef} style={virtual ? { paddingTop: windowed.offsets[first], paddingBottom: windowed.totalSize - windowed.offsets[end] } : undefined}>
            {visibleTracks.map((entry, offset) => {
              const absoluteIndex = queueStart + first + offset;
              const reorderRowProps = isQueueTab && reorderEnabled ? rowProps(entry, absoluteIndex) : null;
              const mergedReorder = reorderRowProps ? {
                rowProps: {
                  ...reorderRowProps,
                  ...(virtual ? { style: { ...reorderRowProps.style, height: 48, boxSizing: "border-box" as const } } : {}),
                },
              } : null;
              return (
                <CompactTrackRow
                  key={entry.key}
                  song={entry.song}
                  index={first + offset}
                  variant={isQueueTab ? "queue" : "history"}
                  showHandle={showTouchHandle}
                  onPlay={isQueueTab
                    ? (typeof playQueueSong === "function" ? () => { void playQueueSong(absoluteIndex); } : undefined)
                    : (typeof playSong === "function" ? () => { void playSong(entry.song); } : undefined)}
                  onRemove={canRemove ? () => removeFromQueue(absoluteIndex) : undefined}
                  reorder={mergedReorder}
                />
              );
            })}</div>
          )}
        </div>
        {!isQueueTab && (
          <Link className="queue-sidebar-history-link" to="/listening-activity?tab=history">
            View full history <span aria-hidden="true">&rarr;</span>
          </Link>
        )}
      </section>
    </aside>
  );
}


export default QueueSidebar;
