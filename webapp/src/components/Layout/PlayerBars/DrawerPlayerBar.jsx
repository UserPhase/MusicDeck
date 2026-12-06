import Player from "../../Player";

/**
 * The YouTube Music player opens the shared Now Playing view.
 */
function DrawerPlayerBar({ expanded, queueOpen, onToggleQueue, queueButtonRef, onToggleExpand, expandButtonRef, expandDisabled }) {
  return (
    <Player
      variant="drawer"
      isQueueSidebarOpen={queueOpen}
      onToggleQueueSidebar={onToggleQueue}
      queueToggleRef={queueButtonRef}
      actions={(
        <button
          type="button"
          ref={expandButtonRef}
          className={`player-expand-button${expanded ? " active" : ""}`}
          onClick={onToggleExpand}
          disabled={expandDisabled}
          aria-label={expanded ? "Collapse player" : "Expand player"}
          aria-expanded={expanded}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="m6 15 6-6 6 6" />
          </svg>
        </button>
      )}
    />
  );
}

export default DrawerPlayerBar;
