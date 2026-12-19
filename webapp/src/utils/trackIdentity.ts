/**
 * Canonical track identity & cross-release equivalence matching.
 *
 * Mirrors `server-rust/src/catalog/identity.rs` and `track_dedup.rs` so that
 * Single, Album, and Compilation releases of the exact same recording are
 * recognized as equivalent across likes, playlists, offline downloads, search,
 * mixes, and playback—while preserving exact provider `id` values for streams,
 * scrobbling, and album tracklists, and never collapsing distinct versions
 * (Live, Remix, Acoustic, Instrumental, Demo, Extended, Sped Up, Slowed, etc.).
 */

export const TRACK_DURATION_TOLERANCE_SECONDS = 3;

export interface TrackLike {
  id?: string | number | null;
  trackId?: string | number | null;
  title?: string | null;
  name?: string | null;
  artist?: string | { name?: string | null } | null;
  artistName?: string | null;
  artistCredits?: ReadonlyArray<{ id?: string | null; name?: string | null }> | null;
  album?: string | { title?: string | null; name?: string | null } | null;
  albumName?: string | null;
  duration?: number | null;
  metadataDuration?: number | null;
  durationSeconds?: number | null;
  isrc?: string | null;
  musicBrainzId?: string | null;
  identityHints?: {
    musicBrainzId?: string | null;
    isrc?: string | null;
    upc?: string | null;
  } | null;
  metadata?: {
    durationSeconds?: number | null;
    isrc?: string | null;
    musicBrainzId?: string | null;
    [key: string]: unknown;
  } | null;
  canonicalTrackKey?: string | null;
  [key: string]: unknown;
}

export interface NormalizedTrackIdentity {
  id: string;
  mbid: string;
  isrc: string;
  baseTitle: string;
  primaryArtist: string;
  versionSignature: string;
  durationSeconds: number | null;
  canonicalKey: string;
}

const FEATURING_SUFFIX_RE =
  /(?:\s*[([](?:feat\.?|featuring|ft\.?)\s+[^)\]]*[)\]]|\s*(?:[-,]\s*)?(?:feat\.?|featuring|ft\.?)\s+.+)$/i;

const RELEASE_EDITION_RE =
  /\s*(?:[([](?:single|album)\s+version[)\]]|-\s*(?:single|album)\s+version\b)/gi;

const DISTINCT_VERSION_RE =
  /\b(live|remix|radio\s+edit|deluxe|reissue|remaster(?:ed)?|extended|acoustic|instrumental|demo|sped[\s-]+up|slowed|reverb|unplugged|karaoke|a\s*cappella|club\s+mix|dub|vip|orchestral|symphonic|stripped|clean|mono|stereo)\b/gi;

const PLACEHOLDER_TITLES = new Set(["", "unknown title", "unavailable track"]);
const PLACEHOLDER_ARTISTS = new Set(["", "unknown artist"]);

function normalizeCode(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

export function normalizeMusicText(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  const decomposed = value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  const ampersandExpanded = decomposed.replace(/&/g, " and ");
  const withoutFeat = ampersandExpanded.replace(FEATURING_SUFFIX_RE, "");
  return withoutFeat
    .toLowerCase()
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, " ")
    .trim();
}

function canonicalizeVersionToken(raw: string): string {
  const normalized = normalizeMusicText(raw);
  if (!normalized) return "";
  if (normalized === "remastered") return "remaster";
  if (normalized === "a cappella") return "acapella";
  return normalized;
}

/**
 * Extracts a deterministic sorted version/mix signature from a track title so
 * studio tracks never collide with live, remix, acoustic, instrumental, demo,
 * extended, sped up, slowed, radio edit, or remastered variants.
 */
export function extractTrackVersionSignature(title: unknown): string {
  if (typeof title !== "string" || !title) return "";
  const decomposed = title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  const matches = decomposed.match(DISTINCT_VERSION_RE);
  if (!matches || !matches.length) return "";
  const unique = Array.from(new Set(matches.map(canonicalizeVersionToken).filter(Boolean)));
  unique.sort();
  return unique.join("+");
}

/**
 * Server taste-exclusion identity. Unlike catalog equivalence, the server's
 * taste key keeps the original normalized title and raw version token names.
 */
export function tasteRecordingKey(title: unknown, artist: unknown): string {
  if (typeof title !== "string" || typeof artist !== "string") return "";
  const normalizedTitle = normalizeMusicText(title), normalizedArtist = normalizeMusicText(artist);
  if (!normalizedTitle || !normalizedArtist) return "";
  const decomposed = title.normalize("NFKD").replace(/[̀-ͯ]/g, "");
  const tokens = [...new Set((decomposed.match(DISTINCT_VERSION_RE) ?? []).map(normalizeMusicText).filter(Boolean))].sort();
  return JSON.stringify([normalizedArtist, normalizedTitle, tokens.join("+")]);
}

function extractRawTitle(track: TrackLike | null | undefined): string {
  if (!track) return "";
  const raw = track.title ?? track.name;
  return typeof raw === "string" ? raw : "";
}

function extractRawPrimaryArtist(track: TrackLike | null | undefined): string {
  if (!track) return "";
  if (Array.isArray(track.artistCredits)) {
    const firstCredit = track.artistCredits.find((c) => typeof c?.name === "string" && c.name.trim());
    if (firstCredit?.name) return firstCredit.name;
  }
  if (typeof track.artist === "string" && track.artist.trim()) return track.artist;
  if (track.artist && typeof track.artist === "object" && typeof track.artist.name === "string" && track.artist.name.trim()) {
    return track.artist.name;
  }
  if (typeof track.artistName === "string" && track.artistName.trim()) return track.artistName;
  return "";
}

function extractRawAlbum(track: TrackLike | null | undefined): string {
  if (!track) return "";
  if (typeof track.album === "string" && track.album.trim()) return track.album;
  if (track.album && typeof track.album === "object") {
    const nested = track.album.title ?? track.album.name;
    if (typeof nested === "string" && nested.trim()) return nested;
  }
  if (typeof track.albumName === "string" && track.albumName.trim()) return track.albumName;
  return "";
}

function extractDurationSeconds(track: TrackLike | null | undefined): number | null {
  if (!track) return null;
  const candidates = [
    track.metadataDuration,
    track.duration,
    track.durationSeconds,
    track.metadata?.durationSeconds,
  ];
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue;
    const numeric = Number(candidate);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
  }
  return null;
}

export function normalizeTrackTitleForMatching(title: unknown): string {
  if (typeof title !== "string" || !title) return "";
  const stripped = title.replace(RELEASE_EDITION_RE, "");
  return normalizeMusicText(stripped);
}

export function extractTrackIdentity(track: TrackLike | null | undefined): NormalizedTrackIdentity {
  const idRaw = track?.id ?? track?.trackId;
  const id = idRaw !== null && idRaw !== undefined ? String(idRaw).trim() : "";
  const mbid = normalizeCode(
    track?.identityHints?.musicBrainzId ??
    track?.musicBrainzId ??
    track?.metadata?.musicBrainzId,
  );
  const isrc = normalizeCode(
    track?.identityHints?.isrc ??
    track?.isrc ??
    track?.metadata?.isrc,
  );
  const rawTitle = extractRawTitle(track);
  const rawArtist = extractRawPrimaryArtist(track);
  const baseTitle = normalizeTrackTitleForMatching(rawTitle);
  const primaryArtist = normalizeMusicText(rawArtist);
  const versionSignature = extractTrackVersionSignature(rawTitle);
  const durationSeconds = extractDurationSeconds(track);

  let canonicalKey = "";
  if (mbid) {
    canonicalKey = `mbid:${mbid}`;
  } else if (isrc) {
    canonicalKey = `isrc:${isrc}`;
  } else if (!PLACEHOLDER_TITLES.has(baseTitle) && !PLACEHOLDER_ARTISTS.has(primaryArtist)) {
    canonicalKey = versionSignature
      ? `rec:${primaryArtist}::${baseTitle}::${versionSignature}`
      : `rec:${primaryArtist}::${baseTitle}`;
  } else if (id) {
    canonicalKey = `id:${id}`;
  }

  return {
    id,
    mbid,
    isrc,
    baseTitle,
    primaryArtist,
    versionSignature,
    durationSeconds,
    canonicalKey,
  };
}

/** Deterministic recording key (preserves version qualifiers; omits album name). */
export function canonicalTrackKey(track: TrackLike | null | undefined): string {
  return extractTrackIdentity(track).canonicalKey;
}

function hasStrongConflict(left: string, right: string): boolean {
  return Boolean(left && right && left !== right);
}

function durationsCompatible(left: number | null, right: number | null): boolean {
  if (left === null || right === null) return true;
  return Math.abs(left - right) <= TRACK_DURATION_TOLERANCE_SECONDS;
}

/** Returns true when two tracks represent the exact same recording across releases. */
export function areTracksEquivalent(
  left: TrackLike | null | undefined,
  right: TrackLike | null | undefined,
): boolean {
  if (!left || !right) return false;
  const a = extractTrackIdentity(left);
  const b = extractTrackIdentity(right);
  return areTrackIdentitiesEquivalent(a, b);
}

export function areTrackIdentitiesEquivalent(
  a: NormalizedTrackIdentity,
  b: NormalizedTrackIdentity,
): boolean {
  if (a.id && b.id && a.id === b.id) return true;
  if (a.mbid && b.mbid) return a.mbid === b.mbid;
  if (a.isrc && b.isrc) return a.isrc === b.isrc;
  if (hasStrongConflict(a.mbid, b.mbid) || hasStrongConflict(a.isrc, b.isrc)) return false;

  if (
    PLACEHOLDER_TITLES.has(a.baseTitle) ||
    PLACEHOLDER_TITLES.has(b.baseTitle) ||
    PLACEHOLDER_ARTISTS.has(a.primaryArtist) ||
    PLACEHOLDER_ARTISTS.has(b.primaryArtist)
  ) {
    return false;
  }

  if (a.baseTitle !== b.baseTitle) return false;
  if (a.primaryArtist !== b.primaryArtist) return false;
  if (a.versionSignature !== b.versionSignature) return false;
  return durationsCompatible(a.durationSeconds, b.durationSeconds);
}

/**
 * Fast O(1) lookup index mapping any track to its exact-ID or canonically
 * equivalent entry (e.g., verified offline manifests, liked tracks, playlist items).
 */
export class TrackEquivalenceIndex<T> {
  private readonly byId = new Map<string, T>();
  private readonly byMbid = new Map<string, T>();
  private readonly byIsrc = new Map<string, T>();
  private readonly bySignature = new Map<string, Array<{ identity: NormalizedTrackIdentity; value: T }>>();

  constructor(entries: Iterable<{ track: TrackLike; value: T }> = []) {
    for (const entry of entries) {
      this.add(entry.track, entry.value);
    }
  }

  add(track: TrackLike | null | undefined, value: T): void {
    if (!track) return;
    const identity = extractTrackIdentity(track);
    if (identity.id && !this.byId.has(identity.id)) this.byId.set(identity.id, value);
    if (identity.mbid && !this.byMbid.has(identity.mbid)) this.byMbid.set(identity.mbid, value);
    if (identity.isrc && !this.byIsrc.has(identity.isrc)) this.byIsrc.set(identity.isrc, value);

    if (!PLACEHOLDER_TITLES.has(identity.baseTitle) && !PLACEHOLDER_ARTISTS.has(identity.primaryArtist)) {
      const sigKey = `${identity.primaryArtist}::${identity.baseTitle}::${identity.versionSignature}`;
      const bucket = this.bySignature.get(sigKey);
      if (bucket) {
        bucket.push({ identity, value });
      } else {
        this.bySignature.set(sigKey, [{ identity, value }]);
      }
    }
  }

  getById(trackId: string | number | null | undefined): T | undefined {
    if (trackId === null || trackId === undefined) return undefined;
    return this.byId.get(String(trackId).trim());
  }

  /** Primary exact-ID lookup followed by canonical recording fallback. */
  find(trackOrId: TrackLike | string | number | null | undefined): T | undefined {
    if (trackOrId === null || trackOrId === undefined) return undefined;
    if (typeof trackOrId === "string" || typeof trackOrId === "number") {
      return this.byId.get(String(trackOrId).trim());
    }
    const identity = extractTrackIdentity(trackOrId);
    if (identity.id) {
      const direct = this.byId.get(identity.id);
      if (direct !== undefined) return direct;
    }
    if (identity.mbid) {
      const matched = this.byMbid.get(identity.mbid);
      if (matched !== undefined) return matched;
    }
    if (identity.isrc) {
      const matched = this.byIsrc.get(identity.isrc);
      if (matched !== undefined) return matched;
    }
    if (!PLACEHOLDER_TITLES.has(identity.baseTitle) && !PLACEHOLDER_ARTISTS.has(identity.primaryArtist)) {
      const sigKey = `${identity.primaryArtist}::${identity.baseTitle}::${identity.versionSignature}`;
      const bucket = this.bySignature.get(sigKey);
      if (bucket) {
        for (const candidate of bucket) {
          if (
            !hasStrongConflict(identity.mbid, candidate.identity.mbid) &&
            !hasStrongConflict(identity.isrc, candidate.identity.isrc) &&
            durationsCompatible(identity.durationSeconds, candidate.identity.durationSeconds)
          ) {
            return candidate.value;
          }
        }
      }
    }
    return undefined;
  }

  /** Returns all entries equivalent to `trackOrId` (e.g., for unliking all equivalent IDs). */
  findAll(trackOrId: TrackLike | string | number | null | undefined): T[] {
    if (trackOrId === null || trackOrId === undefined) return [];
    if (typeof trackOrId === "string" || typeof trackOrId === "number") {
      const direct = this.byId.get(String(trackOrId).trim());
      return direct !== undefined ? [direct] : [];
    }
    const identity = extractTrackIdentity(trackOrId);
    const results = new Set<T>();
    if (identity.id) {
      const direct = this.byId.get(identity.id);
      if (direct !== undefined) results.add(direct);
    }
    if (identity.mbid) {
      const matched = this.byMbid.get(identity.mbid);
      if (matched !== undefined) results.add(matched);
    }
    if (identity.isrc) {
      const matched = this.byIsrc.get(identity.isrc);
      if (matched !== undefined) results.add(matched);
    }
    if (!PLACEHOLDER_TITLES.has(identity.baseTitle) && !PLACEHOLDER_ARTISTS.has(identity.primaryArtist)) {
      const sigKey = `${identity.primaryArtist}::${identity.baseTitle}::${identity.versionSignature}`;
      const bucket = this.bySignature.get(sigKey);
      if (bucket) {
        for (const candidate of bucket) {
          if (
            !hasStrongConflict(identity.mbid, candidate.identity.mbid) &&
            !hasStrongConflict(identity.isrc, candidate.identity.isrc) &&
            durationsCompatible(identity.durationSeconds, candidate.identity.durationSeconds)
          ) {
            results.add(candidate.value);
          }
        }
      }
    }
    return Array.from(results);
  }
}

function isLikelySingleRelease(track: TrackLike): boolean {
  const album = extractRawAlbum(track);
  if (!album || /^unknown album$/i.test(album.trim())) return true;
  if (/(?:\s*-\s*single|\(\s*single\s*\)|\[\s*single\s*\])$/i.test(album.trim())) return true;
  const titleNorm = normalizeTrackTitleForMatching(extractRawTitle(track));
  const albumNorm = normalizeMusicText(album);
  return Boolean(titleNorm && albumNorm && titleNorm === albumNorm);
}

function isLibraryTrackLike(track: TrackLike): boolean {
  const id = String(track.id ?? "");
  if (id.startsWith("external_") || track.sample) return false;
  return Boolean(
    track.isDownloaded ||
    (track.availability as { libraryAvailable?: boolean } | undefined)?.libraryAvailable ||
    (track.source as { kind?: string } | undefined)?.kind === "library" ||
    (!track.external && !["external", "deezer", "itunes", "spotify"].includes(String(track.provider || "").toLowerCase())),
  );
}

export interface DeduplicateTracksOptions<T extends TrackLike> {
  isDownloaded?: (track: T) => boolean;
  isLiked?: (track: T) => boolean;
}

function trackPreferenceScore<T extends TrackLike>(
  track: T,
  options?: DeduplicateTracksOptions<T>,
): number {
  let score = 0;
  if (options?.isDownloaded?.(track)) score += 40;
  if (options?.isLiked?.(track)) score += 20;
  if (isLibraryTrackLike(track)) score += 10;
  if (!isLikelySingleRelease(track)) score += 5;
  return score;
}

/**
 * Deduplicates canonically equivalent tracks while preserving first-seen slot order,
 * preferring downloaded, liked, in-library, and full-album releases over singles.
 */
export function deduplicateEquivalentTracks<T extends TrackLike>(
  tracks: readonly T[],
  options?: DeduplicateTracksOptions<T>,
): T[] {
  const result: T[] = [];
  const index = new TrackEquivalenceIndex<number>();

  for (const track of tracks) {
    if (!track) continue;
    const existingSlot = index.find(track);
    if (existingSlot === undefined) {
      const slot = result.length;
      result.push(track);
      index.add(track, slot);
    } else {
      const current = result[existingSlot];
      if (trackPreferenceScore(track, options) > trackPreferenceScore(current, options)) {
        result[existingSlot] = track;
      }
      index.add(track, existingSlot);
    }
  }

  return result;
}
