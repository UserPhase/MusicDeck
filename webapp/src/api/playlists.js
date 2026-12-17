import {
  request,
  requestDownloadStatus,
  getPlaylists as fetchPlaylists,
  getPlaylist as fetchPlaylist,
  patchPlaylist as requestUpdatePlaylist,
  createPlaylist as requestCreatePlaylist,
  addSongToPlaylist as requestAddSongToPlaylist,
  removeSongFromPlaylist as requestRemoveSongFromPlaylist,
  deletePlaylist as requestDeletePlaylist,
  setPlaylistArtwork as requestSetPlaylistArtwork,
  clearPlaylistArtwork as requestClearPlaylistArtwork,
  reorderPlaylistItems,
  editPlaylistTracks,
} from "./musicdeck";

export { reorderPlaylistItems, editPlaylistTracks };

export async function getPlaylistRecommendations(playlistId, source = "library", signal) {
  const invalidResponse = (message) => Object.assign(new Error(message), { code: "INVALID_PLAYLIST_RECOMMENDATIONS" });
  const result = await request(`/api/v1/playlists/${encodeURIComponent(playlistId)}/recommendations?${new URLSearchParams({ source })}`, {
    cache: "no-store",
    signal,
  }).catch((error) => {
    if (error instanceof SyntaxError) {
      throw invalidResponse("The server returned an empty or unreadable recommendations response.");
    }
    throw error;
  });
  if (Array.isArray(result?.items)) return result;
  if (Array.isArray(result?.tracks)) {
    throw invalidResponse("This server is running an older playlist recommendations API.");
  }
  throw invalidResponse("The server returned an empty or unreadable recommendations response.");
}


/*
 * Single source of truth for playlist read/write operations.
 *
 * Pages and components should use this module instead of
 * calling the raw Navidrome playlist endpoints directly.
 */


const playlistIndexReads = new Map();

export async function getPlaylists(signal, { accountId, invalidation } = {}) {
  // An individual caller's abort must not cancel the sidebar or grid.
  if (!accountId || signal) return fetchPlaylists(signal);
  const pending = playlistIndexReads.get(accountId);
  if (pending && (!invalidation || pending.invalidation === invalidation)) return pending.promise;
  const read = { invalidation, promise: null };
  read.promise = fetchPlaylists().finally(() => {
    if (playlistIndexReads.get(accountId) === read) playlistIndexReads.delete(accountId);
  });
  playlistIndexReads.set(accountId, read);
  return read.promise;
}

export async function getPinnedPlaylists(signal) {
  const { playlists = [] } = await request("/api/v1/playlist-organization", { signal, cache: "no-store" });
  return playlists.filter((playlist) => playlist.pinned).sort((a, b) => (a.pinPosition ?? 0) - (b.pinPosition ?? 0));
}

export async function getRecentlyPlayedPlaylists(signal) {
  const result = await request("/api/v1/playlists/recently-played", { signal, cache: "no-store" });
  return result.playlists || [];
}


export async function getPlaylist(playlistId, signal, options) {
  return fetchPlaylist(playlistId, signal, options);
}

export async function updatePlaylist(playlistId, updates) {
  return requestUpdatePlaylist(playlistId, updates);
}


export async function createPlaylist(name, description = "") {
  return requestCreatePlaylist(name, description);
}

export async function startSpotifyPlaylistImport(playlistUrl, timeout, outputFormat) {
  const data = await request("/api/v1/playlists/import-spotify", {
    method: "POST",
    body: JSON.stringify({ playlistUrl, timeout, outputFormat }),
  });
  return data.job;
}

export async function getSpotifyPlaylistImport(jobId, signal) {
  const data = await requestDownloadStatus(`/api/v1/playlists/import-spotify/${encodeURIComponent(jobId)}?summary=1`, signal);
  return data.job;
}


export async function cancelSpotifyPlaylistImport(jobId) {
  const data = await request(`/api/v1/playlists/import-spotify/${encodeURIComponent(jobId)}/cancel`, { method: "POST" });
  return data.job;
}

export async function retrySpotifyPlaylistWithDeezer(jobId) {
  const data = await request(`/api/v1/playlists/import-spotify/${encodeURIComponent(jobId)}/retry-deezer`, { method: "POST" });
  return data.job;
}

export async function deletePlaylist(playlistId) {
  return requestDeletePlaylist(playlistId);
}


/*
 * Add a song to a playlist.
 *
 * Navidrome's updatePlaylist only ever ADDS the song IDs it is
 * given — it never replaces the playlist's existing song list.
 * Resubmitting the current entries as songIdToAdd would
 * duplicate every existing song, so only the new song ID is
 * ever sent. IDs are compared as strings since Navidrome and
 * the UI do not always agree on string vs number ID types.
 */
export async function addSongToPlaylist(playlistId, songId) {
  return requestAddSongToPlaylist(
    playlistId,
    songId
  );

}


/*
 * Remove the song at the given queue index from a playlist.
 */
export async function removeSongFromPlaylist(
  playlistId,
  songIndex
) {
  return requestRemoveSongFromPlaylist(
    playlistId,
    songIndex
  );
}


/*
 * Playlist cover art.
 *
 * A playlist always resolves to one of exactly two modes: the automatic 2x2
 * collage of its first four tracks, or custom artwork that overrides it.
 * Setting artwork switches to custom mode; clearing it restores the collage.
 */
export async function setPlaylistArtwork(playlistId, image) {
  return requestSetPlaylistArtwork(playlistId, image);
}


export async function clearPlaylistArtwork(playlistId) {
  return requestClearPlaylistArtwork(playlistId);
}
