import { getCoverUrl } from "../api/musicdeck";
import { isDefaultPlaceholder } from "./placeholderDetector";
import { isBrowserIntegrationAllowed } from "../services/privacyPolicy";
import { ALBUM_ARTWORK_LOOKUP_PATH, isExternalArtworkPath } from "../services/storage/cachePolicy";
import { resolveDesktopApiUrl, stripDesktopApiOrigin } from "../services/desktop/desktopRuntime";

function ownArtwork(entity, size) {
  if (!entity || typeof entity !== "object") return [];
  const id = entity.coverArt || entity.artworkId || entity.artwork?.id;
  return [
    entity.coverUrl,
    entity.artworkUrl,
    entity.artwork?.url,
    isDefaultPlaceholder(id) ? null : getCoverUrl(id, size),
  ].filter((url) => {
    if (typeof url !== "string" || isDefaultPlaceholder(url)) return false;
    const relative = stripDesktopApiOrigin(url);
    const valid = /^https?:\/\//i.test(relative) || (relative.startsWith("/") && !relative.startsWith("//"));
    if (!valid) return false;
    return isBrowserIntegrationAllowed("artwork") || (
      relative.startsWith("/") && !relative.startsWith("//") && !isExternalArtworkPath(relative.split("?")[0])
    );
  });
}

export function albumArtworkFallback(entity) {
  const artist = entity?.artist || entity?.artistName;
  const album = typeof entity?.album === "string" ? entity.album : entity?.album?.name || entity?.albumName || entity?.name;
  if (typeof artist !== "string" || typeof album !== "string" || !artist.trim() || !album.trim() ||
      /^unknown artist$/i.test(artist.trim()) || /^unknown album$/i.test(album.trim())) return null;
  return `${ALBUM_ARTWORK_LOOKUP_PATH}?${new URLSearchParams({ artist: artist.trim(), album: album.trim() })}`;
}

/** Native IDs always use the authenticated proxy; URLs are never encoded as IDs. */
export function artworkCandidates(entity, size) {
  const children = [entity?.tracks, entity?.song, entity?.entry].filter(Array.isArray).flat();
  const own = ownArtwork(entity, size);
  const albumLookup = /^\/api\/albums\/[^/?]+\/artwork$/.test(entity?.albumArtworkUrl || "")
    ? resolveDesktopApiUrl(`${entity.albumArtworkUrl}?${new URLSearchParams({ size: String(size || 360) })}`) : null;
  const canonical = albumLookup && own.find((url) =>
    /^\/api\/artwork\/[^/?]+(?:\?.*)?$/.test(stripDesktopApiOrigin(url)));
  const canonicalPath = canonical && stripDesktopApiOrigin(canonical).split("?")[0];
  const thumbnail = canonicalPath && (own.find((url) => {
    const [path, query] = stripDesktopApiOrigin(url).split("?");
    return path === canonicalPath && new URLSearchParams(query).has("size");
  }) || (size && !canonical.includes("?") ? `${canonical}?size=${encodeURIComponent(size)}` : canonical));
  const candidates = [
    thumbnail,
    albumLookup,
    ...own,
    ...ownArtwork(entity?.album, size),
    ...children.flatMap((track) => [
      ...ownArtwork(track, size),
      ...ownArtwork(track?.album, size),
    ]),
  ];
  const blocked = new Set((entity?.unavailableArtworkIds || []).map((id) => `/api/artwork/${encodeURIComponent(id)}`));
  return [...new Set(candidates)].filter((url) => url && !blocked.has(stripDesktopApiOrigin(url).split("?")[0]));
}

export function resolveArtworkUrl(entity, size, accepts) {
  const candidates = artworkCandidates(entity, size);
  return (accepts ? candidates.find(accepts) : candidates[0]) || null;
}
