import { useEffect, useRef, useState } from "react";
import { request } from "../../api/musicdeck";
import { useAuth } from "../../context/AuthContext";
import { AdminPageHeader } from "../../components/admin/ui";

const PAGE_SIZE = 50;
const VISIBILITIES = {
  PRIVATE: "Private",
  SHARED_READ: "Read-only sharing",
  COLLABORATIVE: "Collaborative",
  PUBLIC_SERVER: "Public server",
};

function PlaylistMaintenance({ actorId }) {
  const [searchText, setSearchText] = useState("");
  const [filters, setFilters] = useState({ search: "", visibility: "", trash: false, offset: 0 });
  const [revision, refresh] = useState(0);
  const [page, setPage] = useState(null);
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({
      actorId, search: filters.search, trash: String(filters.trash),
      limit: String(PAGE_SIZE), offset: String(filters.offset),
    });
    if (filters.visibility) params.set("visibility", filters.visibility);
    setPage(null);
    setEditing(null);
    setError(null);
    request(`/api/v1/admin/playlists?${params}`, { signal: controller.signal, cache: "no-store" })
      .then(data => { if (!controller.signal.aborted) setPage(data); })
      .catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [actorId, filters, revision]);

  // A mutation controller is also aborted when authentication changes or the
  // administration page is closed. No result enters listener-side stores.
  const mutationScope = useRef(null);
  useEffect(() => {
    const controller = new AbortController();
    mutationScope.current = controller;
    return () => controller.abort();
  }, []);

  function changeFilters(changes) {
    setFilters(previous => ({ ...previous, ...changes, offset: 0 }));
  }

  async function maintain(playlist, action) {
    const controller = mutationScope.current;
    if (busy || !controller || controller.signal.aborted) return;
    if (action.type === "trash" && !window.confirm(`Move “${playlist.name}” to recoverable Trash? Its owner and grants will be preserved.`)) return;
    setBusy(true);
    setError(null);
    try {
      await request(`/api/v1/admin/playlists/${encodeURIComponent(playlist.id)}/maintenance`, {
        method: "POST",
        signal: controller.signal,
        cache: "no-store",
        body: JSON.stringify({
          actorId, editRevision: playlist.editRevision, sharingRevision: playlist.sharingRevision, action,
        }),
      });
      if (!controller.signal.aborted) refresh(value => value + 1);
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err.message);
        if (err.status === 401 || err.status === 403) {
          setPage(null);
          setEditing(null);
        }
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <section aria-label="Playlist maintenance">
      <AdminPageHeader title="Playlists" meta="Manage server playlists without adding other accounts’ playlists to your listening library." />
      <form className="admin-playlist-filters" role="search" onSubmit={event => {
        event.preventDefault();
        changeFilters({ search: searchText.trim() });
      }}>
        <label>Search by playlist or owner
          <input value={searchText} maxLength={200} onChange={event => setSearchText(event.target.value)} />
        </label>
        <button type="submit" disabled={busy}>Search</button>
        <label>Visibility
          <select value={filters.visibility} disabled={busy} onChange={event => changeFilters({ visibility: event.target.value })}>
            <option value="">All visibility modes</option>
            {Object.entries(VISIBILITIES).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
          </select>
        </label>
        <label>Status
          <select value={String(filters.trash)} disabled={busy} onChange={event => changeFilters({ trash: event.target.value === "true" })}>
            <option value="false">Active playlists</option>
            <option value="true">Trash</option>
          </select>
        </label>
        <button type="button" disabled={busy} onClick={() => refresh(value => value + 1)}>Reload</button>
      </form>
      {error && <p role="alert">{error}</p>}
      {!page && !error && <p role="status">Loading playlists…</p>}
      {page?.items.length === 0 && <p>No matching playlists.</p>}
      {page?.items.length > 0 && <ul className="admin-playlist-results" aria-label="Server playlists">
        {page.items.map(playlist => (
          <li key={playlist.id} className="admin-playlist-result">
            <div>
              <strong>{playlist.name}</strong>
              <p>{playlist.ownerName || playlist.ownerUsername || (playlist.ownerId ? "Unknown owner" : "No owner")}
                {playlist.ownerUsername && playlist.ownerName !== playlist.ownerUsername ? ` (@${playlist.ownerUsername})` : ""} · {VISIBILITIES[playlist.visibility]}
              </p>
              {playlist.description && <p>{playlist.description}</p>}
              {playlist.deletedAt && <p>Trashed {new Date(playlist.deletedAt).toLocaleDateString()}</p>}
            </div>
            {editing?.id === playlist.id ? (
              <form className="admin-playlist-edit" onSubmit={event => {
                event.preventDefault();
                void maintain(playlist, { type: "details", name: editing.name, description: editing.description || null });
              }}>
                <label>Name <input required maxLength={200} value={editing.name} onChange={event => setEditing({ ...editing, name: event.target.value })} /></label>
                <label>Description <textarea maxLength={1000} value={editing.description} onChange={event => setEditing({ ...editing, description: event.target.value })} /></label>
                <div><button disabled={busy} type="submit">Save details</button> <button disabled={busy} type="button" onClick={() => setEditing(null)}>Cancel</button></div>
              </form>
            ) : (
              <div className="admin-playlist-actions">
                {playlist.deletedAt ? (
                  <button disabled={busy} type="button" onClick={() => void maintain(playlist, { type: "restore" })}>Restore</button>
                ) : (
                  <>
                    <button disabled={busy} type="button" onClick={() => setEditing({ id: playlist.id, name: playlist.name, description: playlist.description || "" })}>Edit details</button>
                    <button disabled={busy} type="button" onClick={() => void maintain(playlist, { type: "trash" })}>Move to Trash</button>
                  </>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>}
      <nav className="admin-playlist-actions" aria-label="Playlist management pages">
        <button type="button" disabled={busy || filters.offset === 0} onClick={() => setFilters(previous => ({ ...previous, offset: Math.max(0, previous.offset - PAGE_SIZE) }))}>Previous</button>
        <span>Page {Math.floor(filters.offset / PAGE_SIZE) + 1}</span>
        <button type="button" disabled={busy || page?.nextOffset == null} onClick={() => setFilters(previous => ({ ...previous, offset: page.nextOffset }))}>Next</button>
      </nav>
    </section>
  );
}

export default function AdminPlaylists() {
  const { session } = useAuth();
  if (session?.role !== "admin" || !session.id) return null;
  return <PlaylistMaintenance key={session.id} actorId={session.id} />;
}
