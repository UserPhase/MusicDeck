import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Link } from "react-router-dom";

import {
  getStarred,
} from "../api/musicdeck";
import { deduplicateEquivalentTracks } from "../utils/trackIdentity";

import TrackListHeader from "../components/TrackListHeader";
import { LikedSongsCover } from "../components/PlaylistCover";
import VirtualizedTrackList from "../components/VirtualizedTrackList";
import CollectionDownloadButton from "../components/CollectionDownloadButton";
import FloatingPanel from "../components/ui/FloatingPanel";
import { useMobileLayout } from "../components/Layout/MobileNavigation";
import { useIsOfflineMode } from "../components/OfflineStatusBanner";
import { useAuth } from "../context/AuthContext";
import { offlineDownloadEngine } from "../services/storage/OfflineDownloadEngine";
import { rememberedDownloadOwnerSync } from "../services/storage/offlineIdentity";
import { readCachedLikedTracks, writeCachedLikedTracks } from "../services/storage/offlineLibraryCache";


import {
  usePlayer,
} from "../context/PlayerContext";

const LIKED_PLAYBACK_CONTEXT = {
  type: "collection",
  id: "liked-songs",
  name: "Liked Songs",
  coverArt: null,
};

function Liked() {
  const mobile = useMobileLayout();
  const offlineMode = useIsOfflineMode();
  const auth = useAuth();
  const cacheOwner = auth?.session?.id || auth?.offlineOwner || rememberedDownloadOwnerSync();

  const [
    songs,
    setSongs,
  ] = useState([]);


  const [
    loading,
    setLoading,
  ] = useState(true);


  const [
    error,
    setError,
  ] = useState(null);


  const {
    playContext,
    playQueue,
    addToQueue,
    queueTracks,
    downloadQuality,
    isShuffleEnabled,
    toggleShuffle,
  } = usePlayer();
  const optionsTriggerRef = useRef(null);
  const [showMenu, setShowMenu] = useState(false);

  const handleTrackPlayback = useCallback((song, index) => {
    playContext(songs, index, LIKED_PLAYBACK_CONTEXT);
  }, [playContext, songs]);

  const getSongAt = useCallback((index) => songs[index], [songs]);
  const getSongKey = useCallback((index) => `${songs[index]?.id ?? index}-${index}`, [songs]);


  /*
   * Load liked songs
   */

  useEffect(() => {
    let cancelled = false;

    function buildOfflineLikedFallback() {
      const snapshot = offlineDownloadEngine.getSnapshot();
      const verifiedTracks = (snapshot.tracks || []).filter((manifest) => manifest.status === "verified");
      const byId = new Map(verifiedTracks.map((manifest) => [String(manifest.track_id), manifest]));
      const cached = readCachedLikedTracks(cacheOwner);
      const seen = new Set();
      const list = cached.map((track) => {
        const trackId = String(track.id);
        seen.add(trackId);
        const direct = byId.get(trackId);
        const equivalent =
          !direct && typeof offlineDownloadEngine.findVerifiedDownload === "function"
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
      const favoritesCollection = (snapshot.collections || []).find(
        (item) => item.kind === "favorites",
      );
      for (const trackId of favoritesCollection?.trackIds || []) {
        const key = String(trackId);
        if (seen.has(key)) continue;
        const verified = byId.get(key);
        if (!verified) continue;
        seen.add(key);
        list.push({
          ...verified.track,
          id: verified.track_id,
          offlineOnly: true,
          isDownloaded: true,
          availability: { libraryAvailable: true },
          source: { kind: "library" },
        });
      }
      return deduplicateEquivalentTracks(list);
    }

    async function loadLikedSongs() {

      try {

        setLoading(true);

        setError(null);

        if (offlineMode || navigator.onLine === false) {
          const fallback = buildOfflineLikedFallback();
          if (fallback.length > 0) {
            if (!cancelled) setSongs(fallback);
            return;
          }
        }


        const data =
          await getStarred();


        if (!cancelled) {
          const deduped = deduplicateEquivalentTracks(data || []);
          setSongs(deduped);
          if (cacheOwner) writeCachedLikedTracks(cacheOwner, deduped);
        }

      } catch (err) {

        const fallback = buildOfflineLikedFallback();
        if (fallback.length > 0) {
          if (!cancelled) setSongs(fallback);
          return;
        }

        console.error(
          "Could not load liked songs:",
          err
        );


        if (!cancelled) {
          setError(
            err.message ||
            "Could not load liked songs."
          );
        }

      } finally {

        if (!cancelled) {
          setLoading(false);
        }

      }

    }


    loadLikedSongs();

    return () => {
      cancelled = true;
    };

  }, [cacheOwner, offlineMode]);


  /*
   * Play all liked songs
   */

  function playLikedSongs() {

    if (
      songs.length === 0
    ) {
      return;
    }


    playQueue(
      songs,
      0,
      LIKED_PLAYBACK_CONTEXT
    );

  }


  /*
   * Loading
   */

  if (loading) {

    return (

      <div className="liked-page">

        <div className="loading">
          Loading liked songs...
        </div>

      </div>

    );

  }


  if (offlineMode && !songs.length) {
    return (
      <div className="liked-page">
        <div className="offline-feature-state" role="status">
          <p>You&apos;re offline. Connect to your server to view Liked Songs, or play your saved music in Downloads.</p>
          <Link className="offline-feature-link" to="/downloads">Open Downloads</Link>
        </div>
      </div>
    );
  }

  /*
   * Error
   */

  if (error) {

    return (

      <div className="liked-page">

        <div className="error">
          {error}
        </div>

      </div>

    );

  }


  return (

    <div className="liked-page detail-hero-gradient">


      {/* HEADER */}

      <div className="playlist-header">

        <LikedSongsCover className="playlist-page-cover" />


        <div className="playlist-page-info">

          <div className="playlist-type">
            PLAYLIST
          </div>


          <h1>
            Liked Songs
          </h1>


          <div className="playlist-meta">

            {songs.length}{" "}

            {songs.length === 1
              ? "song"
              : "songs"}

          </div>

        </div>

      </div>


      {/* ACTIONS */}

      <div className="detail-action-row playlist-actions">

        <button
          className="playlist-play"
          onClick={
            playLikedSongs
          }
          disabled={
            songs.length === 0
          }
        >

          ▶

          <span>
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
          ⇄
        </button>

        <CollectionDownloadButton
          tracks={songs}
          quality={downloadQuality}
          label="liked songs"
          collectionId="favorites"
        />

        <div className="playlist-options">
          <button
            type="button"
            className="detail-secondary-action playlist-action"
            ref={optionsTriggerRef}
            aria-label="More options"
            aria-haspopup="menu"
            aria-expanded={showMenu}
            onClick={() => setShowMenu((current) => !current)}
          >
            ⋯
          </button>

          {showMenu && (
            <FloatingPanel
              anchorRef={optionsTriggerRef}
              onClose={() => setShowMenu(false)}
              className="playlist-options-menu"
              role="menu"
            >
              <button
                type="button"
                className="playlist-menu-item"
                role="menuitem"
                disabled={songs.length === 0}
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
            </FloatingPanel>
          )}
        </div>

      </div>


      {/* TRACK LIST */}

      <div className="track-list track-list--mobile" role="table" aria-label="Liked tracks">

        {!mobile && <TrackListHeader />}

        {songs.length === 0 ? (

          <div className="library-empty">
            You haven't liked any songs yet.
          </div>

        ) : (

          <VirtualizedTrackList
            itemCount={songs.length}
            mobile={mobile}
            getItem={getSongAt}
            getItemKey={getSongKey}
            onPlay={handleTrackPlayback}
            hasColumnHeader={!mobile}
            dataKey={`liked-tracks:${songs.length}`}
          />

        )}

      </div>

    </div>

  );

}


export default Liked;
