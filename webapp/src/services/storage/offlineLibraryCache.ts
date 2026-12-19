/**
 * Owner-scoped local metadata cache for Playlists, Playlist tracklists, and Liked Songs.
 *
 * Keeps the user's downloaded and undownloaded playlists + track lists browsable
 * immediately on cold-start in airplane mode (Spotify-style), while verified audio
 * files remain strictly in IndexedDB / native offline storage.
 */

const PLAYLISTS_PREFIX = "musicdeck:offline-playlists:v1:";
const PLAYLIST_TRACKS_PREFIX = "musicdeck:offline-playlist-tracks:v1:";
const LIKED_PREFIX = "musicdeck:offline-liked:v1:";
const RECENTLY_PLAYED_PREFIX = "musicdeck:offline-recently-played:v1:";

// Pre-isolation playlist caches could contain another listener's private data
// obtained through the old blanket admin override. Require a fresh authorized
// response once, without touching downloads, liked tracks, or audio files.
const PLAYLIST_ACCESS_VERSION = 2;
const MAX_CACHED_PLAYLISTS = 100;
const MAX_CACHED_PLAYLIST_DETAILS = 40;
const MAX_TRACKS_PER_PLAYLIST = 250;
const MAX_CACHED_LIKED_TRACKS = 250;
const MAX_CACHED_RECENTLY_PLAYED = 50;

export interface CachedTrackSummary {
  id: string;
  title: string;
  artist?: string;
  artistId?: string;
  album?: string;
  albumId?: string;
  duration?: number;
  coverArt?: string;
  coverUrl?: string;
  playlistItemId?: string;
  isrc?: string;
  musicBrainzId?: string;
  canonicalTrackKey?: string;
  playedAt?: string;
}

export interface CachedPlaylistSummary {
  id: string;
  name: string;
  songCount: number;
  duration?: number;
  createdAt?: string;
  updatedAt?: string;
  coverArt?: string;
  customArtworkUrl?: string;
  coverTracks?: CachedTrackSummary[];
  description?: string;
  public?: boolean;
  permissions?: {
    canRead?: boolean;
    canEditTracks?: boolean;
    canManage?: boolean;
  };
}

export interface CachedPlaylistDetail {
  id: string;
  name: string;
  description?: string;
  songCount: number;
  duration?: number;
  coverArt?: string;
  customArtworkUrl?: string;
  updatedAt: number;
  entry: CachedTrackSummary[];
}

interface CachedPlaylistDetailStore {
  order: string[];
  byId: Record<string, CachedPlaylistDetail>;
}

function playlistsKey(owner: string): string {
  return `${PLAYLISTS_PREFIX}${owner}`;
}

function playlistTracksKey(owner: string): string {
  return `${PLAYLIST_TRACKS_PREFIX}${owner}`;
}

function likedKey(owner: string): string {
  return `${LIKED_PREFIX}${owner}`;
}

function recentlyPlayedKey(owner: string): string {
  return `${RECENTLY_PLAYED_PREFIX}${owner}`;
}

function tasteRecentlyPlayedKey(owner: string): string {
  return `musicdeck:offline-taste-recently-played:v1:${owner}`;
}

function compactTrack(raw: unknown): CachedTrackSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const id = item.id != null ? String(item.id).trim() : "";
  if (!id) return null;
  const track: CachedTrackSummary = {
    id,
    title: typeof item.title === "string" && item.title.trim() ? item.title : "Untitled",
  };
  if (typeof item.artist === "string" && item.artist) track.artist = item.artist;
  if (item.artistId != null && String(item.artistId)) track.artistId = String(item.artistId);
  if (typeof item.album === "string" && item.album) track.album = item.album;
  if (item.albumId != null && String(item.albumId)) track.albumId = String(item.albumId);
  if (typeof item.duration === "number" && Number.isFinite(item.duration)) track.duration = item.duration;
  if (typeof item.coverArt === "string" && item.coverArt) track.coverArt = item.coverArt;
  if (typeof item.coverUrl === "string" && item.coverUrl) track.coverUrl = item.coverUrl;
  if (typeof item.playlistItemId === "string" && item.playlistItemId) track.playlistItemId = item.playlistItemId;
  if (typeof item.isrc === "string" && item.isrc) track.isrc = item.isrc;
  if (typeof item.musicBrainzId === "string" && item.musicBrainzId) track.musicBrainzId = item.musicBrainzId;
  if (typeof item.canonicalTrackKey === "string" && item.canonicalTrackKey) {
    track.canonicalTrackKey = item.canonicalTrackKey;
  }
  if (typeof item.playedAt === "string" && item.playedAt) track.playedAt = item.playedAt;
  return track;
}

function compactPlaylist(raw: unknown): CachedPlaylistSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const id = item.id != null ? String(item.id).trim() : "";
  if (!id) return null;
  const summary: CachedPlaylistSummary = {
    id,
    name: typeof item.name === "string" && item.name.trim() ? item.name : "Playlist",
    songCount: typeof item.songCount === "number" && Number.isFinite(item.songCount) ? item.songCount : 0,
  };
  if (typeof item.duration === "number" && Number.isFinite(item.duration)) summary.duration = item.duration;
  if (typeof item.createdAt === "string" && item.createdAt) summary.createdAt = item.createdAt;
  if (typeof item.updatedAt === "string" && item.updatedAt) summary.updatedAt = item.updatedAt;
  if (typeof item.coverArt === "string" && item.coverArt) summary.coverArt = item.coverArt;
  if (typeof item.customArtworkUrl === "string" && item.customArtworkUrl) {
    summary.customArtworkUrl = item.customArtworkUrl;
  }
  if (typeof item.description === "string" && item.description) summary.description = item.description;
  if (typeof item.public === "boolean") summary.public = item.public;
  if (Array.isArray(item.coverTracks)) {
    const coverTracks = item.coverTracks
      .slice(0, 4)
      .map(compactTrack)
      .filter((t): t is CachedTrackSummary => Boolean(t));
    if (coverTracks.length) summary.coverTracks = coverTracks;
  }
  if (item.permissions && typeof item.permissions === "object") {
    const p = item.permissions as Record<string, unknown>;
    summary.permissions = {
      canRead: Boolean(p.canRead ?? true),
      canEditTracks: Boolean(p.canEditTracks),
      canManage: Boolean(p.canManage),
    };
  }
  return summary;
}

export function readCachedPlaylists(owner: string | null | undefined): CachedPlaylistSummary[] {
  if (!owner) return [];
  try {
    const raw = localStorage.getItem(playlistsKey(String(owner)));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (parsed?.accessVersion !== PLAYLIST_ACCESS_VERSION) {
      localStorage.removeItem(playlistsKey(String(owner)));
      return [];
    }
    const items: unknown[] = Array.isArray(parsed.playlists) ? parsed.playlists : [];
    return items.map(compactPlaylist).filter((item): item is CachedPlaylistSummary => Boolean(item));
  } catch {
    return [];
  }
}

export function writeCachedPlaylists(owner: string | null | undefined, playlists: unknown[]): void {
  if (!owner || !Array.isArray(playlists)) return;
  try {
    const compact = playlists
      .map(compactPlaylist)
      .filter((item): item is CachedPlaylistSummary => Boolean(item))
      .slice(0, MAX_CACHED_PLAYLISTS);
    localStorage.setItem(
      playlistsKey(String(owner)),
      JSON.stringify({ accessVersion: PLAYLIST_ACCESS_VERSION, updatedAt: Date.now(), playlists: compact }),
    );
  } catch {
    /* Best-effort cache write; never interrupt live UI. */
  }
}

function readPlaylistDetailStore(owner: string): CachedPlaylistDetailStore {
  try {
    const raw = localStorage.getItem(playlistTracksKey(owner));
    if (!raw) return { order: [], byId: {} };
    const parsed = JSON.parse(raw);
    if (parsed?.accessVersion !== PLAYLIST_ACCESS_VERSION) {
      localStorage.removeItem(playlistTracksKey(owner));
      return { order: [], byId: {} };
    }
    if (!parsed.byId || typeof parsed.byId !== "object") {
      return { order: [], byId: {} };
    }
    const order = Array.isArray(parsed.order)
      ? parsed.order.map((id: unknown) => String(id))
      : Object.keys(parsed.byId);
    return { order, byId: parsed.byId as Record<string, CachedPlaylistDetail> };
  } catch {
    return { order: [], byId: {} };
  }
}

export function readCachedPlaylist(
  owner: string | null | undefined,
  playlistId: string | null | undefined,
): CachedPlaylistDetail | null {
  if (!owner || !playlistId) return null;
  const store = readPlaylistDetailStore(String(owner));
  const detail = store.byId[String(playlistId)];
  if (!detail || typeof detail !== "object") return null;
  const entry = Array.isArray(detail.entry)
    ? detail.entry.map(compactTrack).filter((t): t is CachedTrackSummary => Boolean(t))
    : [];
  return {
    id: String(detail.id || playlistId),
    name: typeof detail.name === "string" && detail.name.trim() ? detail.name : "Playlist",
    description: typeof detail.description === "string" ? detail.description : undefined,
    songCount: typeof detail.songCount === "number" ? detail.songCount : entry.length,
    duration: typeof detail.duration === "number" ? detail.duration : undefined,
    coverArt: typeof detail.coverArt === "string" ? detail.coverArt : undefined,
    customArtworkUrl: typeof detail.customArtworkUrl === "string" ? detail.customArtworkUrl : undefined,
    updatedAt: typeof detail.updatedAt === "number" ? detail.updatedAt : 0,
    entry,
  };
}

export function writeCachedPlaylist(owner: string | null | undefined, playlist: unknown): void {
  if (!owner || !playlist || typeof playlist !== "object") return;
  const item = playlist as Record<string, unknown>;
  const id = item.id != null ? String(item.id).trim() : "";
  if (!id) return;
  try {
    const ownerKey = String(owner);
    const store = readPlaylistDetailStore(ownerKey);
    const rawEntries = Array.isArray(item.entry) ? item.entry : [];
    const entry = rawEntries
      .slice(0, MAX_TRACKS_PER_PLAYLIST)
      .map(compactTrack)
      .filter((t): t is CachedTrackSummary => Boolean(t));
    const detail: CachedPlaylistDetail = {
      id,
      name: typeof item.name === "string" && item.name.trim() ? item.name : "Playlist",
      songCount: typeof item.songCount === "number" && Number.isFinite(item.songCount)
        ? item.songCount
        : entry.length,
      updatedAt: Date.now(),
      entry,
    };
    if (typeof item.description === "string" && item.description) detail.description = item.description;
    if (typeof item.duration === "number" && Number.isFinite(item.duration)) detail.duration = item.duration;
    if (typeof item.coverArt === "string" && item.coverArt) detail.coverArt = item.coverArt;
    if (typeof item.customArtworkUrl === "string" && item.customArtworkUrl) {
      detail.customArtworkUrl = item.customArtworkUrl;
    }

    const nextOrder = [id, ...store.order.filter((existingId) => existingId !== id)].slice(
      0,
      MAX_CACHED_PLAYLIST_DETAILS,
    );
    const keep = new Set(nextOrder);
    const nextById: Record<string, CachedPlaylistDetail> = { [id]: detail };
    for (const existingId of nextOrder) {
      if (existingId !== id && keep.has(existingId) && store.byId[existingId]) {
        nextById[existingId] = store.byId[existingId];
      }
    }
    localStorage.setItem(
      playlistTracksKey(ownerKey),
      JSON.stringify({ accessVersion: PLAYLIST_ACCESS_VERSION, order: nextOrder, byId: nextById }),
    );
  } catch {
    /* Best-effort cache write; evict old entries if quota is tight. */
  }
}

/** Remove server-derived metadata after a confirmed access denial, not downloaded media. */
export function forgetCachedPlaylist(owner: string | null | undefined, playlistId: string): void {
  if (!owner || !playlistId) return;
  try {
    writeCachedPlaylists(owner, readCachedPlaylists(owner).filter(item => item.id !== playlistId));
    const store = readPlaylistDetailStore(owner);
    delete store.byId[playlistId];
    localStorage.setItem(playlistTracksKey(owner), JSON.stringify({
      accessVersion: PLAYLIST_ACCESS_VERSION, order: store.order.filter(id => id !== playlistId), byId: store.byId,
    }));
  } catch {
    /* Cache eviction is best effort; live authorization is still enforced. */
  }
}

export function readCachedLikedTracks(owner: string | null | undefined): CachedTrackSummary[] {
  if (!owner) return [];
  try {
    const raw = localStorage.getItem(likedKey(String(owner)));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const items: unknown[] = Array.isArray(parsed?.tracks) ? parsed.tracks : Array.isArray(parsed) ? parsed : [];
    return items.map(compactTrack).filter((t): t is CachedTrackSummary => Boolean(t));
  } catch {
    return [];
  }
}

export function writeCachedLikedTracks(owner: string | null | undefined, tracks: unknown[]): void {
  if (!owner || !Array.isArray(tracks)) return;
  try {
    const compact = tracks
      .slice(0, MAX_CACHED_LIKED_TRACKS)
      .map(compactTrack)
      .filter((t): t is CachedTrackSummary => Boolean(t));
    localStorage.setItem(
      likedKey(String(owner)),
      JSON.stringify({ updatedAt: Date.now(), tracks: compact }),
    );
  } catch {
    /* Best-effort cache write. */
  }
}

export function readCachedRecentlyPlayed(owner: string | null | undefined, tasteRevision?: number): CachedTrackSummary[] {
  if (!owner) return [];
  try {
    const raw = localStorage.getItem(tasteRevision === undefined ? recentlyPlayedKey(String(owner)) : tasteRecentlyPlayedKey(String(owner)));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (tasteRevision !== undefined && parsed?.tasteRevision !== tasteRevision) return [];
    const items: unknown[] = Array.isArray(parsed?.tracks) ? parsed.tracks : Array.isArray(parsed) ? parsed : [];
    return items.map(compactTrack).filter((t): t is CachedTrackSummary => Boolean(t));
  } catch {
    return [];
  }
}

export function writeCachedRecentlyPlayed(owner: string | null | undefined, tracks: unknown[], tasteRevision?: number): void {
  if (!owner || !Array.isArray(tracks)) return;
  try {
    const compact = tracks
      .slice(0, MAX_CACHED_RECENTLY_PLAYED)
      .map(compactTrack)
      .filter((t): t is CachedTrackSummary => Boolean(t));
    localStorage.setItem(
      tasteRevision === undefined ? recentlyPlayedKey(String(owner)) : tasteRecentlyPlayedKey(String(owner)),
      JSON.stringify({ updatedAt: Date.now(), tasteRevision, tracks: compact }),
    );
  } catch {
    /* Best-effort cache write. */
  }
}

export function clearOfflineLibraryCache(owner?: string | null): void {
  try {
    if (owner) {
      const id = String(owner);
      localStorage.removeItem(playlistsKey(id));
      localStorage.removeItem(playlistTracksKey(id));
      localStorage.removeItem(likedKey(id));
      localStorage.removeItem(recentlyPlayedKey(id));
      localStorage.removeItem(tasteRecentlyPlayedKey(id));
      return;
    }
    const keys: string[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (
        key &&
        (key.startsWith(PLAYLISTS_PREFIX) ||
          key.startsWith(PLAYLIST_TRACKS_PREFIX) ||
          key.startsWith(LIKED_PREFIX) ||
          key.startsWith(RECENTLY_PLAYED_PREFIX) || key.startsWith("musicdeck:offline-taste-recently-played:v1:"))
      ) {
        keys.push(key);
      }
    }
    keys.forEach((key) => localStorage.removeItem(key));
  } catch {
    /* Best-effort cleanup. */
  }
}
