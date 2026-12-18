import {
  clearOfflineLibraryCache,
  readCachedLikedTracks,
  readCachedPlaylist,
  readCachedPlaylists,
  writeCachedLikedTracks,
  writeCachedPlaylist,
  writeCachedPlaylists,
} from "./offlineLibraryCache";

beforeEach(() => {
  localStorage.clear();
});

test("stores and reads playlists, playlist details, and liked tracks isolated per owner", () => {
  writeCachedPlaylists("alice", [
    { id: "p1", name: "Road Trip", songCount: 12 },
    { id: "p2", name: "Study", songCount: 5 },
  ]);
  writeCachedPlaylist("alice", {
    id: "p1",
    name: "Road Trip",
    songCount: 2,
    entry: [
      { id: "t1", title: "Saved Track", artist: "Artist A", duration: 200 },
      { id: "t2", title: "Cloud Only", artist: "Artist B", duration: 180 },
    ],
  });
  writeCachedLikedTracks("alice", [
    { id: "t1", title: "Saved Track", artist: "Artist A" },
  ]);

  expect(readCachedPlaylists("alice")).toEqual([
    expect.objectContaining({ id: "p1", name: "Road Trip", songCount: 12 }),
    expect.objectContaining({ id: "p2", name: "Study", songCount: 5 }),
  ]);
  expect(readCachedPlaylists("bob")).toEqual([]);

  const detail = readCachedPlaylist("alice", "p1");
  expect(detail?.name).toBe("Road Trip");
  expect(detail?.entry.map((t) => t.id)).toEqual(["t1", "t2"]);
  expect(readCachedPlaylist("bob", "p1")).toBeNull();

  expect(readCachedLikedTracks("alice").map((t) => t.id)).toEqual(["t1"]);
  expect(readCachedLikedTracks("bob")).toEqual([]);

  clearOfflineLibraryCache("alice");
  expect(readCachedPlaylists("alice")).toEqual([]);
  expect(readCachedPlaylist("alice", "p1")).toBeNull();
  expect(readCachedLikedTracks("alice")).toEqual([]);
});
