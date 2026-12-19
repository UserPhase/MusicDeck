import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";

import { DiscoveryArtistCard, DiscoveryAlbumCard } from "../components/DiscoveryCards";
import DiscoveryTrackList, { MOBILE_DISCOVERY_TRACK_LIMIT } from "../components/DiscoveryTrackList";
import JumpBackIn from "../components/JumpBackIn";
import LightHero from "../components/Layout/LightHero";
import PlaylistCover from "../components/PlaylistCover";
import ShelfCarousel from "../components/ui/ShelfCarousel";
import { CollectionOfflineBadge } from "../components/OfflineAvailabilityBadge";
import { useIsOfflineMode, useOnlineStatus } from "../components/OfflineStatusBanner";
import { notifyTrackAction } from "../components/TrackActionFeedback";
import { NewReleasesShelf } from "../views/NewReleasesView";
import { useDiscoveryPlayback } from "../hooks/useDiscoveryPlayback";
import { useCollectionDownloadStatus } from "../hooks/useOfflineDownloadStatus";
import { useShelfTasteRevision } from "../hooks/useShelfTasteRevision";
import { useHomeFormatBadges } from "../hooks/useHomeFormatBadges";
import { useMobileLayout } from "../components/Layout/MobileNavigation";
import { getAlbum, getAlbums, getArtists, getRecentlyAddedSongs, getRecommendations, LISTENING_ACTIVITY_CHANGED_EVENT } from "../api/musicdeck";
import { artistOverviewQueryClient, libraryCatalogQueryKey } from "../api/artistOverviewQuery";
import { getRecentlyPlayedPlaylists } from "../api/playlists";
import { useAuth } from "../context/AuthContext";
import { usePlayer } from "../context/PlayerContext";
import { offlineDownloadEngine } from "../services/storage/OfflineDownloadEngine";
import { rememberedDownloadOwnerSync } from "../services/storage/offlineIdentity";
import { readHomeMetadataCache, writeHomeMetadataCache } from "../services/storage/homeMetadataCache";
import { getVisualActivity, startVisualPolling } from "../services/visualActivity";
import { toUnifiedTrack } from "../types/track";
import { toAlbumRouteIdFromApiId, toTrackAlbumRouteId } from "../utils/idResolver";
import { uniqueTracks } from "../utils/uniqueTracks";


const HERO_LIMIT = 6;
const ALBUM_LIMIT = 7;
const TRACK_LIMIT = 6;
const DISCOVERY_LIMIT = 2 * ALBUM_LIMIT;

function displayName(profile) {
  return profile?.displayName || profile?.username || "there";
}

function recommendationSectionItems(result, sectionId, limit = null) {
  const sections = result?.sections || [];
  const matched = sections.find((section) => section?.id === sectionId);
  const items = matched
    ? (matched.items || [])
    : sections.some((section) => section?.id === "discover" || section?.id === "forgotten-favorites")
      ? []
      : sections.flatMap((section) => section?.items || []);
  return limit == null ? items : uniqueTracks(items, limit);
}

function uniqueShelf(items) {
  const seen = new Set();
  const shelf = [];
  for (const item of items) {
    if (!item || seen.has(String(item.id))) continue;
    seen.add(String(item.id));
    shelf.push(item);
    if (shelf.length === ALBUM_LIMIT) break;
  }
  return shelf;
}

function discoveryAlbums(tracks, fallback) {
  const byId = new Map(fallback.map((album) => [String(album.id), album]));
  const ranked = tracks.flatMap((track) => {
    const id = track.metadata?.albumId ?? track.albumId;
    if (!id || track.source?.kind === "external") return [];
    const album = byId.get(String(id));
    if (album) return [album];
    if (!track.album) return [];
    return [{
      id: String(id), name: track.album, artist: track.artist, artistId: track.artistId,
      coverArt: track.coverArt, coverUrl: track.coverUrl,
    }];
  });
  return uniqueShelf([...ranked, ...fallback]);
}

function toOfflinePlayableTrack(manifest) {
  return {
    ...manifest.track,
    id: manifest.track_id,
    offlineOnly: true,
    availability: { libraryAvailable: true },
    source: { kind: "library" },
  };
}

function initialShelfState(offlineMode, cachedItems) {
  const items = Array.isArray(cachedItems) ? cachedItems : [];
  if (offlineMode || items.length) return { items, loading: false, error: null };
  return { items: [], loading: true, error: null };
}

function SectionHeader({ id, title, to, action = "See all" }) {
  return (
    <div className="home-section-header">
      <h2 id={id}>{title}</h2>
      {to && <Link className="see-all" to={to}>{action}</Link>}
    </div>
  );
}

function SectionSkeleton({ variant, count }) {
  const shelf = variant === "albums" ? " explore-album-row" : variant === "artists" ? " explore-artist-row" : "";
  const className = `home-skeleton-grid home-skeleton-grid--${variant}${shelf}`;
  const placeholders = Array.from({ length: count }, (_, index) => <span className="home-skeleton" key={index} />);
  return shelf
    ? <ShelfCarousel className={className} label="Loading section" controls={false}>{placeholders}</ShelfCarousel>
    : <div className={className} aria-label="Loading section">{placeholders}</div>;
}

function HomeTracks({ tracks, className = "", ...props }) {
  const songs = useMemo(() => tracks.map((song) => toUnifiedTrack(song, "home")), [tracks]);
  const showQualityBadge = useHomeFormatBadges();
  return <DiscoveryTrackList tracks={songs} className={`home-track-list ${className}`} showQualityBadge={showQualityBadge} {...props} />;
}

function CompactTrackList({ title, id, tracks, loading, error, onPlay, to, mobile, soundcloud, offlineMode = false }) {
  return (
    <section className="home-track-panel" aria-labelledby={id}>
      <SectionHeader id={id} title={title} to={to} />
      {loading ? <SectionSkeleton variant="tracks" count={mobile ? MOBILE_DISCOVERY_TRACK_LIMIT : TRACK_LIMIT} /> : error ? (
        <p className="home-section-state">{error}</p>
      ) : tracks.length ? (
        <HomeTracks tracks={tracks} onPlay={onPlay} listId={id} mobile={mobile} soundcloud={soundcloud} />
      ) : <p className="home-section-state">{offlineMode ? "Cached metadata unavailable offline." : "Nothing to show yet."}</p>}
    </section>
  );
}

function ArtistShelf({ id, title, artists, loading, error, to, artistState, offlineMode = false }) {
  return (
    <section className="home-section" aria-labelledby={id}>
      <SectionHeader id={id} title={title} to={to} />
      {loading ? <SectionSkeleton variant="artists" count={ALBUM_LIMIT} /> : error ? (
        <p className="home-section-state">{error}</p>
      ) : artists.length ? (
        <ShelfCarousel className="explore-artist-row" label={title} artworkSelector=".explore-artist-image">
          {artists.map((artist) => <DiscoveryArtistCard key={artist.id} artist={artist}
            playbackState={artistState(artist)} />)}
        </ShelfCarousel>
      ) : <p className="home-section-state">{offlineMode ? "Cached artists unavailable offline." : "No artists to show yet."}</p>}
    </section>
  );
}

function RecentPlaylistCard({ playlist, offlineMode }) {
  const offlineStatus = useCollectionDownloadStatus(
    "playlist",
    playlist.isSmart ? undefined : playlist.id,
    playlist.songCount,
  );
  const offlineUnavailable = offlineMode && (playlist.isSmart || offlineStatus.downloaded === 0);

  return (
    <li>
      <Link
        className={`home-playlist-card${offlineUnavailable ? " is-offline-unavailable" : ""}`}
        to={`/${playlist.isSmart ? "smart-playlist" : "playlist"}/${encodeURIComponent(playlist.id)}`}
        data-offline-unavailable={offlineUnavailable ? "true" : undefined}
      >
        <span className="home-playlist-cover" aria-hidden="true">
          <PlaylistCover playlist={playlist} size={320} />
        </span>
        <span className="offline-metadata">
          {!playlist.isSmart && <CollectionOfflineBadge kind="playlist" id={playlist.id} trackCount={playlist.songCount} />}
          <span className="explore-card-name offline-metadata-text">{playlist.name}</span>
        </span>
      </Link>
    </li>
  );
}

function useRecentlyPlayedPlaylists(owner, offlineMode) {
  const [playlists, setPlaylists] = useState(() => (
    readHomeMetadataCache(owner)?.recentPlaylists ?? []
  ));
  const [loading, setLoading] = useState(Boolean(owner && !offlineMode));
  const [error, setError] = useState(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (offlineMode || !owner) {
      setLoading(false);
      setError(null);
      const cached = readHomeMetadataCache(owner)?.recentPlaylists;
      if (Array.isArray(cached) && cached.length) {
        setPlaylists((current) => (current.length ? current : cached));
      }
      return undefined;
    }

    let pending;
    function load() {
      if (!getVisualActivity()) return;
      pending?.abort();
      const controller = new AbortController();
      pending = controller;
      setLoading(true);
      setError(null);
      getRecentlyPlayedPlaylists(controller.signal).then((items) => {
        if (!controller.signal.aborted) {
          setPlaylists(items);
          writeHomeMetadataCache(owner, { recentPlaylists: items });
          setLoading(false);
        }
      }).catch(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
          setError("Could not load recently played playlists.");
          setPlaylists((current) => {
            if (current.length) return current;
            const cached = readHomeMetadataCache(owner)?.recentPlaylists;
            return Array.isArray(cached) ? cached : [];
          });
        }
      });
    }

    const events = [LISTENING_ACTIVITY_CHANGED_EVENT, "playlistsChanged", "smartPlaylistsChanged", "online"];
    const stopPolling = startVisualPolling(load, 60_000, { refreshOnWindowFocus: true });
    events.forEach((event) => window.addEventListener(event, load));
    return () => {
      stopPolling();
      pending?.abort();
      events.forEach((event) => window.removeEventListener(event, load));
    };
  }, [owner, offlineMode, revision]);
  return { playlists, loading, error, retry: () => setRevision(value => value + 1) };
}

function OfflineReadyShelf({ mobile, soundcloud, playSong, playQueue }) {
  const snapshot = useSyncExternalStore(offlineDownloadEngine.subscribe, offlineDownloadEngine.getSnapshot);

  const verifiedManifests = useMemo(
    () => (snapshot.tracks || []).filter((track) => track.status === "verified"),
    [snapshot.tracks],
  );

  const verifiedById = useMemo(
    () => new Map(verifiedManifests.map((manifest) => [String(manifest.track_id), manifest])),
    [verifiedManifests],
  );

  const playableTracks = useMemo(
    () => verifiedManifests.map(toOfflinePlayableTrack),
    [verifiedManifests],
  );

  const offlineCollections = useMemo(() => {
    const cards = [];
    const seenAlbumIds = new Set();

    for (const collection of snapshot.collections || []) {
      const tracks = (collection.trackIds || [])
        .map((trackId) => verifiedById.get(String(trackId)))
        .filter(Boolean);
      if (!tracks.length) continue;
      if (collection.kind === "album") {
        seenAlbumIds.add(toAlbumRouteIdFromApiId(collection.id));
      }
      const firstTrack = tracks[0].track;
      cards.push({
        key: `${collection.kind}:${collection.id}`,
        kind: collection.kind,
        id: collection.id,
        name: collection.name || firstTrack.album || "Downloaded",
        subtitle: collection.kind === "playlist"
          ? `${tracks.length} downloaded ${tracks.length === 1 ? "track" : "tracks"}`
          : firstTrack.artist || `${tracks.length} downloaded ${tracks.length === 1 ? "track" : "tracks"}`,
        coverArt: firstTrack.coverArt || null,
        tracks: tracks.map(toOfflinePlayableTrack),
        to: collection.kind === "album"
          ? `/album/${encodeURIComponent(toAlbumRouteIdFromApiId(collection.id))}`
          : collection.kind === "playlist"
            ? `/playlist/${encodeURIComponent(collection.id)}`
            : "/downloads",
      });
    }

    const derivedAlbums = new Map();
    for (const manifest of verifiedManifests) {
      const albumId = toTrackAlbumRouteId(manifest.track);
      if (!albumId || seenAlbumIds.has(albumId)) continue;
      const entry = derivedAlbums.get(albumId) || {
        key: `album:${albumId}`,
        kind: "album",
        id: albumId,
        name: manifest.track.album || "Downloaded album",
        subtitle: manifest.track.artist || "Offline Ready",
        coverArt: manifest.track.coverArt || null,
        tracks: [],
        to: `/album/${encodeURIComponent(albumId)}`,
      };
      entry.tracks.push(toOfflinePlayableTrack(manifest));
      derivedAlbums.set(albumId, entry);
    }

    return [...cards, ...derivedAlbums.values()].slice(0, ALBUM_LIMIT);
  }, [snapshot.collections, verifiedById, verifiedManifests]);

  function playAllDownloaded() {
    if (!playableTracks.length) return;
    playQueue(playableTracks, 0, {
      type: "downloads",
      id: "device",
      name: "Downloads",
      coverArt: null,
    });
  }

  function playCollection(collection) {
    if (!collection.tracks.length) return;
    playQueue(collection.tracks, 0, {
      type: collection.kind === "album" ? "album" : collection.kind === "playlist" ? "playlist" : "downloads",
      id: collection.id,
      name: collection.name,
      coverArt: collection.coverArt,
    });
  }

  return (
    <section className="home-section home-offline-ready" aria-labelledby="offline-ready-title">
      <div className="home-section-header">
        <div className="home-offline-heading-group">
          <h2 id="offline-ready-title">Downloaded</h2>
          <span className="home-offline-ready-pill">Offline Ready</span>
        </div>
        <div className="home-offline-heading-actions">
          {playableTracks.length > 0 && (
            <button type="button" className="home-offline-play-all" onClick={playAllDownloaded}>
              <span aria-hidden="true">▶</span> Play all
            </button>
          )}
          <Link className="see-all" to="/downloads">See all</Link>
        </div>
      </div>

      {!playableTracks.length ? (
        <p className="home-section-state">
          No verified downloads on this device yet. Open <Link to="/downloads">Downloads</Link> to manage offline music.
        </p>
      ) : (
        <>
          {offlineCollections.length > 0 && (
            <ShelfCarousel className="explore-album-row home-offline-collection-row" label="Offline Ready collections" artworkSelector=".home-offline-collection-art">
              {offlineCollections.map((collection) => (
                <article key={collection.key} className="explore-album home-offline-collection-card">
                  <div className="explore-album-image home-offline-collection-art">
                    <Link to={collection.to} aria-label={`Open ${collection.name}`}>
                      <span className="explore-artwork">
                        <span className="explore-artwork-fallback" aria-hidden="true">
                          {collection.name.slice(0, 1).toUpperCase()}
                        </span>
                      </span>
                    </Link>
                    <button
                      type="button"
                      className="explore-album-play"
                      aria-label={`Play ${collection.name}`}
                      onClick={() => playCollection(collection)}
                    >
                      ▶
                    </button>
                  </div>
                  <div className="explore-album-caption">
                    <Link className="explore-card-name" to={collection.to}>{collection.name}</Link>
                    <span className="explore-card-subtitle offline-metadata">
                      <CollectionOfflineBadge kind={collection.kind} id={collection.id} trackCount={collection.tracks.length} />
                      <span className="offline-metadata-text">{collection.subtitle}</span>
                    </span>
                  </div>
                </article>
              ))}
            </ShelfCarousel>
          )}
          <HomeTracks
            tracks={playableTracks.slice(0, TRACK_LIMIT)}
            onPlay={playSong}
            listId="offline-ready-tracks"
            mobile={mobile}
            showArtwork
            soundcloud={soundcloud}
          />
        </>
      )}
    </section>
  );
}

function Home({ soundcloud = false }) {
  const auth = useAuth();
  const owner = auth?.session?.id;
  const activeOwner = owner ? String(owner) : (auth?.offlineOwner ?? rememberedDownloadOwnerSync());
  return <HomeContent key={JSON.stringify(libraryCatalogQueryKey(activeOwner))} auth={auth}
    activeOwner={activeOwner} soundcloud={soundcloud} />;
}

function HomeContent({ auth, activeOwner, soundcloud }) {
  const player = usePlayer();
  const { playSong, playQueue, currentSong, isPlaying, togglePlay } = player;
  const { session, offlineProfile, isReconnecting, retrySession } = auth || {};
  const accountId = session?.id;
  const online = useOnlineStatus();
  const offlineMode = useIsOfflineMode();
  const isMobile = useMobileLayout();
  const recentPlaylistHistory = useRecentlyPlayedPlaylists(activeOwner, offlineMode);
  const { albumState, artistState } = useDiscoveryPlayback(currentSong, isPlaying, isMobile);

  const greetingProfile = session || offlineProfile;
  const tasteRevision = useShelfTasteRevision(activeOwner);
  const previousTasteRevision = useRef(tasteRevision);
  const initialCache = useMemo(() => readHomeMetadataCache(activeOwner, tasteRevision), [activeOwner, tasteRevision]);

  const [recentAlbums, setRecentAlbums] = useState(() => initialShelfState(offlineMode, initialCache?.recentAlbums));
  const [recentTracks, setRecentTracks] = useState(() => initialShelfState(offlineMode, initialCache?.recentTracks));
  const [discoverTracks, setDiscoverTracks] = useState(() => initialShelfState(offlineMode, initialCache?.discoverTracks));
  const [discoverAlbums, setDiscoverAlbums] = useState(() => initialShelfState(offlineMode, initialCache?.discoverAlbums));
  const [discoverArtists, setDiscoverArtists] = useState(() => initialShelfState(offlineMode, initialCache?.discoverArtists));
  const [unexploredArtists, setUnexploredArtists] = useState(() => initialShelfState(offlineMode, initialCache?.unexploredArtists));
  const [deepCuts, setDeepCuts] = useState(() => initialShelfState(offlineMode, initialCache?.deepCuts));

  async function playAlbum(album) {
    if (offlineMode) {
      const targetAlbumId = toAlbumRouteIdFromApiId(album.localAlbumId || album.id);
      const offlineSongs = offlineDownloadEngine.getSnapshot().tracks
        .filter((manifest) => manifest.status === "verified" && toTrackAlbumRouteId(manifest.track) === targetAlbumId)
        .map(toOfflinePlayableTrack);
      if (offlineSongs.length) {
        playQueue(offlineSongs, 0, {
          type: "album",
          id: album.id,
          name: album.name,
          coverArt: album.coverArt || null,
        });
      } else {
        notifyTrackAction("This album isn't downloaded for offline playback.");
      }
      return;
    }

    try {
      const result = await getAlbum(album.id);
      const albumSongs = result?.song || [];
      if (albumSongs.length) playQueue(albumSongs, 0, {
        type: "album", id: result.id || album.id, name: result.name || album.name,
        coverArt: result.coverArt || album.coverArt || null,
      });
    } catch (error) {
      console.error("Could not play album:", error);
    }
  }

  useEffect(() => {
    if (offlineMode) {
      const cached = readHomeMetadataCache(activeOwner, tasteRevision);
      const hydrate = (setter, key) => {
        const items = cached?.[key];
        setter((current) => ({
          items: current.items.length ? current.items : (Array.isArray(items) ? items : []),
          loading: false,
          error: null,
        }));
      };
      hydrate(setRecentAlbums, "recentAlbums");
      hydrate(setRecentTracks, "recentTracks");
      hydrate(setDiscoverTracks, "discoverTracks");
      hydrate(setDiscoverAlbums, "discoverAlbums");
      hydrate(setDiscoverArtists, "discoverArtists");
      hydrate(setUnexploredArtists, "unexploredArtists");
      hydrate(setDeepCuts, "deepCuts");
      return undefined;
    }

    let cancelled = false;
    if (previousTasteRevision.current !== tasteRevision) {
      previousTasteRevision.current = tasteRevision;
      // Do not display recommendations from a known older taste revision while
      // fetching new ones. Local catalog/history shelves remain independent.
      const cached = readHomeMetadataCache(activeOwner, tasteRevision);
      setDiscoverTracks(initialShelfState(false, cached?.discoverTracks));
      setDiscoverAlbums(initialShelfState(false, cached?.discoverAlbums));
      setDiscoverArtists(initialShelfState(false, cached?.discoverArtists));
      setDeepCuts(initialShelfState(false, cached?.deepCuts));
    }

    function load(setter, cacheKey, loader, message) {
      loader()
        .then((items) => {
          if (!cancelled) {
            setter({ items, loading: false, error: null });
            writeHomeMetadataCache(activeOwner, { [cacheKey]: items }, tasteRevision);
          }
        })
        .catch((error) => {
          if (!cancelled) {
            const cached = readHomeMetadataCache(activeOwner, tasteRevision)?.[cacheKey];
            setter((current) => {
              if (current.items.length) return { ...current, loading: false, error: null };
              if (Array.isArray(cached) && cached.length) return { items: cached, loading: false, error: null };
              return { items: [], loading: false, error: error.message || message };
            });
          }
        });
    }

    function catalogRead(key, queryFn, extraKey = []) {
      if (accountId == null) return queryFn({});
      return artistOverviewQueryClient.fetchQuery({
        queryKey: [...libraryCatalogQueryKey(accountId), key, ...extraKey], queryFn,
        ...(key === "home-recommendations" ? { staleTime: query => query.state.data?.degraded ? 0 : 30_000 } : {}),
      });
    }

    const recent = catalogRead("home-albums", ({ signal }) => getAlbums(ALBUM_LIMIT, signal))
      .then((albums) => uniqueShelf(albums));
    const recentAdded = catalogRead("home-recent-tracks", () => getRecentlyAddedSongs(TRACK_LIMIT))
      .then((tracks) => uniqueTracks(tracks, TRACK_LIMIT));
    const artists = catalogRead("home-artists", ({ signal }) => getArtists(signal, { limit: 50 }));
    const recommendations = catalogRead("home-recommendations", () =>
      getRecommendations(["discover", "forgotten-favorites"], DISCOVERY_LIMIT), [tasteRevision],
    );
    const discovery = recommendations.then((data) => recommendationSectionItems(data, "discover"));

    load(setRecentAlbums, "recentAlbums", () => recent, "Could not load recently added albums.");
    load(setRecentTracks, "recentTracks", () => recentAdded, "Could not load recently added songs.");
    load(setDiscoverTracks, "discoverTracks", async () => uniqueTracks(await discovery, TRACK_LIMIT), "Could not load discovery tracks.");
    load(setDiscoverAlbums, "discoverAlbums", async () => {
      const [profile, catalog] = await Promise.allSettled([discovery, recent]);
      const albums = discoveryAlbums(profile.status === "fulfilled" ? profile.value : [],
        catalog.status === "fulfilled" ? catalog.value : []);
      if (!albums.length && catalog.status === "rejected") throw catalog.reason;
      return albums;
    }, "Could not load discovery albums.");
    load(setDiscoverArtists, "discoverArtists", async () => {
      const [catalog, tracks] = await Promise.all([artists, discovery.catch(() => [])]);
      const byId = new Map(catalog.map((artist) => [String(artist.id), artist]));
      const ranked = tracks.map((track) => byId.get(String(track.metadata?.artistId ?? track.artistId)));
      return uniqueShelf([...ranked, ...catalog]);
    }, "Could not load discovery artists.");
    load(setUnexploredArtists, "unexploredArtists", async () => (await artists).slice().sort((left, right) => (left.playCount || 0) - (right.playCount || 0)).slice(0, ALBUM_LIMIT), "Could not load unexplored artists.");
    load(setDeepCuts, "deepCuts", async () => recommendationSectionItems(await recommendations, "forgotten-favorites", TRACK_LIMIT), "Could not load deep cuts.");

    return () => {
      cancelled = true;
    };
  }, [accountId, activeOwner, offlineMode, tasteRevision]);

  const recentSongs = <CompactTrackList id="recent-tracks-title" title="Recently Added Songs"
    tracks={recentTracks.items} loading={recentTracks.loading} error={recentTracks.error}
    onPlay={playSong} to="/library/tracks" mobile={isMobile} soundcloud={soundcloud} offlineMode={offlineMode} />;

  return (
    <div className={`home-page home-hero-gradient${offlineMode ? " is-offline-mode" : ""}`}>
      <LightHero
        className="home-greeting"
        eyebrow="MusicDeck"
        title={`Welcome back, ${displayName(greetingProfile)}`}
      />

      {offlineMode && (
        <div className="home-offline-bar" role="status" aria-live="polite">
          <span className="home-offline-pill">
            <span className="offline-status-dot" aria-hidden="true" />
            {online && isReconnecting ? "Offline · Reconnecting" : "Offline"}
          </span>
          <span className="home-offline-summary">
            Showing downloaded music and cached shelves.
          </span>
          <div className="home-offline-actions">
            <Link className="home-offline-link" to="/downloads">Downloads</Link>
            {typeof retrySession === "function" && (
              <button type="button" className="home-offline-retry" onClick={() => retrySession()}>
                Retry
              </button>
            )}
          </div>
        </div>
      )}

      {offlineMode && (
        <OfflineReadyShelf
          mobile={isMobile}
          soundcloud={soundcloud}
          playSong={playSong}
          playQueue={playQueue}
        />
      )}

      <JumpBackIn player={player} offlineMode={offlineMode}
        recentPlaylists={recentPlaylistHistory.playlists} playlistLoading={recentPlaylistHistory.loading}
        playlistError={recentPlaylistHistory.error} retryPlaylists={recentPlaylistHistory.retry}
        renderTracks={tracks => <HomeTracks tracks={tracks} onPlay={(track, index) => {
          if (currentSong && String(track.id) === String(currentSong.id)) togglePlay();
          else playSong(track, index);
        }} listId="continue" className="home-continue-grid" showArtwork compactTile={isMobile} soundcloud={soundcloud} />}
        renderLoading={() => <SectionSkeleton variant="tracks" count={HERO_LIMIT} />}
        renderPlaylistHistory={playlists => <div className="home-recent-playlist-history">
          <ShelfCarousel as="ul" className="explore-album-row home-playlist-row" label="Recently Played Playlists" artworkSelector=".home-playlist-cover">
            {playlists.map(playlist => <RecentPlaylistCard key={playlist.id} playlist={playlist} offlineMode={offlineMode} />)}
          </ShelfCarousel>
        </div>} />

      {(!offlineMode || recentTracks.items.length > 0 || discoverTracks.items.length > 0) && (
        <section className="home-section home-discovery-split" aria-label="Track discovery">
          {(!offlineMode || discoverTracks.items.length > 0) && (
            <CompactTrackList id="discover-tracks-title" title="Discover Tracks" tracks={discoverTracks.items} loading={discoverTracks.loading}
              error={discoverTracks.error} onPlay={playSong} to="/explore" mobile={isMobile} soundcloud={soundcloud} offlineMode={offlineMode} />
          )}
          {(!offlineMode || recentTracks.items.length > 0) && recentSongs}
        </section>
      )}
      {(!offlineMode || recentAlbums.items.length > 0) && (
        <section className="home-section" aria-labelledby="recent-albums-title">
          <SectionHeader id="recent-albums-title" title="Recently Added Albums" to="/library/albums" />
          {recentAlbums.loading ? <SectionSkeleton variant="albums" count={ALBUM_LIMIT} /> : recentAlbums.error ? (
            <p className="home-section-state">{recentAlbums.error}</p>
          ) : (
            <ShelfCarousel className="explore-album-row" label="Recently Added Albums" artworkSelector=".explore-album-image">
              {recentAlbums.items.map((album) => {
                const playbackState = albumState(album);
                return <DiscoveryAlbumCard key={album.id} album={album} inlinePlay={isMobile}
                  playbackState={playbackState} onPlay={playbackState ? togglePlay : playAlbum} />;
              })}
            </ShelfCarousel>
          )}
        </section>
      )}

      {(!offlineMode || discoverArtists.items.length > 0) && (
        <ArtistShelf id="discover-artists-title" title="Discover Artists" artists={discoverArtists.items} loading={discoverArtists.loading} error={discoverArtists.error} to="/explore"
          artistState={artistState} offlineMode={offlineMode} />
      )}

      {(!offlineMode || discoverAlbums.items.length > 0) && (
        <section className="home-section" aria-labelledby="discover-albums-title">
          <SectionHeader id="discover-albums-title" title="Discover Albums" to="/explore" action="Discover" />
          {discoverAlbums.loading ? <SectionSkeleton variant="albums" count={ALBUM_LIMIT} /> : discoverAlbums.error ? (
            <p className="home-section-state">{discoverAlbums.error}</p>
          ) : (
            <ShelfCarousel className="explore-album-row" label="Discover Albums" artworkSelector=".explore-album-image">
              {discoverAlbums.items.map((album) => (
                <DiscoveryAlbumCard key={album.id} album={album} onPlay={playAlbum} />
              ))}
            </ShelfCarousel>
          )}
        </section>
      )}

      {(!offlineMode || unexploredArtists.items.length > 0) && (
        <ArtistShelf id="unexplored-artists-title" title="Unexplored Artists" artists={unexploredArtists.items} loading={unexploredArtists.loading} error={unexploredArtists.error} to="/library/artists"
          artistState={artistState} offlineMode={offlineMode} />
      )}

      {(!offlineMode || deepCuts.items.length > 0) && (
        <section className="home-section" aria-labelledby="deep-cuts-title">
          <SectionHeader id="deep-cuts-title" title="Try Something Different" to="/library/tracks" action="More tracks" />
          {deepCuts.loading ? <SectionSkeleton variant={isMobile ? "tracks" : "deep-cuts"} count={isMobile ? MOBILE_DISCOVERY_TRACK_LIMIT : TRACK_LIMIT} /> : deepCuts.error ? (
            <p className="home-section-state">{deepCuts.error}</p>
          ) : deepCuts.items.length ? (
            <HomeTracks tracks={deepCuts.items} onPlay={playSong} listId="deep-cuts" className="home-deep-cuts"
              mobile={isMobile} soundcloud={soundcloud} />
          ) : <p className="home-section-state">Keep listening to uncover deep cuts from your library.</p>}
        </section>
      )}
      {!offlineMode && <NewReleasesShelf />}
    </div>
  );
}

export default Home;
