import { useEffect, useMemo, useRef, useState } from "react";
import { getPinnedPlaylists, getPlaylist, getPlaylists, getRecentlyPlayedPlaylists } from "../api/playlists";
import type { PlaylistRemoval } from "../hooks/useTrackActions";
import { normalizePlaylistSearch } from "../utils/playlistSearch";
import { areTracksEquivalent, type TrackLike } from "../utils/trackIdentity";
import TrackMenuItem from "./ui/TrackMenuItem";

type Playlist = { id: string; name: string; pinned?: boolean; songCount?: number; permissions?: { canEditTracks?: boolean } };
type Membership = { state: "ready"; removal: PlaylistRemoval | null } | { state: "error" };
export type PlaylistPickerView = "quick" | "all" | "new";
type Props = {
  view: PlaylistPickerView;
  onView(view: PlaylistPickerView): void;
  trackId: string;
  track?: TrackLike | null;
  batch: boolean;
  busy: boolean;
  owner: string | null;
  onSelect(playlist: Playlist, removal?: PlaylistRemoval): Promise<boolean>;
  onCreate(name: string): void;
};

const QUICK_COUNT = 5;
const PAGE_SIZE = 8;

function recentIds(owner: string | null): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(`musicdeck:playlist-recents:${owner}`) || "[]");
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export default function TrackPlaylistPicker({ view, onView, trackId, track, batch, busy, owner, onSelect, onCreate }: Props) {
  const [items, setItems] = useState<Playlist[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [membershipAttempt, setMembershipAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [name, setName] = useState("");
  const membershipById = useRef(new Map<string, Membership>());
  const [membership, setMembership] = useState<Record<string, Membership>>({});
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    setLoading(true);
    setError("");
    Promise.allSettled([getPlaylists(signal), getPinnedPlaylists(signal), getRecentlyPlayedPlaylists(signal)]).then(([all, pins, played]) => {
      if (signal.aborted) return;
      if (all.status === "rejected" || !Array.isArray(all.value)) {
        setError(all.status === "rejected" && all.reason instanceof Error ? all.reason.message : "Could not load playlists.");
      } else {
        const editable: Playlist[] = all.value.filter((playlist: Playlist) => playlist.permissions?.canEditTracks !== false);
        const pinnedIds = new Set(pins.status === "fulfilled" && Array.isArray(pins.value) ? pins.value.map((playlist: Playlist) => String(playlist.id)) : []);
        const byId = new Map(editable.map(playlist => [String(playlist.id), { ...playlist, pinned: pinnedIds.has(String(playlist.id)) }]));
        const order = new Set([
          ...pinnedIds,
          ...recentIds(owner),
          ...(played.status === "fulfilled" && Array.isArray(played.value) ? played.value.map((playlist: Playlist) => String(playlist.id)) : []),
          ...editable.slice().reverse().map(playlist => String(playlist.id)),
        ]);
        setItems(Array.from(order).flatMap(id => byId.get(id) ?? []));
      }
      setLoading(false);
    });
    return () => controller.abort();
  }, [attempt, owner]);

  const matches = useMemo(() => {
    const filter = normalizePlaylistSearch(query.trim());
    return items.filter(playlist => normalizePlaylistSearch(playlist.name || "").includes(filter));
  }, [items, query]);
  const rows = useMemo(() => view === "quick" ? items.slice(0, QUICK_COUNT)
    : view === "all" ? matches.slice(0, limit) : [], [view, items, matches, limit]);

  useEffect(() => {
    if (batch) return;
    const controller = new AbortController();
    for (const playlist of rows) {
      const id = String(playlist.id);
      if (membershipById.current.has(id)) continue;
      const request = playlist.songCount === 0 ? Promise.resolve({ entry: [], itemIds: [] })
        : getPlaylist(id, controller.signal, { cache: "no-store" });
      void request.then(detail => {
        if (!detail || !Array.isArray(detail.entry)) throw new Error("Could not check playlist membership.");
        const itemIds = detail.entry
          .filter((entry: TrackLike & { id: string | number }) =>
            String(entry.id) === trackId || Boolean(track && areTracksEquivalent(entry, track)),
          )
          .map((entry: { playlistItemId?: string }) => entry.playlistItemId);
        if (itemIds.some((itemId: unknown) => typeof itemId !== "string" || !itemId)
          || (itemIds.length && !Array.isArray(detail.itemIds))) {
          throw new Error("Playlist entries could not be verified.");
        }
        return { state: "ready", removal: itemIds.length ? { id, itemIds, expectedItemIds: detail.itemIds } : null } as Membership;
      }).catch((): Membership => ({ state: "error" })).then(result => {
        if (controller.signal.aborted) return;
        membershipById.current.set(id, result);
        setMembership(current => ({ ...current, [id]: result }));
      });
    }
    return () => controller.abort();
  }, [batch, rows, trackId, track, membershipAttempt]);

  useEffect(() => {
    if (view === "all" || view === "new") field.current?.focus({ preventScroll: true });
  }, [view]);

  function retryMembership(id: string) {
    membershipById.current.delete(id);
    setMembership(current => {
      const copy = { ...current };
      delete copy[id];
      return copy;
    });
    setMembershipAttempt(value => value + 1);
  }

  if (view === "new") return <form className="track-playlist-form" onSubmit={(event) => {
    event.preventDefault();
    if (!busy && name.trim()) onCreate(name.trim());
  }}>
    <label htmlFor="track-new-playlist-name">Playlist name</label>
    <input id="track-new-playlist-name" ref={field} value={name} onChange={(event) => setName(event.target.value)} maxLength={200} required />
    <TrackMenuItem type="submit" icon="new" label="Create and add" disabled={busy || !name.trim()} />
  </form>;

  return <div className="track-playlist-picker" aria-busy={loading || busy || undefined}>
    {view === "all" && <input ref={field} type="search" className="track-playlist-search" aria-label="Search playlists"
      placeholder="Search playlists" value={query} onChange={(event) => { setQuery(event.target.value); setLimit(PAGE_SIZE); }} />}
    {loading && <p className="playlist-menu-empty" role="status">Loading playlists…</p>}
    {error && <><p className="track-context-menu-error" role="alert">{error}</p>
      <TrackMenuItem icon="browse" label="Retry playlists" onClick={() => setAttempt(current => current + 1)} /></>}
    {!loading && !error && rows.map(playlist => {
      const id = String(playlist.id);
      const status = membership[id];
      const removal = status?.state === "ready" ? status.removal : null;
      const label = playlist.name || "Untitled playlist";
      if (!batch && status?.state === "error") return <TrackMenuItem key={id} icon="browse" label={label}
        hint={`Retry checking ${label}`} aria-label={`Retry checking ${label}`} disabled={busy} onClick={() => retryMembership(id)} />;
      return <TrackMenuItem key={id} icon={playlist.pinned ? "pin" : "album"} label={label} trailing={removal ? "check" : undefined}
        aria-pressed={batch || !status ? undefined : Boolean(removal)}
        hint={!batch && !status ? "Checking playlist membership…" : removal ? `Remove from ${label}` : `Add to ${label}`}
        disabled={busy || (!batch && !status)} onClick={() => {
          void onSelect(playlist, removal ?? undefined).then(success => { if (!success && removal) retryMembership(id); });
        }} />;
    })}
    {!loading && !error && !rows.length && <p className="playlist-menu-empty">{items.length ? "No matching playlists." : "No editable playlists yet."}</p>}
    {view === "all" && rows.length < matches.length && <TrackMenuItem icon="chevron" label="Show more playlists" disabled={busy}
      onClick={() => setLimit(value => value + PAGE_SIZE)} />}
    <div className="track-context-menu-divider" aria-hidden="true" />
    {view === "quick" && items.length > QUICK_COUNT && <TrackMenuItem icon="browse" label="Choose playlist…" trailing="chevron"
      disabled={busy} onClick={() => onView("all")} />}
    <TrackMenuItem icon="new" label="New playlist" disabled={busy} onClick={() => onView("new")} />
  </div>;
}
