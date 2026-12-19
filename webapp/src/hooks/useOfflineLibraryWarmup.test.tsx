import { act, renderHook } from "@testing-library/react";
import { getPlaylist, getPlaylists } from "../api/playlists";
import { readCachedPlaylist, writeCachedPlaylist } from "../services/storage/offlineLibraryCache";
import { useOfflineLibraryWarmup } from "./useOfflineLibraryWarmup";

jest.mock("../api/playlists", () => ({ getPlaylist: jest.fn(), getPlaylists: jest.fn() }));

const getDetail = getPlaylist as jest.Mock;
const getIndex = getPlaylists as jest.Mock;
const summary = { id: "p1", name: "Playlist", songCount: 400 };
const entryAt = (offset: number, length: number) => Array.from({ length }, (_, i) => ({
  id: `track-${(offset + i) % 80}`, title: "Track", playlistItemId: `item-${offset + i}`,
}));
const first = { ...summary, editRevision: 7, sharingRevision: 3,
  window: { offset: 0, nextOffset: 200 }, entry: entryAt(0, 200) };
const second = { ...summary, editRevision: 7, sharingRevision: 3,
  window: { offset: 200, nextOffset: 250 }, entry: entryAt(200, 50) };

async function advance(ms = 1200) {
  await act(async () => { jest.advanceTimersByTime(ms); });
}

beforeEach(() => {
  jest.useFakeTimers();
  localStorage.clear();
  getDetail.mockReset();
  getIndex.mockReset().mockResolvedValue([summary]);
});

afterEach(() => { jest.useRealTimers(); });

test("warms a short playlist in one legal window and does not reread it on a later sync", async () => {
  const short = { ...summary, songCount: 1, entry: entryAt(0, 1) };
  getIndex.mockResolvedValue([short]);
  getDetail.mockResolvedValue(short);
  renderHook(() => useOfflineLibraryWarmup("alice", true));
  await advance();
  expect(getDetail).toHaveBeenCalledWith("p1", expect.any(AbortSignal), { cache: "no-store", window: { limit: 200 } });
  expect(readCachedPlaylist("alice", "p1")?.entry).toEqual(short.entry);
  act(() => window.dispatchEvent(new Event("playlistsChanged")));
  await advance(250);
  expect(getDetail).toHaveBeenCalledTimes(1);
});

test("repairs an incomplete cache with two revision-bound pages, preserving 250 ordered occurrences", async () => {
  writeCachedPlaylist("alice", { ...summary, entry: entryAt(0, 200) });
  getDetail.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  renderHook(() => useOfflineLibraryWarmup("alice", true));
  await advance();
  expect(getDetail).toHaveBeenCalledTimes(2);
  expect(getDetail).toHaveBeenNthCalledWith(2, "p1", expect.any(AbortSignal), { cache: "no-store", window: {
    offset: 200, limit: 50, editRevision: 7, sharingRevision: 3,
  } });
  expect(readCachedPlaylist("alice", "p1")?.entry).toEqual([...first.entry, ...second.entry]);
  expect(readCachedPlaylist("alice", "p1")?.songCount).toBe(400);
  act(() => window.dispatchEvent(new Event("playlistsChanged")));
  await advance(250);
  expect(getDetail).toHaveBeenCalledTimes(2);
});

test("does not cache pages from different playlist revisions or discard a previously available tracklist", async () => {
  const previous = { ...summary, entry: entryAt(0, 180) };
  writeCachedPlaylist("alice", previous);
  getDetail.mockResolvedValueOnce(first).mockResolvedValueOnce({ ...second, editRevision: 8 });
  renderHook(() => useOfflineLibraryWarmup("alice", true));
  await advance();
  expect(getDetail).toHaveBeenCalledTimes(2);
  expect(readCachedPlaylist("alice", "p1")?.entry).toEqual(previous.entry);
});

test("an account change aborts an in-flight continuation without writing another account's cache", async () => {
  let resolvePage: (value: typeof second) => void = () => {};
  getDetail.mockResolvedValueOnce(first).mockImplementationOnce(() => new Promise(resolve => { resolvePage = resolve; }));
  const { rerender } = renderHook(({ owner }) => useOfflineLibraryWarmup(owner, true), { initialProps: { owner: "alice" } });
  await advance();
  expect(getDetail).toHaveBeenCalledTimes(2);
  const signal = getDetail.mock.calls[1][1] as AbortSignal;
  rerender({ owner: "bob" });
  expect(signal.aborted).toBe(true);
  await act(async () => { resolvePage(second); });
  expect(readCachedPlaylist("alice", "p1")).toBeNull();
  expect(readCachedPlaylist("bob", "p1")).toBeNull();
});
