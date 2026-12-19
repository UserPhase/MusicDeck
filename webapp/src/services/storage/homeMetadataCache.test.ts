import {
  clearHomeMetadataCache,
  readHomeMetadataCache,
  writeHomeMetadataCache,
} from "./homeMetadataCache";

beforeEach(() => {
  localStorage.clear();
});

test("scopes cached Home shelf metadata per offline owner and merges patches", () => {
  writeHomeMetadataCache("alice", {
    recentAlbums: [{ id: "album-1", name: "Discovery" }],
  });
  writeHomeMetadataCache("alice", {
    recentTracks: [{ id: "track-1", title: "Digital Love" }],
  });
  writeHomeMetadataCache("bob", {
    recentAlbums: [{ id: "album-2", name: "Homework" }],
  });

  const alice = readHomeMetadataCache("alice");
  const bob = readHomeMetadataCache("bob");
  expect(alice?.recentAlbums).toEqual([{ id: "album-1", name: "Discovery" }]);
  expect(alice?.recentTracks).toEqual([{ id: "track-1", title: "Digital Love" }]);
  expect(typeof alice?.updatedAt).toBe("number");
  expect(bob?.recentAlbums).toEqual([{ id: "album-2", name: "Homework" }]);
  expect(bob?.recentTracks).toBeUndefined();
});

test("clears cached Home metadata for one owner or all owners on sign-out", () => {
  writeHomeMetadataCache("alice", { recentAlbums: [{ id: "album-1" }] });
  writeHomeMetadataCache("bob", { recentAlbums: [{ id: "album-2" }] });

  clearHomeMetadataCache("alice");
  expect(readHomeMetadataCache("alice")).toBeNull();
  expect(readHomeMetadataCache("bob")?.recentAlbums).toEqual([{ id: "album-2" }]);

  clearHomeMetadataCache();
  expect(readHomeMetadataCache("bob")).toBeNull();
});

test("keeps all 50 server history shortcuts offline without enlarging ordinary shelves", () => {
  const items = Array.from({ length: 50 }, (_, index) => ({ id: `item-${index}` }));
  writeHomeMetadataCache("alice", { recentPlaylists: items, recentAlbums: items });
  expect(readHomeMetadataCache("alice")?.recentPlaylists).toEqual(items);
  expect(readHomeMetadataCache("alice")?.recentAlbums).toEqual(items.slice(0, 12));
});

test("a changed taste revision does not relabel old personalized shelves as fresh", () => {
  writeHomeMetadataCache("alice", { recentTracks: [{ id: "local" }], discoverTracks: [{ id: "old" }], deepCuts: [{ id: "old-cut" }] }, 3);
  expect(readHomeMetadataCache("alice", 3)?.discoverTracks).toEqual([{ id: "old" }]);
  expect(readHomeMetadataCache("alice", 4)?.discoverTracks).toBeUndefined();
  expect(readHomeMetadataCache("alice", 4)?.recentTracks).toEqual([{ id: "local" }]);
  writeHomeMetadataCache("alice", { discoverTracks: [{ id: "fresh" }] }, 4);
  expect(readHomeMetadataCache("alice", 4)?.discoverTracks).toEqual([{ id: "fresh" }]);
  expect(readHomeMetadataCache("alice", 4)?.deepCuts).toBeUndefined();
});

test("drops only pre-isolation playlist shortcuts from an old Home cache", () => {
  localStorage.setItem("musicdeck:home-cache:v1:admin", JSON.stringify({
    updatedAt: 123, recentPlaylists: [{ id: "private" }], recentAlbums: [{ id: "album" }],
  }));
  expect(readHomeMetadataCache("admin")?.recentPlaylists).toBeUndefined();
  expect(readHomeMetadataCache("admin")?.recentAlbums).toEqual([{ id: "album" }]);
  writeHomeMetadataCache("admin", { recentPlaylists: [{ id: "own" }] });
  expect(readHomeMetadataCache("admin")?.recentPlaylists).toEqual([{ id: "own" }]);
});
