import { queryLayoutElement, queryLayoutElements } from "../test-utils/domLayout";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { getStarred, request } from "../api/musicdeck";
import { deletePlaylist, getPlaylist, getPlaylists, getRecentlyPlayedPlaylists } from "../api/playlists";
import { usePlayer } from "../context/PlayerContext";
import { useAuth } from "../context/AuthContext";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { playlistCommands } from "../services/playlists/PlaylistCommandStore";
import { offlineDownloadEngine } from "../services/storage/OfflineDownloadEngine";
import { writeCachedPlaylists } from "../services/storage/offlineLibraryCache";
import Playlists from "./Playlists";

jest.mock("../api/playlists", () => ({
  deletePlaylist: jest.fn(), getPlaylist: jest.fn(), getPlaylists: jest.fn(), getRecentlyPlayedPlaylists: jest.fn(),
}));
jest.mock("../api/musicdeck", () => ({
  getCoverUrl: (id) => id ? `/api/artwork/${id}` : null, getStarred: jest.fn(), request: jest.fn(),
  LISTENING_ACTIVITY_CHANGED_EVENT: "musicdeck:listening-activity-changed",
}));
jest.mock("../context/PlayerContext", () => ({ usePlayer: jest.fn() }));
jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../hooks/useMediaQuery", () => ({ useMediaQuery: jest.fn() }));
jest.mock("../components/LikedAlbumsSection", () => () => null);
jest.mock("../hooks/useSmartPlaylists", () => ({
  useSmartPlaylists: () => ({ items: [
    { id: "smart-a", name: "Smart Alpha", createdAt: "2026-02-01" },
    { id: "smart-z", name: "Smart Zulu", createdAt: "2026-03-01" },
  ] }),
}));

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  useAuth.mockReturnValue(null);
  usePlayer.mockReturnValue({ likedSongIds: new Set(), isPlaying: false });
  useMediaQuery.mockReturnValue(false);
});

test.each([false, true])("defers playlist cover loading on the scrolling library view (mobile=%s)", async (mobile) => {
  useMediaQuery.mockReturnValue(mobile);
  getPlaylists.mockResolvedValue([{ id: "alpha", name: "Alpha", coverArt: "alpha-cover" }]);
  request.mockResolvedValue({ playlists: [] });
  render(<MemoryRouter><Playlists /></MemoryRouter>);

  const image = await screen.findByAltText("Alpha cover");
  expect(image).toHaveAttribute("loading", "lazy");
  expect(image).toHaveAttribute("decoding", "async");
});

test("sorts each playlist type independently of the visibility filter", async () => {
  getPlaylists.mockResolvedValue([
    { id: "a", name: "Alpha", createdAt: "2026-03-01" },
    { id: "z", name: "Zulu", createdAt: "2026-02-01" },
  ]);
  const { container } = render(<MemoryRouter><Playlists /></MemoryRouter>);
  await screen.findByText("Alpha");
  const names = () => Array.from(queryLayoutElements(container, ".playlist-title"), item => item.textContent);
  const choose = name => {
    fireEvent.click(screen.getByRole("button", { name: "Filter playlists" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name }));
  };
  expect(names()).toEqual(["Liked Songs", "Alpha", "Zulu", "Smart Alpha", "Smart Zulu"]);
  choose("Z–A");
  expect(names()).toEqual(["Liked Songs", "Zulu", "Alpha", "Smart Zulu", "Smart Alpha"]);
  choose("Newest");
  expect(names()).toEqual(["Liked Songs", "Alpha", "Zulu", "Smart Zulu", "Smart Alpha"]);
  choose("Oldest");
  expect(names()).toEqual(["Liked Songs", "Zulu", "Alpha", "Smart Alpha", "Smart Zulu"]);
  choose("Smart playlists");
  expect(names()).toEqual(["Liked Songs", "Smart Alpha", "Smart Zulu"]);
  choose("Regular playlists");
  expect(names()).toEqual(["Liked Songs", "Zulu", "Alpha"]);
});

test("keeps empty Liked Songs pinned through mobile sorting and search", async () => {
  useMediaQuery.mockReturnValue(true);
  getPlaylists.mockResolvedValue([{ id: "a", name: "Alpha" }, { id: "z", name: "Zulu" }]);
  getRecentlyPlayedPlaylists.mockResolvedValue([{ id: "smart-z" }, { id: "z" }]);
  request.mockResolvedValue({ playlists: [{ id: "a", position: 2 }, { id: "z", position: 1 }] });
  render(<MemoryRouter><Playlists /></MemoryRouter>);

  const list = within(screen.getByRole("list", { name: "Library playlists" }));
  expect(list.getByRole("link", { name: "Liked Songs" })).toHaveAccessibleDescription("Pinned \u00b7 0 songs");
  await list.findByRole("link", { name: "Alpha" });
  const names = () => list.getAllByRole("link").map(link => queryLayoutElement(link, ".playlist-title").textContent);
  const choose = (name) => {
    fireEvent.click(screen.getByRole("button", { name: "Sort playlists" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name }));
  };
  expect(list.queryByRole("link", { name: "Downloads" })).not.toBeInTheDocument();
  expect(names().slice(0, 2)).toEqual(["Liked Songs", "Alpha"]);
  choose("Recently played");
  await waitFor(() => expect(names().slice(0, 3)).toEqual(["Liked Songs", "Smart Zulu", "Zulu"]));
  choose("Custom order");
  await waitFor(() => expect(names().slice(0, 3)).toEqual(["Liked Songs", "Zulu", "Alpha"]));
  choose("Alphabetical");
  expect(names().slice(0, 2)).toEqual(["Liked Songs", "Alpha"]);
  fireEvent.click(screen.getByRole("button", { name: "Search playlists" }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Smart Alpha" } });
  expect(names()).toEqual(["Liked Songs", "Smart Alpha"]);
});

test("follows the playlist playback source and offers protected mobile row actions", async () => {
  useMediaQuery.mockReturnValue(true);
  const song = { id: "track-1", origin: "liked" };
  const queueTracks = jest.fn();
  getPlaylists.mockResolvedValue([{ id: "a", name: "Alpha", songCount: 1, permissions: { canManage: true } }]);
  getStarred.mockResolvedValue([song]);
  getPlaylist.mockResolvedValue({ entry: [{ ...song, tastePlaylistId: "a" }] });
  usePlayer.mockReturnValue({ likedSongIds: new Set([song.id]), currentSong: song, isPlaying: true, queueTracks });
  const page = <MemoryRouter><Playlists /></MemoryRouter>;
  const { rerender } = render(page);
  const liked = screen.getByRole("link", { name: "Liked Songs" });
  const alpha = await screen.findByRole("link", { name: "Alpha" });
  expect(within(liked).getByRole("img", { name: "Now playing" })).toBeInTheDocument();
  expect(within(alpha).queryByRole("img")).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "More options for Liked Songs" }));
  expect(screen.queryByRole("menuitem", { name: "Delete playlist" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("menuitem", { name: "Add to queue" }));
  await waitFor(() => expect(queueTracks).toHaveBeenCalledWith([song]));
  usePlayer.mockReturnValue({ ...usePlayer(), currentSong: { ...song, origin: "playlist", tastePlaylistId: "a" } });
  rerender(<MemoryRouter><Playlists /></MemoryRouter>);
  expect(within(alpha).getByRole("img", { name: "Now playing" })).toBeInTheDocument();
  expect(within(liked).queryByRole("img")).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "More options for Alpha" }));
  expect(screen.getByRole("menuitem", { name: "Edit details" })).toHaveAttribute("href", "/playlist/a");
  const confirm = jest.spyOn(window, "confirm");
  getPlaylists.mockResolvedValue([]);
  try {
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete playlist" }));
    const dialog = screen.getByRole("dialog", { name: /Move “Alpha” to Trash\?/i });
    expect(dialog).toBeInTheDocument();
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Move to Trash" }));
    await waitFor(() => expect(alpha).not.toBeInTheDocument());
    expect(deletePlaylist).toHaveBeenCalledWith("a");
    expect(liked).toBeInTheDocument();
  } finally {
    confirm.mockRestore();
  }
});

test("renders both the top button and bottom list row to create a playlist on mobile without affecting desktop", async () => {
  const opened = jest.fn();
  window.addEventListener("musicdeck:open-playlist-creator", opened);
  try {
    getPlaylists.mockResolvedValue([
      { id: "a", name: "Alpha", songCount: 3 },
      { id: "m", name: "Melatonin", songCount: 12 },
    ]);

    // Desktop layout does not render the mobile playlist list or bottom row.
    useMediaQuery.mockReturnValue(false);
    const { unmount } = render(<MemoryRouter><Playlists /></MemoryRouter>);
    await screen.findByText("Melatonin");
    expect(screen.queryByRole("list", { name: "Library playlists" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New playlist" })).not.toBeInTheDocument();
    unmount();

    // Mobile layout renders both the top "+ New playlist" button and the bottom "New playlist" row after the last playlist.
    useMediaQuery.mockReturnValue(true);
    render(<MemoryRouter><Playlists /></MemoryRouter>);
    const list = screen.getByRole("list", { name: "Library playlists" });
    await within(list).findByRole("link", { name: "Melatonin" });

    const triggers = screen.getAllByRole("button", { name: "New playlist" });
    expect(triggers).toHaveLength(2);
    const [topButton, bottomRowButton] = triggers;
    expect(list).not.toContainElement(topButton);
    expect(list).toContainElement(bottomRowButton);

    const items = within(list).getAllByRole("listitem");
    expect(items[items.length - 1]).toContainElement(bottomRowButton);

    // Bottom row remains last after sorting and filtering.
    fireEvent.click(screen.getByRole("button", { name: "Sort playlists" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Z\u2013A" }));
    const sortedItems = within(list).getAllByRole("listitem");
    expect(sortedItems[sortedItems.length - 1]).toContainElement(bottomRowButton);

    fireEvent.click(screen.getByRole("button", { name: "Search playlists" }));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Melatonin" } });
    const filteredItems = within(list).getAllByRole("listitem");
    expect(filteredItems[filteredItems.length - 1]).toContainElement(bottomRowButton);

    // Both controls dispatch the shared playlist creator event with their trigger element.
    fireEvent.click(topButton);
    fireEvent.click(bottomRowButton);
    expect(opened).toHaveBeenCalledTimes(2);
    expect(opened.mock.calls[0][0].detail).toBe(topButton);
    expect(opened.mock.calls[1][0].detail).toBe(bottomRowButton);
  } finally {
    window.removeEventListener("musicdeck:open-playlist-creator", opened);
  }
});

test("keeps filtered mobile playlist search intact when clicking a result and opens Trash to restore deleted playlists", async () => {
  useMediaQuery.mockReturnValue(true);
  getPlaylists.mockResolvedValue([
    { id: "a", name: "Alpha", songCount: 3 },
    { id: "m", name: "Melatonin", songCount: 12 },
  ]);
  request.mockImplementation((url) => {
    if (url === "/api/v1/playlists/trash") {
      return Promise.resolve({
        playlists: [{ id: "deleted-1", name: "Old Mix", deletedAt: new Date().toISOString(), trackCount: 5 }],
      });
    }
    return Promise.resolve({ playlists: [] });
  });
  const executeSpy = jest.spyOn(playlistCommands, "execute").mockResolvedValue({});

  try {
    render(<MemoryRouter><Playlists /></MemoryRouter>);
    await screen.findByRole("link", { name: "Melatonin" });

    // Filter playlists and click the matching result — query must NOT clear on click.
    fireEvent.click(screen.getByRole("button", { name: "Search playlists" }));
    const searchbox = screen.getByRole("searchbox");
    fireEvent.change(searchbox, { target: { value: "Melatonin" } });
    const matchLink = screen.getByRole("link", { name: "Melatonin" });
    fireEvent.click(matchLink);
    expect(searchbox).toHaveValue("Melatonin");

    // Open mobile Playlist Trash dialog and restore a deleted playlist.
    fireEvent.click(screen.getByRole("button", { name: "Playlist Trash" }));
    const trashDialog = await screen.findByRole("dialog", { name: "Playlist Trash" });
    const restoreBtn = await within(trashDialog).findByRole("button", { name: "Restore Old Mix" });
    fireEvent.click(restoreBtn);
    await waitFor(() => expect(executeSpy).toHaveBeenCalledWith("deleted-1", { kind: "restore" }));
  } finally {
    executeSpy.mockRestore();
  }
});

test("cold-opening mobile playlists in airplane mode shows downloaded playlists clearly and dims undownloaded playlists", async () => {
  useMediaQuery.mockReturnValue(true);
  localStorage.setItem("musicdeck:downloads-owner", "alice");
  writeCachedPlaylists("alice", [
    { id: "p-downloaded", name: "Flight Mix", songCount: 1 },
    { id: "p-cloud", name: "Cloud Only Mix", songCount: 8 },
  ]);
  const snapshotSpy = jest.spyOn(offlineDownloadEngine, "getSnapshot").mockReturnValue({
    tracks: [
      { key: "alice:t1", owner: "alice", track_id: "t1", track: { id: "t1", title: "Saved" }, file_size: 100, checksum: "abc", status: "verified", quality: "320kbps" },
    ],
    jobs: [],
    collections: [
      { key: "alice:playlist:p-downloaded", kind: "playlist", id: "p-downloaded", name: "Flight Mix", trackIds: ["t1"] },
    ],
    error: null,
  });
  Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
  try {
    render(<MemoryRouter><Playlists /></MemoryRouter>);

    const downloadedLink = await screen.findByRole("link", { name: "Flight Mix" });
    const undownloadedLink = await screen.findByRole("link", { name: "Cloud Only Mix" });

    expect(downloadedLink.closest("li")).not.toHaveAttribute("data-offline-unavailable");
    expect(undownloadedLink.closest("li")).toHaveAttribute("data-offline-unavailable", "true");
    expect(getPlaylists).not.toHaveBeenCalled();
  } finally {
    snapshotSpy.mockRestore();
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  }
});

test.each([false, true])("never paints the previous listener's playlist when switching accounts (mobile=%s)", async mobile => {
  useMediaQuery.mockReturnValue(mobile);
  useAuth.mockReturnValue({ session: { id: "alice", role: "admin" } });
  getPlaylists.mockResolvedValue([{ id: "alice-private", name: "Alice private", songCount: 1 }]);
  request.mockResolvedValue({ playlists: [] });
  const view = render(<MemoryRouter><Playlists /></MemoryRouter>);
  await screen.findByText("Alice private");
  let finish;
  getPlaylists.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  useAuth.mockReturnValue({ session: { id: "bob", role: "user" } });
  view.rerender(<MemoryRouter><Playlists /></MemoryRouter>);
  expect(screen.queryByText("Alice private")).not.toBeInTheDocument();
  await act(async () => finish([{ id: "bob-private", name: "Bob private", songCount: 2 }]));
  expect(await screen.findByText("Bob private")).toBeVisible();
  expect(screen.queryByText("Alice private")).not.toBeInTheDocument();
});

test("an old mobile queue request cannot enqueue another account's playlist after switching", async () => {
  useMediaQuery.mockReturnValue(true);
  useAuth.mockReturnValue({ session: { id: "alice", role: "admin" } });
  const queueTracks = jest.fn();
  usePlayer.mockReturnValue({ likedSongIds: new Set(), isPlaying: false, queueTracks });
  getPlaylists.mockResolvedValue([{ id: "alice-private", name: "Alice private", songCount: 1 }]);
  request.mockResolvedValue({ playlists: [] });
  let finish;
  getPlaylist.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const view = render(<MemoryRouter><Playlists /></MemoryRouter>);
  await screen.findByText("Alice private");
  fireEvent.click(screen.getByRole("button", { name: "More options for Alice private" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Add to queue" }));
  const signal = getPlaylist.mock.calls[0][1];
  getPlaylists.mockResolvedValue([]);
  useAuth.mockReturnValue({ session: { id: "bob", role: "user" } });
  view.rerender(<MemoryRouter><Playlists /></MemoryRouter>);
  expect(signal.aborted).toBe(true);
  await act(async () => finish({ entry: [{ id: "private-track" }] }));
  expect(queueTracks).not.toHaveBeenCalled();
});
