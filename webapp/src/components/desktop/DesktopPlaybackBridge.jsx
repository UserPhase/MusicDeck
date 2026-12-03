import { useEffect } from "react";
import { usePlayer } from "../../context/PlayerContext";
import {
  subscribeDesktopRuntimeEvents,
  syncDesktopPlaybackState,
} from "../../services/desktop/desktopRuntime";

export default function DesktopPlaybackBridge({ onMute }) {
  const { currentSong, isPlaying, togglePlay, nextSong, previousSong } = usePlayer();
  const title = currentSong?.title || null;
  const artist = currentSong?.artist || null;
  const playing = Boolean(currentSong && isPlaying);

  useEffect(() => {
    void syncDesktopPlaybackState({ title, artist, isPlaying: playing });
  }, [title, artist, playing]);

  useEffect(() => subscribeDesktopRuntimeEvents({
    onMediaControl: (action) => {
      if (action === "toggle-play") togglePlay?.();
      else if (action === "next") nextSong?.();
      else if (action === "previous") previousSong?.();
      else if (action === "mute") onMute?.();
    },
  }), [nextSong, onMute, previousSong, togglePlay]);

  return null;
}
