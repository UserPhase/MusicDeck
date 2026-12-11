const CACHE_PREFIX = "musicdeck:home-cache:v1:";
const MAX_SHELF_ITEMS = 12;

export interface HomeCachedMetadata {
  updatedAt: number;
  recentAlbums?: Record<string, unknown>[];
  recentTracks?: Record<string, unknown>[];
  discoverTracks?: Record<string, unknown>[];
  discoverAlbums?: Record<string, unknown>[];
  discoverArtists?: Record<string, unknown>[];
  unexploredArtists?: Record<string, unknown>[];
  deepCuts?: Record<string, unknown>[];
  recentPlaylists?: Record<string, unknown>[];
}

export type HomeShelfKey = Exclude<keyof HomeCachedMetadata, "updatedAt">;

function cacheKey(owner: string): string {
  return `${CACHE_PREFIX}${owner}`;
}

function sanitizeItems(items: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(items)) return undefined;
  return items
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .slice(0, MAX_SHELF_ITEMS);
}

/** Reads lightweight cached Home shelf metadata for a local offline owner. */
export function readHomeMetadataCache(owner: string | null | undefined): HomeCachedMetadata | null {
  if (!owner) return null;
  try {
    const raw = localStorage.getItem(cacheKey(String(owner)));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as HomeCachedMetadata;
  } catch {
    return null;
  }
}

/** Merges fresh Home shelf metadata into the owner-scoped local cache. */
export function writeHomeMetadataCache(
  owner: string | null | undefined,
  patch: Partial<Record<HomeShelfKey, Record<string, unknown>[]>>,
): void {
  if (!owner) return;
  try {
    const existing = readHomeMetadataCache(owner) ?? { updatedAt: Date.now() };
    const next: HomeCachedMetadata = { ...existing, updatedAt: Date.now() };
    (Object.keys(patch) as HomeShelfKey[]).forEach((key) => {
      const sanitized = sanitizeItems(patch[key]);
      if (sanitized !== undefined) {
        next[key] = sanitized;
      }
    });
    localStorage.setItem(cacheKey(String(owner)), JSON.stringify(next));
  } catch {
    /* Cache writes are best-effort and must never interrupt playback or rendering. */
  }
}

/** Clears cached Home metadata for one owner or all owners on explicit sign-out. */
export function clearHomeMetadataCache(owner?: string | null): void {
  try {
    if (owner) {
      localStorage.removeItem(cacheKey(String(owner)));
      return;
    }
    const keys: string[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key && key.startsWith(CACHE_PREFIX)) keys.push(key);
    }
    keys.forEach((key) => localStorage.removeItem(key));
  } catch {
    /* Best-effort cleanup. */
  }
}
