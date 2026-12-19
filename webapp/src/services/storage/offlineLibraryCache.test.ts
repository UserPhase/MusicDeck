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

test("pre-isolation playlist metadata is not exposed to a former listening admin", () => {
  localStorage.setItem("musicdeck:offline-playlists:v1:admin", JSON.stringify({ playlists: [{ id: "p", name: "Old private" }] }));
  localStorage.setItem("musicdeck:offline-playlist-tracks:v1:admin", JSON.stringify({ order: ["p"], byId: { p: { id: "p", name: "Old private" } } }));
  writeCachedLikedTracks("admin", [{ id: "t", title: "Keep liked music" }]);
  expect(readCachedPlaylists("admin")).toEqual([]);
  expect(readCachedPlaylist("admin", "p")).toBeNull();
  expect(readCachedLikedTracks("admin")).toEqual([expect.objectContaining({ id: "t" })]);
  writeCachedPlaylists("admin", [{ id: "own", name: "Own playlist" }]);
  expect(readCachedPlaylists("admin")).toEqual([expect.objectContaining({ id: "own" })]);
});
