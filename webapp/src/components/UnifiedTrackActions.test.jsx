import { useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import TrackActionScope from "./TrackActionScope";
import TrackRow from "./TrackRow";
import { sendRecommendationFeedback } from "../api/musicdeck";
import { createPlaylist, editPlaylistTracks, getPinnedPlaylists, getPlaylist, getPlaylists, getRecentlyPlayedPlaylists } from "../api/playlists";
import { useMediaQuery } from "../hooks/useMediaQuery";
import TrackActionFeedback from "./TrackActionFeedback";

jest.mock("../context/AuthContext", () => ({ useAuth: () => ({ session: { id: "owner" } }) }));
jest.mock("../context/PlayerContext", () => ({ usePlayer: () => ({}) }));
jest.mock("../context/PrivacyContext", () => ({ usePrivacy: () => ({ canImport: true }) }));
jest.mock("../api/musicdeck", () => ({ getCoverUrl: () => null, sendRecommendationFeedback: jest.fn() }));
jest.mock("../api/playlists", () => ({
  getPlaylists: jest.fn(async () => []), getPlaylist: jest.fn(async () => ({ entry: [], itemIds: [] })),
  getPinnedPlaylists: jest.fn(async () => []), getRecentlyPlayedPlaylists: jest.fn(async () => []),
  editPlaylistTracks: jest.fn(), createPlaylist: jest.fn(),
}));
jest.mock("../hooks/useMediaQuery", () => ({ useMediaQuery: jest.fn(() => false) }));
jest.mock("../services/storage/OfflineDownloadEngine", () => {
  const snapshot = { tracks: [], jobs: [], collections: [], error: null };
  return { offlineDownloadEngine: { getOwner: () => "owner", getSnapshot: () => snapshot, subscribe: () => () => {} } };
});
jest.mock("../services/storage/OfflineAuditor", () => ({ useOfflineAudit: () => ({ status: "missing" }), offlineDisplayStatus: () => "not-downloaded" }));
jest.mock("../utils/downloadManager", () => ({ isDeviceDownloadPending: () => false, subscribeDeviceDownload: () => () => {} }));
jest.mock("../hooks/useSavedDiscoveries", () => ({ useSavedDiscoveries: () => ({ save: jest.fn() }) }));
jest.mock("./TrackDownloadButton", () => () => null);
jest.mock("./RecommendationMenuItems", () => () => null);
beforeEach(() => {
  getPlaylists.mockResolvedValue([]);
  getPinnedPlaylists.mockResolvedValue([]);
  getRecentlyPlayedPlaylists.mockResolvedValue([]);
  getPlaylist.mockResolvedValue({ entry: [], itemIds: [] });
});
function Harness() {
  const [tracks, setTracks] = useState([
    { id: "a", title: "First", artist: "Artist", source: { kind: "library" } },
    { id: "b", title: "Second", artist: "Artist", source: { kind: "library" } },
  ]);
  sendRecommendationFeedback.mockImplementation(async ({ itemId }) => {
    if (itemId === "a") { setTracks((items) => items.filter((track) => track.id !== "a")); return { ok: true }; }
    throw new Error("Server unavailable for Second");
  });
  return <MemoryRouter><TrackActionScope tracks={tracks} dataKey="recommendations">
    {tracks.map((song, index) => <TrackRow key={song.id} song={song} index={index} onPlay={() => {}} />)}
  </TrackActionScope></MemoryRouter>;
}

test("three-dot actions open for the clicked track without selecting it or replacing an existing selection", () => {
  render(<Harness />);
  const first = screen.getByRole("row", { name: "First by Artist" });
  const second = screen.getByRole("row", { name: "Second by Artist" });
  fireEvent.click(screen.getByRole("button", { name: "More options for First" }));
  expect(screen.getByRole("menu", { name: "Actions for First" })).toBeInTheDocument();
  expect(first).toHaveAttribute("aria-selected", "false");
  expect(screen.queryByRole("button", { name: "Actions for selected tracks" })).not.toBeInTheDocument();

  fireEvent.click(second, { ctrlKey: true });
  fireEvent.click(screen.getByRole("button", { name: "More options for First" }));
  fireEvent.click(screen.getByRole("button", { name: "More options for First" }));
  expect(screen.getByRole("menu", { name: "Actions for First" })).toBeInTheDocument();
  expect(first).toHaveAttribute("aria-selected", "false");
  expect(second).toHaveAttribute("aria-selected", "true");
});

test("batch errors remain visible in the collection when a successful first mutation removes its invoking row", async () => {
  sendRecommendationFeedback.mockClear(); render(<Harness />);
  const first = screen.getByRole("row", { name: "First by Artist" });
  fireEvent.keyDown(first, { key: "a", ctrlKey: true });
  fireEvent.contextMenu(first);
  fireEvent.click(screen.getByRole("menuitem", { name: "Hide from recommendations" }));
  await waitFor(() => expect(sendRecommendationFeedback).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole("row", { name: "First by Artist" })).not.toBeInTheDocument();
  expect(await screen.findByRole("alert")).toHaveTextContent("1 completed; 1 failed. Server unavailable for Second");
  expect(screen.getByRole("row", { name: "Second by Artist" })).toHaveAttribute("aria-selected", "true");
});

test("mobile artist text plays the track and the sheet adds it to a filtered editable playlist", async () => {
  useMediaQuery.mockReturnValue(true);
  const proto = window.HTMLDialogElement.prototype;
  const oldShow = proto.showModal;
  const oldClose = proto.close;
  proto.showModal = function () { this.setAttribute("open", ""); };
  proto.close = function () { this.removeAttribute("open"); };
  try {
    getPlaylists.mockResolvedValue([
      { id: "p1", name: "Café at night" },
      { id: "p2", name: "Café read only", permissions: { canEditTracks: false } },
      { id: "p3", name: "Morning mix" },
      ...Array.from({ length: 5 }, (_, index) => ({ id: `extra-${index}`, name: `Extra ${index}` })),
    ]);
    editPlaylistTracks.mockResolvedValue({ id: "p1" });
    const song = { id: "one", title: "Song", artist: "Artist", artistId: "artist", albumId: "album", source: { kind: "library" } };
    const onPlay = jest.fn();
    render(<MemoryRouter><TrackRow song={song} mobile index={0} onPlay={onPlay} /></MemoryRouter>);
    fireEvent.click(screen.getByText("Artist"));
    expect(onPlay).toHaveBeenCalledWith(song, 0);
    expect(screen.queryByRole("link", { name: "Artist" })).not.toBeInTheDocument();
    const trigger = screen.getByRole("button", { name: "More options for Song" });
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Actions for Song" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to artist" })).toHaveAttribute("href", "/artist/artist");
    fireEvent.click(screen.getByRole("button", { name: "Add to playlist" }));
    fireEvent.click(await screen.findByRole("button", { name: "Choose playlist…" }));
    expect(screen.queryByText("Café read only")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search playlists" }), { target: { value: "cafe" } });
    expect(screen.queryByText("Morning mix")).not.toBeInTheDocument();
    const playlist = await screen.findByRole("button", { name: "Café at night" });
    await waitFor(() => expect(playlist).toBeEnabled());
    fireEvent.click(playlist);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(editPlaylistTracks).toHaveBeenCalledWith("p1", { action: "add", trackIds: ["one"] });
    expect(trigger).toHaveFocus();
  } finally {
    proto.showModal = oldShow;
    proto.close = oldClose;
    useMediaQuery.mockReturnValue(false);
  }
});

test("quick picks show pinned and recent playlists with checked membership and remove exact occurrences", async () => {
  getPlaylists.mockResolvedValue([
    { id: "recent", name: "Recently played" },
    { id: "pinned", name: "Pinned mix" },
    { id: "read-only", name: "Shared read only", permissions: { canEditTracks: false } },
  ]);
  getPinnedPlaylists.mockResolvedValueOnce([{ id: "pinned" }]);
  getRecentlyPlayedPlaylists.mockResolvedValueOnce([{ id: "recent" }]);
  getPlaylist.mockImplementationOnce(async () => ({
    entry: [{ id: "a", playlistItemId: "occurrence-1" }, { id: "a", playlistItemId: "occurrence-3" }],
    itemIds: ["occurrence-1", "other", "occurrence-3"],
  }));
  editPlaylistTracks.mockResolvedValue({ id: "pinned" });
  render(<><TrackActionFeedback /><Harness /></>);
  const trigger = screen.getByRole("button", { name: "More options for First" });
  fireEvent.click(trigger);
  fireEvent.keyDown(screen.getByRole("menuitem", { name: "Add to playlist" }), { key: "ArrowRight" });
  const picker = screen.getByRole("dialog", { name: "Add to playlist" });
  const pinned = await within(picker).findByRole("button", { name: "Pinned mix" });
  await waitFor(() => expect(pinned).toHaveAttribute("aria-pressed", "true"));
  expect(within(picker).getAllByRole("button").map(button => button.textContent)).toEqual(["", "Pinned mix", "Recently played", "New playlist"]);
  expect(within(picker).queryByText("Shared read only")).not.toBeInTheDocument();
  fireEvent.click(pinned);
  await waitFor(() => expect(picker).not.toBeInTheDocument());
  expect(editPlaylistTracks).toHaveBeenLastCalledWith("pinned", {
    action: "remove", itemIds: ["occurrence-1", "occurrence-3"], expectedItemIds: ["occurrence-1", "other", "occurrence-3"],
  });
  expect(await screen.findByRole("status")).toHaveTextContent("Removed from Pinned mix.");
  expect(trigger).toHaveFocus();
});

test("creates a playlist from the picker and retries the add without creating a duplicate", async () => {
  getPlaylists.mockResolvedValue([]);
  createPlaylist.mockResolvedValue({ id: "new" });
  editPlaylistTracks.mockRejectedValueOnce(new Error("Connection interrupted")).mockResolvedValueOnce({ id: "new" });
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "More options for First" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Add to playlist" }));
  fireEvent.click(screen.getByRole("button", { name: "New playlist" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Playlist name" }), { target: { value: "Late night" } });
  fireEvent.click(screen.getByRole("button", { name: "Create and add" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Connection interrupted");
  fireEvent.click(screen.getByRole("button", { name: "Create and add" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "New playlist" })).not.toBeInTheDocument());
  expect(createPlaylist).toHaveBeenCalledTimes(1);
  expect(editPlaylistTracks).toHaveBeenLastCalledWith("new", { action: "add", trackIds: ["a"] });
});

test("hover opens a separate playlist picker and keeps it open while crossing into it", async () => {
  jest.useFakeTimers();
  const pointer = (type, from, to = null) => {
    const event = new MouseEvent(type, { bubbles: true, relatedTarget: to });
    Object.defineProperty(event, "pointerType", { value: "mouse" });
    fireEvent(from, event);
  };
  try {
    getPlaylists.mockResolvedValue([{ id: "pinned", name: "Pinned mix", songCount: 0 }]);
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "More options for First" }));
    const menu = screen.getByRole("menu", { name: "Actions for First" });
    const add = within(menu).getByRole("menuitem", { name: "Add to playlist" });
    const first = within(menu).getByRole("menuitem", { name: "Play next" });
    first.focus();
    pointer("pointerover", add);
    act(() => jest.advanceTimersByTime(100));
    const picker = screen.getByRole("dialog", { name: "Add to playlist" });
    expect(menu).toBeVisible();
    expect(first).toHaveFocus();
    expect(add).toHaveAttribute("aria-expanded", "true");
    const playlist = await within(picker).findByRole("button", { name: "Pinned mix" });

    pointer("pointerout", add, playlist);
    act(() => jest.advanceTimersByTime(300));
    expect(picker).toBeVisible();
    pointer("pointerout", playlist, document.body);
    act(() => jest.advanceTimersByTime(300));
    expect(picker).not.toBeInTheDocument();
    expect(add).toHaveAttribute("aria-expanded", "false");
    expect(menu).toBeVisible();
  } finally {
    jest.useRealTimers();
  }
});
