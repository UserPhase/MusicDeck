import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { getAlbum, getSmartPlaylistTracks } from "../api/musicdeck";
import { getPlaylist } from "../api/playlists";
import { useMediaSessions } from "../hooks/useMediaSessions";
import { resumeTrackIndex } from "../services/mediaSessions";
import { toTrackAlbumRouteId } from "../utils/idResolver";
import { uniqueTracks } from "../utils/uniqueTracks";
import { DiscoveryArtwork } from "./DiscoveryCards";
import PlaylistCover from "./PlaylistCover";
import { resumeTime } from "./ContinueListeningRow";
import FloatingPanel from "./ui/FloatingPanel";
import TrackMenuItem from "./ui/TrackMenuItem";
import "../styles/media-sessions.css";

const COLLECTION_LIMIT = 8;
const TRACK_LIMIT = 6;
const keyFor = (type, id) => `${type}:${id}`;

// Collection details are fetched only after an explicit play/resume action.
// Use revision-bound windows, rather than treating a truncated playlist as complete.
async function readPlaylist(id, signal) {
  const first = await getPlaylist(id, signal, { cache: "no-store", window: { limit: 200 } });
  if (!first) throw new Error("This playlist is no longer available.");
  const tracks = [...(first.entry || [])];
  let next = first.window?.nextOffset;
  while (next != null) {
    if (signal.aborted) return null;
    const offset = next;
    const page = await getPlaylist(id, signal, { cache: "no-store", window: {
      offset, limit: 200, editRevision: first.editRevision, sharingRevision: first.sharingRevision,
    } });
    if (!page || page.id !== first.id || page.songCount !== first.songCount ||
        page.editRevision !== first.editRevision || page.sharingRevision !== first.sharingRevision ||
        page.window?.offset !== offset || !page.entry?.length ||
        (page.window.nextOffset != null && page.window.nextOffset !== offset + page.entry.length)) {
      throw new Error("The playlist changed while loading. Try again.");
    }
    tracks.push(...page.entry);
    next = page.window.nextOffset;
  }
  if (Number.isInteger(first.songCount) && tracks.length !== first.songCount) {
    throw new Error("Could not load the complete playlist. Try again.");
  }
  return { ...first, tracks };
}

async function readSmartPlaylist(id, signal) {
  // Match the existing smart-playlist playback limit. Never silently queue a
  // truncated selection if the server advertises more than this supported limit.
  const tracks = [];
  let total = null;
  while (total === null || tracks.length < total) {
    if (signal.aborted) return null;
    const page = await getSmartPlaylistTracks(id, tracks.length, 500, signal);
    if (!page.refreshedAt || (total !== null && total !== page.total)) {
      throw new Error("The smart playlist is being refreshed. Try again.");
    }
    total = page.total;
    if (total > 5000) throw new Error("Open this smart playlist to play its large collection.");
    if (!page.tracks.length) break;
    tracks.push(...page.tracks);
  }
  if (tracks.length !== total || new Set(tracks.map(track => String(track.id))).size !== tracks.length) {
    throw new Error("The smart playlist changed while loading. Try again.");
  }
  return { tracks: tracks.map(track => ({ ...track, tastePlaylistId: id })) };
}

function buildCards(checkpoints, recentPlaylists, recentlyPlayed, currentSong, currentContext, offlineMode) {
  const albums = new Map();
  const tracks = [];
  const currentCollection = currentContext && ["album", "playlist"].includes(currentContext.type);
  const currentStandalone = currentSong && !currentCollection && !currentSong.external && currentSong.source?.kind !== "external";
  for (const track of recentlyPlayed || []) {
    if (!track?.id || track.external || track.source?.kind === "external") continue;
    const id = toTrackAlbumRouteId(track);
    if (id && track.album && !id.startsWith("external_")) {
      if (!albums.has(id)) albums.set(id, { type: "album", id, name: track.album, artist: track.artist, coverArt: track.coverArt, coverUrl: track.coverUrl });
    } else tracks.push(track);
  }
  const playlists = recentPlaylists.map(playlist => ({ ...playlist, type: "playlist", id: String(playlist.id) }));
  if (offlineMode) return {
    cards: [], moreCards: [], fallback: uniqueTracks([...(currentStandalone ? [currentSong] : []), ...(recentlyPlayed || [])], TRACK_LIMIT),
    morePlaylists: playlists,
  };
  const playlistById = new Map(playlists.map(playlist => [playlist.id, playlist]));
  const cards = [];
  const seen = new Set();
  const cardLimit = currentStandalone ? COLLECTION_LIMIT - 1 : COLLECTION_LIMIT;
  const add = card => {
    const key = keyFor(card.type, card.id);
    if (!seen.has(key)) {
      cards.push({ ...card, key });
      seen.add(key);
    }
  };
  // Real unfinished checkpoints take precedence over recent collections.
  if (currentCollection && currentSong && currentContext.id && !currentSong.external && currentSong.source?.kind !== "external") {
    const type = currentContext.type;
    const id = String(currentContext.id);
    const metadata = type === "album" ? albums.get(id) : playlistById.get(id);
    add({ ...metadata, type, id, name: currentContext.name || metadata?.name || currentSong.album || currentSong.title,
      coverArt: currentContext.coverArt || metadata?.coverArt || currentSong.coverArt, active: true });
  }
  for (const checkpoint of checkpoints) {
    const id = String(checkpoint.mediaId);
    const metadata = checkpoint.type === "album" ? albums.get(id) : playlistById.get(id);
    const artworkTrack = checkpoint.type === "album" ? (recentlyPlayed || []).find(track => String(track.id) === checkpoint.trackId) : null;
    add({ coverArt: artworkTrack?.coverArt, artist: artworkTrack?.artist, ...metadata, type: checkpoint.type, id, name: checkpoint.title, checkpoint });
  }
  // Playlist history is already ordered by the server; alternate the two
  // collections so one source of history cannot crowd out the other.
  const recentAlbums = [...albums.values()];
  for (let index = 0; index < Math.max(recentAlbums.length, playlists.length); index++) {
    if (playlists[index]) add(playlists[index]);
    if (recentAlbums[index]) add(recentAlbums[index]);
  }
  const visible = cards.slice(0, cardLimit);
  const fallback = uniqueTracks([...(currentStandalone ? [currentSong] : []), ...tracks], Math.min(TRACK_LIMIT, COLLECTION_LIMIT - visible.length));
  return { cards: visible, fallback, moreCards: cards.slice(cardLimit), morePlaylists: [] };
}

function CollectionTile({ card, isPlaying, busy, onPlay, onToggle, error }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const optionsRef = useRef(null);
  const path = `/${card.isSmart ? "smart-playlist" : card.type}/${encodeURIComponent(card.id)}`;
  const checkpoint = card.checkpoint;
  const paused = card.active && !isPlaying;
  const playing = card.active && isPlaying;
  const action = playing ? "Pause" : paused || checkpoint ? "Resume" : "Play";
  const hasReplay = Boolean(card.active || checkpoint);
  const percent = checkpoint ? Math.min(100, Math.max(0, Math.round(checkpoint.progress * 100))) : 0;
  const detail = [card.isSmart ? "Smart playlist" : card.type === "album" ? "Album" : "Playlist",
    playing ? "Now playing" : paused ? "Paused" : null,
    checkpoint ? `${percent}% complete · Track ${checkpoint.trackIndex + 1} of ${checkpoint.trackCount} · ${resumeTime(checkpoint.positionSeconds)}` : null].filter(Boolean).join(" · ");
  return <article className={`jump-back-in-item${card.active ? " is-current" : ""}`}>
    <div className="jump-back-in-card" onContextMenu={event => {
      if (!hasReplay || busy !== null) return;
      event.preventDefault();
      setMenuOpen(true);
    }}>
      <Link className="jump-back-in-link" to={path} aria-label={card.name} title={`${card.name} · ${detail}`}>
        <span className="jump-back-in-art" aria-hidden="true">
          {card.type === "playlist" ? <PlaylistCover playlist={card} size={160} initialsFallback /> : <DiscoveryArtwork item={card} />}
        </span>
        <span className="jump-back-in-name">{card.name}</span>
      </Link>
      <div className="jump-back-in-actions">
        <button type="button" className="jump-back-in-play" aria-label={`${action} ${card.name}`} title={`${action} ${card.name}`}
          aria-busy={busy === card.key} disabled={busy !== null} onClick={() => card.active ? onToggle() : onPlay(card, Boolean(checkpoint))}>
          {busy === card.key ? <span className="jump-back-in-spinner" aria-hidden="true" /> : playing ?
            <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M8 5h3v14H8zm5 0h3v14h-3z" /></svg> :
            <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M9 5.5v13l10-6.5z" /></svg>}
        </button>
        {hasReplay && <button type="button" className="jump-back-in-options" ref={optionsRef} aria-label={`More options for ${card.name}`}
          aria-haspopup="menu" aria-expanded={menuOpen} disabled={busy !== null} onClick={() => setMenuOpen(open => !open)}>
          <span aria-hidden="true">···</span>
        </button>}
      </div>
      {checkpoint && <span className="jump-back-in-progress" role="img" aria-label={`${percent}% complete`}
        title={detail}><span style={{ width: `${percent}%` }} /></span>}
      {menuOpen && hasReplay && <FloatingPanel anchorRef={optionsRef} onClose={() => setMenuOpen(false)} aria-label={`Options for ${card.name}`}>
        <div className="jump-back-in-menu-detail">{detail}</div>
        <TrackMenuItem role="menuitem" label="Play again" icon="next" disabled={busy !== null} onClick={() => {
          setMenuOpen(false);
          optionsRef.current?.focus();
          onPlay(card, false);
        }} />
      </FloatingPanel>}
    </div>
    {error && <p className="resume-error" role="alert">{error}</p>}
  </article>;
}

export default function JumpBackIn({ player, offlineMode, recentPlaylists, playlistLoading, playlistError,
  retryPlaylists, renderTracks, renderLoading, renderPlaylistHistory }) {
  const { items, loading, error, retry } = useMediaSessions({ active: !offlineMode });
  const { cards, fallback, moreCards, morePlaylists } = useMemo(() => buildCards(items, recentPlaylists,
    player.recentlyPlayed, player.currentSong, player.playbackContext, offlineMode),
  [items, recentPlaylists, player.recentlyPlayed, player.currentSong, player.playbackContext, offlineMode]);
  const [busy, setBusy] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [showAll, setShowAll] = useState(false);
  const pending = useRef(null);
  const playerRef = useRef(player);
  playerRef.current = player;
  useEffect(() => {
    setBusy(null);
    setActionError(null);
    setShowAll(false);
    return () => { pending.current?.abort(); pending.current = null; };
  }, [offlineMode]);

  async function play(card, resume) {
    if (offlineMode || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(card.key);
    setActionError(null);
    try {
      const { id, type, checkpoint, isSmart } = card;
      if (resume && (playerRef.current.isRemotePlayback || playerRef.current.isCasting)) throw new Error("Switch to local playback to resume an exact listening position.");
      const collection = type === "album" ? await getAlbum(id, controller.signal)
        : isSmart ? await readSmartPlaylist(id, controller.signal) : await readPlaylist(id, controller.signal);
      if (controller.signal.aborted) return;
      const songs = type === "album" ? collection?.song : collection?.tracks;
      if (!songs?.length) throw new Error("This collection has no playable tracks.");
      const context = { type, id, name: collection.name || card.name, coverArt: collection.coverArt || card.coverArt || null };
      const activePlayer = playerRef.current;
      if (resume) {
        if (activePlayer.isRemotePlayback || activePlayer.isCasting) throw new Error("Switch to local playback to resume an exact listening position.");
        const index = resumeTrackIndex(checkpoint, songs);
        if (index < 0) throw new Error("The bookmarked track is no longer in this collection. Open it to choose another track.");
        await activePlayer.resumeMedia(songs, index, context, checkpoint.positionSeconds);
      } else if (isSmart) await activePlayer.playQueue(songs, 0);
      else await activePlayer.playQueue(songs, 0, context);
    } catch (failure) {
      if (!controller.signal.aborted) setActionError({ key: card.key, message: failure instanceof Error ? failure.message : "Could not play this collection. Try again." });
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        if (!controller.signal.aborted) setBusy(null);
      }
    }
  }

  const loadingHistory = !offlineMode && (loading || playlistLoading || player.recentHistoryLoading);
  const hasMore = moreCards.length > 0 || morePlaylists.length > 0;
  const renderCards = collectionCards => <div className="jump-back-in-grid">
    {collectionCards.map(card => <CollectionTile key={card.key} card={card} isPlaying={player.isPlaying}
      busy={busy} onPlay={(item, resume) => void play(item, resume)} onToggle={() => playerRef.current.togglePlay()}
      error={actionError?.key === card.key ? actionError.message : null} />)}
  </div>;
  return <section className="home-section home-continue" aria-labelledby="continue-listening-title">
    <div className="home-section-header"><h2 id="continue-listening-title">Jump Back In</h2>
      {hasMore && <button className="see-all jump-back-in-see-all" type="button" aria-expanded={showAll}
        aria-controls="jump-back-in-overflow" onClick={() => setShowAll(value => !value)}>{showAll ? "Show less" : "See all"}</button>}
    </div>
    {cards.length > 0 && renderCards(cards)}
    {fallback.length > 0 && renderTracks(fallback)}
    {!cards.length && !fallback.length && (loadingHistory ? renderLoading() : <p className="home-section-state">Start listening and your recent music will appear here.</p>)}
    {error && <p className="resume-error" role="status">{error} <button type="button" onClick={retry}>Retry listening progress</button></p>}
    {playlistError && <p className="resume-error" role="status">{playlistError} <button type="button" onClick={retryPlaylists}>Retry playlists</button></p>}
    {hasMore && <div id="jump-back-in-overflow" hidden={!showAll}>
      {showAll && moreCards.length > 0 && renderCards(moreCards)}
      {showAll && morePlaylists.length > 0 && renderPlaylistHistory(morePlaylists)}
    </div>}
  </section>;
}
