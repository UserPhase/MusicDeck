import { useLayoutEffect, useRef, useState } from "react";
import { useVisualActivity } from "../hooks/useVisualActivity";
import { usePlaybackDisplayPosition } from "../hooks/usePlaybackDisplayPosition";
import { isDesktopRuntime } from "../services/desktop/desktopRuntime";
import PlayerAudioTools from "./player/PlayerAudioTools";
import TrackArtistLinks from "./TrackArtistLinks";

import {
  usePlayer,
} from "../context/PlayerContext";

import { useAlbumArtwork } from "../hooks/useAlbumArtwork";
import { usePreviewImport } from "../hooks/usePreviewImport";
import { usePrivacy } from "../context/PrivacyContext";

import AudioQualityBadge from "./player/AudioQualityBadge";
import DeviceSelectorButton from "./player/DeviceSelectorButton";
import RemoteVolumeHud from "./RemoteVolumeHud";
import UniversalTrackContextMenu from "./UniversalTrackContextMenu";


export function formatTime(seconds) {

  if (
    seconds === undefined ||
    seconds === null ||
    Number.isNaN(seconds)
  ) {
    return "0:00";
  }


  const minutes =
    Math.floor(seconds / 60);


  const remaining =
    Math.floor(seconds % 60);


  return (
    `${minutes}:` +
    `${remaining
      .toString()
      .padStart(2, "0")}`
  );

}


function paintProgress(element, percent) {
  if (element instanceof HTMLInputElement) element.value = String(percent);
  element.style.setProperty("--range-progress", `${percent}%`);
}

function progressPercent(position, duration) {
  return duration > 0 && Number.isFinite(position) ? Math.min(100, Math.max(0, position / duration * 100)) : 0;
}

function PlayerProgress({ player, compact = false, inline = false, label = "Song progress" }) {
  const { currentSong, isPlaying, isBuffering, isRemotePlayback, duration, isSeekable, seek, readPlaybackPosition } = player;
  const currentTime = usePlaybackDisplayPosition(player);
  const progressRef = useRef(null);
  const isDraggingRef = useRef(false);
  const dragPercentRef = useRef(null);
  const visualActive = useVisualActivity();
  const desktop = isDesktopRuntime();
  const animateProgress = Boolean((!desktop || isRemotePlayback) && visualActive && currentSong && duration > 0 && isPlaying && !isBuffering && readPlaybackPosition);

  useLayoutEffect(() => {
    if (!visualActive || isDraggingRef.current) return;
    const position = (!desktop || isRemotePlayback) && currentSong && readPlaybackPosition ? readPlaybackPosition() : currentTime;
    paintProgress(progressRef.current, progressPercent(position, duration));
  }, [currentSong, currentTime, duration, animateProgress, readPlaybackPosition, visualActive, desktop, isRemotePlayback]);

  // Repaint only the scrubber between media events so the rest of the UI stays idle.
  useLayoutEffect(() => {
    if (!animateProgress) return;
    const progress = progressRef.current;
    let previousPercent;
    let frame;
    const draw = () => {
      if (!isDraggingRef.current) {
        const percent = progressPercent(readPlaybackPosition(), duration);
        if (previousPercent !== percent) {
          paintProgress(progress, percent);
          previousPercent = percent;
        }
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [animateProgress, duration, readPlaybackPosition]);


  if (compact) return <div className="mobile-player-progress" ref={progressRef} aria-hidden="true" />;

  const commitDrag = (element) => {
    if (!isDraggingRef.current) return;
    const target = dragPercentRef.current ?? element.valueAsNumber;
    isDraggingRef.current = false;
    dragPercentRef.current = null;
    if (Number.isFinite(target)) {
      paintProgress(element, target);
      seek(target);
    }
  };

  const cancelDrag = (element) => {
    if (!isDraggingRef.current) return;
    isDraggingRef.current = false;
    dragPercentRef.current = null;
    const position = (!desktop || isRemotePlayback) && currentSong && readPlaybackPosition ? readPlaybackPosition() : currentTime;
    paintProgress(element, progressPercent(position, duration));
  };

  const scrubber = (
    <input
      ref={progressRef}
      type="range"
      min="0"
      max="100"
      step="any"
      defaultValue={0}
      onPointerDown={(event) => {
        isDraggingRef.current = true;
        dragPercentRef.current = event.currentTarget.valueAsNumber;
      }}
      onPointerUp={(event) => commitDrag(event.currentTarget)}
      onPointerCancel={(event) => cancelDrag(event.currentTarget)}
      onBlur={(event) => commitDrag(event.currentTarget)}
      onChange={(event) => {
        const percent = event.currentTarget.valueAsNumber;
        paintProgress(event.currentTarget, percent);
        if (isDraggingRef.current) {
          dragPercentRef.current = percent;
          return;
        }
        seek(percent);
      }}
      disabled={!currentSong || !(duration > 0) || isSeekable === false}
      className={`progress tactile-slider${inline ? " progress--inline" : ""}`}
      aria-label={label}
    />
  );

  if (inline) return scrubber;

  return (
    <div className="progress-container">
      <span className="time">{formatTime(currentTime)}</span>
      {scrubber}
      <span className="time">{formatTime(duration)}</span>
    </div>
  );
}

export function TrackProgress({ title }) {
  const player = usePlayer();
  return <PlayerProgress player={player} inline label={`Seek ${title}`} />;
}

function LikeButton({ player: { toggleLike, isCurrentSongLiked } }) {
  return (
    <button type="button" className={`heart${isCurrentSongLiked ? " liked" : ""}`}
      onClick={toggleLike} aria-label={isCurrentSongLiked ? "Unlike song" : "Like song"}>
      {isCurrentSongLiked ? "♥" : "♡"}
    </button>
  );
}

function PlayPauseButton({ player: { currentSong, isPlaying, isPreparingPlayback, togglePlay } }) {
  const playLabel = isPreparingPlayback ? "Cancel preparation" : isPlaying ? "Pause" : "Play";
  return (
    <button type="button" className="play-button" onClick={togglePlay} disabled={!currentSong}
      aria-label={playLabel} aria-busy={isPreparingPlayback || undefined}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        {isPreparingPlayback ? <path d="M7 7h10v10H7z" />
          : isPlaying ? <path d="M6 5h4v14H6zm8 0h4v14h-4z" />
          : <path d="M8 4.5v15L20 12z" />}
      </svg>
    </button>
  );
}

export function LyricsPlaybackControls({ player }) {
  return <div className="lyrics-reader-controls" role="group" aria-label="Lyrics playback">
    <PlayPauseButton player={player} />
    <PlayerProgress player={player} />
  </div>;
}

function ShuffleControl({ player: { currentSong, toggleShuffle, isShuffleEnabled } }) {
  return (
    <button type="button" className={`control shuffle-control${isShuffleEnabled ? " active" : ""}`}
      onClick={toggleShuffle} disabled={!currentSong}
      aria-label={isShuffleEnabled ? "Turn off shuffle" : "Turn on shuffle"} aria-pressed={isShuffleEnabled}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M3 7h3.2c1.3 0 2.5.6 3.3 1.6L17 17" />
        <path d="m15 14 3 3-3 3" />
        <path d="M3 17h3.2c1.3 0 2.5-.6 3.3-1.6L11 13" />
        <path d="m15 4 3 3-3 3" />
      </svg>
    </button>
  );
}

function RepeatControl({ player: { currentSong, toggleLoop, isLooping, repeatMode } }) {
  return (
    <button type="button" className={`control loop-control${isLooping ? " active" : ""}`}
      onClick={toggleLoop} disabled={!currentSong}
      aria-label={repeatMode === "all" ? "Repeat queue. Switch to repeat one"
        : repeatMode === "one" ? "Repeat one. Turn off repeat" : "Turn on repeat"}
      aria-pressed={isLooping}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M17 3l4 4-4 4M3 7h18M7 21l-4-4 4-4M21 17H3" />
        {repeatMode === "one" && <path d="M11 11l1-1v5m-1 0h2" />}
      </svg>
    </button>
  );
}

function PlaybackControls({ player, compact = false, includePrevious = false }) {
  const { currentSong, nextSong, previousSong } = player;

  return (
    <div className="control-buttons">
      {!compact && <ShuffleControl player={player} />}
      {(!compact || includePrevious) && (
        <button type="button" className="control skip-control" onClick={previousSong}
          disabled={!currentSong} aria-label="Previous song">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h3v14H5zM19 5 8 12l11 7z" /></svg>
        </button>
      )}
      <PlayPauseButton player={player} />
      <button type="button" className="control skip-control" onClick={nextSong}
        disabled={!currentSong} aria-label="Next song">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 5h3v14h-3zM5 5l11 7-11 7z" /></svg>
      </button>
      {!compact && <RepeatControl player={player} />}
    </div>
  );
}

function MobilePlayer({ hidden = false, mini = false, soundcloud = false, hideDevice = false,
  inert = false, onOpenNowPlaying, nowPlayingButtonRef }) {
  const player = usePlayer();
  const { currentSong, isPlaying, playbackMessage, playbackUnavailable, isPreview } = player;
  const { url: coverUrl, onError: onCoverError } = useAlbumArtwork(currentSong, 56);

  if (!currentSong) {
    return !hidden && playbackMessage ? <div className="player-toast mobile-player-toast" role="status">{playbackMessage}</div> : null;
  }

  return (
    <footer className={`player mobile-player has-current-track${mini || soundcloud || hideDevice ? " mobile-player--minimal" : ""}${soundcloud ? " mobile-player--soundcloud" : ""}${isPlaying ? " is-playing" : ""}`}
      aria-label="Mini player" hidden={hidden} inert={inert || undefined}>
      {playbackMessage && <div className="player-toast" role="status">{playbackMessage}</div>}
      <button type="button" className="mobile-player-track" ref={nowPlayingButtonRef} onClick={onOpenNowPlaying}
        aria-label={currentSong?.title ? `Open Now Playing: ${currentSong.title}` : "Open Now Playing"}
        aria-haspopup={onOpenNowPlaying ? "dialog" : undefined}>
        <span className="now-cover" aria-hidden="true">
          {coverUrl ? <img src={coverUrl} onError={onCoverError} alt="" width="56" height="56" /> : "♫"}
        </span>
        <span className="mobile-player-meta">
          <span className="now-title-text">{currentSong.title || "Unknown title"}</span>
          {!mini && <span className="now-artist">
            {playbackUnavailable ? "Unavailable" : currentSong.artist || "Unknown artist"}
            {!playbackUnavailable && isPreview && " · Preview"}
          </span>}
        </span>
        {!mini && Boolean(onOpenNowPlaying) && <svg className="mobile-player-expand" viewBox="0 0 24 24" aria-hidden="true">
          <path d="m6 15 6-6 6 6" />
        </svg>}
      </button>
      {!mini && !soundcloud && !hideDevice && <div className="player-audio-tools-mobile">
        <DeviceSelectorButton compact />
      </div>}
      <PlaybackControls player={player} compact includePrevious={soundcloud} />
      {!hidden && !mini && <PlayerProgress player={player} compact={!soundcloud} inline={soundcloud} />}
    </footer>
  );
}

export function MobilePlaybackControls({ player, onOpenQueue, queueButtonRef, showVolume = false }) {
  return (
    <div className="mobile-playback">
      {player.currentSong && <>
        <PlayerProgress player={player} />
        <PlaybackControls player={player} />
      </>}
      <div className="mobile-playback-actions" role="group" aria-label="Playback options">
        <DeviceSelectorButton />
        <PlayerAudioTools />
        <button type="button" className="mobile-playback-queue" ref={queueButtonRef} onClick={onOpenQueue}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10" /></svg>
          Queue
        </button>
      </div>
      {showVolume && <div className="mobile-playback-volume">
        <VolumeControl volume={player.volume} changeVolume={player.changeVolume} />
      </div>}
      {player.playbackMessage && <p className="mobile-playback-message" role="status">{player.playbackMessage}</p>}
    </div>
  );
}

export function MobileTrackActions({ player }) {
  const { importLabel, isImportDisabled, importPreviewTrack } = usePreviewImport(player.currentSong);
  const { canImport } = usePrivacy();
  const trigger = useRef(null);
  const [menuTrack, setMenuTrack] = useState(null);
  return (
    <>
      <LikeButton player={player} />
      <button ref={trigger} type="button" className="now-track-menu" aria-label={`More options for ${player.currentSong?.title || "track"}`}
        aria-haspopup="dialog" aria-expanded={Boolean(menuTrack)} onClick={() => setMenuTrack(player.currentSong)}>⋯</button>
      {menuTrack && <UniversalTrackContextMenu song={menuTrack} triggerRef={trigger}
        downloadQuality={player.downloadQuality} onRequestClose={() => setMenuTrack(null)} />}
      {player.isPreview && canImport && (
        <button type="button" className="now-preview-import" onClick={importPreviewTrack} disabled={isImportDisabled}>
          {importLabel}
        </button>
      )}
    </>
  );
}

function VolumeControl({ volume, changeVolume }) {
  const lastAudibleVolume = useRef(0.5);
  const isMuted = volume === 0;
  const muteLabel = isMuted ? "Unmute" : "Mute";

  useLayoutEffect(() => {
    if (volume > 0) lastAudibleVolume.current = volume;
  }, [volume]);

  return (
    <div className="volume">
      <button type="button" className="player-mute-button" aria-label={muteLabel} title={muteLabel}
        onClick={() => changeVolume(isMuted ? lastAudibleVolume.current : 0)}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M11 5 6 9H3v6h3l5 4V5Z" />
          {isMuted ? <path d="m16 9 5 6m0-6-5 6" /> : <path d="M15 9a4 4 0 0 1 0 6m2.5-8.5a8 8 0 0 1 0 11" />}
        </svg>
      </button>
      <input
        className="player-volume tactile-slider"
        style={{ "--range-progress": `${Math.min(100, Math.max(0, (Number(volume) || 0) * 100))}%` }}
        type="range"
        min="0"
        max="1"
        step="0.01"
        value={volume}
        onChange={(event) => changeVolume(event.currentTarget.valueAsNumber)}
        aria-label="Volume"
      />
    </div>
  );
}

/** Docked player bar, also used by the expandable YouTube Music player. */
function DesktopPlayer({
  isQueueSidebarOpen = false,
  onToggleQueueSidebar,
  queueToggleRef,
  variant = "bar",
  actions = null,
}) {
  const player = usePlayer();
  const drawer = variant === "drawer";
  const {
    currentSong, isRemotePlayback, isCasting, volume, changeVolume, isPreview, playbackUnavailable, playbackMessage,
  } = player;
  const { url: coverUrl, onError: onCoverError } = useAlbumArtwork(currentSong, 56);
  const { importLabel, isImportDisabled, importPreviewTrack } = usePreviewImport(currentSong);
  const { canImport } = usePrivacy();

  return (

    <footer className={`player player--${variant}`}>

      {playbackMessage && (
        <div className="player-toast" role="status" aria-live="polite">
          {playbackMessage}
        </div>
      )}


      {/* ================================================= */}
      {/* NOW PLAYING */}
      {/* ================================================= */}

      <div className="now-playing" data-title-fit-frame>

        {currentSong && (

          <div className="now-cover">

            {coverUrl ? <img
              width="56"
              height="56"
              src={coverUrl}
              onError={onCoverError}

              alt={
                currentSong.title ||
                "Album cover"
              }

            /> : <span aria-hidden="true">♫</span>}

          </div>

        )}


        <div className="now-info">

          <div className="now-title">

            <span className="now-title-text" data-title-fit-text>
              {currentSong
                ? currentSong.title
                : "Nothing playing"}
            </span>


            {isPreview && currentSong && <span className="audio-badge audio-badge-preview now-audio-badge">PREVIEW</span>}
            {currentSong && !isPreview && !isRemotePlayback && !isCasting && <AudioQualityBadge fitTitle />}

            {isPreview && currentSong && canImport && (
              <button
                type="button"
                className="now-preview-import"
                onClick={importPreviewTrack}
                disabled={isImportDisabled}
              >
                {importLabel}
              </button>
            )}


            {playbackUnavailable && (

              <span
                className="now-badge now-badge-unavailable"
                role="status"
              >
                Unavailable
              </span>

            )}

          </div>


          {currentSong ? (

            <TrackArtistLinks song={currentSong} className="now-artist" />

          ) : (

            <div className="now-artist">
              Choose a song to start
            </div>

          )}

        </div>


        {currentSong && <LikeButton player={player} />}

      </div>


      {/* ================================================= */}
      {/* CONTROLS */}
      {/* ================================================= */}

      <div className="controls">


        <PlaybackControls player={player} compact={drawer} includePrevious={drawer} />

        {/* PROGRESS */}

        <PlayerProgress player={player} />

      </div>


      {/* ================================================= */}
      {/* RIGHT SIDE */}
      {/* ================================================= */}

      <div className="player-right">
        {drawer && <div className="player-modes" role="group" aria-label="Playback modes">
          <ShuffleControl player={player} />
          <RepeatControl player={player} />
        </div>}


        {/* QUEUE */}

        <div className="player-queue">


          <button
            className="player-queue-button"
            ref={queueToggleRef}

            onClick={onToggleQueueSidebar}

            aria-label={isQueueSidebarOpen ? "Close queue sidebar" : "Open queue sidebar"}

            aria-expanded={isQueueSidebarOpen}
          >
            {drawer ? (
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10" /></svg>
            ) : "Queue"}
          </button>

          {actions}

        </div>


        <div className="player-streaming-controls" role="group" aria-label="Playback devices">
          <PlayerAudioTools />
          <DeviceSelectorButton compact />
        </div>

        {/* =============================== */}
        {/* VOLUME */}
        {/* =============================== */}

        <VolumeControl volume={volume} changeVolume={changeVolume} />


      </div>

    </footer>

  );

}


export default function Player({ mobile = false, ...props }) {
  return (
    <>
      <RemoteVolumeHud />
      {mobile ? <MobilePlayer {...props} /> : <DesktopPlayer {...props} />}
    </>
  );
}
