import { useCallback, useEffect, useRef, useState } from "react";
import { downloadUserData, getDataExportSummary } from "../../api/musicdeck";
import "../../styles/data-export.css";

interface ExportSummary {
  playlists: { id: string; name: string; tracks: number; estimatedBytes: { m3u8: number; xspf: number } }[];
  counts: { playlists: number; playlistTracks: number; history: number; favorites: number; feedback: number; ratings: number; settings: number; smartPlaylists: number; savedDiscoveries: number };
  estimatedBytes: { history: number; favorites: number; settings: number; json: number; zip: number };
  notes: string[];
}
type ExportKind = "playlists" | "history" | "favorites" | "settings" | "bundle";
function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function DataExportPanel({ embedded = false }: { embedded?: boolean } = {}) {
  const Container = embedded ? "div" : "section";
  const Heading = embedded ? "h3" : "h2";
  const CardHeading = embedded ? "h4" : "h3";
  const [summary, setSummary] = useState<ExportSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<ExportKind | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [playlistId, setPlaylistId] = useState("");
  const [playlistFormat, setPlaylistFormat] = useState<"m3u8" | "xspf">("m3u8");
  const [bundleFormat, setBundleFormat] = useState<"zip" | "json">("zip");
  const mounted = useRef(false);
  const request = useRef<AbortController | null>(null);
  const lock = useRef(false);
  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError("");
    try {
      const result: ExportSummary = await getDataExportSummary(controller.signal);
      if (mounted.current && !controller.signal.aborted) {
        setSummary(result);
        setPlaylistId((current) => result.playlists.some((item) => item.id === current) ? current : "");
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        console.error("Could not load data export estimates:", failure);
        if (mounted.current) setError(failure instanceof Error ? failure.message : "Could not load export details.");
      }
    } finally {
      if (mounted.current && !controller.signal.aborted) setLoading(false);
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; request.current?.abort(); };
  }, [load]);

  async function download(kind: ExportKind, format: string) {
    if (lock.current) return;
    lock.current = true;
    setBusy(kind); setError(""); setMessage("");
    const controller = new AbortController();
    request.current = controller;
    try {
      // Recheck authentication/connectivity before handing large transfers to the
      // browser download manager. Never fetch the archive into a Blob in memory.
      const current: ExportSummary = await getDataExportSummary(controller.signal);
      if (!mounted.current || controller.signal.aborted) return;
      setSummary(current);
      if (kind === "playlists" && playlistId && !current.playlists.some((item) => item.id === playlistId)) {
        throw new Error("This playlist is no longer available. Refresh and choose another playlist.");
      }
      downloadUserData(kind, format, kind === "playlists" ? playlistId || undefined : undefined);
      setMessage("Download requested. Check your browser downloads for progress and any transfer errors.");
    } catch (failure) {
      if (!controller.signal.aborted) {
        console.error("Could not start user data export:", failure);
        if (mounted.current) setError(failure instanceof Error ? failure.message : "Could not start the download.");
      }
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(null);
    }
  }
  const selectedPlaylist = summary?.playlists.find((item) => item.id === playlistId);
  const playlistBytes = selectedPlaylist?.estimatedBytes[playlistFormat]
    ?? summary?.playlists.reduce((sum, item) => sum + item.estimatedBytes[playlistFormat], 0) ?? 0;
  const disabled = loading || Boolean(busy) || !summary;
  const metric = (count: number, bytes: number, label = "records") =>
    <p className="settings-inline-metadata">
      <span><strong>{count.toLocaleString()}</strong> {label}</span>
      <span aria-hidden="true">·</span><span>~{size(bytes)}</span>
    </p>;
  const button = (kind: ExportKind, format: string, label: string, empty = false) =>
    <button type="button" className={kind === "settings" ? "data-export-settings-link" : "settings-storage-refresh"}
      disabled={disabled || empty} onClick={() => { void download(kind, format); }}>
      {busy === kind ? "Preparing download..." : label}
    </button>;

  return <Container className={embedded ? "data-export-panel" : "settings-section data-export-panel"} aria-busy={loading || Boolean(busy)}>
    <div className="settings-group-heading">
      <Heading className="settings-group-title">Portable Exports</Heading>
      <button type="button" className="settings-storage-refresh" disabled={loading || Boolean(busy)}
        onClick={() => { void load(); }}>Refresh counts</button>
    </div>
    {loading && <p className="settings-inline-message" role="status">Counting your saved data...</p>}
    {error && <div className="data-export-error" role="alert">
      <span>{error}</span>
      <button type="button" className="settings-storage-refresh" disabled={loading || Boolean(busy)}
        onClick={() => { void load(); }}>Retry export details</button>
    </div>}
    {summary && <>
      <article className="settings-row settings-row-multi-control">
        <div className="settings-row-copy">
          <CardHeading>Playlists</CardHeading>
          <p>Save a playlist or export all accessible playlists as a ZIP.</p>
          {metric(selectedPlaylist?.tracks ?? summary.counts.playlistTracks, playlistBytes, "tracks")}
        </div>
        <div className="settings-row-controls">
          <label className="settings-select-control data-export-playlist">
            <span>Playlist</span>
            <select disabled={disabled} value={playlistId} onChange={(event) => setPlaylistId(event.target.value)}>
              <option value="">All playlists</option>
              {summary.playlists.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          <label className="settings-select-control">
            <span>Playlist format</span>
            <select disabled={disabled} value={playlistFormat}
              onChange={(event) => setPlaylistFormat(event.target.value === "xspf" ? "xspf" : "m3u8")}>
              <option value="m3u8">M3U8</option><option value="xspf">XSPF</option>
            </select>
          </label>
          {button("playlists", playlistFormat, playlistId ? `Download ${playlistFormat.toUpperCase()}` : "Download ZIP", summary.counts.playlists === 0)}
        </div>
      </article>
      <article className="settings-row">
        <div className="settings-row-copy">
          <CardHeading>Listening history</CardHeading>
          <p>Recorded listens with timestamps, credits, and listening time.</p>
          {metric(summary.counts.history, summary.estimatedBytes.history)}
        </div>
        {button("history", "csv", "Download CSV", summary.counts.history === 0)}
      </article>
      <article className="settings-row">
        <div className="settings-row-copy">
          <CardHeading>Favorites &amp; scores</CardHeading>
          <p>Favorites, recommendation feedback, hidden items, and ratings.</p>
          {metric(summary.counts.favorites + summary.counts.feedback + summary.counts.ratings, summary.estimatedBytes.favorites)}
        </div>
        {button("favorites", "json", "Download JSON")}
      </article>
      <article className="settings-row settings-row-multi-control data-export-bundle">
        <div className="settings-row-copy">
          <CardHeading>Full account bundle</CardHeading>
          <p>Export your saved account data together.</p>
          {metric(summary.counts.playlists + summary.counts.playlistTracks + summary.counts.history + summary.counts.favorites
            + summary.counts.feedback + summary.counts.ratings + summary.counts.settings + summary.counts.smartPlaylists + summary.counts.savedDiscoveries,
          summary.estimatedBytes[bundleFormat])}
        </div>
        <div className="settings-row-controls">
          <label className="settings-select-control">
            <span>Bundle format</span>
            <select disabled={disabled} value={bundleFormat}
              onChange={(event) => setBundleFormat(event.target.value === "json" ? "json" : "zip")}>
              <option value="zip">ZIP archive</option><option value="json">Unified JSON</option>
            </select>
          </label>
          {button("bundle", bundleFormat, "Download Bundle")}
          {button("settings", "json", "Settings only")}
        </div>
      </article>
    </>}
    {message && <p className="settings-cache-message" role="status">{message}</p>}
    {summary && <details className="data-export-notes">
      <summary>What’s included</summary>
      <p>The bundle includes playlists, listening history, favorites and scores, saved account settings, smart playlist rules, and saved discoveries. Audio files and login secrets are excluded.</p>
      <p>Playlist ZIP sizes vary with compression. Use Export Backup for device-only preferences.</p>
    </details>}
  </Container>;
}
