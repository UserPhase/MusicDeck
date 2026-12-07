import { useRef, useState } from "react";
import { useTasteProfile } from "../../hooks/useTasteProfile";
import { tasteProfileStore } from "../../services/TasteProfileStore";
import type { Track } from "../TrackRow";
import TrackMenuItem from "../ui/TrackMenuItem";

export default function TrackTasteOption({ tracks, disabled = false, menu = true, onComplete }: {
  tracks: readonly Track[]; disabled?: boolean; menu?: boolean; onComplete?(message: string): void;
}) {
  const state = useTasteProfile(), [busy, setBusy] = useState(false), [error, setError] = useState(""), lock = useRef(false);
  if (!state.owner) return null;
  const excluded = tracks.length > 0 && tracks.every(track => state.excludedTrackIds?.includes(String(track.id)));
  return <><TrackMenuItem icon="taste" trailing={excluded ? "check" : undefined} role={menu ? "menuitemcheckbox" : undefined}
    label={excluded ? "Include in taste profile" : "Exclude from taste profile"}
    hint="Choose whether listening to this track shapes your recommendations"
    aria-checked={menu ? excluded : undefined} aria-pressed={menu ? undefined : excluded}
    aria-busy={busy || undefined} disabled={disabled || busy} onClick={() => {
    if (lock.current) return; lock.current = true; setBusy(true); setError(""); let completed = 0;
    void (async () => { for (const track of tracks) { await tasteProfileStore.request("/track", { trackId: String(track.id), excluded: !excluded, title: track.title, artist: track.artist || track.artistName }); completed++; } })()
      .then(() => onComplete?.(excluded ? "Track included in your taste profile." : "Track excluded from your taste profile."))
      .catch(reason => setError(`${completed ? `${completed} preference changes saved. ` : ""}${reason instanceof Error ? reason.message : "Could not update taste preferences."}`))
      .finally(() => { lock.current = false; setBusy(false); });
  }} />
    {error && <p role="alert" className="track-context-menu-error">{error}</p>}</>;
}
