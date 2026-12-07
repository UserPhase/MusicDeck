import { ALBUM_ARTWORK_LOOKUP_PATH, ARTWORK_CACHE_PREFIX } from "./cachePolicy";
import { albumArtworkFallback, artworkCandidates } from "../../utils/resolveArtworkUrl";
import { isBrowserIntegrationAllowed } from "../privacyPolicy";

const ARTWORK_PATH = /^\/api\/(?:artwork\/(?:external\/)?[^/]+|(?:albums|tracks)\/[^/]+\/artwork)$/;
const MAX_BYTES = 512 * 1024;
const ARTWORK_TYPES = /^image\/(?:jpeg|png|webp|gif)(?:\s*;|$)/i;

export function androidArtworkUrls(candidates: readonly (string | null | undefined)[]): string[] {
  const urls = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || candidate.length > 1024) continue;
    try {
      const url = new URL(candidate, window.location.origin);
      if (url.origin === window.location.origin && !url.username && !url.password && !url.hash &&
          (url.pathname === ALBUM_ARTWORK_LOOKUP_PATH || ARTWORK_PATH.test(url.pathname))) {
        urls.add(url.href);
        if (urls.size === 8) break;
      }
    } catch { /* Continue with the remaining candidates. */ }
  }
  return [...urls];
}

export function androidTrackArtworkUrls(track: object, allowLookup = isBrowserIntegrationAllowed("artwork")) {
  const covers = androidArtworkUrls(artworkCandidates(track, 360));
  const [lookup] = allowLookup ? androidArtworkUrls([albumArtworkFallback(track)]) : [];
  return lookup && !covers.includes(lookup) ? [...covers.slice(0, 7), lookup] : covers;
}

async function artworkBlob(response?: Response) {
  const type = response?.headers.get("content-type") ?? "";
  if (!response?.ok || !ARTWORK_TYPES.test(type) || Number(response.headers.get("content-length")) > MAX_BYTES) return;
  const reader = response.body?.getReader();
  if (!reader) return;
  try {
    const chunks: BlobPart[] = [];
    let size = 0;
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      size += next.value.byteLength;
      if (size > MAX_BYTES) return;
      chunks.push(next.value.slice().buffer);
    }
    if (size) return new Blob(chunks, { type });
  } finally { void reader.cancel().catch(() => undefined); }
}

export async function cachedOfflineArtwork(owner: string, urls: readonly string[]) {
  if (!urls.length || typeof caches === "undefined") return;
  try {
    const name = `${ARTWORK_CACHE_PREFIX}${encodeURIComponent(owner)}`;
    if (!await caches.has(name)) return;
    const cache = await caches.open(name);
    for (const url of new Set(urls)) {
      const exact = await cache.match(url);
      // Artist and album are part of the lookup's identity.
      const response = exact ?? (new URL(url).pathname === ALBUM_ARTWORK_LOOKUP_PATH ? undefined
        : await cache.match(url, { ignoreSearch: true }));
      const artwork = await artworkBlob(response);
      if (artwork) return artwork;
    }
  } catch { /* Artwork is optional for offline audio. */ }
}

export async function downloadOfflineArtwork(owner: string, urls: readonly string[], signal: AbortSignal) {
  const cached = await cachedOfflineArtwork(owner, urls);
  if (cached || !urls.length || signal.aborted) return cached;
  const request = new AbortController();
  const abort = () => request.abort();
  const timeout = setTimeout(abort, 3000);
  signal.addEventListener("abort", abort, { once: true });
  try {
    for (const url of urls) {
      if (request.signal.aborted) break;
      try {
        const artwork = await artworkBlob(await fetch(url, {
          signal: request.signal, credentials: "same-origin", mode: "same-origin", redirect: "error",
        }));
        if (artwork) return artwork;
      } catch { /* Continue with the remaining candidates. */ }
    }
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}
