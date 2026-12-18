import { useRef, useState } from "react";
import { sendRecommendationFeedback, startRadio } from "../api/musicdeck";
import { usePlayer } from "../context/PlayerContext";
import type { Song } from "../context/PlayerContext";
import TrackMenuItem, { type TrackMenuIconName } from "./ui/TrackMenuItem";

type Action = "more-like-this" | "hide" | "block-artist";

export default function RecommendationMenuItems({ song, onRequestClose, onComplete, excludeHide = false, disabled = false, allowRadio = true, menu = true }: {
  song: Song;
  onRequestClose?: () => void;
  onComplete?: (message: string) => void;
  excludeHide?: boolean;
  disabled?: boolean;
  allowRadio?: boolean;
  menu?: boolean;
}) {
  const player = usePlayer();
  const [pending, setPending] = useState<Action | null>(null);
  const [error, setError] = useState("");
  const busy = useRef(false);
  const artistId = song.artistId ?? song.metadata?.artistId;

  async function apply(action: Action) {
    if (busy.current) return;
    busy.current = true;
    setPending(action);
    setError("");
    try {
      if (!player) throw new Error("Playback is not available. Please reload and try again.");
      await sendRecommendationFeedback({
        action,
        itemType: action === "block-artist" ? "artist" : "track",
        itemId: action === "block-artist" ? artistId ? String(artistId) : undefined : String(song.id),
        title: song.title,
        artist: song.artist || song.artistName,
      });
      if (action === "more-like-this") {
        const tracks: Song[] = await startRadio({ type: "track", id: String(song.id) }, 10);
        if (!tracks.length) {
          setError("Preference saved. No eligible local tracks are available right now.");
          return;
        }
        const generated = tracks.map((track) => ({ ...track, recommendationGenerated: true }));
        if (typeof player.queueTracks === "function") player.queueTracks(generated);
        else for (const track of generated) player.addToQueue(track);
      }
      if (onComplete) onComplete(action === "more-like-this" ? "Similar tracks added to the queue."
        : action === "hide" ? "Track hidden from recommendations." : "Artist hidden from recommendations.");
      else onRequestClose?.();
    } catch (failure) {
      console.error("Could not update recommendations", failure);
      setError(failure instanceof Error ? failure.message : "Could not update recommendations. Please try again.");
    } finally {
      busy.current = false;
      setPending(null);
    }
  }

  const actions: Array<{ action: Action; label: string; hint: string; icon: TrackMenuIconName }> = [
    { action: "more-like-this", label: "Queue similar tracks", hint: "Add similar songs to the queue and tune recommendations toward this track", icon: "similar" },
    { action: "hide", label: "Hide from recommendations", hint: "Never suggest this track", icon: "hide" },
    ...(artistId || song.artist || song.artistName ? [{ action: "block-artist" as const, label: "Hide artist from recommendations", hint: "Never suggest this artist", icon: "hideArtist" as const }] : []),
  ];

  return <>
    {actions.filter(({ action }) => (!excludeHide || action !== "hide") && (allowRadio || action === "hide" || action === "block-artist")).map(({ action, label, hint, icon }) => (
      <TrackMenuItem key={action} role={menu ? "menuitem" : undefined} label={label} hint={hint} icon={icon}
        aria-busy={pending === action || undefined} disabled={disabled || pending !== null} onClick={() => { void apply(action); }} />
    ))}
    {error && <p role="alert" className="track-context-menu-error">{error}</p>}
  </>;
}
