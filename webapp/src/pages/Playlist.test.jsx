import { adjacentLayoutElement, closestLayoutElement, queryLayoutElement } from "../test-utils/domLayout";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";

import Playlist from "./Playlist";

import {
  getPlaylist,
  updatePlaylist,
  setPlaylistArtwork,
  clearPlaylistArtwork,
  reorderPlaylistItems,
  editPlaylistTracks,
  getPlaylists,
  getPlaylistRecommendations,
} from "../api/playlists";

import {
  getCoverUrl,
} from "../api/musicdeck";

import { usePlayer } from "../context/PlayerContext";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { downloadToDevice } from "../utils/downloadManager";
import { offlineAuditor } from "../services/storage/OfflineAuditor";
import { readCachedPlaylist, readCachedPlaylists, writeCachedPlaylist, writeCachedPlaylists } from "../services/storage/offlineLibraryCache";
import { readHomeMetadataCache, writeHomeMetadataCache } from "../services/storage/homeMetadataCache";


jest.mock("../api/playlists", () => ({
  getPlaylist: jest.fn(),
  updatePlaylist: jest.fn(),
  removeSongFromPlaylist: jest.fn(),
  deletePlaylist: jest.fn(),
  setPlaylistArtwork: jest.fn(),
  clearPlaylistArtwork: jest.fn(),
  reorderPlaylistItems: jest.fn(),
  editPlaylistTracks: jest.fn(),
  getPlaylists: jest.fn(),
  getPinnedPlaylists: jest.fn(async () => []),
  getRecentlyPlayedPlaylists: jest.fn(async () => []),
  getPlaylistRecommendations: jest.fn(),
}));

jest.mock("../api/musicdeck", () => ({
  getCoverUrl: jest.fn(),
  getStreamUrl: jest.fn(),
  getSavedDiscoveries: jest.fn(async () => ({ discoveries: [] })),
}));

jest.mock("../context/PlayerContext", () => ({
  usePlayer: jest.fn(),
}));
jest.mock("../hooks/useMediaQuery", () => ({ useMediaQuery: jest.fn() }));
jest.mock("../context/AuthContext", () => ({ useAuth: () => ({ session: { id: "playlist-user", role: "user" } }) }));


jest.mock("../components/TrackDownloadButton", () => () => null);
jest.mock("../components/AvailabilityHint", () => () => null);
jest.mock("../utils/downloadManager", () => ({
  downloadToDevice: jest.fn(async () => ({})),
  readOfflineTrack: jest.fn(async () => null),
  subscribeDeviceDownload: () => () => {},
  isDeviceDownloadPending: () => false,
}));


const collagePlaylist = {
  permissions: { canRead: true, canEditTracks: true, canManage: true },
  sharingMode: "PRIVATE",
  id: "mdpl_1",
  name: "Evening Drive",
  coverArt: "mdplart_collage_mdpl_1",
  coverMode: "collage",
  entry: [],
};

const customPlaylist = {
  ...collagePlaylist,
  coverArt: "mdplart_custom_mdpl_1",
  coverMode: "custom",
};

const playContext = jest.fn();
const togglePlay = jest.fn();
const addToQueue = jest.fn();
const queueTracks = jest.fn();
const playTracksNext = jest.fn();


function renderPlaylist(playlist = collagePlaylist, playerOverrides = {}, withNavigation = false) {
  jest.clearAllMocks();
  getPlaylistRecommendations.mockResolvedValue({ items: [], message: null, canModify: true });

  getCoverUrl.mockImplementation((id, size) =>
    id ? `/api/artwork/${id}${size ? `?size=${size}` : ""}` : null
  );

  usePlayer.mockReturnValue({
    playSong: jest.fn(),
    playContext,
    playQueue: jest.fn(),
    addToQueue,
    queueTracks,
    playTracksNext,
    playSongFromSource: jest.fn(),
    currentSong: null,
    isPlaying: false,
    togglePlay,
    ...playerOverrides,
  });

  getPlaylist.mockResolvedValue(playlist);

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/playlist/mdpl_1"]}>
        <Routes>
          <Route path="/playlist/:id" element={<>{withNavigation && <Link to="/playlist/mdpl_other">Open another playlist</Link>}<Playlist /></>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const editablePlaylist = {
  ...collagePlaylist,
  itemIds: ["first", "missing", "second", "third"],
  songCount: 4,
  entry: [
    { id: "same", playlistItemId: "first", title: "First", artist: "Artist", isDownloaded: true },
    { id: "two", playlistItemId: "second", title: "Second", artist: "Artist", isDownloaded: true },
    { id: "same", playlistItemId: "third", title: "Third", artist: "Artist", isDownloaded: true },
  ],
};
test("renders the first playlist window before later occurrences and waits for full playback order", async () => {
  const first = { ...editablePlaylist, editRevision: 7, sharingRevision: 3, itemIds: ["first", "missing"],
    entry: editablePlaylist.entry.slice(0, 1), window: { offset: 0, nextOffset: 2 } };
  const second = { ...first, itemIds: ["second", "third"], entry: editablePlaylist.entry.slice(1),
    window: { offset: 2, nextOffset: null } };
  let finish;
  getPlaylist.mockResolvedValueOnce(first).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const playQueue = jest.fn();
  renderPlaylist(first, { playQueue });
  expect(await screen.findByRole("heading", { name: "Evening Drive" })).toBeInTheDocument();
  expect(screen.getByRole("row", { name: "First by Artist" })).toBeInTheDocument();
  expect(screen.queryByRole("row", { name: "Third by Artist" })).not.toBeInTheDocument();
  expect(getPlaylist).toHaveBeenLastCalledWith(first.id, expect.any(AbortSignal), {
    cache: "no-store", window: { offset: 2, limit: 64, editRevision: 7, sharingRevision: 3 },
  });
  fireEvent.click(screen.getByRole("button", { name: "Play playlist" }));
  expect(playQueue).not.toHaveBeenCalled();
  await act(async () => finish(second));
  expect(screen.getByRole("row", { name: "Third by Artist" })).toBeInTheDocument();
  expect(playQueue.mock.calls[0][0].map(song => song.playlistItemId)).toEqual(["first", "second", "third"]);
});

test("removes the first playlist window if access is revoked before the next page", async () => {
  const first = { ...editablePlaylist, editRevision: 7, sharingRevision: 3, itemIds: ["first", "missing"],
    entry: editablePlaylist.entry.slice(0, 1), window: { offset: 0, nextOffset: 2 } };
  let rejectPage;
  getPlaylist.mockResolvedValueOnce(first).mockImplementationOnce(() => new Promise((_, reject) => { rejectPage = reject; }));
  renderPlaylist(first);
  expect(await screen.findByRole("row", { name: "First by Artist" })).toBeInTheDocument();
  await act(async () => rejectPage(Object.assign(new Error("Playlist not found"), { status: 404 })));
  expect(screen.getByText("Playlist access changed. Ask the owner to share it again.")).toBeInTheDocument();
  expect(screen.queryByRole("row", { name: "First by Artist" })).not.toBeInTheDocument();
});

test("large playlists avoid eager full-playlist draining, play immediately, and page on scroll", async () => {
  const firstEntries = [...editablePlaylist.entry.slice(0, 2), ...Array.from({ length: 62 }, (_, index) => ({
    id: `track-${index}`, playlistItemId: `entry-${index}`, title: `Track ${index}`, artist: "Artist",
  }))];
  const first = { ...editablePlaylist, editRevision: 11, sharingRevision: 4, songCount: 1200,
    itemIds: firstEntries.map(track => track.playlistItemId), entry: firstEntries, window: { offset: 0, nextOffset: 64 } };
  const secondEntries = [...editablePlaylist.entry.slice(2, 3), ...Array.from({ length: 199 }, (_, index) => ({
    id: `later-${index}`, playlistItemId: `later-entry-${index}`, title: `Later ${index}`, artist: "Artist",
  }))];
  const second = { ...first, itemIds: secondEntries.map(track => track.playlistItemId), entry: secondEntries,
    window: { offset: 64, nextOffset: 264 } };
  const playQueue = jest.fn();
  renderPlaylist(first, { playQueue });
  expect(await screen.findByRole("heading", { name: "Evening Drive" })).toBeInTheDocument();
  expect(screen.getByRole("row", { name: "First by Artist" })).toBeInTheDocument();
  expect(screen.queryByText(/Showing \d+ of \d+ tracks/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Load more tracks" })).not.toBeInTheDocument();
  expect(getPlaylist).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "Play playlist" }));
  expect(playQueue).toHaveBeenCalledTimes(1);
  expect(playQueue.mock.calls[0][0].map(song => song.playlistItemId)).toEqual(first.itemIds);

  // Metadata edits preserve loaded tracks and their window state.
  act(() => window.dispatchEvent(new CustomEvent("playlistsChanged", {
    detail: { playlistId: first.id, summaryOnly: true,
      playlist: { ...first, name: "Renamed Drive", entry: [], itemIds: undefined, editRevision: 12 } },
  })));
  expect(screen.getByRole("heading", { name: "Renamed Drive" })).toBeInTheDocument();
  expect(screen.getByRole("row", { name: "First by Artist" })).toBeInTheDocument();

  getPlaylist.mockResolvedValueOnce({ ...second, editRevision: 12 });
  const getRect = HTMLElement.prototype.getBoundingClientRect;
  const geometry = jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
    const rect = getRect.call(this);
    return this.classList.contains("virtual-track-window") ? { ...rect, top: -64 * 54 } : rect;
  });
  try {
    fireEvent.scroll(window);
    expect(await screen.findByRole("row", { name: "Third by Artist" })).toBeInTheDocument();
    expect(getPlaylist).toHaveBeenLastCalledWith(first.id, expect.any(AbortSignal), {
      cache: "no-store", window: { offset: 64, limit: 200, editRevision: 12, sharingRevision: 4 },
    });
    expect(getPlaylist).toHaveBeenCalledTimes(2);
  } finally {
    geometry.mockRestore();
  }
});

test("empty windows automatically load further pages and stop on a recoverable failure", async () => {
  const first = { ...editablePlaylist, editRevision: 11, sharingRevision: 4, songCount: 600, entry: [],
    itemIds: Array.from({ length: 64 }, (_, index) => `missing-${index}`), window: { offset: 0, nextOffset: 64 } };
  const second = { ...first, itemIds: Array.from({ length: 200 }, (_, index) => `missing-later-${index}`),
    window: { offset: 64, nextOffset: 264 } };
  getPlaylist.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    .mockRejectedValueOnce(Object.assign(new Error("Temporarily unavailable"), { status: 503 }));
  renderPlaylist(first);
  expect(await screen.findByText("Temporarily unavailable")).toBeInTheDocument();
  expect(getPlaylist).toHaveBeenCalledTimes(3);
  expect(getPlaylist).toHaveBeenLastCalledWith(first.id, expect.any(AbortSignal), {
    cache: "no-store", window: { offset: 264, limit: 200, editRevision: 11, sharingRevision: 4 },
  });
  expect(screen.getByRole("button", { name: "Reload playlist" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Load more tracks" })).not.toBeInTheDocument();
});

test("a playlist search automatically loads later matches even when the visible window is empty", async () => {
  const entries = Array.from({ length: 64 }, (_, index) => ({ id: `first-${index}`, playlistItemId: `first-${index}`, title: `First ${index}`, artist: "Artist" }));
  const first = { ...editablePlaylist, editRevision: 11, sharingRevision: 4, songCount: 501, entry: entries,
    itemIds: entries.map(track => track.playlistItemId), window: { offset: 0, nextOffset: 64 } };
  const page = (offset, count, match, nextOffset) => {
    const tracks = Array.from({ length: count }, (_, index) => ({ id: `track-${offset + index}`, playlistItemId: `item-${offset + index}`,
      title: match && index === 0 ? "Late Match" : `Other ${offset + index}`, artist: "Artist" }));
    return { ...first, entry: tracks, itemIds: tracks.map(track => track.playlistItemId), window: { offset, nextOffset } };
  };
  renderPlaylist(first);
  expect(await screen.findByRole("row", { name: "First 0 by Artist" })).toBeInTheDocument();
  expect(getPlaylist).toHaveBeenCalledTimes(1);
  getPlaylist.mockResolvedValueOnce(page(64, 200, false, 264))
    .mockResolvedValueOnce(page(264, 200, false, 464))
    .mockResolvedValueOnce(page(464, 37, true, null));
  fireEvent.click(screen.getByRole("button", { name: "Search this playlist" }));
  fireEvent.change(screen.getByRole("searchbox", { name: "Search this playlist" }), { target: { value: "Late Match" } });
  expect(await screen.findByRole("row", { name: "Late Match by Artist" })).toBeInTheDocument();
  expect(getPlaylist).toHaveBeenCalledTimes(4);
  expect(screen.queryByRole("button", { name: "Load more tracks" })).not.toBeInTheDocument();
});

test("unavailable occurrences leave consecutive rows and return in their saved order", async () => {
  renderPlaylist(editablePlaylist);
  const grid = await screen.findByRole("grid", { name: "Playlist tracks" });
  const rows = () => within(grid).getAllByRole("row").slice(1);
  const rowIndices = () => rows().map(row => row.getAttribute("aria-rowindex"));
  expect(rows()).toHaveLength(3);
  expect(rowIndices()).toEqual(["2", "3", "4"]);
  expect(screen.getByText(/1 track is unavailable/)).toBeInTheDocument();

  const restored = { ...editablePlaylist, entry: [
    editablePlaylist.entry[0],
    { id: "replacement-id", playlistItemId: "missing", title: "Restored", artist: "Artist", isDownloaded: true },
    ...editablePlaylist.entry.slice(1),
  ] };
  act(() => window.dispatchEvent(new CustomEvent("playlistsChanged", {
    detail: { playlistId: restored.id, playlist: restored },
  })));
  expect(rows().map(row => row.getAttribute("aria-label"))).toEqual([
    "First by Artist", "Restored by Artist", "Second by Artist", "Third by Artist",
  ]);
  expect(rowIndices()).toEqual(["2", "3", "4", "5"]);
  expect(screen.queryByText(/track is unavailable/)).not.toBeInTheDocument();
});

test("the playlist loop control stays available while controlling another device", async () => {
  const togglePlaylistLoop = jest.fn();
  renderPlaylist(editablePlaylist, { isRemotePlayback: true, loopPlaylistId: editablePlaylist.id, togglePlaylistLoop });
  const loop = await screen.findByRole("button", { name: "Loop playlist" });
  expect(loop).toBeEnabled();
  expect(loop).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(loop);
  expect(togglePlaylistLoop).toHaveBeenCalledWith(editablePlaylist.id);
});
test("viewer access keeps playback available while withholding sharing, artwork and track edit controls", async () => {
  renderPlaylist({ ...editablePlaylist, sharingMode: "SHARED_READ", permissions: { canRead: true, canEditTracks: false, canManage: false } });
  await screen.findByRole("row", { name: "First by Artist" });
  expect(screen.queryByRole("button", { name: "Share playlist" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Choose photo for Evening Drive" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "More options" }));
  expect(screen.getByRole("menuitem", { name: "Edit details" })).toBeDisabled();
  expect(screen.getByRole("menuitem", { name: "Delete playlist" })).toBeDisabled();
  expect(screen.queryByRole("menuitem", { name: "Remove from Playlist" })).not.toBeInTheDocument();
  expect(screen.getByText(/Viewer access/)).toBeInTheDocument();
});

test("grabbing a playlist track selects it without opening a separate batch action bar", async () => {
  renderPlaylist(editablePlaylist);
  const row = await screen.findByRole("row", { name: "First by Artist" });
  fireEvent.dragStart(row, { dataTransfer: { setData: jest.fn(), setDragImage: jest.fn() } });
  expect(row).toHaveAttribute("aria-selected", "true");
  expect(screen.queryByRole("complementary", { name: "Selected track actions" })).not.toBeInTheDocument();
  expect(screen.queryByRole("dialog", { name: "Selected track actions" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /selected/i })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Move Up" })).not.toBeInTheDocument();
  fireEvent.dragEnd(row);
});

test("selection distinguishes duplicate occurrences and queues the selected group in playlist order", async () => {
  renderPlaylist(editablePlaylist);
  fireEvent.click(await screen.findByRole("row", { name: "First by Artist" }));
  fireEvent.click(screen.getByRole("row", { name: "Third by Artist" }), { ctrlKey: true });
  expect(screen.queryByRole("complementary", { name: "Selected track actions" })).not.toBeInTheDocument();
  fireEvent.contextMenu(screen.getByRole("row", { name: "Third by Artist" }), { clientX: 400, clientY: 250 });
  expect(screen.getByRole("row", { name: "First by Artist" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("row", { name: "Second by Artist" })).toHaveAttribute("aria-selected", "false");
  fireEvent.click(screen.getByRole("menuitem", { name: "Play next" }));
  await waitFor(() => expect(playTracksNext).toHaveBeenCalledWith([editablePlaylist.entry[0], editablePlaylist.entry[2]]));
  fireEvent.contextMenu(screen.getByRole("row", { name: "Third by Artist" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Add to queue/ }));
  await waitFor(() => expect(queueTracks).toHaveBeenCalledWith([editablePlaylist.entry[0], editablePlaylist.entry[2]]));
});

test("removing an unselected row from its three-dot menu leaves the selected tracks alone", async () => {
  renderPlaylist(editablePlaylist);
  fireEvent.click(await screen.findByRole("row", { name: "First by Artist" }));
  fireEvent.click(screen.getByRole("row", { name: "Third by Artist" }), { ctrlKey: true });
  editPlaylistTracks.mockResolvedValueOnce({
    ...editablePlaylist, itemIds: ["first", "missing", "third"], songCount: 3,
    entry: editablePlaylist.entry.filter((track) => track.playlistItemId !== "second"),
  });
  fireEvent.click(screen.getByRole("button", { name: "More options for Second" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Remove from Playlist" }));
  await waitFor(() => expect(editPlaylistTracks).toHaveBeenCalledWith("mdpl_1", {
    action: "remove", itemIds: ["second"], expectedItemIds: editablePlaylist.itemIds,
  }));
  expect(screen.getByRole("row", { name: "First by Artist" })).toBeInTheDocument();
  expect(screen.getByRole("row", { name: "Third by Artist" })).toBeInTheDocument();
});

test("Ctrl/Cmd+A selects the entire playlist without row focus and background clicks clear it", async () => {
  renderPlaylist(editablePlaylist);
  await screen.findByRole("row", { name: "First by Artist" });
  const rows = () => screen.getAllByRole("row").filter((row) => row.hasAttribute("aria-selected"));
  fireEvent.keyDown(document.body, { key: "a", ctrlKey: true });
  rows().forEach((row) => expect(row).toHaveAttribute("aria-selected", "true"));
  fireEvent.click(screen.getByRole("heading", { name: "Evening Drive" }));
  rows().forEach((row) => expect(row).toHaveAttribute("aria-selected", "false"));
  fireEvent.keyDown(document.body, { key: "a", metaKey: true });
  rows().forEach((row) => expect(row).toHaveAttribute("aria-selected", "true"));
  fireEvent.contextMenu(screen.getByRole("row", { name: "Second by Artist" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Add to queue/ }));
  await waitFor(() => expect(queueTracks).toHaveBeenCalledWith(editablePlaylist.entry));
  rows().forEach((row) => expect(row).toHaveAttribute("aria-selected", "true"));
  fireEvent.click(document.body);
  rows().forEach((row) => expect(row).toHaveAttribute("aria-selected", "false"));
  expect(screen.queryByRole("button", { name: /selected/i })).not.toBeInTheDocument();
});

test("select-all keeps native text editing and stops handling keys after leaving the playlist", async () => {
  const view = renderPlaylist(editablePlaylist);
  const row = await screen.findByRole("row", { name: "First by Artist" });
  const input = document.createElement("input");
  input.setAttribute("aria-label", "Search music");
  document.body.append(input);
  try {
    input.focus();
    expect(fireEvent.keyDown(input, { key: "a", ctrlKey: true })).toBe(true);
    expect(row).toHaveAttribute("aria-selected", "false");
    fireEvent.click(screen.getByRole("button", { name: "More options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit details" }));
    expect(fireEvent.keyDown(screen.getByRole("textbox", { name: "Name" }), { key: "a", ctrlKey: true })).toBe(true);
    expect(row).toHaveAttribute("aria-selected", "false");
    view.unmount();
    expect(fireEvent.keyDown(document.body, { key: "a", ctrlKey: true })).toBe(true);
  } finally { input.remove(); }
});

test("right-clicking an unselected row replaces the old selection and opens actions without playback", async () => {
  renderPlaylist(editablePlaylist);
  fireEvent.click(await screen.findByRole("row", { name: "First by Artist" }));
  const second = screen.getByRole("row", { name: "Second by Artist" });
  fireEvent.contextMenu(second, { clientX: 120, clientY: 180 });
  const menu = screen.getByRole("menu", { name: "Actions for Second" });
  expect(menu).toHaveStyle({ top: "180px" });
  expect(screen.getByRole("row", { name: "First by Artist" })).toHaveAttribute("aria-selected", "false");
  expect(second).toHaveAttribute("aria-selected", "true");
  expect(playContext).not.toHaveBeenCalled();
  expect(within(menu).getByRole("menuitem", { name: "Add to playlist" })).toBeInTheDocument();
  expect(within(menu).getByRole("menuitem", { name: "Remove from Playlist" })).toBeInTheDocument();
  fireEvent.click(within(menu).getByRole("menuitem", { name: /Add to queue/ }));
  await waitFor(() => expect(queueTracks).toHaveBeenCalledWith([editablePlaylist.entry[1]]));
});

test("keyboard reordering preserves unavailable slots and rolls back on failure without a floating toolbar", async () => {
  let rejectEdit;
  reorderPlaylistItems.mockImplementation(() => new Promise((_resolve, reject) => { rejectEdit = reject; }));
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  renderPlaylist(editablePlaylist);
  fireEvent.click(await screen.findByRole("row", { name: "Third by Artist" }));
  fireEvent.keyDown(screen.getByRole("row", { name: "Third by Artist" }), { key: "ArrowUp", altKey: true });
  expect(reorderPlaylistItems).toHaveBeenCalledWith("mdpl_1", ["first", "missing", "third", "second"], editablePlaylist.itemIds);
  expect(screen.getAllByRole("row").filter((row) => row.hasAttribute("aria-selected")).map((row) => row.getAttribute("aria-label")))
    .toEqual(["First by Artist", "Third by Artist", "Second by Artist"]);
  expect(screen.getByRole("row", { name: "Third by Artist" })).toHaveAttribute("draggable", "false");
  expect(screen.queryByRole("complementary", { name: "Selected track actions" })).not.toBeInTheDocument();
  await act(async () => rejectEdit(new Error("Playlist changed elsewhere. Reload and try again.")));
  expect(screen.getAllByRole("row").filter((row) => row.hasAttribute("aria-selected")).map((row) => row.getAttribute("aria-label")))
    .toEqual(["First by Artist", "Second by Artist", "Third by Artist"]);
  expect(screen.getByRole("row", { name: "Third by Artist" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("button", { name: "Reload playlist" })).toBeEnabled();
  expect(screen.getAllByRole("alert").some((alert) => alert.textContent.includes("changed elsewhere"))).toBe(true);
  log.mockRestore();
});

test("batch removal removes only selected occurrences and keeps selection on failure", async () => {
  renderPlaylist(editablePlaylist);
  const confirm = jest.spyOn(window, "confirm").mockReturnValue(true);
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  editPlaylistTracks.mockRejectedValueOnce(new Error("Network offline"));
  fireEvent.click(await screen.findByRole("row", { name: "First by Artist" }));
  fireEvent.contextMenu(screen.getByRole("row", { name: "First by Artist" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Remove from Playlist" }));
  await waitFor(() => expect(editPlaylistTracks).toHaveBeenCalledWith("mdpl_1", {
    action: "remove", itemIds: ["first"], expectedItemIds: editablePlaylist.itemIds,
  }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Network offline");
  fireEvent.contextMenu(screen.getByRole("row", { name: "First by Artist" }));
  expect(screen.getByRole("row", { name: "First by Artist" })).toHaveAttribute("aria-selected", "true");
  editPlaylistTracks.mockResolvedValueOnce({
    ...editablePlaylist, itemIds: ["missing", "second", "third"], songCount: 3, entry: editablePlaylist.entry.slice(1),
  });
  fireEvent.click(screen.getByRole("menuitem", { name: "Remove from Playlist" }));
  await waitFor(() => expect(screen.queryByRole("row", { name: "First by Artist" })).not.toBeInTheDocument());
  expect(screen.getByRole("row", { name: "Third by Artist" })).toBeInTheDocument();
  expect(screen.queryByRole("complementary", { name: "Selected track actions" })).not.toBeInTheDocument();
  confirm.mockRestore();
  log.mockRestore();
});

test("Add to Playlist loads destinations and sends one idempotent batch", async () => {
  renderPlaylist(editablePlaylist);
  getPlaylists.mockResolvedValue([{ id: "destination", name: "Road Trip" }]);
  editPlaylistTracks.mockResolvedValue(editablePlaylist);
  fireEvent.keyDown(await screen.findByRole("row", { name: "First by Artist" }), { key: "a", ctrlKey: true });
  fireEvent.contextMenu(screen.getByRole("row", { name: "First by Artist" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Add to playlist" }));
  fireEvent.click(await screen.findByRole("button", { name: "Road Trip" }));
  await waitFor(() => expect(editPlaylistTracks).toHaveBeenCalledWith("destination", {
    action: "add", trackIds: ["same", "two"],
  }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add to playlist" })).not.toBeInTheDocument());
});

test("downloads deduplicate song IDs and clearly report partial failures", async () => {
  renderPlaylist(editablePlaylist);
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  const audit = jest.spyOn(offlineAuditor, "recordDownloaded").mockResolvedValue({ status: "verified" });
  downloadToDevice.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("Network offline"));
  fireEvent.keyDown(await screen.findByRole("row", { name: "First by Artist" }), { key: "a", ctrlKey: true });
  fireEvent.contextMenu(screen.getByRole("row", { name: "First by Artist" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Download Selected" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("1 completed; 1 failed");
  expect(downloadToDevice).toHaveBeenCalledTimes(2);
  expect(downloadToDevice.mock.calls.map(([trackId]) => trackId)).toEqual(["same", "two"]);
  expect(screen.getByRole("alert")).toHaveTextContent("Network offline");
  audit.mockRestore();
  log.mockRestore();
});

test("a successful reorder response cannot overwrite a different playlist after navigation", async () => {
  let finish;
  reorderPlaylistItems.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  renderPlaylist(editablePlaylist, {}, true);
  fireEvent.click(await screen.findByRole("row", { name: "Third by Artist" }));
  fireEvent.keyDown(screen.getByRole("row", { name: "Third by Artist" }), { key: "ArrowUp", altKey: true });
  getPlaylist.mockResolvedValueOnce({ ...collagePlaylist, id: "mdpl_other", name: "Other Playlist" });
  fireEvent.click(screen.getByRole("link", { name: "Open another playlist" }));
  expect(await screen.findByRole("heading", { name: "Other Playlist" })).toBeInTheDocument();
  await act(async () => finish({ ...editablePlaylist, entry: [...editablePlaylist.entry].reverse() }));
  expect(screen.getByRole("heading", { name: "Other Playlist" })).toBeInTheDocument();
  expect(screen.queryByRole("row", { name: "First by Artist" })).not.toBeInTheDocument();
});

test("a failed keyboard reorder cannot display stale errors on a different playlist", async () => {
  let fail;
  reorderPlaylistItems.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  renderPlaylist(editablePlaylist, {}, true);
  fireEvent.keyDown(await screen.findByRole("row", { name: "Third by Artist" }), { key: "ArrowUp", altKey: true });
  getPlaylist.mockResolvedValueOnce({ ...collagePlaylist, id: "mdpl_other", name: "Other Playlist" });
  fireEvent.click(screen.getByRole("link", { name: "Open another playlist" }));
  expect(await screen.findByRole("heading", { name: "Other Playlist" })).toBeInTheDocument();
  await act(async () => fail(new Error("Old playlist network failure")));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  log.mockRestore();
});


test("clicking a playlist row starts its full playback context", async () => {
  const playlist = {
    ...collagePlaylist,
    entry: [
      { id: "track-1", title: "First", artist: "Artist" },
      { id: "track-2", title: "Second", artist: "Artist" },
    ],
  };

  renderPlaylist(playlist);
  fireEvent.click(await screen.findByRole("button", { name: "Play Second" }));

  expect(playContext).toHaveBeenCalledWith(
    playlist.entry,
    1,
    {
      type: "playlist",
      id: playlist.id,
      name: playlist.name,
      coverArt: playlist.coverArt,
    },
    expect.objectContaining({ query: "", sort: "custom", descending: false })
  );
});

test("a large playlist passes every occurrence to playback and delays offscreen recommendations", async () => {
  const observer = window.IntersectionObserver;
  let showRecommendations;
  window.IntersectionObserver = class {
    constructor(callback) {
      this.callback = callback;
    }
    observe(node) {
      if (node.hasAttribute("data-playlist-recommendations-sentinel")) {
        showRecommendations = () => this.callback([{ isIntersecting: true }]);
      }
    }
    disconnect() {}
  };
  const entry = Array.from({ length: 1201 }, (_, index) => ({
    id: `track-${index % 1200}`, playlistItemId: `entry-${index}`, title: `Track ${index}`, artist: "Artist",
  }));
  const playQueue = jest.fn();
  try {
    renderPlaylist({ ...collagePlaylist, entry, itemIds: entry.map(track => track.playlistItemId), editRevision: 7 }, { playQueue });
    const grid = await screen.findByRole("grid", { name: "Playlist tracks" });
    expect(within(grid).getAllByRole("row").length).toBeLessThan(100);
    expect(grid).toHaveAttribute("aria-rowcount", "1202");
    expect(getPlaylistRecommendations).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Play playlist" }));
    const view = expect.objectContaining({ query: "", sort: "custom", descending: false });
    expect(playQueue).toHaveBeenCalledWith(entry, 0, expect.objectContaining({ id: "mdpl_1", type: "playlist" }), view);
    fireEvent.click(within(grid).getByRole("button", { name: "Play Track 1" }));
    expect(playContext).toHaveBeenCalledWith(entry, 1, expect.objectContaining({ id: "mdpl_1", type: "playlist" }), view);

    act(() => showRecommendations());
    expect(await screen.findByRole("heading", { name: "Recommended" })).toBeInTheDocument();
    expect(getPlaylistRecommendations).toHaveBeenCalledTimes(1);
  } finally {
    window.IntersectionObserver = observer;
  }
});

test("leaving a loading playlist aborts its request", async () => {
  let olderSignal;
  getPlaylist.mockImplementationOnce((_id, signal) => {
    olderSignal = signal;
    return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  renderPlaylist(collagePlaylist, {}, true);
  await waitFor(() => expect(olderSignal).toBeDefined());
  getPlaylist.mockResolvedValueOnce({ ...collagePlaylist, id: "mdpl_other", name: "Other Playlist" });
  fireEvent.click(screen.getByRole("link", { name: "Open another playlist" }));
  expect(await screen.findByRole("heading", { name: "Other Playlist" })).toBeInTheDocument();
  expect(olderSignal.aborted).toBe(true);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});


test("clicking the active playlist track toggles playback without rebuilding its queue", async () => {
  const playlist = {
    ...collagePlaylist,
    entry: [{ id: "track-1", title: "First", artist: "Artist" }],
  };

  renderPlaylist(playlist, { currentSong: playlist.entry[0], isPlaying: true });
  fireEvent.click(await screen.findByRole("button", { name: "Pause First" }));

  expect(togglePlay).toHaveBeenCalledTimes(1);
  expect(playContext).not.toHaveBeenCalled();
});

test("adds every playlist track to the end of the queue from the options menu", async () => {
  const playlist = {
    ...collagePlaylist,
    entry: [
      { id: "track-1", title: "First", artist: "Artist" },
      { id: "track-2", title: "Second", artist: "Artist" },
    ],
  };
  renderPlaylist(playlist);

  fireEvent.click(await screen.findByRole("button", { name: "More options" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Add 2 tracks to queue" }));

  expect(queueTracks).toHaveBeenCalledTimes(1);
  expect(queueTracks).toHaveBeenCalledWith(playlist.entry);
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  expect(playContext).not.toHaveBeenCalled();
});

test("closes the edit details dialog with Escape", async () => {
  renderPlaylist();
  fireEvent.click(await screen.findByRole("button", { name: "More options" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Edit details/ }));
  expect(await screen.findByRole("dialog", { name: "Edit details" })).toBeInTheDocument();

  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "Edit details" })).not.toBeInTheDocument();
});

test("renders the playlist description in the hero and saves edited details", async () => {
  const playlist = {
    ...collagePlaylist,
    description: "Spotify playlist notes\n\nImported from Spotify: https://open.spotify.com/playlist/abc",
  };
  renderPlaylist(playlist);

  const heroDescription = await screen.findByText(/Spotify playlist notes/);
  expect(heroDescription).toHaveTextContent("Imported from Spotify");
  const seeMore = screen.getByRole("button", { name: "See more" });
  expect(seeMore).toHaveAttribute("aria-controls", heroDescription.id);
  fireEvent.click(seeMore);
  expect(screen.getByRole("button", { name: "See less" })).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(screen.getByRole("button", { name: "More options" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Edit details/ }));

  const name = await screen.findByRole("textbox", { name: "Name" });
  const description = screen.getByRole("textbox", { name: "Description" });
  expect(name).toHaveValue(playlist.name);
  expect(description).toHaveValue(playlist.description);

  fireEvent.change(name, { target: { value: "Updated playlist" } });
  fireEvent.change(description, { target: { value: "Updated description" } });
  updatePlaylist.mockResolvedValue({
    ...playlist,
    name: "Updated playlist",
    description: "Updated description",
  });
  fireEvent.keyDown(document, { key: "Enter", ctrlKey: true });

  await waitFor(() => expect(updatePlaylist).toHaveBeenCalledWith("mdpl_1", {
    name: "Updated playlist",
    description: "Updated description",
  }));
  expect(await screen.findByRole("heading", { name: "Updated playlist" })).toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

test("keeps mobile playlist controls, search and virtual row labels compact", async () => {
  useMediaQuery.mockReturnValue(true);
  const playlist = {
    ...editablePlaylist,
    name: "We Do What We Want - Edit",
    description: "Imported from Spotify: https://open.spotify.com/playlist/0W0OZUkLt1234567890",
    entry: editablePlaylist.entry.map((track) => ({ ...track, duration: 99 })),
  };
  renderPlaylist(playlist);

  expect(await screen.findByRole("heading", { name: playlist.name })).toBeInTheDocument();
  expect(screen.getByText("Imported from Spotify")).toBeInTheDocument();
  expect(screen.queryByText(/open\.spotify\.com/)).not.toBeInTheDocument();
  const seeMore = screen.getByRole("button", { name: "See more" });
  expect(seeMore).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(seeMore);
  const fullDescription = screen.getByText(playlist.description);
  const seeLess = screen.getByRole("button", { name: "See less" });
  expect(seeLess).toHaveAttribute("aria-expanded", "true");
  expect(seeLess).toHaveAttribute("aria-controls", fullDescription.id);
  fireEvent.click(seeLess);
  expect(screen.getByText("Imported from Spotify")).toBeInTheDocument();
  expect(fullDescription).toHaveTextContent(/^Imported from Spotify$/);
  const grid = screen.getByRole("grid", { name: "Playlist tracks" });
  expect(grid).toHaveAttribute("aria-rowcount", "3");
  expect(within(grid).getByRole("row", { name: "First by Artist" })).toHaveAttribute("aria-rowindex", "1");
  expect(within(grid).queryByRole("columnheader")).not.toBeInTheDocument();
  expect(within(grid).queryByText("1:39")).not.toBeInTheDocument();
  expect(within(grid).getByRole("button", { name: "More options for First" })).toBeInTheDocument();
  expect(queryLayoutElement(screen.getByRole("button", { name: "Share playlist" }), "svg")).toBeInTheDocument();

  const search = screen.getByRole("button", { name: "Search this playlist" });
  const tools = closestLayoutElement(search, ".playlist-track-tools");
  expect(adjacentLayoutElement(tools, "next")).toBe(grid);
  expect(within(tools).getByRole("button", { name: "Sort tracks: Custom order" })).toBeInTheDocument();
  fireEvent.click(search);
  fireEvent.change(screen.getByRole("searchbox", { name: "Search this playlist" }), { target: { value: "First" } });
  await waitFor(() => expect(grid).toHaveAttribute("aria-rowcount", "1"));
  expect(screen.getByText("3 songs")).toBeInTheDocument();
});

test("shows a short mobile playlist description without a disclosure button", async () => {
  useMediaQuery.mockReturnValue(true);
  renderPlaylist({ ...collagePlaylist, description: "A late night mix." });
  expect(await screen.findByText("A late night mix.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "See more" })).not.toBeInTheDocument();
});


function coverInput() {
  return document.getElementById("playlist-cover-upload");
}

function imageFile(name = "cover.png", type = "image/png", size = 1024) {
  const file = new File(["x"], name, { type });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

test("opens edit details from the title and saves the chosen cover with the name", async () => {
  renderPlaylist();
  fireEvent.click(await screen.findByRole("button", { name: "Evening Drive" }));
  const dialog = screen.getByRole("dialog", { name: "Edit details" });
  const fileInput = within(dialog).getByLabelText("Playlist cover image");
  const picker = jest.spyOn(fileInput, "click");
  fireEvent.click(within(dialog).getByRole("button", { name: "Choose playlist cover" }));
  expect(picker).toHaveBeenCalled();
  fireEvent.change(fileInput, { target: { files: [imageFile()] } });
  expect(await within(dialog).findByAltText("New cover preview")).toBeInTheDocument();
  expect(setPlaylistArtwork).not.toHaveBeenCalled();
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "Night Drive" } });
  updatePlaylist.mockResolvedValue({ ...collagePlaylist, name: "Night Drive" });
  setPlaylistArtwork.mockResolvedValue(customPlaylist);
  fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
  expect(await screen.findByRole("heading", { name: "Night Drive" })).toBeInTheDocument();
  expect(setPlaylistArtwork).toHaveBeenCalledWith("mdpl_1", "data:image/png;base64,AAAA");
  expect(screen.queryByRole("dialog", { name: "Edit details" })).not.toBeInTheDocument();
});


beforeAll(() => {
  // jsdom's FileReader cannot read the stubbed file contents, and its
  // `result` is getter-only, so the reader is replaced wholesale.
  global.FileReader = class {
    readAsDataURL() {
      this.result = "data:image/png;base64,AAAA";
      this.onload?.();
    }
  };
});


test("a collage playlist offers the choose-photo overlay and no remove action", async () => {
  renderPlaylist();

  expect(await screen.findByText("Evening Drive")).toBeInTheDocument();

  expect(screen.getByRole("button", { name: /choose photo for evening drive/i })).toBeInTheDocument();
  expect(screen.queryByText("Upload cover")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /more options/i }));
  expect(screen.queryByRole("menuitem", { name: /remove custom cover/i })).toBeNull();

  // The page renders the same resolved artwork reference as everywhere else.
  expect(screen.getByAltText("Evening Drive cover")).toHaveAttribute(
    "src",
    "/api/artwork/mdplart_collage_mdpl_1"
  );
});


test("clicking the cover opens the hidden file picker", async () => {
  renderPlaylist();

  expect(await screen.findByText("Evening Drive")).toBeInTheDocument();

  const clickSpy = jest.spyOn(coverInput(), "click");
  fireEvent.click(screen.getByRole("button", { name: /choose photo/i }));
  expect(clickSpy).toHaveBeenCalled();
});


test("uploading custom artwork swaps the cover, syncs the sidebar, and reveals the remove action", async () => {
  renderPlaylist();

  expect(await screen.findByText("Evening Drive")).toBeInTheDocument();

  setPlaylistArtwork.mockResolvedValue(customPlaylist);
  const changed = jest.fn();
  window.addEventListener("playlistsChanged", changed);

  fireEvent.change(coverInput(), { target: { files: [imageFile()] } });

  await waitFor(() => {
    expect(setPlaylistArtwork).toHaveBeenCalledWith(
      "mdpl_1",
      "data:image/png;base64,AAAA"
    );
  });

  await waitFor(() => {
    expect(screen.getByAltText("Evening Drive cover")).toHaveAttribute(
      "src",
      "/api/artwork/mdplart_custom_mdpl_1"
    );
  });

  expect(changed).toHaveBeenCalled();
  window.removeEventListener("playlistsChanged", changed);

  fireEvent.click(screen.getByRole("button", { name: /more options/i }));
  expect(
    screen.getByRole("menuitem", { name: /remove custom cover/i })
  ).toBeInTheDocument();
});


test("removing custom artwork from the options menu falls back to the automatic collage", async () => {
  renderPlaylist(customPlaylist);

  expect(await screen.findByText("Evening Drive")).toBeInTheDocument();

  clearPlaylistArtwork.mockResolvedValue(collagePlaylist);

  fireEvent.click(screen.getByRole("button", { name: /more options/i }));
  fireEvent.click(screen.getByRole("menuitem", { name: /remove custom cover/i }));

  await waitFor(() => {
    expect(clearPlaylistArtwork).toHaveBeenCalledWith("mdpl_1");
  });

  // No reload needed: the collage is shown straight away.
  await waitFor(() => {
    expect(screen.getByAltText("Evening Drive cover")).toHaveAttribute(
      "src",
      "/api/artwork/mdplart_collage_mdpl_1"
    );
  });

  fireEvent.click(screen.getByRole("button", { name: /more options/i }));
  expect(screen.queryByRole("menuitem", { name: /remove custom cover/i })).toBeNull();
});


test("rejects an unsupported file type without uploading", async () => {
  renderPlaylist();

  expect(await screen.findByText("Evening Drive")).toBeInTheDocument();

  fireEvent.change(coverInput(), {
    target: { files: [imageFile("evil.html", "text/html")] },
  });

  expect(await screen.findByRole("alert")).toHaveTextContent(
    /PNG, JPEG, WebP, or GIF/i
  );

  expect(setPlaylistArtwork).not.toHaveBeenCalled();
});


test("rejects an oversized image without uploading", async () => {
  renderPlaylist();

  expect(await screen.findByText("Evening Drive")).toBeInTheDocument();

  fireEvent.change(coverInput(), {
    target: { files: [imageFile("big.png", "image/png", 6 * 1024 * 1024)] },
  });

  expect(await screen.findByRole("alert")).toHaveTextContent(/5 MB or smaller/i);

  expect(setPlaylistArtwork).not.toHaveBeenCalled();
});

test("in-playlist search stays intact when clicking a filtered track and supports touch Move up / Move down reordering", async () => {
  reorderPlaylistItems.mockResolvedValueOnce({
    ...editablePlaylist,
    itemIds: ["first", "missing", "third", "second"],
    entry: [editablePlaylist.entry[0], editablePlaylist.entry[2], editablePlaylist.entry[1]],
  });
  renderPlaylist(editablePlaylist);

  // Filter tracks and click the matching track — search must NOT clear before playback activates.
  fireEvent.click(await screen.findByRole("button", { name: "Search this playlist" }));
  const searchbox = screen.getByRole("searchbox", { name: "Search this playlist" });
  fireEvent.change(searchbox, { target: { value: "Third" } });
  const playThird = await screen.findByRole("button", { name: "Play Third" });
  fireEvent.click(playThird);
  expect(searchbox).toHaveValue("Third");
  expect(playContext).toHaveBeenCalledWith(
    [editablePlaylist.entry[2]],
    0,
    expect.objectContaining({ id: editablePlaylist.id }),
    expect.objectContaining({ query: "Third" }),
  );

  // Clear search so custom order Move up / Move down actions are active in the track menu.
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  fireEvent.click(screen.getByRole("button", { name: "More options for Third" }));
  const moveUp = await screen.findByRole("menuitem", { name: "Move up" });
  expect(screen.getByRole("menuitem", { name: "Move down" })).toBeDisabled();
  fireEvent.click(moveUp);

  await waitFor(() => {
    expect(reorderPlaylistItems).toHaveBeenCalledWith(
      "mdpl_1",
      ["first", "missing", "third", "second"],
      editablePlaylist.itemIds,
    );
  });
});

test("does not resurrect a revoked playlist from the local metadata cache", async () => {
  writeCachedPlaylists("playlist-user", [{ id: "mdpl_1", name: "Revoked collection" }]);
  writeCachedPlaylist("playlist-user", { id: "mdpl_1", name: "Revoked collection", entry: [{ id: "secret", title: "Private song" }] });
  writeHomeMetadataCache("playlist-user", { recentPlaylists: [{ id: "mdpl_1", name: "Revoked collection" }] });
  getPlaylist.mockRejectedValueOnce(Object.assign(new Error("Playlist not found"), { status: 404 }));
  renderPlaylist();
  expect(await screen.findByText("Playlist access changed. Ask the owner to share it again.")).toBeVisible();
  expect(screen.queryByText("Revoked collection")).not.toBeInTheDocument();
  expect(readCachedPlaylist("playlist-user", "mdpl_1")).toBeNull();
  expect(readCachedPlaylists("playlist-user")).toEqual([]);
  expect(readHomeMetadataCache("playlist-user")?.recentPlaylists).toEqual([]);
});
