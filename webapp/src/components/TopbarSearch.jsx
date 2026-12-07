import { useEffect, useId, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { getCoverUrl, searchNavidrome } from "../api/musicdeck";
import { usePlayer } from "../context/PlayerContext";
import { useViewStateValue } from "../hooks/useViewStateStore";
import TrackArtistLinks from "./TrackArtistLinks";
import { TrackOfflineBadge } from "./OfflineAvailabilityBadge";
import FloatingPanel from "./ui/FloatingPanel";

function SearchSuggestions({ query, songs, searching, onPlay, onClose, onSubmit }) {
  if (!query) return null;
  if (searching || !songs.length) {
    return <div className="search-dropdown-status" role="status">{searching ? "Searching..." : "No songs found"}</div>;
  }

  return (
    <>
      <div className="search-dropdown-label">Songs</div>
      {songs.map((song) => (
        <div key={song.id} className="search-dropdown-song">
          <div className="search-dropdown-cover">
            {song.coverArt
              ? <img src={getCoverUrl(song.coverArt)} alt="" />
              : <div className="search-dropdown-cover-empty" aria-hidden="true">♪</div>}
          </div>
          <div className="search-dropdown-info">
            <button type="button" className="search-dropdown-title search-dropdown-play-action" onClick={() => onPlay(song)}>
              {song.title}
            </button>
            <div className="offline-metadata">
              <TrackOfflineBadge trackId={song.id} />
              <TrackArtistLinks song={song} className="search-dropdown-artist offline-metadata-text" onNavigate={onClose} />
            </div>
          </div>
          <button type="button" className="search-dropdown-play" aria-label={`Play ${song.title}`} onClick={() => onPlay(song)}>
            <span aria-hidden="true">▶</span>
          </button>
        </div>
      ))}
      <button type="button" className="search-dropdown-more" onClick={onSubmit}>
        See all results for “{query}”
      </button>
    </>
  );
}

export default function TopbarSearch({ compact }) {
  const navigate = useNavigate();
  const { playSong } = usePlayer();
  const [query, setQuery] = useViewStateValue("/search", "query", "");
  const [openMode, setOpenMode] = useState(null);
  const [response, setResponse] = useState(null);
  const toggleRef = useRef(null);
  const fieldRef = useRef(null);
  const wideRef = useRef(null);
  const panelId = useId();
  const mode = compact ? "compact" : "wide";
  const open = openMode === mode;
  const searchTerm = query.trim();

  useEffect(() => {
    setOpenMode(null);
  }, [mode]);

  useEffect(() => {
    if (!compact || !open) return;
    // FloatingPanel positions its portal before the input can receive focus.
    const frame = requestAnimationFrame(() => fieldRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [compact, open]);

  useEffect(() => {
    if (!open || !searchTerm) return;
    const controller = new AbortController();
    const { signal } = controller;
    setResponse(null);
    const timer = setTimeout(async () => {
      try {
        const results = await searchNavidrome(searchTerm, { mode: "library", phase: "local", signal });
        if (!signal.aborted) setResponse({ term: searchTerm, songs: results.songs?.slice(0, 7) || [] });
      } catch {
        if (!signal.aborted) setResponse({ term: searchTerm, songs: [] });
      }
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, searchTerm]);

  function close() {
    setOpenMode(null);
  }

  function submit(event) {
    event.preventDefault();
    if (!searchTerm) return;
    close();
    navigate(`/search?q=${encodeURIComponent(searchTerm)}`);
  }

  function play(song) {
    close();
    playSong(song);
  }

  const form = (
    <form className="search" onSubmit={submit}>
      <input ref={fieldRef} type="text" enterKeyHint="search" value={query} autoComplete="off"
        placeholder="Search your music..." aria-label="Search your music"
        onChange={(event) => {
          setQuery(event.target.value);
          setOpenMode(mode);
        }}
        onFocus={() => { if (!compact && searchTerm) setOpenMode(mode); }} />
    </form>
  );
  const currentResponse = response?.term === searchTerm ? response : null;
  const suggestions = <SearchSuggestions query={searchTerm} searching={!currentResponse} songs={currentResponse?.songs}
    onSubmit={submit} onPlay={play} onClose={close} />;

  if (compact) {
    return (
      <>
        <button type="button" ref={toggleRef} className="topbar-search-toggle" aria-label="Open search"
          title="Search" aria-expanded={open} aria-controls={open ? panelId : undefined}
          onClick={() => setOpenMode(open ? null : mode)}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <circle cx="10.5" cy="10.5" r="6.5" />
            <path d="m16 16 4 4" />
          </svg>
        </button>
        {open && (
          <FloatingPanel id={panelId} anchorRef={toggleRef} className="topbar-compact-search" role="search"
            aria-label="Search music" onClose={close}>
            {form}
            <div className="topbar-search-suggestions">{suggestions}</div>
          </FloatingPanel>
        )}
      </>
    );
  }

  return (
    <div className="search-wrapper" ref={wideRef}>
      {form}
      {open && searchTerm && (
        <FloatingPanel className="search-dropdown" anchorRef={wideRef} matchWidth role={null} onClose={close}>
          {suggestions}
        </FloatingPanel>
      )}
    </div>
  );
}
