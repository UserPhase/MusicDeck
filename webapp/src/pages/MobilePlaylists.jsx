import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { getStarred, LISTENING_ACTIVITY_CHANGED_EVENT, request } from "../api/musicdeck";
import { deletePlaylist, getPlaylist, getRecentlyPlayedPlaylists } from "../api/playlists";
import LibraryBrowseControls from "../components/LibraryBrowseControls";
import PlaylistCover, { LikedSongsCover } from "../components/PlaylistCover";
import { CollectionOfflineBadge } from "../components/OfflineAvailabilityBadge";
import { useIsOfflineMode } from "../components/OfflineStatusBanner";
import TrackPlaybackIndicator from "../components/TrackPlaybackIndicator";
import FloatingPanel from "../components/ui/FloatingPanel";
import PlaylistTrashDialog from "../components/playlists/PlaylistTrashDialog";
import { useCollectionDownloadStatus } from "../hooks/useOfflineDownloadStatus";
import { useViewStateValue } from "../hooks/useViewStateStore";
import { playlistCommands } from "../services/playlists/PlaylistCommandStore";
import { useBackOverlay } from "../services/backOverlayStack";
import { normalizePlaylistSearch } from "../utils/playlistSearch";

const sorts = { custom: "Custom order", recent: "Recently played", az: "Alphabetical", za: "Z\u2013A", newest: "Newest", oldest: "Oldest" };
const compareNames = new Intl.Collator(undefined, { sensitivity: "base", numeric: true }).compare;
const likedSongs = { id: "liked-songs", name: "Liked Songs", kind: "liked" };

function usePlaylistRanks(sort, offlineMode) {
  const [order, setOrder] = useState(null);
  useEffect(() => {
    if (offlineMode || (sort !== "custom" && sort !== "recent")) return undefined;
    let pending;
    async function load() {
      pending?.abort();
      const controller = new AbortController();
      pending = controller;
      const signal = controller.signal;
      try {
        const playlists = sort === "recent"
          ? await getRecentlyPlayedPlaylists(signal)
          : (await request("/api/v1/playlist-organization", { signal, cache: "no-store" })).playlists;
        if (signal.aborted) return;
        setOrder({ sort, ranks: new Map(playlists.map((item, index) => [String(item.id), sort === "custom" ? item.position ?? index : index])) });
      } catch {
        if (!signal.aborted) setOrder({ sort, error: "Could not load this playlist order." });
      }
    }
    const events = ["playlistsChanged", sort === "recent" ? LISTENING_ACTIVITY_CHANGED_EVENT : "playlistOrganizationChanged"];
    setOrder(null);
    void load();
    for (const event of events) window.addEventListener(event, load);
    return () => {
      pending?.abort();
      for (const event of events) window.removeEventListener(event, load);
    };
  }, [offlineMode, sort]);
  return order?.sort === sort ? order : null;
}

function PlaylistRowCover({ item }) {
  if (item.kind === "liked") return <LikedSongsCover className="mobile-playlist-cover" />;
  if (item.kind === "smart") return <div className="smart-playlist-cover mobile-playlist-cover" aria-hidden="true">{"\u2726"}</div>;
  return <div className="mobile-playlist-cover" aria-hidden="true"><PlaylistCover playlist={item} size={112} /></div>;
}

function PlaylistRow({ item, active, isPlaying, busy, offlineMode, onQueue, onDelete }) {
  const nameId = useId();
  const subtitleId = useId();
  const trigger = useRef(null);
  const [open, setOpen] = useState(false);
  const regular = item.kind === "regular";
  const hasMenu = regular || item.kind === "liked";
  const canManage = regular && !offlineMode && item.permissions?.canManage === true;
  const offlineStatus = useCollectionDownloadStatus(
    regular ? "playlist" : "favorites",
    regular ? item.id : item.kind === "liked" ? "favorites" : undefined,
    item.songCount,
  );
  const offlineUnavailable = offlineMode && (item.kind === "smart" || offlineStatus.downloaded === 0);
  const id = encodeURIComponent(item.id);
  const href = item.kind === "liked" ? "/liked" : `/${regular ? "playlist" : "smart-playlist"}/${id}`;
  const count = item.kind === "liked" ? Math.max(item.songCount ?? 0, offlineStatus.downloaded) : (item.songCount ?? 0);
  const subtitle = item.kind === "smart" ? "Smart playlist" :
    `${item.kind === "liked" ? "Pinned \u00b7 " : ""}${count} ${count === 1 ? "song" : "songs"}`;
  function run(action) {
    setOpen(false);
    trigger.current?.focus();
    action(item);
  }

  return <li
    className={`mobile-playlist-row${active ? " is-current" : ""}${offlineUnavailable ? " is-offline-unavailable" : ""}`}
    data-offline-unavailable={offlineUnavailable ? "true" : undefined}
  >
    <Link className="mobile-playlist-link" to={href} aria-labelledby={nameId} aria-describedby={subtitleId}>
      <PlaylistRowCover item={item} />
      <span className="mobile-playlist-info">
        <span id={nameId} className="playlist-title">{item.name}</span>
        <span id={subtitleId} className="playlist-meta offline-metadata">
          {hasMenu && <CollectionOfflineBadge kind={regular ? "playlist" : "favorites"}
            id={regular ? item.id : "favorites"} trackCount={item.songCount} />}
          <span className="offline-metadata-text">{subtitle}</span>
        </span>
      </span>
      {active && <TrackPlaybackIndicator isCurrentTrack isPlaying={isPlaying} />}
    </Link>
    {hasMenu && <>
      <button type="button" ref={trigger} className="mobile-playlist-more" aria-label={`More options for ${item.name}`}
        aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="5" cy="12" r="1.75" /><circle cx="12" cy="12" r="1.75" /><circle cx="19" cy="12" r="1.75" />
        </svg>
      </button>
      {open && <FloatingPanel anchorRef={trigger} className="folder-sort-menu folder-item-menu mobile-playlist-menu" aria-label={`${item.name} options`} onClose={() => setOpen(false)}>
        <button type="button" role="menuitem" disabled={busy || item.songCount === 0} onClick={() => run(onQueue)}>Add to queue</button>
        {canManage && <>
          <Link className="mobile-playlist-menu-link" role="menuitem" to={href} state={{ editPlaylistDetails: true }} onClick={() => setOpen(false)}>Edit details</Link>
          <button type="button" role="menuitem" disabled={busy} onClick={() => run(onDelete)}>Delete playlist</button>
        </>}
      </FloatingPanel>}
    </>}
  </li>;
}

export default function MobilePlaylists({ playlists, loading, error, smart, player, offlineMode: offlineModeProp }) {
  const detectedOfflineMode = useIsOfflineMode();
  const offlineMode = offlineModeProp ?? detectedOfflineMode;
  const [query, setQuery] = useState("");
  const [savedSort, setSort] = useViewStateValue("/library/playlists", "sortBy", "az");
  const sort = Object.hasOwn(sorts, savedSort) ? savedSort : "az";
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [pendingDelete, setPendingDelete] = useState(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashItems, setTrashItems] = useState([]);
  const [trashLoading, setTrashLoading] = useState(false);
  const [trashError, setTrashError] = useState("");
  const confirmTitleId = useId();
  const trashButtonRef = useRef(null);
  const order = usePlaylistRanks(sort, offlineMode);
  const lifecycle = useRef(null);
  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = controller;
    return () => controller.abort();
  }, []);

  useBackOverlay(Boolean(pendingDelete), () => {
    if (busy) return false;
    setPendingDelete(null);
    return true;
  });

  const loadTrash = useCallback(async () => {
    setTrashLoading(true);
    setTrashError("");
    try {
      const result = await request("/api/v1/playlists/trash", { cache: "no-store" });
      setTrashItems(Array.isArray(result?.playlists) ? result.playlists : []);
    } catch (reason) {
      setTrashError(reason?.message || "Could not load Trash.");
    } finally {
      setTrashLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!trashOpen) return undefined;
    void loadTrash();
    const changed = () => { void loadTrash(); };
    window.addEventListener("playlistsChanged", changed);
    return () => window.removeEventListener("playlistsChanged", changed);
  }, [trashOpen, loadTrash]);
  const search = normalizePlaylistSearch(query.trim());
  const visible = useMemo(() => [
    ...playlists.map((playlist) => ({ ...playlist, kind: "regular" })),
    ...smart.items.map((playlist) => ({ ...playlist, kind: "smart" })),
  ].filter((playlist) => normalizePlaylistSearch(playlist.name).includes(search)).sort((a, b) => {
    const byName = compareNames(a.name, b.name);
    if (sort === "az" || sort === "za") return sort === "az" ? byName : -byName;
    if (sort === "recent" || sort === "custom") {
      const ranks = order?.ranks;
      return (ranks?.get(String(a.id)) ?? Infinity) - (ranks?.get(String(b.id)) ?? Infinity) || byName;
    }
    const dateA = Date.parse(a.createdAt);
    const dateB = Date.parse(b.createdAt);
    if (Number.isFinite(dateA) !== Number.isFinite(dateB)) return Number.isFinite(dateA) ? -1 : 1;
    return (sort === "newest" ? dateB - dateA : dateA - dateB) || byName;
  }), [order, playlists, search, smart.items, sort]);

  const song = player?.currentSong;
  const context = player?.playbackContext;
  const playlistId = song && (song.tastePlaylistId || (song.mediaResume?.type === "playlist" && song.mediaResume.mediaId) ||
    (player.isRemotePlayback && (context?.type === "playlist" ? context.id : context?.playlistLoopId)));
  const likedActive = Boolean(song && !playlistId && context?.type !== "downloads" && (song.origin === "liked" ||
    (!song.origin && context?.type === "collection" && context.id === likedSongs.id)));

  async function queuePlaylist(item) {
    const controller = lifecycle.current;
    if (!controller || controller.signal.aborted) return;
    setBusy(true);
    try {
      const tracks = item.kind === "liked" ? await getStarred(controller.signal) : (await getPlaylist(item.id, controller.signal))?.entry || [];
      if (controller.signal.aborted) return;
      if (tracks.length) player.queueTracks(tracks);
      setNotice({ text: tracks.length ? `Added ${item.name} to the queue.` : "This playlist is empty." });
    } catch (reason) {
      if (!controller.signal.aborted) setNotice({ error: true, text: reason.message || "Could not add the playlist to the queue." });
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function restorePlaylistFromTrash(id) {
    setBusy(true);
    setTrashError("");
    try {
      await playlistCommands.execute(id, { kind: "restore" });
      await loadTrash();
      setNotice({ text: "Playlist restored from Trash." });
    } catch (reason) {
      setTrashError(reason?.message || "Could not restore the playlist.");
    } finally {
      setBusy(false);
    }
  }

  function requestRemovePlaylist(item) {
    setPendingDelete(item);
  }

  async function confirmRemovePlaylist() {
    const item = pendingDelete;
    if (!item || busy) return;
    setBusy(true);
    try {
      await deletePlaylist(item.id);
      setPendingDelete(null);
      window.dispatchEvent(new Event("playlistsChanged"));
      setNotice({ text: `Moved ${item.name} to Trash.` });
    } catch (reason) {
      setNotice({ error: true, text: reason.message || "Could not delete the playlist." });
    } finally {
      setBusy(false);
    }
  }

  function openPlaylistCreator(event) {
    window.dispatchEvent(new CustomEvent("musicdeck:open-playlist-creator", { detail: event.currentTarget }));
  }

  return <section className="mobile-playlists" aria-label="Playlists">
    <div className="mobile-playlists-actions">
      <button type="button" className="mobile-playlist-new" aria-label="New playlist" onClick={openPlaylistCreator}>
        <span aria-hidden="true">+</span><span className="mobile-playlist-new-label">New playlist</span>
      </button>
      <div className="mobile-playlists-tools">
        <LibraryBrowseControls label="playlists" query={query} onQueryChange={setQuery}
          sort={sort} onSortChange={setSort} sortChoices={sorts} keepSearchOpen />
        <button
          type="button"
          ref={trashButtonRef}
          className="folder-sort-trigger mobile-playlist-trash-btn"
          aria-label="Playlist Trash"
          onClick={() => { setTrashError(""); setTrashOpen(true); }}
        >
          Trash
        </button>
      </div>
    </div>
    {notice && <p role={notice.error ? "alert" : "status"} className="home-section-state">{notice.text}</p>}
    {/* eslint-disable-next-line jsx-a11y/no-redundant-roles -- Keep the list exposed in Safari with list markers hidden. */}
    <ul className="mobile-playlist-list" role="list" aria-label="Library playlists">
      <PlaylistRow item={{ ...likedSongs, songCount: player?.likedSongIds?.size ?? 0 }} active={likedActive}
        isPlaying={player?.isPlaying} busy={busy} offlineMode={offlineMode} onQueue={queuePlaylist} />
      {visible.map((item) => <PlaylistRow key={`${item.kind}:${item.id}`} item={item}
        active={Boolean(playlistId && String(playlistId) === String(item.id))} isPlaying={player?.isPlaying}
        busy={busy} offlineMode={offlineMode} onQueue={queuePlaylist} onDelete={requestRemovePlaylist} />)}
      <li className="mobile-playlist-row mobile-playlist-row--create">
        <button type="button" className="mobile-playlist-create-row" onClick={openPlaylistCreator}>
          <span className="mobile-playlist-cover mobile-playlist-cover--create" aria-hidden="true">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </span>
          <span className="mobile-playlist-info">
            <span className="playlist-title">New playlist</span>
          </span>
        </button>
      </li>
    </ul>
    {loading && <p className="home-section-state" role="status">Loading playlists…</p>}
    {error && <p className="home-section-state" role="alert">{error}</p>}
    {smart.error && <p className="home-section-state">Could not load smart playlists. <button type="button" onClick={() => { void smart.refresh(); }}>Retry</button></p>}
    {order?.error && <p className="home-section-state" role="status">{order.error}</p>}
    {!loading && !error && !smart.loading && !smart.error && !visible.length && (
      <p className="home-section-state">{search ? "No other playlists match your search." : "No other playlists yet."}</p>
    )}
    <PlaylistTrashDialog
      open={trashOpen}
      items={trashItems}
      loading={trashLoading}
      busy={busy}
      error={trashError}
      onClose={() => { if (!busy) { setTrashOpen(false); trashButtonRef.current?.focus(); } }}
      onRefresh={() => { void loadTrash(); }}
      onRestore={(id) => { void restorePlaylistFromTrash(id); }}
    />
    {pendingDelete && createPortal(
      <div
        className="playlist-trash-backdrop"
        onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setPendingDelete(null); }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={confirmTitleId}
          className="playlist-trash-dialog mobile-playlist-confirm-dialog"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !busy) {
              event.preventDefault();
              setPendingDelete(null);
            }
          }}
        >
          <header>
            <h2 id={confirmTitleId}>Move “{pendingDelete.name}” to Trash?</h2>
          </header>
          <p>You can restore deleted playlists with their tracks and artwork from Trash for 30 days.</p>
          <footer className="mobile-playlist-confirm-actions">
            <button type="button" disabled={busy} onClick={() => setPendingDelete(null)}>Cancel</button>
            <button
              type="button"
              className="mobile-playlist-confirm-danger"
              disabled={busy}
              onClick={() => { void confirmRemovePlaylist(); }}
            >
              {busy ? "Moving…" : "Move to Trash"}
            </button>
          </footer>
        </div>
      </div>,
      document.body,
    )}
  </section>;
}
