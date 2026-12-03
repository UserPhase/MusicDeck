import { adjacentLayoutElement, closestLayoutElement, layoutParent, queryLayoutElement } from "../test-utils/domLayout";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";

import Sidebar, { isSpotifyPlaylistUrl } from "./Sidebar";
import { ImportProvider, useImport } from "../context/ImportContext";
import { PlayerItemStateProvider } from "../context/PlayerItemState";
import { invalidatePlaylistViews } from "../services/playlists/playlistInvalidation";
import { artistOverviewQueryClient } from "../api/artistOverviewQuery";

import {
  getPlaylists,
  createPlaylist,
  startSpotifyPlaylistImport,
  getSpotifyPlaylistImport,
  cancelSpotifyPlaylistImport,
  retrySpotifyPlaylistWithDeezer,
} from "../api/playlists";

import {
  getCoverUrl,
  getLikedAlbums,
  listSmartPlaylists, createSmartPlaylist, previewSmartPlaylist,
} from "../api/musicdeck";


jest.mock("../api/playlists", () => ({
  getPlaylists: jest.fn(),
  createPlaylist: jest.fn(),
  startSpotifyPlaylistImport: jest.fn(),
  getSpotifyPlaylistImport: jest.fn(),
  cancelSpotifyPlaylistImport: jest.fn(),
  retrySpotifyPlaylistWithDeezer: jest.fn(),
}));

jest.mock("../api/musicdeck", () => ({
  getCoverUrl: jest.fn(),
  getLikedAlbums: jest.fn(async () => []),
  listSmartPlaylists: jest.fn(async () => ({ playlists: [] })),
  createSmartPlaylist: jest.fn(), previewSmartPlaylist: jest.fn(), findSmartPlaylistSeeds: jest.fn(),
}));
jest.mock("../context/AuthContext", () => ({ useAuth: () => ({ session: { id: "test-user" } }) }));

function ImportStatusButton() {
  const { job, isMinimized, openProgress } = useImport();
  return isMinimized && job?.status === "running"
    ? <button type="button" onClick={openProgress}>Show playlist import progress</button>
    : null;
}


function renderSidebar(playlists, initialPath = "/") {
  getLikedAlbums.mockResolvedValue([]);
  getCoverUrl.mockImplementation((id, size) =>
    id ? `/api/artwork/${id}${size ? `?size=${size}` : ""}` : null
  );
  getPlaylists.mockResolvedValue(playlists);

  function LocationProbe() {
    const location = useLocation();
    return <div data-testid="route">{location.pathname}</div>;
  }

  const content = (playback) => (
    <MemoryRouter initialEntries={[initialPath]}>
      <ImportProvider>
        <PlayerItemStateProvider value={playback}>
          <Sidebar />
        </PlayerItemStateProvider>
        <ImportStatusButton />
        <LocationProbe />
      </ImportProvider>
    </MemoryRouter>
  );
  const view = render(content({}));
  return { ...view, updatePlayback: (playback) => view.rerender(content(playback)) };
}

beforeEach(() => {
  jest.clearAllMocks();
  sessionStorage.clear();
  artistOverviewQueryClient.removeQueries({ queryKey: ["smart-playlists"] });
  listSmartPlaylists.mockResolvedValue({ playlists: [] });
});

test("playlist invalidation refreshes the sidebar without losing the playing indicator", async () => {
  const playing = { id: "mdpl_1", name: "Evening Drive" };
  const view = renderSidebar([playing, { id: "mdpl_2", name: "Deleted playlist" }]);
  await screen.findByRole("link", { name: "Evening Drive" });
  view.updatePlayback({ activePlaylistId: playing.id, isPlaying: true });

  getPlaylists.mockResolvedValue([{ ...playing, name: "Night Drive" }, { id: "mdpl_3", name: "New playlist" }]);
  act(invalidatePlaylistViews);

  const renamed = await screen.findByRole("link", { name: "Night Drive" });
  expect(renamed).toHaveAccessibleDescription("Now playing");
  expect(screen.getByRole("link", { name: "New playlist" })).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Deleted playlist" })).not.toBeInTheDocument();
});

test("the playback source follows regular and smart playlists independently of the selected page", async () => {
  listSmartPlaylists.mockResolvedValue({ playlists: [{ id: "smart_1", name: "Late Night Mix" }] });
  const view = renderSidebar([
    { id: "mdpl_1", name: "Evening Drive" },
    { id: "mdpl_2", name: "Focus" },
  ], "/playlist/mdpl_2");
  const evening = await screen.findByRole("link", { name: "Evening Drive" });
  const focus = screen.getByRole("link", { name: "Focus" });
  const mix = await screen.findByRole("link", { name: "Late Night Mix" });
  const icon = link => within(link).queryByRole("img", { hidden: true });

  view.updatePlayback({ activePlaylistId: "mdpl_1", isPlaying: true });
  expect(icon(evening)).toHaveClass("track-equalizer", "is-animating");
  expect(evening).toHaveAccessibleDescription("Now playing");
  expect(focus).toHaveAttribute("aria-current", "page");
  expect(icon(focus)).not.toBeInTheDocument();

  view.updatePlayback({ activePlaylistId: "mdpl_1", isPlaying: false });
  expect(icon(evening)).toHaveClass("is-paused");
  expect(evening).toHaveAccessibleDescription("Playback paused");

  view.updatePlayback({ activePlaylistId: "smart_1", isPlaying: true });
  expect(icon(evening)).not.toBeInTheDocument();
  expect(mix).toHaveClass("is-playback-source");
  expect(icon(mix)).toHaveClass("is-animating");

  view.updatePlayback({ activePlaylistId: null, isPlaying: true });
  expect(mix).not.toHaveClass("is-playback-source");
  expect(icon(mix)).not.toBeInTheDocument();
  expect(focus).toHaveAttribute("aria-current", "page");
});

test("saved discoveries is reachable from the main navigation with an active-page marker", async () => {
  renderSidebar([], "/saved-discoveries");
  const link = screen.getByRole("link", { name: "Saved Discoveries" });
  expect(link).toHaveAttribute("href", "/saved-discoveries");
  expect(link).toHaveAttribute("aria-current", "page");
  await waitFor(() => expect(getPlaylists).toHaveBeenCalled());
});

test("navigation can be reordered without accepting a playlist drop", async () => {
  localStorage.removeItem("musicdeck:sidebar-navigation:test-user");
  const view = renderSidebar([]);
  const liked = screen.getByRole("link", { name: "Liked Songs" });
  const discover = screen.getByRole("link", { name: "Discover" });
  const data = {};
  const transfer = { types: ["application/x-musicdeck-sidebar-navigation"], setData: (key, value) => { data[key] = value; }, getData: key => data[key] };
  fireEvent.dragStart(liked, { dataTransfer: transfer });
  fireEvent.dragOver(discover, { dataTransfer: transfer });
  expect(discover).toHaveAttribute("data-sidebar-drop", "before");
  fireEvent.drop(discover, { dataTransfer: transfer });
  expect(discover).not.toHaveAttribute("data-sidebar-drop");
  const saved = () => JSON.parse(localStorage.getItem("musicdeck:sidebar-navigation:test-user"));
  expect(saved()[0]).toBe("/liked");
  fireEvent.drop(discover, { dataTransfer: { types: ["application/x-musicdeck-playlist-tree"], getData: () => "/liked" } });
  expect(saved()[0]).toBe("/liked");
  view.unmount();
  renderSidebar([]);
  expect(adjacentLayoutElement(screen.getByRole("link", { name: "Liked Songs" }), "previous")).toHaveTextContent("Your Library");
  localStorage.removeItem("musicdeck:sidebar-navigation:test-user");
});

test("smart playlist creation lives under Add playlist instead of a separate navigation page", async () => {
  renderSidebar([], "/library/smart-playlists");
  expect(screen.queryByRole("link", { name: "Smart Playlists" })).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Library" })).toHaveAttribute("aria-current", "page");
  await waitFor(() => expect(getPlaylists).toHaveBeenCalled());
});

test("creates a smart playlist from the chooser and opens it as a saved playlist", async () => {
  const playlist = { id: "smart-new", name: "My likes", rules: { operator: "AND", rules: [{ field: "is_favorite", operator: "equals", value: true }] } };
  createSmartPlaylist.mockResolvedValue({ playlist });
  previewSmartPlaylist.mockResolvedValue({ total: 1, tracks: [{ id: "song", title: "Night", artist: "Neon" }], refreshedAt: "2026-10-27", warning: null });
  renderSidebar([]);
  fireEvent.click(screen.getByRole("button", { name: /add playlist/i }));
  fireEvent.click(screen.getByRole("button", { name: /Make a mix Find the right songs/ }));
  expect(screen.getByRole("dialog", { name: "Make a mix" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /An era/ }));
  fireEvent.change(screen.getByLabelText("Playlist name"), { target: { value: "My likes" } });
  listSmartPlaylists.mockResolvedValue({ playlists: [playlist] });
  fireEvent.click(screen.getByRole("checkbox", { name: /Keep this mix updated/ }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Save smart playlist" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Save smart playlist" }));
  await waitFor(() => expect(screen.getByTestId("route")).toHaveTextContent("/smart-playlist/smart-new"));
  expect(createSmartPlaylist).toHaveBeenCalledWith(expect.objectContaining({ name: "My likes", options: expect.objectContaining({ size: 50 }) }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(await screen.findByRole("link", { name: "My likes" })).toHaveAttribute("href", "/smart-playlist/smart-new");
});


test("sidebar playlist entries render the resolved playlist artwork", async () => {
  renderSidebar([
    {
      id: "mdpl_1",
      name: "Evening Drive",
      coverArt: "mdplart_sig1_mdpl_1",
      coverMode: "collage",
    },
    {
      id: "mdpl_2",
      name: "Focus",
      coverArt: "mdplart_sig2_mdpl_2",
      coverMode: "custom",
    },
  ]);

  expect(await screen.findByText("Evening Drive")).toBeInTheDocument();

  // Both artwork modes resolve through the same shared component and proxy,
  // requested at the small sidebar thumbnail size.
  expect(screen.getByAltText("Evening Drive cover")).toHaveAttribute(
    "src",
    "/api/artwork/mdplart_sig1_mdpl_1?size=64"
  );

  expect(screen.getByAltText("Focus cover")).toHaveAttribute(
    "src",
    "/api/artwork/mdplart_sig2_mdpl_2?size=64"
  );
});

test("the folder tree supplies playlist covers when the separate playlist list has no artwork", async () => {
  const originalFetch = global.fetch;
  const playlists = [
    { id: "mdpl_1", name: "Evening Drive", artworkId: "mdplart_collage_mdpl_1" },
    { id: "mdpl_2", name: "Focus", artworkId: "mdplart_custom_mdpl_2" },
    { id: "mdpl_3", name: "New playlist", artworkId: null },
  ];
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ revision: 0, playlists, folders: [] }) }));
  try {
    renderSidebar([{ id: "mdpl_3", name: "New playlist", coverArt: "mdplart_stale_mdpl_3" }]);
    expect(await screen.findByAltText("Evening Drive cover")).toHaveAttribute("src", "/api/artwork/mdplart_collage_mdpl_1?size=64");
    expect(screen.getByAltText("Focus cover")).toHaveAttribute("src", "/api/artwork/mdplart_custom_mdpl_2?size=64");
    expect(screen.getByRole("link", { name: "New playlist" })).toBeInTheDocument();
    expect(screen.queryByAltText("New playlist cover")).not.toBeInTheDocument();
  } finally { global.fetch = originalFetch; }
});

test("sidebar navigation exposes section labels and synchronized active item icons", async () => {
  renderSidebar([
    { id: "mdpl_1", name: "Evening Drive", coverArt: null, coverMode: null },
  ], "/library/playlists");

  expect(await screen.findByText("Evening Drive")).toBeInTheDocument();
  const sidebar = screen.getByRole("complementary", { name: "Main navigation" });
  expect(screen.getByRole("heading", { name: "Your Library" })).toHaveClass("nav-title");
  expect(screen.getByRole("heading", { name: "Playlists" })).toHaveClass("nav-title");

  const library = screen.getByRole("link", { name: /Library/ });
  expect(library).toHaveClass("nav-item", "active");
  expect(library).toHaveAttribute("aria-current", "page");
  expect(queryLayoutElement(library, ".nav-icon")).toHaveClass("nav-icon");
  expect(screen.getByRole("treeitem", { name: /Evening Drive/ })).toHaveClass("folder-playlist");
  expect(sidebar).toBeInTheDocument();
});


test("sidebar falls back to the note placeholder for a playlist without artwork", async () => {
  const { container } = renderSidebar([
    { id: "mdpl_3", name: "Brand New", coverArt: null, coverMode: null },
  ]);

  expect(await screen.findByText("Brand New")).toBeInTheDocument();

  await waitFor(() => {
    expect(
      queryLayoutElement(container, ".nav-icon-playlist-placeholder")
    ).toBeInTheDocument();
  });

  expect(screen.queryByAltText("Brand New cover")).toBeNull();
});

test("both sidebar actions open the playlist path chooser", async () => {
  renderSidebar([]);
  await screen.findByText("Add playlist");
  fireEvent.click(screen.getByRole("button", { name: /add playlist/i }));
  expect(screen.getByRole("dialog", { name: "Create New Playlist" })).toBeInTheDocument();
  expect(layoutParent(closestLayoutElement(screen.getByRole("dialog"), ".playlist-modal-backdrop"))).toBe(document.body);
  expect(screen.getByRole("button", { name: /blank playlist/i })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /import spotify playlist/i })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Close playlist dialog" }));
  fireEvent.click(screen.getByRole("button", { name: /add playlist/i }));
  expect(screen.getByRole("dialog", { name: "Create New Playlist" })).toBeInTheDocument();
});

test("creates a blank playlist with its optional description", async () => {
  createPlaylist.mockImplementation(async () => {
    const playlist = { id: "mdpl_new", name: "Night Drive", coverArt: null };
    getPlaylists.mockResolvedValue([playlist]);
    return playlist;
  });
  renderSidebar([]);
  fireEvent.click(screen.getByRole("button", { name: /add playlist/i }));
  fireEvent.click(screen.getByRole("button", { name: /blank playlist/i }));
  fireEvent.change(screen.getByLabelText(/playlist name/i), { target: { value: " Night Drive " } });
  fireEvent.change(screen.getByLabelText(/description/i), { target: { value: " After dark " } });
  fireEvent.click(screen.getByRole("button", { name: "Create" }));

  await waitFor(() => expect(createPlaylist).toHaveBeenCalledWith("Night Drive", "After dark"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByText("Night Drive")).toBeInTheDocument();
});

test("rejects invalid Spotify links before starting an import", () => {
  renderSidebar([]);
  fireEvent.click(screen.getByRole("button", { name: /add playlist/i }));
  fireEvent.click(screen.getByRole("button", { name: /import spotify playlist/i }));
  fireEvent.change(screen.getByLabelText("Spotify playlist URL"), { target: { value: "https://open.spotify.com/track/abc123" } });
  fireEvent.click(screen.getByRole("button", { name: "Import & Download" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Please enter a valid open.spotify.com/playlist URL");
  expect(startSpotifyPlaylistImport).not.toHaveBeenCalled();
  expect(isSpotifyPlaylistUrl("https://open.spotify.com/playlist/abc123?si=link")).toBe(true);
  expect(isSpotifyPlaylistUrl("https://open.spotify.com.evil.test/playlist/abc123")).toBe(false);
});

test("opens the imported playlist when the background job completes", async () => {
  startSpotifyPlaylistImport.mockResolvedValue({ id: "job-1", status: "completed", playlistId: "mdpl_imported", playlistName: "Road Trip" });
  renderSidebar([]);
  fireEvent.click(screen.getByRole("button", { name: /add playlist/i }));
  fireEvent.click(screen.getByRole("button", { name: /import spotify playlist/i }));
  fireEvent.change(screen.getByLabelText("Spotify playlist URL"), { target: { value: "https://open.spotify.com/playlist/abc123?si=link" } });
  expect(screen.getByLabelText("Download timeout")).toHaveValue("auto");
  expect(screen.getByLabelText("Download timeout")).toHaveAccessibleDescription(/up to 6 hours/i);
  expect(screen.queryByLabelText(/maximum download time/i)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Import & Download" }));

  await waitFor(() => expect(startSpotifyPlaylistImport).toHaveBeenCalledWith("https://open.spotify.com/playlist/abc123?si=link", { mode: "auto" }, undefined));
  await waitFor(() => expect(screen.getByTestId("route")).toHaveTextContent("/playlist/mdpl_imported"));
  expect(screen.getByText("Successfully imported 'Road Trip'!")).toHaveAttribute("role", "status");
  expect(getSpotifyPlaylistImport).not.toHaveBeenCalled();
});

test("validates and submits a manual Spotify import timeout", async () => {
  startSpotifyPlaylistImport.mockResolvedValue({ id: "job-manual", status: "queued" });
  renderSidebar([]);
  fireEvent.click(screen.getByRole("button", { name: /add playlist/i }));
  fireEvent.click(screen.getByRole("button", { name: /import spotify playlist/i }));
  fireEvent.change(screen.getByLabelText("Spotify playlist URL"), { target: { value: "https://open.spotify.com/playlist/abc123" } });
  fireEvent.change(screen.getByLabelText("Download timeout"), { target: { value: "manual" } });
  const minutes = screen.getByLabelText(/maximum download time/i);
  fireEvent.change(minutes, { target: { value: "121" } });
  fireEvent.click(screen.getByRole("button", { name: "Import & Download" }));
  expect(screen.getByRole("alert")).toHaveTextContent("between 1 and 120 minutes");
  expect(startSpotifyPlaylistImport).not.toHaveBeenCalled();

  fireEvent.change(minutes, { target: { value: "90" } });
  fireEvent.change(screen.getByLabelText("Audio format"), { target: { value: "auto" } });
  fireEvent.click(screen.getByRole("button", { name: "Import & Download" }));
  await waitFor(() => expect(startSpotifyPlaylistImport).toHaveBeenCalledWith(
    "https://open.spotify.com/playlist/abc123", { mode: "manual", minutes: 90 }, "auto",
  ));
});

test("warns about missing songs while opening a partially imported playlist", async () => {
  startSpotifyPlaylistImport.mockResolvedValue({
    id: "job-partial", status: "partial", playlistId: "mdpl_partial", playlistName: "Road Trip",
    expectedCount: 15, importedCount: 7, error: "Imported 7 of 15 songs. 8 could not be downloaded or indexed.",
  });
  renderSidebar([]);
  fireEvent.click(screen.getByRole("button", { name: /add playlist/i }));
  fireEvent.click(screen.getByRole("button", { name: /import spotify playlist/i }));
  fireEvent.change(screen.getByLabelText("Spotify playlist URL"), { target: { value: "https://open.spotify.com/playlist/abc123" } });
  fireEvent.click(screen.getByRole("button", { name: "Import & Download" }));

  await waitFor(() => expect(screen.getByTestId("route")).toHaveTextContent("/playlist/mdpl_partial"));
  expect(screen.getByText(/Imported 7 of 15 songs/)).toHaveAttribute("role", "status");
});

test("a minimized partial import shows its track errors and an open-playlist link", async () => {
  startSpotifyPlaylistImport.mockResolvedValue({ id: "job-background", status: "running", stage: "conversion" });
  getSpotifyPlaylistImport.mockResolvedValue({
    id: "job-background", status: "partial", playlistId: "mdpl_background", playlistName: "Mixed results",
    error: "Imported 1 of 2 tracks.",
    trackErrors: [{ position: 2, title: "Missing song", code: "no-match", message: "No matching audio." }],
  });
  renderSidebar([]);
  fireEvent.click(screen.getByRole("button", { name: /add playlist/i }));
  fireEvent.click(screen.getByRole("button", { name: /import spotify playlist/i }));
  fireEvent.change(screen.getByLabelText("Spotify playlist URL"), { target: { value: "https://open.spotify.com/playlist/abc123" } });
  fireEvent.click(screen.getByRole("button", { name: "Import & Download" }));
  expect(await screen.findByText("Converting audio...")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Run in Background" }));
  const link = await screen.findByRole("link", { name: "Open playlist" }, { timeout: 3000 });
  expect(link).toHaveAttribute("href", "/playlist/mdpl_background");
  expect(screen.getByText("Track errors (1)")).toBeInTheDocument();
  expect(screen.getByTestId("route")).toHaveTextContent(/^\/$/);
  fireEvent.click(link);
  expect(screen.getByTestId("route")).toHaveTextContent("/playlist/mdpl_background");
});

test("retries the same incomplete playlist with Deezer from the result notice", async () => {
  startSpotifyPlaylistImport.mockResolvedValue({
    id: "job-deezer", status: "partial", playlistId: "mdpl_deezer", playlistName: "Partial",
    canRetryWithDeezer: true, error: "A track is missing.",
    trackErrors: [{ position: 2, title: "Missing song", message: "No matching audio." }],
  });
  retrySpotifyPlaylistWithDeezer.mockResolvedValue({ id: "job-deezer", status: "queued" });
  renderSidebar([]);
  fireEvent.click(screen.getByRole("button", { name: /add playlist/i }));
  fireEvent.click(screen.getByRole("button", { name: /import spotify playlist/i }));
  fireEvent.change(screen.getByLabelText("Spotify playlist URL"), { target: { value: "https://open.spotify.com/playlist/abc123" } });
  fireEvent.click(screen.getByRole("button", { name: "Import & Download" }));

  fireEvent.click(await screen.findByRole("button", { name: "Try again with Deezer / yt-dlp" }));
  expect(retrySpotifyPlaylistWithDeezer).toHaveBeenCalledWith("job-deezer");
  expect(await screen.findByText(/retrying missing tracks with Deezer/i)).toBeInTheDocument();
  expect(startSpotifyPlaylistImport).toHaveBeenCalledTimes(1);
});

test("keeps an existing playlist openable when a later import attempt fails", async () => {
  startSpotifyPlaylistImport.mockResolvedValue({
    id: "job-retry-failed", status: "failed", playlistId: "mdpl_existing", canRetryWithDeezer: true,
    error: "Some tracks could not be recovered.",
  });
  renderSidebar([]);
  fireEvent.click(screen.getByRole("button", { name: /add playlist/i }));
  fireEvent.click(screen.getByRole("button", { name: /import spotify playlist/i }));
  fireEvent.change(screen.getByLabelText("Spotify playlist URL"), { target: { value: "https://open.spotify.com/playlist/abc123" } });
  fireEvent.click(screen.getByRole("button", { name: "Import & Download" }));

  expect(await screen.findByRole("link", { name: "Open playlist" })).toHaveAttribute("href", "/playlist/mdpl_existing");
  expect(screen.getByRole("button", { name: "Try again with Deezer / yt-dlp" })).toBeEnabled();
});

test("restores a saved import after a transient failure and shows its provider cooldown", async () => {
  jest.useFakeTimers();
  try {
    sessionStorage.setItem("musicdeck:spotify-import:test-user", "job-restore");
    getSpotifyPlaylistImport.mockRejectedValueOnce(new Error("Connection lost"))
      .mockResolvedValueOnce({ id: "job-restore", status: "running", stage: "provider_cooldown" });
    const view = renderSidebar([]);
    expect(await screen.findByText("Could not refresh playlist import status. Reconnecting…")).toBeInTheDocument();
    await act(async () => { jest.advanceTimersByTime(3000); });
    fireEvent.click(screen.getByRole("button", { name: "Show playlist import progress" }));
    expect(screen.getByText("Waiting for the source provider cooldown")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel import" })).toBeEnabled();
    view.unmount();
  } finally {
    jest.useRealTimers();
  }
});

test("shows discovered tracks before any playlist audio has downloaded", async () => {
  startSpotifyPlaylistImport.mockResolvedValue({
    id: "job-discovery", status: "running", stage: "discovering", expectedCount: 760,
    discoveredCount: 400, downloadedCount: 0,
  });
  renderSidebar([]);
  fireEvent.click(screen.getByRole("button", { name: /add playlist/i }));
  fireEvent.click(screen.getByRole("button", { name: /import spotify playlist/i }));
  fireEvent.change(screen.getByLabelText("Spotify playlist URL"), { target: { value: "https://open.spotify.com/playlist/abc123" } });
  fireEvent.click(screen.getByRole("button", { name: "Import & Download" }));
  expect(await screen.findByText("400 of 760 tracks discovered")).toBeInTheDocument();
  expect(screen.getByRole("progressbar", { name: "Playlist import progress" })).toHaveAttribute("aria-valuenow", "400");
});

test("cancels an active playlist import from the progress dialog", async () => {
  startSpotifyPlaylistImport.mockResolvedValue({ id: "job-cancel", status: "running", stage: "scan" });
  cancelSpotifyPlaylistImport.mockResolvedValue({ id: "job-cancel", status: "cancelled", error: "Playlist import cancelled" });
  renderSidebar([]);
  fireEvent.click(screen.getByRole("button", { name: /add playlist/i }));
  fireEvent.click(screen.getByRole("button", { name: /import spotify playlist/i }));
  fireEvent.change(screen.getByLabelText("Spotify playlist URL"), { target: { value: "https://open.spotify.com/playlist/abc123" } });
  fireEvent.click(screen.getByRole("button", { name: "Import & Download" }));
  fireEvent.click(await screen.findByRole("button", { name: "Cancel import" }));
  expect(await screen.findByText("Playlist import cancelled")).toBeInTheDocument();
  expect(cancelSpotifyPlaylistImport).toHaveBeenCalledWith("job-cancel");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

test("keeps the dialog loading while the import job is queued and polls for completion", async () => {
  startSpotifyPlaylistImport.mockResolvedValue({ id: "job-2", status: "queued" });
  getSpotifyPlaylistImport.mockResolvedValue({ id: "job-2", status: "completed", playlistId: "mdpl_two", playlistName: "Mix" });
  renderSidebar([]);
  fireEvent.click(screen.getByRole("button", { name: /add playlist/i }));
  fireEvent.click(screen.getByRole("button", { name: /import spotify playlist/i }));
  fireEvent.change(screen.getByLabelText("Spotify playlist URL"), { target: { value: "https://open.spotify.com/playlist/abc123" } });
  fireEvent.click(screen.getByRole("button", { name: "Import & Download" }));

  expect(await screen.findByRole("dialog", { name: "Importing Playlist..." })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Run in Background" })).toBeEnabled();
  await waitFor(() => expect(getSpotifyPlaylistImport).toHaveBeenCalledWith("job-2", expect.any(AbortSignal)), { timeout: 3000 });
  await waitFor(() => expect(screen.getByTestId("route")).toHaveTextContent("/playlist/mdpl_two"));
});

test("shows live track progress and reopens a minimized import", async () => {
  startSpotifyPlaylistImport.mockResolvedValue({ id: "job-live", status: "running", stage: "downloading", expectedCount: 12, downloadedCount: 1, currentTrack: 2, currentTrackName: "2hollis - crush" });
  getSpotifyPlaylistImport.mockResolvedValue({ id: "job-live", status: "running", stage: "downloading", expectedCount: 12, downloadedCount: 2, currentTrack: 3, currentTrackName: "Next song" });
  renderSidebar([]);
  fireEvent.click(screen.getByRole("button", { name: /add playlist/i }));
  fireEvent.click(screen.getByRole("button", { name: /import spotify playlist/i }));
  fireEvent.change(screen.getByLabelText("Spotify playlist URL"), { target: { value: "https://open.spotify.com/playlist/abc123" } });
  fireEvent.click(screen.getByRole("button", { name: "Import & Download" }));
  expect(await screen.findByText("Downloading track 2 of 12")).toBeInTheDocument();
  expect(screen.getByText("Fetching: 2hollis - crush")).toBeInTheDocument();
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "1");
  fireEvent.click(screen.getByRole("button", { name: "Run in Background" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("Importing playlist in the background...")).toHaveAttribute("role", "status");
  await waitFor(() => expect(getSpotifyPlaylistImport).toHaveBeenCalledWith("job-live", expect.any(AbortSignal)), { timeout: 3000 });
  fireEvent.click(screen.getByRole("button", { name: "Show playlist import progress" }));
  expect(screen.getByRole("dialog", { name: "Importing Playlist..." })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Close playlist dialog" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("button", { name: "Show playlist import progress" })).toBeInTheDocument();
});

test("keeps the import form available for retry after a backend error", async () => {
  startSpotifyPlaylistImport.mockRejectedValueOnce(new Error("spotDL unavailable"));
  renderSidebar([]);
  fireEvent.click(screen.getByRole("button", { name: /add playlist/i }));
  fireEvent.click(screen.getByRole("button", { name: /import spotify playlist/i }));
  fireEvent.change(screen.getByLabelText("Spotify playlist URL"), { target: { value: "https://open.spotify.com/playlist/abc123" } });
  fireEvent.click(screen.getByRole("button", { name: "Import & Download" }));

  expect(await screen.findByRole("alert")).toHaveTextContent("spotDL unavailable");
  expect(screen.getByRole("button", { name: "Import & Download" })).toBeEnabled();
  expect(screen.getByRole("dialog")).toBeInTheDocument();
});
