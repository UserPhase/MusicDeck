import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../../context/AuthContext";
import { useTasteProfile } from "../../hooks/useTasteProfile";
import { tasteProfileStore, TASTE_CHANGED, type TastePreferences } from "../../services/TasteProfileStore";
import SettingsConfirmation from "../../components/settings/SettingsConfirmation";
import "../../styles/taste-profile.css";

interface HiddenItem { id: string; type: "track" | "artist" | "album"; title: string; artist: string; album: string; aliases: number }
interface Overview extends TastePreferences {
  hidden: HiddenItem[]; trackExclusions: Array<{ id: string; title: string; artist: string }>;
  playlistExclusions: Array<{ id: string; name: string }>; eligibleListens: number;
}
const folded = (value: string) => value.normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase();
function TasteDashboard({ embedded }: { embedded: boolean }) {
  const preferences = useTasteProfile(), [data, setData] = useState<Overview | null>(null), [loading, setLoading] = useState(true);
  const [error, setError] = useState(""), [notice, setNotice] = useState(""), [query, setQuery] = useState(""), [type, setType] = useState("all"), [limit, setLimit] = useState(50);
  const [excludedQuery, setExcludedQuery] = useState(""), [excludedLimit, setExcludedLimit] = useState(50);
  const [busy, setBusy] = useState(""), [confirming, setConfirming] = useState(false), [confirmation, setConfirmation] = useState("");
  const alive = useRef(false), sequence = useRef(0), lock = useRef(false);
  const load = useCallback(async (clearError = true) => {
    const request = ++sequence.current;
    try { const result = await tasteProfileStore.request<Overview>(""); if (alive.current && request === sequence.current) { setData(result); if (clearError) setError(""); } }
    catch (reason) { if (alive.current && request === sequence.current) setError(reason instanceof Error ? reason.message : "Could not load your taste profile."); }
    finally { if (alive.current && request === sequence.current) setLoading(false); }
  }, []);
  useEffect(() => {
    alive.current = true; void load(); const changed = () => { void load(); };
    window.addEventListener(TASTE_CHANGED, changed);
    return () => { alive.current = false; window.removeEventListener(TASTE_CHANGED, changed); };
  }, [load]);
  async function mutate(key: string, action: string, body: Record<string, unknown>, success: string) {
    if (lock.current) return; lock.current = true; setBusy(key); setError(""); setNotice("");
    try {
      const result = await tasteProfileStore.request<Overview>(action, body);
      if (alive.current) { sequence.current++; setData(result); setNotice(success); if (action === "/reset") { setConfirming(false); setConfirmation(""); } }
    } catch (reason) { if (alive.current) { setError(reason instanceof Error ? reason.message : "Could not update your taste profile."); void load(false); } }
    finally { lock.current = false; if (alive.current) setBusy(""); }
  }
  const hiddenQuery = folded(query.trim());
  const filtered = (data?.hidden ?? []).filter(item => (type === "all" || item.type === type)
    && folded(`${item.title} ${item.artist} ${item.album}`).includes(hiddenQuery));
  const exclusions = [
    ...(data?.playlistExclusions ?? []).map(item => ({ kind: "playlist", id: item.id, title: item.name, artist: "" })),
    ...(data?.trackExclusions ?? []).map(item => ({ ...item, kind: "track" })),
  ];
  const exclusionTerm = folded(excludedQuery.trim());
  const visibleExclusions = exclusions.filter(item => folded(`${item.title} ${item.artist}`).includes(exclusionTerm));
  function closeConfirmation() {
    setConfirming(false);
    setConfirmation("");
  }

  return <div className={embedded ? "taste-profile-view" : "taste-profile-view settings-section taste-profile-page"}>
    {!embedded && <header className="settings-header"><h1>Taste &amp; feedback</h1></header>}
    <article className="settings-row taste-private-row">
      <div className="settings-row-copy">
        <h3>Private Listening</h3>
        <p>Keep these listens out of recommendations and smart listening counts.</p>
        {preferences.pending && <p role="status">Saved on this device. Waiting to sync.</p>}
        {preferences.error && <p className="settings-inline-error" role="status">{preferences.error}</p>}
      </div>
      <div className="settings-row-controls taste-private-control">
        <span aria-hidden="true">{preferences.privateListening ? "On" : "Off"}</span>
        <label className="settings-switch">
          <input type="checkbox" role="switch" aria-label="Private listening mode" checked={preferences.privateListening}
            onChange={event => {
              void preferences.setPrivate(event.target.checked).catch(reason =>
                setError(reason instanceof Error ? reason.message : "Could not update private listening."));
            }} />
          <span aria-hidden="true" />
        </label>
      </div>
    </article>

    <div className="settings-row taste-summary">
      <p className="settings-inline-message" role="status">
        {data ? `${data.eligibleListens.toLocaleString()} eligible listens · ${data.hidden.length.toLocaleString()} hidden · ${exclusions.length.toLocaleString()} excluded`
          : loading ? "Loading taste profile…" : "Taste activity unavailable."}
      </p>
      <button type="button" className="settings-storage-refresh" disabled={Boolean(busy) || loading}
        onClick={() => { setLoading(true); void load(); }}>Refresh</button>
    </div>
    {error && !confirming && <p role="alert" className="settings-inline-error">{error}</p>}
    {notice && <p role="status" className="settings-cache-message">{notice}</p>}

    <section aria-labelledby="taste-hidden-title">
      <div className="settings-row settings-row-multi-control">
        <div className="settings-row-copy">
          <h3 id="taste-hidden-title">Hidden from Recommendations</h3>
          <p>Restore items to let them appear in recommendations.</p>
        </div>
        <div className="settings-row-controls taste-filters">
          <input className="settings-filter-input" type="search" aria-label="Search hidden items" placeholder="Search hidden items"
            value={query} onChange={event => { setQuery(event.target.value); setLimit(50); }} />
          <label className="settings-select-control">
            <span>Hidden item type</span>
            <select value={type} onChange={event => { setType(event.target.value); setLimit(50); }}>
              <option value="all">All items</option><option value="artist">Artists</option>
              <option value="album">Albums</option><option value="track">Tracks</option>
            </select>
          </label>
        </div>
      </div>
      {data && (filtered.length ? <ul className="taste-items">
        {filtered.slice(0, limit).map(item => {
          const key = `${item.type}:${item.id}`;
          const detail = item.type === "artist" ? "Hidden across providers" : [item.artist, item.album].filter(Boolean).join(" · ");
          return <li key={key}>
            <span className="taste-kind">{item.type}</span>
            <div className="taste-item-copy">
              <strong>{item.title}</strong>
              <span>{detail}{item.aliases > 1 && ` · ${item.aliases} saved rules`}</span>
            </div>
            <button type="button" className="settings-storage-refresh" disabled={Boolean(busy)} aria-label={`Restore ${item.title}`}
              onClick={() => { void mutate(key, "/restore", { type: item.type, id: item.id }, `${item.title} can appear in recommendations again.`); }}>
              {busy === key ? "Restoring…" : "Restore"}
            </button>
          </li>;
        })}
      </ul> : <p className="taste-empty settings-inline-message">{hiddenQuery || type !== "all" ? "No matching hidden items." : "No hidden items."}</p>)}
      {filtered.length > limit && <button type="button" className="settings-storage-refresh taste-more"
        onClick={() => setLimit(value => value + 50)}>Show more ({filtered.length - limit} remaining)</button>}
    </section>

    <section aria-labelledby="taste-excluded-title">
      <div className="settings-row settings-row-multi-control">
        <div className="settings-row-copy">
          <h3 id="taste-excluded-title">Excluded from Taste</h3>
          <p>Listens from these tracks or playlists stay out of your taste profile.</p>
        </div>
        <div className="settings-row-controls taste-filters">
          <input className="settings-filter-input" type="search" aria-label="Search exclusions" placeholder="Search exclusions"
            value={excludedQuery} onChange={event => { setExcludedQuery(event.target.value); setExcludedLimit(50); }} />
        </div>
      </div>
      {data && (visibleExclusions.length ? <ul className="taste-items">
        {visibleExclusions.slice(0, excludedLimit).map(item => {
          const playlist = item.kind === "playlist";
          return <li key={`${item.kind}:${item.id}`}>
            <span className="taste-kind">{item.kind}</span>
            <div className="taste-item-copy">
              {playlist ? <Link to={`/playlist/${encodeURIComponent(item.id)}`}>{item.title}</Link> : <strong>{item.title}</strong>}
              {item.artist && <span>{item.artist}</span>}
            </div>
            <button type="button" className="settings-storage-refresh" disabled={Boolean(busy)} aria-label={`Include ${item.title} in taste`}
              onClick={() => { void mutate(item.id, `/${item.kind}`, { [playlist ? "playlistId" : "trackId"]: item.id, excluded: false },
                `${item.title} can shape future recommendations.`); }}>Include again</button>
          </li>;
        })}
      </ul> : <p className="taste-empty settings-inline-message">{exclusionTerm ? "No matching exclusions." : "Use a track or playlist menu to exclude its listens."}</p>)}
      {visibleExclusions.length > excludedLimit && <button type="button" className="settings-storage-refresh taste-more"
        onClick={() => setExcludedLimit(value => value + 50)}>Show more ({visibleExclusions.length - excludedLimit} remaining)</button>}
    </section>

    <article className="settings-row">
      <div className="settings-row-copy">
        <h3>Reset taste profile history</h3>
        <p>Clear past listening influence and keep your listening history.</p>
        {data?.resetBefore && <p>Last reset · {new Date(data.resetBefore).toLocaleString()}</p>}
      </div>
      <button type="button" className="settings-cache-button" disabled={Boolean(busy) || !data}
        onClick={() => { setError(""); setConfirming(true); }}>Reset listening influence</button>
    </article>
    {confirming && <SettingsConfirmation titleId="confirm-taste-reset" busy={Boolean(busy)} onCancel={closeConfirmation}>
      <h3 id="confirm-taste-reset">Reset taste profile history?</h3>
      <p>This clears past listening influence on recommendations. Your history, scrobbles, playlists, favorites, and hidden items stay saved.</p>
      {error && <p role="alert" className="settings-inline-error">{error}</p>}
      <form onSubmit={event => {
        event.preventDefault();
        if (data && confirmation === "RESET") void mutate("reset", "/reset", { revision: data.revision, confirmation },
          "Past listening influence has been reset. Your saved music and history are preserved.");
      }}>
        <label className="taste-confirm-label">Type RESET to confirm
          <input className="settings-filter-input" aria-label="Confirm taste reset" value={confirmation} autoComplete="off"
            onChange={event => setConfirmation(event.target.value)} />
        </label>
        <div className="settings-confirmation-actions">
          <button type="button" className="settings-storage-refresh" disabled={Boolean(busy)} onClick={closeConfirmation}>Cancel</button>
          <button type="submit" className="settings-cache-button" disabled={Boolean(busy) || confirmation !== "RESET"}>Confirm reset</button>
        </div>
      </form>
    </SettingsConfirmation>}
  </div>;
}
export default function TasteProfileView({ embedded = false }: { embedded?: boolean }) {
  const owner = useAuth()?.session?.id;
  return owner ? <TasteDashboard key={owner} embedded={embedded} /> : null;
}
