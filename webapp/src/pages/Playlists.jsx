import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";

import { getPlaylists } from "../api/playlists";
import PlaylistCover, { LikedSongsCover } from "../components/PlaylistCover";
import LibraryBrowseControls from "../components/LibraryBrowseControls";
import LikedAlbumsSection from "../components/LikedAlbumsSection";
import SmartPlaylistShelf from "../components/SmartPlaylistShelf";
import { usePlayer } from "../context/PlayerContext";
import { useAuth } from "../context/AuthContext";
import { useMobileLayout } from "../components/Layout/MobileNavigation";
import { useIsOfflineMode } from "../components/OfflineStatusBanner";
import { useCollectionDownloadStatus } from "../hooks/useOfflineDownloadStatus";
import { useSmartPlaylists } from "../hooks/useSmartPlaylists";
import { offlineDownloadEngine } from "../services/storage/OfflineDownloadEngine";
import { rememberedDownloadOwnerSync } from "../services/storage/offlineIdentity";
import { readCachedPlaylists, writeCachedPlaylists } from "../services/storage/offlineLibraryCache";
import { normalizePlaylistSearch } from "../utils/playlistSearch";
import MobilePlaylists from "./MobilePlaylists";
import { CollectionOfflineBadge } from "../components/OfflineAvailabilityBadge";

const playlistFilters = { all: "All playlists", regular: "Regular playlists", smart: "Smart playlists" };
const playlistSorts = { az: "A\u2013Z", za: "Z\u2013A", newest: "Newest", oldest: "Oldest" };
const compareNames = new Intl.Collator(undefined, { sensitivity: "base", numeric: true }).compare;

function comparePlaylists(left, right, sort) {
  const byName = compareNames(left.name, right.name);
  if (sort === "az") return byName;
  if (sort === "za") return -byName;
  const leftDate = Date.parse(left.createdAt);
  const rightDate = Date.parse(right.createdAt);
  if (Number.isFinite(leftDate) !== Number.isFinite(rightDate)) return Number.isFinite(leftDate) ? -1 : 1;
  return (sort === "newest" ? rightDate - leftDate : leftDate - rightDate) || byName;
}

function mergeOfflinePlaylists(cachedPlaylists, snapshot, owner) {
  const byId = new Map();
  for (const playlist of cachedPlaylists || []) {
    if (playlist?.id != null) byId.set(String(playlist.id), playlist);
  }
  const verifiedTracks = new Map(
    (snapshot?.tracks || [])
      .filter((manifest) => manifest.owner === owner && manifest.status === "verified")
      .map((manifest) => [String(manifest.track_id), manifest]),
  );
  for (const collection of snapshot?.collections || []) {
    if (!owner || collection.owner !== owner || collection.kind !== "playlist" || collection.id == null) continue;
    const key = String(collection.id);
    if (byId.has(key)) continue;
    const trackIds = Array.isArray(collection.trackIds) ? collection.trackIds : [];
    const coverTracks = trackIds
      .map((id) => verifiedTracks.get(String(id))?.track)
      .filter(Boolean)
      .slice(0, 4);
    byId.set(key, {
      id: key,
      name: collection.name || "Downloaded playlist",
      songCount: collection.trackCount ?? trackIds.length,
      coverTracks,
      permissions: { canRead: true, canEditTracks: false, canManage: false },
    });
  }
  return Array.from(byId.values());
}

function DesktopPlaylistCard({ playlist, offlineMode }) {
  const offlineStatus = useCollectionDownloadStatus("playlist", playlist.id, playlist.songCount);
  const offlineUnavailable = offlineMode && offlineStatus.downloaded === 0;
  return (
    <Link
      to={`/playlist/${encodeURIComponent(playlist.id)}`}
      className={`playlist-card${offlineUnavailable ? " is-offline-unavailable" : ""}`}
      data-offline-unavailable={offlineUnavailable ? "true" : undefined}
    >
      <div className="playlist-cover"><PlaylistCover playlist={playlist} size={300} /></div>
      <div className="playlist-title">{playlist.name}</div>
      <div className="playlist-meta offline-metadata">
        <CollectionOfflineBadge kind="playlist" id={playlist.id} trackCount={playlist.songCount} />
        <span className="offline-metadata-text">{playlist.songCount || 0} {playlist.songCount === 1 ? "song" : "songs"}</span>
      </div>
    </Link>
  );
}

function DesktopPlaylists({ playlists, loading, error, smart, likedCount, offlineMode }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [sort, setSort] = useState("az");
  const likedOfflineStatus = useCollectionDownloadStatus("favorites", "favorites", likedCount);
  const likedUnavailable = offlineMode && likedOfflineStatus.downloaded === 0;
  const search = normalizePlaylistSearch(query.trim());
  const matches = playlist => normalizePlaylistSearch(playlist.name).includes(search);
  const ordered = items => items.filter(matches).sort((left, right) => comparePlaylists(left, right, sort));
  const visible = filter === "smart" ? [] : ordered(playlists);
  const smartItems = filter === "regular" ? [] : ordered(smart.items);
  const total = visible.length + smartItems.length;
  const ready = !loading && !error;

  return <section className="library-section">
    <div className="library-section-header">
      <h2>Playlists</h2>
      {ready && <>
        <span>{total + 1} {total === 0 ? "playlist" : "playlists"}</span>
        <LibraryBrowseControls label="playlists" query={query} onQueryChange={setQuery} filter={filter}
          onFilterChange={setFilter} choices={playlistFilters} sort={sort} onSortChange={setSort} sortChoices={playlistSorts} />
      </>}
    </div>
    <div className="playlist-grid">
      <Link
        to="/liked"
        className={`playlist-card${likedUnavailable ? " is-offline-unavailable" : ""}`}
        data-offline-unavailable={likedUnavailable ? "true" : undefined}
        aria-label="Liked Songs"
      >
        <LikedSongsCover className="playlist-cover playlist-cover--liked" />
        <div className="playlist-title">Liked Songs</div>
        <div className="playlist-meta offline-metadata">
          <CollectionOfflineBadge kind="favorites" id="favorites" trackCount={likedCount} />
          <span className="offline-metadata-text">Pinned {"\u00b7"} {likedCount} {likedCount === 1 ? "song" : "songs"}</span>
        </div>
      </Link>
      {ready && visible.map((playlist) => (
        <DesktopPlaylistCard key={playlist.id} playlist={playlist} offlineMode={offlineMode} />
      ))}
      {ready && total === 0 && (filter === "regular" || (!smart.loading && !smart.error)) && (
        <div className="playlist-empty">{search || filter !== "all" ? "No other playlists match these filters." : "No other playlists yet."}</div>
      )}
    </div>
    {loading && <div className="loading">Loading playlists...</div>}
    {error && <div className="error">{error}</div>}
    {ready && filter !== "regular" && <SmartPlaylistShelf {...smart} items={smartItems} />}
  </section>;
}

export default function Playlists() {
  const auth = useAuth();
  const accountId = auth?.session?.id;
  const offlineOwner = auth?.offlineOwner || rememberedDownloadOwnerSync();
  const cacheOwner = accountId || offlineOwner;
  // Remount the listener-only surface before rendering any previous account's
  // list, mobile dialogs, or pending queue actions under the new identity.
  return <ListenerPlaylists key={cacheOwner || "anonymous"} accountId={accountId} cacheOwner={cacheOwner} />;
}

function ListenerPlaylists({ accountId, cacheOwner }) {
  const offlineMode = useIsOfflineMode();
  const snapshot = useSyncExternalStore(offlineDownloadEngine.subscribe, offlineDownloadEngine.getSnapshot);
  const offlineFallbackPlaylists = useMemo(
    () => mergeOfflinePlaylists(readCachedPlaylists(cacheOwner), snapshot, cacheOwner),
    [cacheOwner, snapshot],
  );
  const [playlists, setPlaylists] = useState(() => (offlineMode ? offlineFallbackPlaylists : []));
  const [loading, setLoading] = useState(() => !offlineMode);
  const [error, setError] = useState(null);
  const mobile = useMobileLayout();
  const smart = useSmartPlaylists();
  const player = usePlayer();

  useEffect(() => {
    let mounted = true, sequence = 0;

    if (offlineMode) {
      setPlaylists(offlineFallbackPlaylists);
      setLoading(false);
      setError(null);
      return () => { mounted = false; };
    }

    setPlaylists((current) => (current.length ? current : offlineFallbackPlaylists));
    setLoading(offlineFallbackPlaylists.length === 0);
    setError(null);
    async function loadPlaylists(invalidation) {
      const request = ++sequence;
      try {
        const data = await getPlaylists(undefined, { accountId, invalidation });
        if (mounted && request === sequence) {
          setPlaylists(data);
          setError(null);
          if (cacheOwner) writeCachedPlaylists(cacheOwner, data);
        }
      } catch (err) {
        if (mounted && request === sequence) {
          const fallback = mergeOfflinePlaylists(readCachedPlaylists(cacheOwner), offlineDownloadEngine.getSnapshot(), cacheOwner);
          if ((err.offline || err.code === "OFFLINE" || navigator.onLine === false) && (fallback.length > 0 || navigator.onLine === false)) {
            setPlaylists(fallback);
            setError(null);
          } else {
            setPlaylists([]);
            setError(err.message || "Could not load playlists.");
          }
        }
      } finally {
        if (mounted && request === sequence) setLoading(false);
      }
    }
    void loadPlaylists();
    window.addEventListener("playlistsChanged", loadPlaylists);
    return () => { mounted = false; window.removeEventListener("playlistsChanged", loadPlaylists); };
  }, [accountId, cacheOwner, offlineMode, offlineFallbackPlaylists]);

  const likedCount = player?.likedSongIds?.size ?? 0;
  return <>
    {mobile ? <MobilePlaylists playlists={playlists} loading={loading} error={error} smart={smart} player={player} offlineMode={offlineMode} />
      : <DesktopPlaylists playlists={playlists} loading={loading} error={error} smart={smart} likedCount={likedCount} offlineMode={offlineMode} />}
    <LikedAlbumsSection />
  </>;
}
