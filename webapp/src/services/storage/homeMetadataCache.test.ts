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
