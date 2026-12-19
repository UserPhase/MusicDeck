import { useEffect, useState } from "react";
import { findSmartPlaylistSeeds } from "../api/musicdeck";
import type { SmartTrack } from "../api/smartPlaylists";

export default function SmartPlaylistSongPicker({ value, onChange, path, disabled }: {
  value: string; onChange(id: string): void; path: string; disabled: boolean;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<SmartTrack | null>(null);
  const [results, setResults] = useState<SmartTrack[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!value || selected?.id === value) return;
    const controller = new AbortController();
    setWarning("");
    findSmartPlaylistSeeds("", controller.signal, value).then((data: { tracks: SmartTrack[]; warning?: string }) => {
      if (!controller.signal.aborted) {
        setSelected(data.tracks[0] || null);
        setWarning(data.warning || "");
        setError(data.tracks.length || data.warning ? "" : "This song is no longer in the library. Choose another song.");
      }
    }).catch(() => { if (!controller.signal.aborted) setError("Could not load the selected song. Try searching again."); });
    return () => controller.abort();
  }, [value, selected?.id, attempt]);
  useEffect(() => {
    if (value || query.trim().length < 2) { setResults([]); setLoading(false); return; }
    const controller = new AbortController();
    setLoading(true); setError(""); setWarning(""); setResults([]);
    const timer = window.setTimeout(() => {
      findSmartPlaylistSeeds(query.trim(), controller.signal).then((data: { tracks: SmartTrack[]; warning?: string }) => {
        if (!controller.signal.aborted) { setResults(data.tracks); setWarning(data.warning || ""); }
      }).catch(() => { if (!controller.signal.aborted) setError("Could not search your library. Try again."); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 300);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query, value, attempt]);
  return <div className="smart-song-picker">
    {value && selected?.id === value ? <div className="smart-song-selected"><span><strong>{selected.title}</strong><small>{selected.artist}</small></span>
      <button type="button" disabled={disabled} onClick={() => { setSelected(null); setQuery(""); setError(""); setWarning(""); onChange(""); }}>Change song</button>
    </div> : <>
      <input type="search" aria-label={`Find song ${path}`} placeholder="Search a song in your library" value={query} maxLength={300}
        disabled={disabled} onChange={(event) => { if (value) onChange(""); setWarning(""); setQuery(event.target.value); }} />
      {loading && <span role="status">Searching your library…</span>}
      {!loading && query.trim().length >= 2 && !results.length && !error && !warning && <span role="status">No songs found. Try a title or artist.</span>}
      {results.length > 0 && <ul aria-label={`Matching songs ${path}`}>{results.map((track) => <li key={track.id}>
        <button type="button" disabled={disabled} aria-label={`Use song: ${track.title} — ${track.artist}`}
          onClick={() => { setSelected(track); setResults([]); setError(""); onChange(track.id); }}>
          <strong>{track.title}</strong><small>{track.artist}</small>
        </button>
      </li>)}</ul>}
    </>}
    {warning && <span role="status">{warning}</span>}
    {warning && !selected && !results.length && <button type="button" disabled={disabled || loading} onClick={() => setAttempt(n => n + 1)}>Retry search</button>}
    {error && <span role="alert">{error}</span>}
  </div>;
}
