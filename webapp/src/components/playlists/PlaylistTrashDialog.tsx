import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { useBackOverlay } from "../../services/backOverlayStack";

export interface TrashPlaylistItem {
  id: string;
  name: string;
  deletedAt: string;
  revision?: number;
  trackCount: number;
}

export default function PlaylistTrashDialog({
  open,
  items,
  loading,
  busy,
  error,
  onClose,
  onRefresh,
  onRestore,
}: {
  open: boolean;
  items: readonly TrashPlaylistItem[];
  loading: boolean;
  busy: boolean;
  error?: string;
  onClose(): void;
  onRefresh(): void;
  onRestore(id: string): void;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);

  useBackOverlay(open, () => {
    if (busy) return false;
    onClose();
    return true;
  });

  useEffect(() => {
    if (open) dialogRef.current?.focus();
  }, [open]);

  if (!open) return null;

  return createPortal(
    <div
      className="playlist-trash-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        tabIndex={-1}
        className="playlist-trash-dialog"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            if (!busy) onClose();
            return;
          }
          if (event.key === "Tab") {
            const focusable = [
              ...(dialogRef.current?.querySelectorAll<HTMLElement>(
                'button:not(:disabled),a[href],[tabindex="0"]',
              ) || []),
            ];
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
              event.preventDefault();
              last?.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
              event.preventDefault();
              first?.focus();
            }
          }
        }}
      >
        <header>
          <div>
            <span className="playlist-undo-caption">YOUR COLLECTION / RECOVERY</span>
            <h2 id={titleId}>Playlist Trash</h2>
          </div>
          <button type="button" disabled={busy} aria-label="Close Trash" onClick={onClose}>×</button>
        </header>
        <p>Deleted playlists keep their tracks and artwork for 30 days. Restoring brings them back to their folders.</p>
        {error && <p role="alert" className="folder-tree-error">{error}</p>}
        {loading ? (
          <p role="status">Loading Trash…</p>
        ) : !items.length ? (
          <p className="folder-tree-empty">Trash is empty.</p>
        ) : (
          <ul>
            {items.map((item) => (
              <li key={item.id}>
                <div>
                  <strong>{item.name}</strong>
                  <span>
                    {item.trackCount} {item.trackCount === 1 ? "track" : "tracks"} ·{" "}
                    {Math.max(0, Math.ceil((Date.parse(item.deletedAt) + 30 * 86400000 - Date.now()) / 86400000))} days left
                  </span>
                </div>
                <button type="button" disabled={busy} onClick={() => onRestore(item.id)}>
                  Restore {item.name}
                </button>
              </li>
            ))}
          </ul>
        )}
        <footer>
          <button type="button" disabled={loading || busy} onClick={onRefresh}>
            Refresh Trash
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
