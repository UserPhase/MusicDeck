import { act, waitFor } from "@testing-library/react";
import { tasteProfileStore as store, TASTE_CHANGED } from "./TasteProfileStore";
import { setDesktopForeground } from "./visualActivity";
const state = (extra = {}) => ({ privateListening: false, revision: 0, resetBefore: null, providerHistoryDisabled: false, excludedPlaylistIds: [], excludedTrackIds: [], ...extra });
const reply = (body: unknown) => Promise.resolve({ ok: true, json: async () => body } as Response);
beforeEach(() => { store.activate(null); localStorage.clear(); Object.defineProperty(navigator, "onLine", { configurable: true, value: true }); global.fetch = jest.fn(() => reply(state())); });
afterEach(() => { store.activate(null); Object.defineProperty(navigator, "onLine", { configurable: true, value: true }); });
test("private listening starts immediately offline and cannot end until the server acknowledges it", async () => {
  store.activate("alice"); await waitFor(() => expect(store.getSnapshot().loaded).toBe(true));
  Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
  await store.setPrivate(true); expect(store.getSnapshot()).toMatchObject({ privateListening: true, pending: true });
  await store.setPrivate(false); expect(store.getSnapshot()).toMatchObject({ privateListening: true, pending: true });
  store.activate(null); store.activate("alice"); expect(store.getSnapshot().privateListening).toBe(true);
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true }); await store.refresh();
  expect(store.getSnapshot()).toMatchObject({ privateListening: false, pending: false });
  expect(fetch).toHaveBeenCalledWith("/api/v1/taste-profile/private", expect.objectContaining({ body: JSON.stringify({ ownerId: "alice", enabled: false, revision: 0 }) }));
});
test("unavailable or invalid preferences fail closed on an uncached account", async () => {
  (fetch as jest.Mock).mockImplementation(() => reply({ invalid: true })); store.activate("alice");
  await waitFor(() => expect(store.getSnapshot().error).toContain("invalid taste")); expect(store.getSnapshot().privateListening).toBe(true);
});
test("account changes abort pending writes and never publish another user's preferences", async () => {
  store.activate("alice"); await waitFor(() => expect(store.getSnapshot().loaded).toBe(true));
  let finish!: (response: Response) => void;
  (fetch as jest.Mock).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = store.request("/track", { trackId: "private-song", excluded: true }).catch(error => error);
  store.activate("bob"); finish(await reply(state({ revision: 8, excludedTrackIds: ["private-song"] })));
  expect(await pending).toBeInstanceOf(Error); await waitFor(() => expect(store.getSnapshot().loaded).toBe(true));
  expect(store.getSnapshot()).toMatchObject({ owner: "bob", excludedTrackIds: [] });
});

test("backs off when the desktop loses focus and refreshes on focus or a write", async () => {
  jest.useFakeTimers();
  try {
    store.activate("alice");
    await waitFor(() => expect(store.getSnapshot().loaded).toBe(true));
    setDesktopForeground(false);
    jest.advanceTimersByTime(89_999);
    expect(fetch).toHaveBeenCalledTimes(1);

    await act(async () => { jest.advanceTimersByTime(1); });
    expect(fetch).toHaveBeenCalledTimes(2);

    await store.setPrivate(true);
    expect(fetch).toHaveBeenCalledWith("/api/v1/taste-profile/private", expect.objectContaining({ method: "POST" }));

    (fetch as jest.Mock).mockClear();
    setDesktopForeground(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    store.activate(null);
    setDesktopForeground(null);
    jest.useRealTimers();
  }
});


test("same-revision grant changes announce new exclusions and aliases without excluding a remix", async () => {
  store.activate("alice"); await waitFor(() => expect(store.getSnapshot().loaded).toBe(true));
  const changed = jest.fn(); window.addEventListener(TASTE_CHANGED, changed);
  try {
    (fetch as jest.Mock).mockImplementation(() => reply(state({
      excludedPlaylistIds: ["shared"], excludedRecordingKeys: [JSON.stringify(["artist", "song", ""])]
    })));
    await store.refresh();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(store.excludes({ id: "other-release", title: "Song", artist: "Artist" })).toBe(true);
    expect(store.excludes({ id: "remix", title: "Song (Remix)", artist: "Artist" })).toBe(false);
    expect(store.excludes({ id: "version-credit", title: "Song (feat. Remix Artist)", artist: "Artist" })).toBe(false);
    expect(store.excludes({ id: "unrelated", tastePlaylistId: "shared" })).toBe(true);
  } finally { window.removeEventListener(TASTE_CHANGED, changed); }
});

test("offline privacy notification immediately marks the current listening session", async () => {
  store.activate("alice"); await waitFor(() => expect(store.getSnapshot().loaded).toBe(true));
  Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
  const changed = jest.fn(); window.addEventListener(TASTE_CHANGED, changed);
  try {
    window.dispatchEvent(new StorageEvent("storage", {
      key: "musicdeck:taste:alice", newValue: JSON.stringify({ privateListening: true, desired: true })
    }));
    expect(store.getSnapshot().privateListening).toBe(true);
    expect(changed).toHaveBeenCalledTimes(1);
  } finally { window.removeEventListener(TASTE_CHANGED, changed); }
});
