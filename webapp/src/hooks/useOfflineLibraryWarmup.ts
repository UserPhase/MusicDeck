import { useEffect } from "react";
import { getPlaylist, getPlaylists } from "../api/playlists";
import {
  readCachedPlaylist,
  writeCachedPlaylist,
  writeCachedPlaylists,
} from "../services/storage/offlineLibraryCache";

const WARMUP_DELAY_MS = 1200;
const MAX_PLAYLIST_DETAILS_TO_PREFETCH = 16;
const PREFETCH_TRACK_LIMIT = 250;
// The playlist detail API accepts at most 200 items per revision-bound window.
const PLAYLIST_WINDOW_LIMIT = 200;

function isOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/**
 * Keeps an owner-scoped local cache of playlists and playlist tracklists warm
 * whenever the user is signed in and online, so cold-opening the app in airplane
 * mode immediately shows both downloaded and undownloaded playlists (Spotify-style)
 * even if the user never visited the Playlists tab before losing connection.
 */
export function useOfflineLibraryWarmup(
  accountId: string | null | undefined,
  enabled: boolean,
): void {
  useEffect(() => {
    if (!enabled || !accountId) return undefined;
    let disposed = false;
    let activeController: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function syncLibrary(invalidation?: unknown) {
      if (disposed || isOffline()) return;
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      try {
        const playlists = await getPlaylists(undefined, { accountId, invalidation });
        if (disposed || controller.signal.aborted || !Array.isArray(playlists)) return;
        writeCachedPlaylists(accountId, playlists);

        let prefetched = 0;
        for (const playlist of playlists) {
          if (disposed || controller.signal.aborted || isOffline()) return;
          if (prefetched >= MAX_PLAYLIST_DETAILS_TO_PREFETCH) break;
          const id = playlist?.id != null ? String(playlist.id) : "";
          if (!id) continue;
          const existing = readCachedPlaylist(accountId, id);
          const expectedCount = typeof playlist.songCount === "number" ? playlist.songCount : undefined;
          const upToDate =
            existing &&
            (expectedCount === undefined ||
              (existing.songCount === expectedCount &&
                existing.entry.length >= Math.min(expectedCount, PREFETCH_TRACK_LIMIT)));
          if (upToDate) continue;
          prefetched += 1;
          try {
            const detail = await getPlaylist(id, controller.signal, {
              cache: "no-store",
              window: { limit: PLAYLIST_WINDOW_LIMIT },
            });
            if (disposed || controller.signal.aborted) return;
            if (!detail || detail.id !== id || !Array.isArray(detail.entry)) continue;
            const target = Math.min(detail.songCount, PREFETCH_TRACK_LIMIT);
            if (!Number.isInteger(target) || target < 0) continue;
            if (detail.entry.length >= target) {
              writeCachedPlaylist(accountId, detail);
              continue;
            }

            // Preserve the existing 250-track offline cache budget without
            // fetching the rest of a large playlist or mixing playlist revisions.
            const offset = detail.window?.nextOffset;
            if (detail.window?.offset !== 0 || offset !== detail.entry.length ||
                offset !== PLAYLIST_WINDOW_LIMIT || detail.editRevision == null ||
                detail.sharingRevision == null || isOffline()) continue;
            const page = await getPlaylist(id, controller.signal, {
              cache: "no-store",
              window: { offset, limit: target - offset,
                editRevision: detail.editRevision, sharingRevision: detail.sharingRevision },
            });
            if (disposed || controller.signal.aborted) return;
            if (!page || page.id !== id || page.songCount !== detail.songCount ||
                page.editRevision !== detail.editRevision || page.sharingRevision !== detail.sharingRevision ||
                page.window?.offset !== offset || page.entry?.length !== target - offset) continue;
            writeCachedPlaylist(accountId, { ...detail, entry: [...detail.entry, ...page.entry] });
          } catch {
            // Skip individual failures and keep warming remaining playlists.
          }
        }
      } catch {
        // Offline or transient network error; cached library stays intact.
      } finally {
        if (activeController === controller) activeController = null;
      }
    }

    const scheduleSync = (event?: Event) => {
      if (disposed) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        void syncLibrary(event);
      }, event ? 250 : WARMUP_DELAY_MS);
    };

    scheduleSync();
    window.addEventListener("playlistsChanged", scheduleSync);
    window.addEventListener("online", scheduleSync);
    return () => {
      disposed = true;
      clearTimeout(timer);
      activeController?.abort();
      window.removeEventListener("playlistsChanged", scheduleSync);
      window.removeEventListener("online", scheduleSync);
    };
  }, [accountId, enabled]);
}
