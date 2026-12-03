import { startVisualPolling } from "../visualActivity";

export function invalidatePlaylistViews(): void {
  window.dispatchEvent(new Event("playlistsChanged"));
  window.dispatchEvent(new Event("smartPlaylistsChanged"));
}

export function refreshPlaylistsOnFocus(): () => void {
  return startVisualPolling(invalidatePlaylistViews, undefined, {
    immediate: false,
    refreshOnWindowFocus: true,
  });
}
