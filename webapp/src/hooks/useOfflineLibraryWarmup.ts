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
              existing.songCount === expectedCount ||
              (expectedCount > PREFETCH_TRACK_LIMIT && existing.entry.length >= PREFETCH_TRACK_LIMIT));
          if (upToDate) continue;
          prefetched += 1;
          try {
            const detail = await getPlaylist(id, controller.signal, {
              cache: "no-store",
              window: { limit: PREFETCH_TRACK_LIMIT },
            });
            if (disposed || controller.signal.aborted) return;
            if (detail && typeof detail === "object") {
              writeCachedPlaylist(accountId, detail);
            }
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
