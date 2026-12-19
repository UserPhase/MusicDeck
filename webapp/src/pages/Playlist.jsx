import { useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useState, useRef } from "react";
import { startVisualPolling } from "../services/visualActivity";
import { isFetchTransportError } from "../services/networkResume";
import { readHomeMetadataCache, writeHomeMetadataCache } from "../services/storage/homeMetadataCache";
import { playlistTrackSearchText } from "../utils/playlistSearch";
import { playlistPlaybackContext, playlistSearchTokens, playlistTrackSortLabels as trackSortLabels, playlistViewTracks } from "../utils/playlistPlayback";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useParams, useLocation, useNavigate } from "react-router-dom";
import { DetailBackLink } from "../components/Layout/MobileNavigation";

import PlaylistCover from "../components/PlaylistCover";
import PlaylistSearchBox from "../components/playlists/PlaylistSearchBox";
import PlaylistTasteOption from "../components/playlists/PlaylistTasteOption";
import PlaylistShareModal from "../components/playlists/PlaylistShareModal";
import PlaylistPartyPanel from "../components/playlists/PlaylistPartyPanel";
import { request } from "../api/musicdeck";
import CollectionDownloadButton from "../components/CollectionDownloadButton";
import TrackListHeader from "../components/TrackListHeader";
import VirtualizedTrackList from "../components/VirtualizedTrackList";

import PlaylistRecommendations from "../components/PlaylistRecommendations";
import { useTrackSelection } from "../hooks/useTrackSelection";
import { usePlaylistUndo } from "../hooks/usePlaylistUndo";
import { useMobileLayout } from "../components/Layout/MobileNavigation";
import { reorderPlaylistEntries } from "../utils/playlistEditing";

import PlaylistDetailsDialog from "../components/PlaylistDetailsDialog";
import FloatingPanel from "../components/ui/FloatingPanel";
import TrackMenuItem from "../components/ui/TrackMenuItem";

import {
  getPlaylist,
  removeSongFromPlaylist as removeSongFromPlaylistRequest,
  deletePlaylist,
  setPlaylistArtwork,
  clearPlaylistArtwork,
  updatePlaylist,
  reorderPlaylistItems,
  editPlaylistTracks,
} from "../api/playlists";

import { useAuth } from "../context/AuthContext";
import { usePlayer } from "../context/PlayerContext";
import { useIsOfflineMode } from "../components/OfflineStatusBanner";
import { offlineDownloadEngine } from "../services/storage/OfflineDownloadEngine";
import { rememberedDownloadOwnerSync } from "../services/storage/offlineIdentity";
import {
  forgetCachedPlaylist,
  readCachedPlaylist,
  readCachedPlaylists,
  writeCachedPlaylist,
} from "../services/storage/offlineLibraryCache";
import "../styles/playlist-organization.css";

const playlistLocale = new Intl.Collator().resolvedOptions().locale;
const EMPTY_TRACKS = [];
const PLAYLIST_WINDOW_SIZE = 64;
const PLAYLIST_PAGE_LIMIT = 200;
const EAGER_PLAYLIST_MAX_TRACKS = 500;

function PlaylistDescription({ description, mobile }) {
  const id = useId();
  const textRef = useRef(null);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const trimmed = description.trim();
  const preview = mobile
    ? trimmed.replace(/(^|\n)Imported from Spotify: https:\/\/open\.spotify\.com\/playlist\/\S+$/i, "$1Imported from Spotify")
    : trimmed;
  const hasHiddenContent = preview !== trimmed || /[\r\n]/.test(preview);

  useLayoutEffect(() => {
    const text = textRef.current;
    const container = text?.parentElement;
    if (expanded || hasHiddenContent || !container) return undefined;
    // Measure against the full row so the toggle's own width cannot keep it visible.
    const measure = () => setClipped(text.scrollWidth > container.clientWidth);
    measure();
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(measure);
      observer.observe(container);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [expanded, hasHiddenContent, preview]);

  return <div className={`playlist-description-block${expanded ? " is-expanded" : ""}`}>
    <p id={id} ref={textRef} className="playlist-description">{expanded ? description : preview}</p>
    {(expanded || hasHiddenContent || clipped) && <button type="button" className="playlist-description-toggle"
      aria-controls={id} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      {expanded ? "See less" : "See more"}
    </button>}
  </div>;
}

function Playlist() {
  const auth = useAuth();
  const cacheOwner = auth?.session?.id || auth?.offlineOwner || rememberedDownloadOwnerSync();
  return <ListenerPlaylist key={cacheOwner || "anonymous"} cacheOwner={cacheOwner} />;
}

function ListenerPlaylist({ cacheOwner }) {
  const { id } = useParams();
  const mobile = useMobileLayout();
  const offlineMode = useIsOfflineMode();


  const evictDeniedMetadata = useCallback(() => {
    forgetCachedPlaylist(cacheOwner, id);
    const cached = readHomeMetadataCache(cacheOwner);
    if (cached?.recentPlaylists) {
      writeHomeMetadataCache(cacheOwner, { recentPlaylists: cached.recentPlaylists.filter(item => String(item.id) !== String(id)) });
    }
  }, [cacheOwner, id]);

  const [playlist, setPlaylist] =
    useState(null);

  const [loading, setLoading] =
    useState(true);

  const [error, setError] =
    useState(null);

  const [
    menuSongId,
    setMenuSongId,
  ] = useState(null);


  const optionsTriggerRef = useRef(null);
  const coverInputRef = useRef(null);
  const navigate = useNavigate();
  const { state } = useLocation();
  const queryClient = useQueryClient();
  const [editDetailsOpen, setEditDetailsOpen] = useState(false);
  const editFromOverview = state?.editPlaylistDetails === true;
  useEffect(() => { setEditDetailsOpen(editFromOverview); }, [id, editFromOverview]);
  const [sharingOpen, setSharingOpen] = useState(false);
  const [editingBusy, setEditingBusy] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [editError, setEditError] = useState("");
  const [editStatus, setEditStatus] = useState("");
  const [reloadToken, setReloadToken] = useState(0);
  const editLock = useRef(false);
  const batchLock = useRef(false);
  const pageGeneration = useRef(0);
  const detailRequest = useRef(null);
  const moreRequest = useRef(null);
  const playbackIntent = useRef(0);
  const [windowError, setWindowError] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const playlistRef = useRef(playlist);
  playlistRef.current = playlist;
  const [trackQuery, setTrackQuery] = useState("");
  const history = usePlaylistUndo();
  const [trackSort, setTrackSort] = useState("custom");
  const [sortDescending, setSortDescending] = useState(false);
  const sortBy = (field) => {
    setSortDescending(field !== "custom" && field === trackSort ? !sortDescending : false);
    setTrackSort(field);
  };
  const [trackSortOpen, setTrackSortOpen] = useState(false);
  const trackSortTrigger = useRef(null);
  const deferredQuery = useDeferredValue(trackQuery);
  const playlistView = useMemo(() => ({ query: deferredQuery.trim(), sort: trackSort, descending: sortDescending, locale: playlistLocale }),
    [deferredQuery, trackSort, sortDescending]);
  const searchTokens = useMemo(() => playlistSearchTokens({ query: deferredQuery, locale: playlistLocale }), [deferredQuery]);
  const entries = playlist?.entry ?? EMPTY_TRACKS;
  const nextTrackOffset = playlist?.window?.nextOffset;
  const partial = nextTrackOffset != null;
  const autoDraining = Boolean(partial && (playlist?.songCount ?? 0) <= EAGER_PLAYLIST_MAX_TRACKS);
  const unavailableCount = Math.max(0, (playlist?.itemIds?.length ?? entries.length) - entries.length);
  const searching = searchTokens.length > 0;
  const searchIndex = useMemo(() => searching ? entries.map(track => playlistTrackSearchText(track, playlistLocale)) : undefined, [entries, searching]);
  const songs = useMemo(() => playlistViewTracks(entries, playlistView, searchTokens, searchIndex),
    [entries, playlistView, searchTokens, searchIndex]);
  const playbackContext = useMemo(() => playlist ? playlistPlaybackContext(playlist, playlistView) : null, [playlist, playlistView]);
  const occurrenceIds = useMemo(() => songs.map((song, index) => song.playlistItemId || `${index}:${song.id}`), [songs]);
  const getTrack = useCallback((index) => songs[index], [songs]);
  const getOccurrenceId = useCallback((index) => occurrenceIds[index], [occurrenceIds]);
  const toggleTrackMenu = useCallback((_song, index) => {
    const key = occurrenceIds[index];
    setMenuSongId(previous => previous === key ? null : key);
  }, [occurrenceIds]);
  const selection = useTrackSelection(occurrenceIds, `${id}:${deferredQuery}`);
  const { selectAll: selectAllTracks, clear: clearTrackSelection, selectedCount: trackSelectionCount } = selection;
  const selectedSongs = useMemo(() => selection.selectedIds.size
    ? songs.filter((_song, index) => selection.selectedIds.has(occurrenceIds[index])) : EMPTY_TRACKS,
    [songs, occurrenceIds, selection.selectedIds]);
  const canManage = playlist?.permissions?.canManage === true;
  const canEditTracks = playlist?.permissions?.canEditTracks === true;
  const canEditEntries = useMemo(() => Boolean(!partial && canEditTracks && Array.isArray(playlist?.itemIds) && songs.every((song) => song.playlistItemId)),
    [partial, canEditTracks, playlist?.itemIds, songs]);
  useEffect(() => {
    const updated = (event) => {
      if (String(event.detail?.playlistId) === String(id) && event.detail?.deletedAt) { navigate("/library/playlists"); return; }
      if (String(event.detail?.playlistId) === String(id) && event.detail?.playlist?.id) {
        if (event.detail.summaryOnly) {
          const next = event.detail.playlist;
          setPlaylist((current) => current && String(current.id) === String(id)
            ? {
                ...current,
                name: next.name,
                description: next.description,
                comment: next.comment,
                coverArt: next.coverArt,
                coverMode: next.coverMode,
                editRevision: next.editRevision ?? current.editRevision,
                sharingMode: next.sharingMode ?? current.sharingMode,
                sharingRevision: next.sharingRevision ?? current.sharingRevision,
                permissions: next.permissions ?? current.permissions,
                songCount: next.songCount ?? current.songCount,
                excludeFromTaste: next.excludeFromTaste ?? current.excludeFromTaste,
              }
            : current);
          return;
        }
        detailRequest.current?.controller.abort();
        moreRequest.current?.abort();
        moreRequest.current = null;
        setLoadingMore(false);
        setWindowError("");
        setLoading(false);
        setPlaylist(event.detail.playlist);
      }
    };
    window.addEventListener("playlistsChanged", updated);
    return () => window.removeEventListener("playlistsChanged", updated);
  }, [id, navigate]);
  useEffect(() => { setTrackQuery(""); setTrackSort("custom"); setSortDescending(false); setTrackSortOpen(false); }, [id]);
  useEffect(() => {
    let active = true, controller;
    const check = async () => {
      if (playlistRef.current?.id !== id || editLock.current || batchLock.current || document.visibilityState !== "visible") return;
      controller?.abort(); const polling = new AbortController(); controller = polling;
      try {
        const state = await request(`/api/v1/playlists/${encodeURIComponent(id)}/access-state`, { signal: polling.signal });
        if (!active || polling.signal.aborted || editLock.current || batchLock.current) return;
        const current = playlistRef.current;
        if (!current) return;
        if (current.editRevision !== state.editRevision || current.sharingRevision !== state.sharingRevision) {
          setReloadToken(value => value + 1);
        } else if (state.permissions) {
          const { canRead, canEditTracks, canManage } = state.permissions;
          setPlaylist(previous => {
            if (previous !== current || (previous.permissions?.canRead === canRead &&
              previous.permissions?.canEditTracks === canEditTracks && previous.permissions?.canManage === canManage)) return previous;
            return { ...previous, permissions: state.permissions };
          });
        }
      } catch (failure) {
        if (active && !polling.signal.aborted && ([401, 403, 404].includes(failure.status) || /permission|access denied/i.test(failure.message))) {
          detailRequest.current?.controller.abort();
          moreRequest.current?.abort();
          evictDeniedMetadata();
          setLoading(false);
          setError("Playlist access changed. Ask the owner to share it again.");
          setPlaylist(null);
        }
      }
    };
    const stopPolling = startVisualPolling(check, 5000, { immediate: false, refreshOnWindowFocus: true });
    return () => { active = false; controller?.abort(); stopPolling(); };
  }, [id, evictDeniedMetadata]);

  const [
  showMenu,
  setShowMenu,
  ] = useState(false);

  const [
  deleting,
  setDeleting,
  ] = useState(false);

  const [
    artworkBusy,
    setArtworkBusy,
  ] = useState(false);

  const [
    artworkError,
    setArtworkError,
  ] = useState(null);

  const {
    playContext,
    playQueue,
    addToQueue,
    queueTracks,
    downloadQuality,
    isShuffleEnabled,
    toggleShuffle,
    loopPlaylistId,
    togglePlaylistLoop,
  } = usePlayer();

  const updatePlaylistMutation = useMutation({
    mutationFn: async ({ updates, cover }) => {
      const updated = await updatePlaylist(id, updates);
      if (cover === undefined) return updated;
      try {
        const artwork = cover === null ? await clearPlaylistArtwork(id) : await setPlaylistArtwork(id, cover);
        return artwork ? { ...updated, coverArt: artwork.coverArt, coverMode: artwork.coverMode } : updated;
      } catch (error) {
        if (updated) setPlaylist(current => current?.id === playlist.id
          ? { ...current, ...updated, entry: current.entry, songCount: current.songCount } : current);
        notifyPlaylistChange();
        throw new Error(`Playlist details were saved. ${error.message || "Could not save the playlist cover."}`);
      }
    },
    onSuccess: (updatedPlaylist) => {
      if (updatedPlaylist) setPlaylist((current) => current && String(current.id) === String(id)
        ? { ...current, ...updatedPlaylist, entry: current.entry, songCount: current.songCount }
        : current);
      setEditDetailsOpen(false);
      queryClient.invalidateQueries({ queryKey: ["playlists"] });
      queryClient.invalidateQueries({ queryKey: ["playlist", id] });
      window.dispatchEvent(new Event("playlistsChanged"));
    },
  });

  const closeEditDetails = useCallback(() => {
    if (!updatePlaylistMutation.isPending) setEditDetailsOpen(false);
  }, [updatePlaylistMutation.isPending]);
  const openEditDetails = () => {
    if (!canManage || artworkBusy) return;
    updatePlaylistMutation.reset();
    setEditDetailsOpen(true);
  };

  const withCompletePlaylist = useCallback((play) => {
    const intent = ++playbackIntent.current;
    if (!partial || !autoDraining) {
      play(songs, playbackContext);
      return;
    }
    const request = detailRequest.current;
    void request?.promise.then(complete => {
      if (!complete || request.controller.signal.aborted || detailRequest.current !== request || playbackIntent.current !== intent) return;
      const current = playlistRef.current;
      if (!current || current.editRevision !== complete.editRevision || current.sharingRevision !== complete.sharingRevision) return;
      play(playlistViewTracks(complete.entry, playlistView), playlistPlaybackContext(complete, playlistView));
    });
  }, [autoDraining, partial, songs, playbackContext, playlistView]);
  const handleTrackPlayback = useCallback((song, index) => {
    withCompletePlaylist((tracks, context) => {
      const start = partial && autoDraining ? tracks.findIndex(track => track.playlistItemId === song.playlistItemId) : index;
      if (start >= 0) playContext(tracks, start, context, playlistView);
    });
  }, [autoDraining, partial, playContext, playlistView, withCompletePlaylist]);

  const loadMoreTracks = useCallback(async () => {
    const current = playlistRef.current;
    if (!current || current.window?.nextOffset == null || moreRequest.current) return;
    const offset = current.window.nextOffset;
    const controller = new AbortController();
    moreRequest.current = controller;
    setLoadingMore(true);
    setWindowError("");
    try {
      const page = await getPlaylist(id, controller.signal, {
        cache: "no-store",
        window: {
          offset,
          limit: PLAYLIST_PAGE_LIMIT,
          editRevision: current.editRevision,
          sharingRevision: current.sharingRevision,
        },
      });
      if (controller.signal.aborted) return;
      if (!page || page.id !== current.id || page.songCount !== current.songCount ||
          page.editRevision !== current.editRevision || page.sharingRevision !== current.sharingRevision ||
          page.window?.offset !== offset || !page.itemIds?.length ||
          (page.window.nextOffset != null && page.window.nextOffset !== offset + page.itemIds.length)) {
        throw new Error("The playlist changed while loading its tracks.");
      }
      setPlaylist((previous) => {
        if (!previous || previous.id !== current.id || previous.window?.nextOffset !== offset ||
            previous.editRevision !== current.editRevision || previous.sharingRevision !== current.sharingRevision) {
          return previous;
        }
        return {
          ...previous,
          permissions: page.permissions ?? previous.permissions,
          itemIds: [...(previous.itemIds || []), ...page.itemIds],
          entry: [...(previous.entry || []), ...(page.entry || [])],
          window: page.window,
        };
      });
    } catch (failure) {
      if (controller.signal.aborted) return;
      if ([401, 403, 404].includes(failure.status)) {
        evictDeniedMetadata();
        setPlaylist(null);
        setError("Playlist access changed. Ask the owner to share it again.");
      } else {
        setWindowError(failure.message || "Could not load the rest of the playlist.");
      }
    } finally {
      if (moreRequest.current === controller) {
        moreRequest.current = null;
        setLoadingMore(false);
      }
    }
  }, [id, evictDeniedMetadata]);

  const handleTrackRangeChange = useCallback((start, end) => {
    if (nextTrackOffset == null || autoDraining || loadingMore || windowError) return;
    // Load near the viewport end, also when a short/filtered window fits
    // entirely on screen (or contains no playable matches).
    if (end === songs.length || (start > 0 && end >= songs.length - 24)) {
      void loadMoreTracks();
    }
  }, [autoDraining, loadMoreTracks, loadingMore, nextTrackOffset, songs.length, windowError]);

  useEffect(() => {
    function selectAllSongs(event) {
      if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey ||
          event.key.toLowerCase() !== "a" || loading || editingBusy || batchBusy || !songs.length) return;
      const target = event.target instanceof Element ? event.target : document.activeElement;
      // Keep normal select-all behavior in search fields, editors and dialogs.
      if (target?.closest('input, textarea, select, [role="textbox"], [role="combobox"], [contenteditable]:not([contenteditable="false"]), [role="dialog"]') ||
          document.querySelector('[aria-modal="true"], dialog[open]')) return;
      event.preventDefault();
      selectAllTracks();
    }
    function deselectOutsideSongs(event) {
      const target = event.target instanceof Element ? event.target : null;
      // Row menus are portaled outside the list. Their actions still need the
      // current selection when the click reaches the action handler.
      if (target?.closest('.track[aria-selected], [data-track-selection-menu]')) return;
      if (trackSelectionCount) clearTrackSelection();
      setMenuSongId(null);
    }
    document.addEventListener("keydown", selectAllSongs);
    document.addEventListener("click", deselectOutsideSongs, true);
    return () => {
      document.removeEventListener("keydown", selectAllSongs);
      document.removeEventListener("click", deselectOutsideSongs, true);
    };
  }, [loading, editingBusy, batchBusy, songs.length, selectAllTracks, clearTrackSelection, trackSelectionCount]);

  /*
   * Cancel requests when navigating or replacing a playlist load.
   */

  useEffect(() => {
    const controller = new AbortController();
    const generation = pageGeneration.current + 1;
    pageGeneration.current = generation;
    editLock.current = false;
    batchLock.current = false;
    setEditingBusy(false);
    setBatchBusy(false);
    setEditError("");
    setEditStatus("");
    setMenuSongId(null);
    setWindowError("");

    function buildOfflinePlaylistFallback() {
      const snapshot = offlineDownloadEngine.getSnapshot();
      const verifiedTracks = (snapshot.tracks || []).filter((manifest) => manifest.owner === cacheOwner && manifest.status === "verified");
      const byId = new Map(verifiedTracks.map((manifest) => [String(manifest.track_id), manifest]));
      const collection = (snapshot.collections || []).find(
        (item) => item.owner === cacheOwner && item.kind === "playlist" && String(item.id) === String(id),
      );
      const cached = readCachedPlaylist(cacheOwner, id);
      if (cached) {
        const seenIds = new Set();
        const entry = cached.entry.map((track) => {
          const trackId = String(track.id);
          seenIds.add(trackId);
          const direct = byId.get(trackId);
          const equivalent =
            !direct && offlineDownloadEngine.getOwner() === cacheOwner && typeof offlineDownloadEngine.findVerifiedDownload === "function"
              ? offlineDownloadEngine.findVerifiedDownload(track)
              : null;
          const verified = direct || equivalent;
          if (verified) {
            return {
              ...verified.track,
              ...track,
              id: trackId,
              offlineOnly: true,
              isDownloaded: true,
              availability: { libraryAvailable: true },
              source: { kind: "library" },
            };
          }
          return {
            ...track,
            id: trackId,
            isDownloaded: false,
            availability: { libraryAvailable: true },
            source: { kind: "library" },
          };
        });
        for (const trackId of collection?.trackIds || []) {
          const key = String(trackId);
          if (seenIds.has(key)) continue;
          const verified = byId.get(key);
          if (!verified) continue;
          seenIds.add(key);
          entry.push({
            ...verified.track,
            id: verified.track_id,
            offlineOnly: true,
            isDownloaded: true,
            availability: { libraryAvailable: true },
            source: { kind: "library" },
          });
        }
        return {
          id: String(id),
          name: cached.name || collection?.name || "Playlist",
          description: cached.description,
          coverArt: cached.coverArt,
          customArtworkUrl: cached.customArtworkUrl,
          songCount: cached.songCount ?? entry.length,
          duration: cached.duration,
          entry,
          itemIds: entry.map((track, idx) => track.playlistItemId || `${idx}:${track.id}`),
          permissions: { canRead: true, canEditTracks: false, canManage: false },
          offlineOnly: true,
        };
      }
      if (collection) {
        const entry = (collection.trackIds || [])
          .map((trackId) => byId.get(String(trackId)))
          .filter(Boolean)
          .map((manifest) => ({
            ...manifest.track,
            id: manifest.track_id,
            offlineOnly: true,
            isDownloaded: true,
            availability: { libraryAvailable: true },
            source: { kind: "library" },
          }));
        if (entry.length) {
          return {
            id: String(id),
            name: collection.name || "Downloaded playlist",
            songCount: collection.trackCount ?? entry.length,
            entry,
            itemIds: collection.trackIds,
            permissions: { canRead: true, canEditTracks: false, canManage: false },
            offlineOnly: true,
          };
        }
      }
      const summary = readCachedPlaylists(cacheOwner).find((item) => String(item.id) === String(id));
      if (summary) {
        return {
          id: String(id),
          name: summary.name || "Playlist",
          description: summary.description,
          coverArt: summary.coverArt,
          customArtworkUrl: summary.customArtworkUrl,
          songCount: summary.songCount ?? 0,
          duration: summary.duration,
          entry: [],
          itemIds: [],
          permissions: { canRead: true, canEditTracks: false, canManage: false },
          offlineOnly: true,
        };
      }
      return null;
    }

    async function loadPlaylist() {

      try {

        setLoading(true);
        setError(null);

        if (offlineMode || navigator.onLine === false) {
          const offlinePlaylist = buildOfflinePlaylistFallback();
          if (offlinePlaylist) {
            if (!controller.signal.aborted) setPlaylist(offlinePlaylist);
            return;
          }
        }

        const read = window => getPlaylist(id, controller.signal, { cache: "no-store", window });
        let data = await read({ limit: PLAYLIST_WINDOW_SIZE });
        if (controller.signal.aborted) return null;
        setPlaylist(data);
        let cacheFilled = Boolean(cacheOwner && data && (data.entry?.length >= 250 || data.window?.nextOffset == null));
        if (cacheOwner && data) writeCachedPlaylist(cacheOwner, data);
        setLoading(false);
        const accumulatedItemIds = Array.isArray(data?.itemIds) ? [...data.itemIds] : [];
        const accumulatedEntries = Array.isArray(data?.entry) ? [...data.entry] : [];
        const shouldDrainEagerly = (data?.songCount ?? 0) <= EAGER_PLAYLIST_MAX_TRACKS;
        while (shouldDrainEagerly && data?.window?.nextOffset != null) {
          const previous = data;
          const offset = previous.window.nextOffset;
          try {
            const page = await read({ offset, limit: PLAYLIST_WINDOW_SIZE,
              editRevision: previous.editRevision, sharingRevision: previous.sharingRevision });
            if (controller.signal.aborted) return null;
            if (!page || page.id !== previous.id || page.songCount !== previous.songCount || page.editRevision !== previous.editRevision ||
                page.sharingRevision !== previous.sharingRevision || page.window?.offset !== offset ||
                !page.itemIds?.length || (page.window.nextOffset != null && page.window.nextOffset !== offset + page.itemIds.length)) {
              throw new Error("The playlist changed while loading its tracks.");
            }
            for (const itemId of page.itemIds) accumulatedItemIds.push(itemId);
            for (const track of page.entry) accumulatedEntries.push(track);
            const items = accumulatedItemIds.slice();
            const entry = accumulatedEntries.slice();
            data = { ...previous, permissions: page.permissions, itemIds: items, entry, window: page.window };
            setPlaylist(current => current?.id === previous.id && current.window?.nextOffset === offset &&
                current.editRevision === previous.editRevision && current.sharingRevision === previous.sharingRevision
              ? { ...current, permissions: page.permissions, itemIds: items, entry, window: page.window } : current);
            if (cacheOwner && !cacheFilled) {
              writeCachedPlaylist(cacheOwner, data);
              if (accumulatedEntries.length >= 250 || page.window?.nextOffset == null) {
                cacheFilled = true;
              }
            }
          } catch (failure) {
            if (controller.signal.aborted) return null;
            if ([401, 403, 404].includes(failure.status)) {
              evictDeniedMetadata();
              setPlaylist(null);
              setError("Playlist access changed. Ask the owner to share it again.");
            } else {
              setWindowError(failure.message || "Could not load the rest of the playlist.");
            }
            return null;
          }
        }
        return data;

      } catch (err) {
        if (controller.signal.aborted) return;

        // A 401/403/404 is an authoritative denial, not a network outage.
        // Never resurrect the revoked playlist from the offline metadata cache.
        if ([401, 403, 404].includes(err.status)) {
          evictDeniedMetadata();
          setPlaylist(null);
          setError("Playlist access changed. Ask the owner to share it again.");
          return;
        }
        if (offlineMode || navigator.onLine === false || err.offline || err.code === "OFFLINE" || isFetchTransportError(err)) {
          const offlinePlaylist = buildOfflinePlaylistFallback();
          if (offlinePlaylist) {
            if (!controller.signal.aborted) setPlaylist(offlinePlaylist);
            return;
          }
        }
        setPlaylist(null);

        console.error(
          "Could not load playlist:",
          err
        );


        if (!controller.signal.aborted) {
          setError(
            err.message ||
            "Could not load playlist."
          );
        }

      } finally {

        if (!controller.signal.aborted) {
          setLoading(false);
        }

      }

    }


    detailRequest.current = { controller, promise: loadPlaylist() };

    return () => {
      controller.abort();
      moreRequest.current?.abort();
      moreRequest.current = null;
      setLoadingMore(false);
      pageGeneration.current = generation + 1;
    };
  }, [cacheOwner, id, offlineMode, reloadToken, evictDeniedMetadata]);


  /*
   * CUSTOM COVER ART
   *
   * Custom artwork overrides the automatic 2x2 collage. Only the custom image
   * is stored server-side; clearing it restores the generated collage.
   *
   * The server is the authority on what it accepts; these client-side limits
   * only mirror it so an obviously invalid file is reported immediately
   * instead of after a large upload.
   */

  const MAX_COVER_BYTES = 5 * 1024 * 1024;

  const ACCEPTED_COVER_TYPES = [
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
  ];

  function readImageAsDataUrl(file) {

    return new Promise((resolve, reject) => {

      const reader = new FileReader();

      reader.onload = () =>
        resolve(reader.result);

      reader.onerror = () =>
        reject(
          new Error(
            "Could not read the selected image."
          )
        );

      reader.readAsDataURL(file);

    });

  }

  function prepareCover(file) {
    if (!ACCEPTED_COVER_TYPES.includes(file.type)) throw new Error("Choose a PNG, JPEG, WebP, or GIF image.");
    if (file.size > MAX_COVER_BYTES) throw new Error("Cover images must be 5 MB or smaller.");
    return readImageAsDataUrl(file);
  }


  function applyArtwork(updated) {

    if (!updated) {
      return;
    }

    setPlaylist((currentPlaylist) =>
      currentPlaylist
        ? {
            ...currentPlaylist,
            coverArt: updated.coverArt,
            coverMode: updated.coverMode,
          }
        : currentPlaylist
    );

    // The sidebar and library grids own separate playlist lists; the new
    // artwork reference carries an updated signature, so a reload is enough
    // to bust their cached thumbnails.
    queryClient.invalidateQueries({ queryKey: ["playlists"] });
    queryClient.invalidateQueries({ queryKey: ["playlist", id] });
    window.dispatchEvent(new Event("playlistsChanged"));

  }


  async function handleCoverUpload(event) {

    const file =
      event.target.files &&
      event.target.files[0];

    event.target.value = "";

    if (!file) {
      return;
    }

    setArtworkBusy(true);
    setArtworkError(null);

    try {

      applyArtwork(
        await setPlaylistArtwork(
          id,
          await prepareCover(file)
        )
      );

    } catch (err) {

      setArtworkError(
        err.message ||
        "Could not update the playlist cover."
      );

    } finally {

      setArtworkBusy(false);

    }

  }


  async function handleCoverReset() {

    setArtworkBusy(true);
    setArtworkError(null);

    try {

      applyArtwork(
        await clearPlaylistArtwork(id)
      );

    } catch (err) {

      setArtworkError(
        err.message ||
        "Could not restore the automatic cover."
      );

    } finally {

      setArtworkBusy(false);

    }

  }


  function notifyPlaylistChange() {
    queryClient.invalidateQueries({ queryKey: ["playlists"] });
    queryClient.invalidateQueries({ queryKey: ["playlist", id] });
    window.dispatchEvent(new Event("playlistsChanged"));
  }

  async function persistEntryEdit(nextPlaylist, requestEdit) {
    if (editLock.current) throw new Error("A playlist edit is already being saved.");
    const previous = playlistRef.current;
    const generation = pageGeneration.current;
    editLock.current = true;
    setEditingBusy(true);
    setEditError("");
    setMenuSongId(null);
    if (nextPlaylist) setPlaylist(nextPlaylist);
    try {
      const updated = await requestEdit();
      if (generation !== pageGeneration.current) return;
      setPlaylist((current) => ({
        ...current, entry: updated.entry, itemIds: updated.itemIds, songCount: updated.songCount,
        editRevision: updated.editRevision ?? current.editRevision,
        window: updated.window ?? null,
      }));
      notifyPlaylistChange();
    } catch (failure) {
      console.error("Could not save playlist entries:", failure);
      if (generation === pageGeneration.current) {
        if (nextPlaylist) setPlaylist((current) => ({
          ...current, entry: previous.entry, itemIds: previous.itemIds, songCount: previous.songCount,
        }));
        setEditError(failure.message || "Could not save playlist changes.");
      }
      throw failure;
    } finally {
      if (generation === pageGeneration.current) {
        editLock.current = false;
        setEditingBusy(false);
      }
    }
  }

  async function reorderEntries(ids, targetIndex) {
    if (!canEditEntries) throw new Error("Reload this playlist before reordering its tracks.");
    const previous = playlistRef.current;
    const visible = songs.map((song) => song.playlistItemId);
    const reordered = reorderPlaylistEntries(visible, new Set(ids), targetIndex);
    if (reordered.every((key, index) => key === visible[index])) return;
    const visibleSet = new Set(visible);
    let cursor = 0;
    // Unavailable catalog entries keep their slots and cannot be accidentally deleted.
    const itemIds = previous.itemIds.map((key) => visibleSet.has(key) ? reordered[cursor++] : key);
    const byId = new Map(previous.entry.map((song) => [song.playlistItemId, song]));
    await persistEntryEdit({ ...previous, itemIds, entry: itemIds.flatMap(key => byId.has(key) ? [byId.get(key)] : []) },
      () => reorderPlaylistItems(id, itemIds, previous.itemIds));
  }

  async function removeEntries(ids) {
    if (!canEditEntries) throw new Error("Reload this playlist before removing selected tracks.");
    const expectedItemIds = playlistRef.current.itemIds;
    await persistEntryEdit(null, () => editPlaylistTracks(id, {
      action: "remove", itemIds: ids, expectedItemIds,
    }));
  }

  async function runTrackAction(action) {
    if (batchLock.current || editLock.current) return;
    const generation = pageGeneration.current;
    batchLock.current = true;
    setBatchBusy(true);
    setEditError("");
    try {
      await action();
      if (generation === pageGeneration.current) setMenuSongId(null);
    } catch (failure) {
      console.error("Could not complete track action:", failure);
      if (generation === pageGeneration.current) setEditError(failure.message || "Could not complete this action.");
    } finally {
      if (generation === pageGeneration.current) {
        batchLock.current = false;
        setBatchBusy(false);
      }
    }
  }

  function menuSongs(song, index) {
    return selection.selectedIds.has(occurrenceIds[index]) ? selectedSongs : [song];
  }


async function handleRemoveSong(
  song,
  songIndex
) {
  songIndex = playlistRef.current.entry.indexOf(song);
  if (songIndex < 0) { setEditError("This track is no longer in the playlist. Reload before editing."); return; }
  const generation = pageGeneration.current;
  try {
    if (canEditEntries) {
      await removeEntries([song.playlistItemId]);
      return;
    }

    await removeSongFromPlaylistRequest(
      id,
      songIndex
    );
    if (generation !== pageGeneration.current) return;

      setPlaylist((currentPlaylist) => {

        if (!currentPlaylist) {
          return currentPlaylist;
        }


        const updatedSongs =
          (currentPlaylist.entry || [])
            .filter(
              (_playlistSong, index) => index !== songIndex
            );


        return {
          ...currentPlaylist,

          entry: updatedSongs,

          songCount:
            updatedSongs.length,
        };

      });


      /*
       * Close the menu.
       */

      setMenuSongId(null);

    } catch (error) {

      console.error(
        "Could not remove song from playlist:",
        error
      );
      if (generation === pageGeneration.current) setEditError(error.message || "Could not remove song from playlist.");

    }

  }

  if (loading || (playlist && playlist.id !== id && !error)) {

    return (

      <div className="playlist-page" data-view-loading="true">

        <div className="loading">
          Loading playlist...
        </div>

      </div>

    );

  }

  if (error || !playlist) {

    return (

      <div className="playlist-page">

        <DetailBackLink
          fallback="/library/playlists"
          className="playlist-back"
        >
          ← Back
        </DetailBackLink>


        <div className="error">

          {error ||
            "Playlist not found."}

        </div>

      </div>

    );

  }

  function playPlaylist() {
    withCompletePlaylist((tracks, context) => {
      if (tracks.length) playQueue(tracks, 0, context, playlistView);
    });
  }

  const songCount = partial ? playlist.songCount : mobile ? playlist.entry?.length ?? 0 : songs.length;
  const trackMatches = trackQuery && <p className="playlist-edit-message" role="status">{songs.length} of {playlist.entry?.length || 0} tracks</p>;
  const trackTools = <div className="playlist-track-tools">
    <PlaylistSearchBox key={id} label="Search this playlist" value={trackQuery} onChange={setTrackQuery} dismissOnOutsideClick={false} />
    <button type="button" className="folder-sort-trigger" ref={trackSortTrigger} aria-label={`Sort tracks: ${trackSortLabels[trackSort]}`}
      aria-haspopup="menu" aria-expanded={trackSortOpen} onClick={() => setTrackSortOpen(!trackSortOpen)}>
      {trackSortLabels[trackSort]} <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M8 6h12M8 12h8M8 18h4M4 5v2m0 4v2m0 4v2" /></svg>
    </button>
    {trackSortOpen && <FloatingPanel anchorRef={trackSortTrigger} className="folder-sort-menu" aria-label="Sort playlist tracks" onClose={() => setTrackSortOpen(false)}>
      <span className="folder-sort-caption" aria-hidden="true">Sort by</span>
      {Object.entries(trackSortLabels).map(([value, label]) => <button key={value} type="button" role="menuitemradio" aria-checked={trackSort === value}
        onClick={() => { sortBy(value); setTrackSortOpen(false); trackSortTrigger.current?.focus(); }}>
        {label}{trackSort === value && <span aria-hidden="true">{value === "custom" ? "\u2713" : sortDescending ? "\u2193" : "\u2191"}</span>}
      </button>)}
    </FloatingPanel>}
  </div>;

  return (

    <div
      className="playlist-page detail-hero-gradient"
      data-view-loading={String(playlist.id) !== id}
    >


      {/* BACK */}

      <DetailBackLink
        fallback="/library/playlists"
        className="playlist-back"
      >
        ← Back
      </DetailBackLink>

      <div className="playlist-header">


        <div className="playlist-cover-column">

          {mobile ? <div className="playlist-page-cover playlist-cover-mobile">
            <PlaylistCover playlist={playlist} eager placeholderClassName="playlist-placeholder" />
            {canManage && <button type="button" className="playlist-cover-camera"
              aria-label={`Choose photo for ${playlist.name}`} aria-busy={artworkBusy} disabled={artworkBusy}
              onClick={() => coverInputRef.current?.click()}>
              <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round">
                <path d="M3 7h4l2-3h6l2 3h4v13H3z" /><circle cx="12" cy="13" r="3" />
              </svg>
            </button>}
          </div> : <button
            type="button"
            className="playlist-page-cover playlist-cover-editable"
            aria-label={`Choose photo for ${playlist.name}`}
            aria-busy={artworkBusy}
            disabled={artworkBusy || !canManage}
            onClick={() => coverInputRef.current?.click()}
          >

            <PlaylistCover
              playlist={playlist}
              eager
              placeholderClassName="playlist-placeholder"
            />

            {canManage && <span className="playlist-cover-overlay" aria-hidden="true">
              <svg
                className="playlist-cover-overlay-icon"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M21.17 6.81a2.83 2.83 0 0 0-4-4L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5Z" />
                <path d="m15 5 4 4" />
              </svg>
              <span>
                {artworkBusy ? "Updating…" : "Choose photo"}
              </span>
            </span>}

          </button>}

          <input
            ref={coverInputRef}
            id="playlist-cover-upload"
            className="playlist-cover-input"
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            tabIndex={-1}
            aria-hidden="true"
            disabled={artworkBusy}
            onChange={handleCoverUpload}
          />

          {artworkError && (
            <div className="error playlist-cover-error" role="alert">
              {artworkError}
            </div>
          )}

        </div>

        <div className="playlist-page-info">


          <div className="playlist-type">
            PLAYLIST
          </div>


          <h1>
            {canManage ? <button type="button" className="playlist-title-edit" onClick={openEditDetails} disabled={artworkBusy}
              aria-haspopup="dialog" title="Edit details">{playlist.name}</button> : playlist.name}
          </h1>


          {playlist.description && <PlaylistDescription key={id} description={playlist.description} mobile={mobile} />}
          <div className="playlist-meta">{songCount} {songCount === 1 ? "song" : "songs"}</div>

        </div>


      </div>

      <div className="detail-action-row playlist-actions">


            <button
              type="button"
              className="playlist-play"
              aria-label="Play playlist"
              onClick={playPlaylist}
              disabled={
                songs.length === 0
              }
            >
              ▶
              <span className="playlist-play-label">
                Play
              </span>

            </button>

            <button
              type="button"
              className={`detail-secondary-action${isShuffleEnabled ? " is-active" : ""}`}
              aria-label="Toggle shuffle"
              aria-pressed={Boolean(isShuffleEnabled)}
              onClick={toggleShuffle}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 6h3c5 0 6 12 11 12h4m-4-4 4 4-4 4M3 18h3c2 0 3.5-2 4.8-4.5M14 8.7C15 7 16 6 17 6h4m-4-4 4 4-4 4" />
              </svg>
            </button>

            <button type="button" className={`detail-secondary-action${loopPlaylistId === String(playlist.id) ? " is-active" : ""}`}
              aria-label="Loop playlist" aria-pressed={loopPlaylistId === String(playlist.id)}
              disabled={!playlist.entry?.length} onClick={() => togglePlaylistLoop(String(playlist.id))}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m17 3 4 4-4 4M3 7h18M7 21l-4-4 4-4m14 4H3" />
              </svg>
            </button>

            {!partial && <CollectionDownloadButton
              tracks={entries}
              trackCount={entries.length + unavailableCount}
              quality={downloadQuality}
              label="playlist"
              collectionId={playlist.id}
              collectionName={playlist.name}
            />}
            {canManage && <button type="button" className="detail-secondary-action playlist-share-action" aria-label="Share playlist"
              onClick={() => setSharingOpen(true)}>
              {mobile ? <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"
                strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 15V3m-4 4 4-4 4 4M7 10H5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-9a1 1 0 0 0-1-1h-2" />
              </svg> : <span>Share<br />playlist</span>}
            </button>}

<div className="playlist-options">

  <button
    className="detail-secondary-action playlist-action"
    ref={optionsTriggerRef}
    aria-label="More options"
    aria-haspopup="menu"
    aria-expanded={showMenu}
    onClick={(event) => {
      event.stopPropagation();

      setShowMenu(
        (current) => !current
      );
    }}
  >
    ⋯
  </button>


  {showMenu && (

    <FloatingPanel anchorRef={optionsTriggerRef} onClose={() => setShowMenu(false)} className="playlist-options-menu" role="menu">
      {canManage && <PlaylistTasteOption id={String(id)} excluded={Boolean(playlist.excludeFromTaste)} onChanged={value => setPlaylist(previous => ({ ...previous, excludeFromTaste: value,
        entry: previous.entry.map(song => ({ ...song, excludeFromTaste: value })) }))} />}
      <div className="playlist-history-menu" role="group" aria-label="Playlist history">
        <span className="playlist-history-label">Playlist history</span>
        <button type="button" role="menuitem" className="playlist-menu-item" disabled={!history.canUndo || history.busy}
          onClick={() => { void history.undo().catch(() => undefined); }}><span aria-hidden="true">↶</span>Undo</button>
        <button type="button" role="menuitem" className="playlist-menu-item" disabled={!history.canRedo || history.busy}
          onClick={() => { void history.redo().catch(() => undefined); }}><span aria-hidden="true">↷</span>Redo</button>
        {(history.error || history.message || history.busy) && <p className="playlist-history-message" role={history.error ? "alert" : "status"}>
          {history.error || (history.busy ? "Saving playlist changes…" : history.message)}
        </p>}
      </div>

      <button
        type="button"
        className="playlist-menu-item"
        role="menuitem"
        disabled={partial || songs.length === 0}
        aria-label={`Add ${songs.length} ${songs.length === 1 ? "track" : "tracks"} to queue`}
        onClick={() => {
          if (typeof queueTracks === "function") queueTracks(songs);
          else songs.forEach(addToQueue);
          setShowMenu(false);
        }}
      >
        <span aria-hidden="true">＋</span>
        Add to queue
      </button>

      <button
        type="button"
        className="playlist-menu-item"
        role="menuitem"
        disabled={!canManage}
        onClick={() => {
          setShowMenu(false);
          openEditDetails();
        }}
      >
        <span aria-hidden="true">✎</span>
        Edit details
      </button>

      {canManage && playlist.coverMode === "custom" && (
        <button
          type="button"
          className="playlist-menu-item"
          role="menuitem"
          disabled={artworkBusy}
          onClick={() => {
            setShowMenu(false);
            handleCoverReset();
          }}
        >
          <span aria-hidden="true">↺</span>
          Remove custom cover
        </button>
      )}

      <button
        type="button"
        className="playlist-delete"
        role="menuitem"
        disabled={deleting || !canManage}
        onClick={async (event) => {

          event.stopPropagation();

          const confirmed =
            window.confirm(
              `Move "${playlist.name}" to Trash? You can restore it for 30 days.`
            );

          if (!confirmed) {
            return;
          }

          try {

            setDeleting(true);

            await deletePlaylist(
              playlist.id
            );

            setShowMenu(false);

            /*
             * Return to the playlist list
             * after successful deletion.
             */

            navigate("/library/playlists");

            window.dispatchEvent(
            new Event("playlistsChanged")
            );

          } catch (error) {

            console.error(
              "Could not delete playlist:",
              error
            );

            alert(
              error.message ||
              "Could not delete playlist."
            );

            setDeleting(false);

          }

        }}
      >
        {deleting
            ? "Moving to Trash..."
          : "Delete playlist"}
      </button>

    </FloatingPanel>

  )}

</div>

        {!mobile && trackTools}

      </div>


      {/* SONG LIST */}

      {!mobile && trackMatches}

      {!canEditTracks && songs.length > 0 && <p className="playlist-edit-message">Viewer access · You can listen and add tracks to your own queue.</p>}
      {canEditTracks && !canEditEntries && !partial && songs.length > 0 && <p className="playlist-edit-message">Reload to enable batch removal and reordering.</p>}
      {windowError && <div className="playlist-edit-message is-error" role="alert">
        <span>{windowError}</span>
        <button type="button" onClick={() => setReloadToken(value => value + 1)}>Reload playlist</button>
      </div>}
      {playlist.sharingMode === "COLLABORATIVE" && canEditTracks && <PlaylistPartyPanel playlistId={String(id)} canManage={canManage} selectedTracks={selectedSongs} />}
      {editError && <div className="playlist-edit-message is-error" role="alert">
        <span>{editError}</span>
        <button type="button" disabled={editingBusy || batchBusy} onClick={() => { selection.clear(); setReloadToken((value) => value + 1); }}>Reload playlist</button>
      </div>}
      {editStatus && <p className="playlist-edit-message" role="status">{editStatus}</p>}
      {editingBusy && <p className="playlist-edit-message" role="status">Saving playlist changes...</p>}
      {unavailableCount > 0 && <p className="playlist-edit-message">
        {unavailableCount} {unavailableCount === 1 ? "track is" : "tracks are"} unavailable.
        Restored tracks return to their saved positions.
      </p>}
      {mobile && trackTools}
      {mobile && trackMatches}
      <div className="track-list track-list--mobile playlist-track-list" role="grid" aria-label="Playlist tracks" aria-multiselectable="true"
        aria-rowcount={mobile ? songs.length || undefined : songs.length + 1}
        aria-busy={loadingMore || (autoDraining && !windowError) || undefined}>

        {!mobile && <TrackListHeader sort={{ field: trackSort, descending: sortDescending, onChange: sortBy }} />}

        {songs.length === 0 && !partial ? (

          <div className="library-empty">
            {trackQuery ? "No tracks match this search." : unavailableCount > 0
              ? "No tracks are currently playable." : "This playlist doesn't have any songs yet."}
          </div>

        ) : (

            <VirtualizedTrackList
              itemCount={songs.length}
              getItem={getTrack}
              getItemKey={getOccurrenceId}
              dataKey={id}
              onRangeChange={handleTrackRangeChange}
              onPlay={handleTrackPlayback}
              showDateAdded
              mobile={mobile}
              searchTokens={searchTokens}


              selection={selection}
              editingDisabled={editingBusy || batchBusy}
              onReorder={canEditEntries && trackSort === "custom" ? (ids, target) => {
                if (batchLock.current || editLock.current) return;
                const generation = pageGeneration.current;
                void reorderEntries(ids, target).catch((failure) => {
                  console.error("Playlist reorder failed:", failure);
                  if (generation === pageGeneration.current) setEditError(failure.message || "Could not reorder playlist tracks.");
                });
              } : undefined}
              onToggleEntryMenu={toggleTrackMenu}
              renderMenu={(song, index) => canEditTracks && menuSongId === occurrenceIds[index] ? (
                <div className="playlist-menu">
                  {canEditEntries && trackSort === "custom" && !searching && (
                    <>
                      <TrackMenuItem
                        role="menuitem"
                        label="Move up"
                        icon="up"
                        disabled={editingBusy || batchBusy || index === 0}
                        onClick={() => {
                          void runTrackAction(async () => {
                            const targets = menuSongs(song, index).map((track) => track.playlistItemId).filter(Boolean);
                            if (!targets.length) return;
                            const indexById = new Map(songs.map((track, idx) => [track.playlistItemId, idx]));
                            const positions = targets.map((itemId) => indexById.get(itemId)).filter((pos) => pos !== undefined);
                            const target = Math.max(0, Math.min(...positions) - 1);
                            await reorderEntries(targets, target);
                          });
                        }}
                      />
                      <TrackMenuItem
                        role="menuitem"
                        label="Move down"
                        icon="down"
                        disabled={editingBusy || batchBusy || index >= songs.length - 1}
                        onClick={() => {
                          void runTrackAction(async () => {
                            const targets = menuSongs(song, index).map((track) => track.playlistItemId).filter(Boolean);
                            if (!targets.length) return;
                            const indexById = new Map(songs.map((track, idx) => [track.playlistItemId, idx]));
                            const positions = targets.map((itemId) => indexById.get(itemId)).filter((pos) => pos !== undefined);
                            const target = Math.min(songs.length, Math.max(...positions) + 2);
                            await reorderEntries(targets, target);
                          });
                        }}
                      />
                    </>
                  )}
                  <TrackMenuItem role="menuitem" label="Remove from Playlist" icon="remove" className="playlist-track-remove" disabled={partial || editingBusy || batchBusy} onClick={() => { void runTrackAction(async () => {
                      const tracks = menuSongs(song, index);
                      if (tracks.length > 1 && !window.confirm(`Remove ${tracks.length} tracks from this playlist?`)) return;
                      if (canEditEntries) await removeEntries(tracks.map((track) => track.playlistItemId));
                      else await handleRemoveSong(song, index);
                    }); }} />
                </div>
              ) : null}
            />

        )}

      </div>

      {(loadingMore || autoDraining) && !windowError && <p className="playlist-edit-message" role="status">Loading...</p>}
      {!partial && <PlaylistRecommendations key={id} playlistId={id} songs={entries} editRevision={playlist.editRevision} disabled={editingBusy || batchBusy}
        onPlaylistChange={(updated) => {
          setPlaylist((current) => current?.id === updated.id ? updated : current);
          notifyPlaylistChange();
        }} />}
      {editDetailsOpen && canManage && (
        <PlaylistDetailsDialog
          playlist={playlist}
          busy={updatePlaylistMutation.isPending}
          error={updatePlaylistMutation.error?.message || ""}
          onClose={closeEditDetails}
          prepareCover={prepareCover}
          onSave={(updates, cover) => updatePlaylistMutation.mutate({ updates, cover })}
        />
      )}
      {sharingOpen && canManage && <PlaylistShareModal playlistId={String(id)} playlistName={playlist.name} onClose={() => setSharingOpen(false)}
        onSaved={state => { setPlaylist(previous => ({ ...previous, sharingMode: state.mode, sharingRevision: state.revision,
          entry: previous.entry.map(song => ({ ...song, showContributor: state.mode === "COLLABORATIVE" })) })); }} />}

    </div>

  );

}


export default Playlist;
