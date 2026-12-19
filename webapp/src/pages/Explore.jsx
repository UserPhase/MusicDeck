import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { getAlbum, getAlbums, getArtists, getCoverUrl, getPersonalizedDiscovery, getRecentlyAddedSongs } from "../api/musicdeck";
import { artistOverviewQueryClient, libraryCatalogQueryKey } from "../api/artistOverviewQuery";
import { useAuth } from "../context/AuthContext";
import { usePlayer } from "../context/PlayerContext";
import { usePrivacy } from "../context/PrivacyContext";
import { externalDiscoveryService } from "../services/externalDiscovery";
import { resolveTrackPreview } from "../services/resolveTrackPreview";
import { canStreamPreview, trustedPreviewUrl } from "../utils/previewPlayback";
import { extractArtworkColor } from "../utils/extractArtworkColor";
import { toUnifiedTrack } from "../types/track";
import { DiscoveryArtistCard, DiscoveryAlbumCard, DiscoveryArtwork as Artwork, itemLink } from "../components/DiscoveryCards";
import DiscoveryTrackList, { MOBILE_DISCOVERY_TRACK_LIMIT } from "../components/DiscoveryTrackList";
import ExternalAlbumCard from "../components/ExternalAlbumCard";
import LightHero from "../components/Layout/LightHero";
import ShelfCarousel from "../components/ui/ShelfCarousel";
import { useDiscoveryPlayback } from "../hooks/useDiscoveryPlayback";
import { useShelfTasteRevision } from "../hooks/useShelfTasteRevision";
import { useMobileLayout } from "../components/Layout/MobileNavigation";
import { useIsOfflineMode } from "../components/OfflineStatusBanner";

import { toAlbumRouteIdFromApiId } from "../utils/idResolver";
import { uniqueTracks } from "../utils/uniqueTracks";

const SHELF_SIZE = 7;
const TRACK_SIZE = 6;
const EXPLORE_QUERY_STALE_MS = 5 * 60_000;
const feedKeys = ["featured", "popularArtists", "popularAlbums", "popularTracks", "discoverTracks", "discoverArtists", "discoverAlbums"];
const localFeedKeys = ["discoverTracks", "discoverAlbums", "discoverArtists"];
const initialFeeds = () => Object.fromEntries(feedKeys.map((key) => [key, { items: [], loading: true, error: null }]));
const nameOf = (item) => item?.name || item?.title || "Unknown";

function personalizedFeedPatch(data) {
  const fields = { discoverTracks: "tracks", discoverArtists: "artists", discoverAlbums: "albums" };
  return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, {
    items: Array.isArray(data?.[field]) ? data[field] : [],
    loading: false,
    error: null,
    empty: data?.message || `No new ${field === "tracks" ? "songs" : field} are available to discover right now.`,
    notice: key === "discoverTracks" ? data?.message : null,
  }]));
}

function chartsFeedPatch(charts) {
  return {
    featured: { items: Array.isArray(charts?.albums) ? charts.albums.slice(0, 3) : [], loading: false, error: null },
    popularArtists: { items: Array.isArray(charts?.artists) ? charts.artists : [], loading: false, error: null },
    popularAlbums: { items: Array.isArray(charts?.albums) ? charts.albums : [], loading: false, error: null },
    popularTracks: { items: Array.isArray(charts?.tracks) ? charts.tracks : [], loading: false, error: null },
  };
}

function hydrateInitialExploreFeeds(local, baseKey, tasteRevision) {
  const feeds = initialFeeds();
  if (local) {
    const cachedTracks = artistOverviewQueryClient.getQueryData([...baseKey, "explore-local-tracks"]);
    const cachedAlbums = artistOverviewQueryClient.getQueryData([...baseKey, "home-albums"]);
    const cachedArtists = artistOverviewQueryClient.getQueryData([...baseKey, "explore-local-artists"]);
    if (Array.isArray(cachedTracks)) feeds.discoverTracks = { items: cachedTracks, loading: false, error: null };
    if (Array.isArray(cachedAlbums)) feeds.discoverAlbums = { items: cachedAlbums, loading: false, error: null };
    if (Array.isArray(cachedArtists)) feeds.discoverArtists = { items: cachedArtists, loading: false, error: null };
    return feeds;
  }
  const cachedCharts = artistOverviewQueryClient.getQueryData([...baseKey, "explore-external-charts"]);
  const cachedPersonalized = artistOverviewQueryClient.getQueryData([...baseKey, "explore-personalized", tasteRevision]);
  return {
    ...feeds,
    ...(cachedCharts ? chartsFeedPatch(cachedCharts) : {}),
    ...(cachedPersonalized ? personalizedFeedPatch(cachedPersonalized) : {}),
  };
}

function Header({ id, title, subtitle, featured = false }) {
  return <div className={`explore-section-heading${featured ? " explore-section-heading--featured" : ""}`}><div><h2 id={id}>{title}</h2>{subtitle && <p>{subtitle}</p>}</div></div>;
}

function Skeleton({ shape, count }) {
  const className = `explore-skeletons explore-skeletons--${shape}`;
  const placeholders = Array.from({ length: count }, (_, index) => <span className="explore-skeleton" key={index} />);
  return shape === "circles" || shape === "squares"
    ? <ShelfCarousel className={className} label="Loading section" controls={false}>{placeholders}</ShelfCarousel>
    : <div className={className} aria-label="Loading section">{placeholders}</div>;
}

function FeedBody({ feed, shape, count, empty, children }) {
  if (feed.loading) return <Skeleton shape={shape} count={count} />;
  if (feed.error) return <p className="explore-feed-message" role="status">{feed.error}</p>;
  if (!feed.items.length) return <p className="explore-feed-message">{feed.empty || empty}</p>;
  return <>{feed.notice && <p className="explore-feed-message" role="status">{feed.notice}</p>}{children}</>;
}

function ArtistShelf({ id, title, subtitle, feed, artistState }) {
  return <section className="explore-section" aria-labelledby={id}>
    <Header id={id} title={title} subtitle={subtitle} />
    <FeedBody feed={feed} shape="circles" count={SHELF_SIZE} empty="No artists to show yet.">
      <ShelfCarousel className="explore-artist-row" label={title} artworkSelector=".explore-artist-image">{feed.items.slice(0, SHELF_SIZE).map((artist) =>
        <DiscoveryArtistCard key={artist.id} artist={artist} playbackState={artistState(artist)} />
      )}</ShelfCarousel>
    </FeedBody>
  </section>;
}

function isExternalAlbum(album) {
  // Sample placeholders have no real catalog entry to import.
  return Boolean(album?.id && !album.sample && (album.external || album.source?.kind === "external"));
}

function AlbumShelf({ id, title, subtitle, feed, limit = SHELF_SIZE, empty = "No albums to show yet.", mobile, albumState, onPlay, onToggle }) {
  return <section className="explore-section" aria-labelledby={id}>
    <Header id={id} title={title} subtitle={subtitle} />
    <FeedBody feed={feed} shape="squares" count={limit} empty={empty}>
      <ShelfCarousel className="explore-album-row" label={title} artworkSelector=".explore-album-image">{feed.items.slice(0, limit).map((album) => {
        if (!mobile && isExternalAlbum(album)) return <ExternalAlbumCard key={album.id} album={album} onPlay={onPlay} />;
        const playbackState = albumState(album);
        return <DiscoveryAlbumCard key={album.id} album={album} inlinePlay={mobile}
          playbackState={playbackState} onPlay={playbackState ? onToggle : onPlay} />;
      })}</ShelfCarousel>
    </FeedBody>
  </section>;
}

function TrackPanel({ id, title, subtitle, feed, onPlay, mobile, soundcloud }) {
  const tracks = useMemo(() => uniqueTracks(feed.items.map((song) => toUnifiedTrack(song, "explore")), TRACK_SIZE), [feed.items]);
  return <section className="explore-track-panel" aria-labelledby={id}>
    <Header id={id} title={title} subtitle={subtitle} />
    <FeedBody feed={feed} shape="tracks" count={mobile ? MOBILE_DISCOVERY_TRACK_LIMIT : TRACK_SIZE} empty="No songs to show yet.">
      <DiscoveryTrackList tracks={tracks} listId={id} className="explore-track-list" onPlay={onPlay} mobile={mobile} soundcloud={soundcloud} />
    </FeedBody>
  </section>;
}

function ExploreContent({ local = false, soundcloud = false, accountId = null }) {
  const queryBaseKey = useMemo(() => libraryCatalogQueryKey(accountId), [accountId]);
  const tasteRevision = useShelfTasteRevision(accountId);
  const previousTasteRevision = useRef(tasteRevision);
  const [feeds, setFeeds] = useState(() => hydrateInitialExploreFeeds(local, queryBaseKey, tasteRevision));
  const [heroColor, setHeroColor] = useState(null);
  const [actionMessage, setActionMessage] = useState("");
  const [personalizedDiscovery, setPersonalizedDiscovery] = useState(() => {
    const cached = !local
      ? artistOverviewQueryClient.getQueryData([...queryBaseKey, "explore-personalized", tasteRevision])
      : null;
    return cached ? Boolean(cached.personalized) : true;
  });
  const isPersonalized = (feed) => personalizedDiscovery
    && (!feed.items.length || feed.items.some((item) => item.discoveryGroup !== "popular"));
  const discoverySubtitle = (feed) => isPersonalized(feed) ? "Favourite artists and new connections" : "Popular picks to get started";

  const { playSong, playQueue, audioEngine, currentSong, isPlaying, togglePlay } = usePlayer();
  const mobile = useMobileLayout();
  const offlineMode = useIsOfflineMode();
  const { albumState, artistState } = useDiscoveryPlayback(currentSong, isPlaying, mobile);
  const playbackRequest = useRef(0);
  useEffect(() => () => { playbackRequest.current += 1; }, []);

  useEffect(() => {
    if (offlineMode) return undefined;
    let active = true;
    const load = (key, loader) => {
      Promise.resolve().then(loader).then((items) => {
        if (active) setFeeds((previous) => ({ ...previous, [key]: { items: Array.isArray(items) ? items : [], loading: false, error: null } }));
      }).catch((error) => {
        if (active) {
          setFeeds((previous) => {
            if (previous[key]?.items?.length) return { ...previous, [key]: { ...previous[key], loading: false, error: null } };
            return { ...previous, [key]: { items: [], loading: false, error: error.message || "Could not load this section." } };
          });
        }
      });
    };
    if (local) {
      load("discoverTracks", () => artistOverviewQueryClient.fetchQuery({
        queryKey: [...queryBaseKey, "explore-local-tracks"],
        queryFn: () => getRecentlyAddedSongs(MOBILE_DISCOVERY_TRACK_LIMIT),
      }));
      load("discoverAlbums", () => artistOverviewQueryClient.fetchQuery({
        // Home requests this exact same album window; share its account/server
        // scoped cache rather than making another HTTP request on navigation.
        queryKey: [...queryBaseKey, "home-albums"],
        queryFn: ({ signal }) => getAlbums(SHELF_SIZE, signal),
      }));
      load("discoverArtists", () => artistOverviewQueryClient.fetchQuery({
        queryKey: [...queryBaseKey, "explore-local-artists"],
        queryFn: async () => (await getArtists()).slice()
          .sort((left, right) => (left.playCount ?? 0) - (right.playCount ?? 0)).slice(0, SHELF_SIZE),
      }));
      return () => { active = false; };
    }

    const chartsKey = [...queryBaseKey, "explore-external-charts"];
    artistOverviewQueryClient.fetchQuery({
      queryKey: chartsKey,
      staleTime: EXPLORE_QUERY_STALE_MS,
      queryFn: async () => {
        const [featured, artists, albums, tracks] = await Promise.all([
          externalDiscoveryService.getFeatured(),
          externalDiscoveryService.getPopularArtists(),
          externalDiscoveryService.getPopularAlbums(),
          externalDiscoveryService.getPopularTracks(),
        ]);
        return {
          featured: Array.isArray(featured) ? featured : [],
          artists: Array.isArray(artists) ? artists : [],
          albums: Array.isArray(albums) ? albums : [],
          tracks: Array.isArray(tracks) ? tracks : [],
        };
      },
    }).then((charts) => {
      if (!active) return;
      setFeeds((previous) => ({ ...previous, ...chartsFeedPatch(charts) }));
      const tracks = Array.isArray(charts.tracks) ? charts.tracks : [];
      if (tracks.some((track) => !track.previewUrl)) {
        externalDiscoveryService.hydrateMissingPreviews(tracks)
          .then((hydrated) => {
            if (!active) return;
            artistOverviewQueryClient.setQueryData(chartsKey, (current) => (
              current ? { ...current, tracks: hydrated } : current
            ));
            setFeeds((previous) => ({
              ...previous,
              popularTracks: { ...previous.popularTracks, items: hydrated },
            }));
          })
          .catch((error) => {
            console.warn("Could not resolve previews for external chart tracks:", error);
          });
      }
    }).catch((error) => {
      if (!active) return;
      const message = error.message || "Could not load this section.";
      setFeeds((previous) => ({
        ...previous,
        ...Object.fromEntries(["featured", "popularArtists", "popularAlbums", "popularTracks"].map((key) => [
          key,
          previous[key]?.items?.length
            ? { ...previous[key], loading: false, error: null }
            : { items: [], loading: false, error: message },
        ])),
      }));
    });

    return () => { active = false; };
  }, [local, offlineMode, queryBaseKey]);

  useEffect(() => {
    if (local || offlineMode) return undefined;
    let active = true;
    const key = [...queryBaseKey, "explore-personalized", tasteRevision];
    if (previousTasteRevision.current !== tasteRevision) {
      previousTasteRevision.current = tasteRevision;
      const cached = artistOverviewQueryClient.getQueryData(key);
      setPersonalizedDiscovery(cached ? Boolean(cached.personalized) : true);
      setFeeds(previous => ({ ...previous, ...(cached ? personalizedFeedPatch(cached)
        : Object.fromEntries(localFeedKeys.map(name => [name, initialFeeds()[name]]))) }));
    }
    artistOverviewQueryClient.fetchQuery({
      queryKey: key,
      // The server deliberately does not cache degraded discovery results.
      // Keep available items visible but revalidate on the next visit.
      staleTime: query => query.state.data?.degraded ? 0 : EXPLORE_QUERY_STALE_MS,
      queryFn: () => getPersonalizedDiscovery(),
    }).then((data) => {
      if (!active) return;
      setPersonalizedDiscovery(Boolean(data.personalized));
      setFeeds((previous) => ({ ...previous, ...personalizedFeedPatch(data) }));
    }).catch((error) => {
      if (!active) return;
      const message = error.message || "Personalised discovery is temporarily unavailable.";
      setFeeds((previous) => ({
        ...previous,
        ...Object.fromEntries(["discoverTracks", "discoverArtists", "discoverAlbums"].map((key) => [
          key,
          previous[key]?.items?.length
            ? { ...previous[key], loading: false, error: null }
            : { items: [], loading: false, error: message },
        ])),
      }));
    });
    return () => { active = false; };
  }, [local, offlineMode, queryBaseKey, tasteRevision]);

  const leadArtwork = mobile ? null : getCoverUrl(feeds.featured.items[0]?.coverArt, 640);
  useEffect(() => {
    let active = true;
    extractArtworkColor(leadArtwork).then((color) => { if (active) setHeroColor(color); });
    return () => { active = false; };
  }, [leadArtwork]);

  async function playAlbum(album) {
    const request = ++playbackRequest.current;
    const isCurrent = () => request === playbackRequest.current;
    const external = isExternalAlbum(album);
    setActionMessage("");
    try {
      void Promise.resolve(audioEngine?.unlock?.()).catch(() => {});
      if (external) setActionMessage("Loading album previews…");
      const id = toAlbumRouteIdFromApiId(album.localAlbumId || album.id);
      const details = await getAlbum(id);
      if (!isCurrent()) return;
      if (!details.song?.length) throw new Error(`No playable tracks found for ${nameOf(album)}.`);
      let queue = details.song;
      if (external) {
        const inLibrary = song => song.isDownloaded || song.source?.kind === "library" || song.availability?.libraryAvailable;
        const tracks = details.song.map(song => toUnifiedTrack(song, "explore")).map(song =>
          inLibrary(song) || song.source?.kind === "external" ? song
            : { ...song, external: true, source: { kind: "external", count: 0 } });
        const candidates = tracks.filter(song => inLibrary(song) || trustedPreviewUrl(song.previewUrl));
        queue = [];
        for (const [index, song] of candidates.entries()) {
          if (inLibrary(song) || await canStreamPreview(song.previewUrl)) {
            queue = candidates.slice(index);
            break;
          }
          if (!isCurrent()) return;
        }
        if (!queue.length) {
          for (const song of tracks.slice(0, 3)) {
            const previewUrl = await resolveTrackPreview(song, isCurrent);
            if (!isCurrent()) return;
            if (previewUrl) {
              queue = [{ ...song, previewUrl }];
              break;
            }
          }
        }
        if (!queue.length) throw new Error("Preview unavailable for this album. Open it to see the track list.");
      }
      if (!isCurrent()) return;
      setActionMessage("");
      await playQueue(queue, 0, {
        type: "album", id, name: details.name || details.title || nameOf(album),
        coverArt: details.coverArt || album.coverArt || null,
      });
    } catch (error) {
      if (isCurrent()) setActionMessage(error.message || "Could not play this album.");
    }
  }

  async function playTrack(song) {
    const request = ++playbackRequest.current;
    const isCurrent = () => request === playbackRequest.current;
    setActionMessage("");
    const track = toUnifiedTrack(song, "explore");
    try {
      if (!track.external || track.isDownloaded) { await playSong(track); return; }
      void Promise.resolve(audioEngine?.unlock?.()).catch(() => {});
      setActionMessage("Loading preview…");
      const previewUrl = await resolveTrackPreview(track, isCurrent);
      if (!isCurrent()) return;
      if (!previewUrl) throw new Error(`Preview unavailable for ${track.title}.`);
      setActionMessage("");
      await playSong({ ...track, previewUrl, source: track.source?.kind === "external" ? track.source : { kind: "external", count: 0 } });
    } catch (error) {
      if (isCurrent()) setActionMessage(error.message || "Could not play this preview.");
    }
  }

  function toggleAlbumPlayback() {
    playbackRequest.current += 1;
    setActionMessage("");
    togglePlay();
  }

  const albumShelfProps = { mobile, albumState, onPlay: playAlbum, onToggle: toggleAlbumPlayback };

  if (offlineMode) {
    return (
      <div className="explore-page">
        <div className="page-hero-gradient">
          <LightHero className="explore-page-heading" title={soundcloud ? "Feed" : "Discover"} />
        </div>
        <div className="offline-feature-state" role="status">
          <p>You&apos;re offline. Connect to your server to explore new music and recommendations.</p>
          <Link className="offline-feature-link" to="/downloads">Open Downloads</Link>
        </div>
      </div>
    );
  }

  if (local) return <div className="explore-page" data-view-loading={localFeedKeys.some((key) => feeds[key].loading)}>
    <div className="page-hero-gradient">
      <LightHero className="explore-page-heading" title={soundcloud ? "Feed" : "Discover"} />
    </div>
    <p className="explore-local-note">From your library · External discovery is off</p>
    {actionMessage && <p className="explore-action-message" role="status">{actionMessage}</p>}
    <TrackPanel id="explore-local-songs" title="Recently Added Songs" feed={feeds.discoverTracks}
      onPlay={playTrack} mobile={mobile} soundcloud={soundcloud} />
    <AlbumShelf id="explore-local-albums" title="Recently Added Albums" feed={feeds.discoverAlbums} {...albumShelfProps} />
    <ArtistShelf id="explore-local-artists" title="Unexplored Artists" feed={feeds.discoverArtists} artistState={artistState} />
  </div>;

  const discoverSongs = <TrackPanel id="explore-discover-songs" title="Discover Songs" subtitle={discoverySubtitle(feeds.discoverTracks)}
    feed={feeds.discoverTracks} onPlay={playTrack} mobile={mobile} soundcloud={soundcloud} />;

  return <div className="explore-page" data-view-loading={Object.values(feeds).some((feed) => feed.loading)}>
    <div className="page-hero-gradient">
      <LightHero
        className="explore-page-heading"
        eyebrow={mobile || soundcloud ? undefined : "MusicDeck / Discover"}
        title={soundcloud ? "Feed" : mobile ? "Discover" : "Find your next favorite"}
        subtitle={mobile ? undefined : "New music from favourite artists and new connections, alongside Deezer's current charts."}
      />
    </div>
    {actionMessage && <p className="explore-action-message" role="status">{actionMessage}</p>}
    {(mobile || soundcloud) && discoverSongs}

    {mobile ? <AlbumShelf id="explore-featured-title" title="Trending Now / Featured" subtitle="Current chart picks from Deezer"
      feed={feeds.featured} limit={3} empty="Featured albums are unavailable." {...albumShelfProps} /> : (
    <section className="explore-section" aria-labelledby="explore-featured-title">
      <Header id="explore-featured-title" title="Trending Now / Featured" subtitle="Current chart picks from Deezer" featured />
      <FeedBody feed={feeds.featured} shape="hero" count={3} empty="Featured albums are unavailable.">
        <div className="explore-featured-grid" style={{ "--feature-rgb": heroColor || "104 62 148" }}>
          {feeds.featured.items.slice(0, 3).map((album, index) => <article className={`explore-featured-card${index === 0 ? " explore-featured-card--lead" : ""}`} key={album.id}>
            <Artwork item={album} className="explore-featured-image" />
            <div className="explore-featured-copy">
              <span className="explore-featured-kicker">{index === 0 ? "FEATURED ALBUM" : "IN THE SPOTLIGHT"} · DEEZER</span>
              <h3><Link to={itemLink(album, "album")}>{nameOf(album)}</Link></h3><p>{album.artist}</p>
              <div className="explore-featured-actions">
                <button type="button" onClick={() => playAlbum(album)}>▶ <span>Play</span></button>
                <Link to={itemLink(album, "album")}>View album</Link>
              </div>
            </div>
          </article>)}
        </div>
      </FeedBody>
    </section>)}

    <ArtistShelf id="explore-popular-artists" title="Artists Popular Externally" subtitle="Deezer charts" feed={feeds.popularArtists} artistState={artistState} />
    <AlbumShelf id="explore-popular-albums" title="Albums Popular Externally" subtitle="Deezer charts" feed={feeds.popularAlbums} {...albumShelfProps} />
    <div className="explore-pulse" aria-label="The Pulse: track discovery">
      {!mobile && !soundcloud && discoverSongs}
      <TrackPanel id="explore-popular-songs" title="Songs Popular Externally" subtitle="Deezer charts"
        feed={feeds.popularTracks} onPlay={playTrack} mobile={mobile} soundcloud={soundcloud} />
    </div>
    <ArtistShelf id="explore-discover-artists" title="Discover Artists" subtitle={isPersonalized(feeds.discoverArtists) ? "New artists connected to your favourites" : "New artists to explore"} feed={feeds.discoverArtists} artistState={artistState} />
    <AlbumShelf id="explore-discover-albums" title="Discover Albums" subtitle={discoverySubtitle(feeds.discoverAlbums)} feed={feeds.discoverAlbums} {...albumShelfProps} />
  </div>;
}

export default function Explore({ soundcloud = false }) {
  const { canMetadata, policy } = usePrivacy();
  const mobile = useMobileLayout();
  const accountId = useAuth()?.session?.id ?? null;
  const scopeKey = JSON.stringify(libraryCatalogQueryKey(accountId));
  if (!canMetadata && (mobile || soundcloud)) return <ExploreContent key={`local:${scopeKey}`} local soundcloud={soundcloud} accountId={accountId} />;
  if (!canMetadata) return <section className="privacy-banner" role="status">
    <h1>{policy?.localOnly || policy?.enforcedByEnvironment ? "Local-Only Mode Enabled" : "External Discovery Disabled"}</h1>
    <p>{policy?.localOnly || policy?.enforcedByEnvironment ? "Local-Only Mode Enabled. Outbound metadata services are offline." : "Outbound metadata services are disabled by your administrator."}</p>
    <Link to="/albums">Browse your local albums</Link>
  </section>;
  return <ExploreContent key={`external:${scopeKey}`} soundcloud={soundcloud} accountId={accountId} />;
}
