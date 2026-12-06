import { queryLayoutElement } from "../../test-utils/domLayout";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Link, MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { useEffect, useState } from "react";

import AppLayout from "./AppLayout";
import { DetailBackLink } from "./MobileNavigation";
import { usePlayer } from "../../context/PlayerContext";
import { getPlaylists } from "../../api/playlists";
import { SIDEBAR_LAYOUT_KEY } from "../../utils/sidebarLayout";

jest.mock("../../context/PlayerContext", () => ({ usePlayer: jest.fn() }));
jest.mock("../../api/playlists", () => ({
  getPlaylists: jest.fn(),
}));
jest.mock("../Sidebar", () => ({ id, hidden, paneLayout, onToggleRail, drawerRef, onDismiss, youtubeRail }) =>
  <aside data-testid="library-sidebar" id={id} hidden={hidden} ref={drawerRef}
    tabIndex={onDismiss ? -1 : undefined} data-youtube-rail={youtubeRail || undefined}>
  {paneLayout && <button type="button" aria-expanded={!paneLayout.compact} onClick={onToggleRail}>
    {paneLayout.compact ? "Expand Library" : "Collapse Library"}
  </button>}
</aside>);
jest.mock("../QueueSidebar", () => ({ isOpen, onClose, closeButtonRef }) => isOpen && (
  <aside data-testid="queue-panel"><button ref={closeButtonRef} onClick={onClose}>Close queue</button></aside>
));
jest.mock("../NowPlayingSidebar", () => ({ isOpen, covered, onOpenQueue, queueButtonRef, closeButtonRef }) => isOpen && (
  <aside data-testid="now-playing-panel" hidden={covered}>
    <button ref={closeButtonRef}>Close Now Playing</button>
    <button ref={queueButtonRef} onClick={onOpenQueue}>Queue</button>
  </aside>
));
jest.mock("../PlaylistCover", () => () => <span />);
jest.mock("../Topbar", () => ({ leading, showPrimaryNav, playerSlot, collapseSearch }) => (
  <header data-testid="topbar" data-collapse-search={collapseSearch || undefined}>
    {leading}
    {showPrimaryNav && <nav aria-label="Header navigation" />}
    {playerSlot}
  </header>
));
jest.mock("../Player", () => {
  const Player = ({ variant = "bar", actions, hidden, mini, onOpenNowPlaying, nowPlayingButtonRef,
    onToggleQueueSidebar, queueToggleRef }) => (
    <footer data-testid={`player-${variant}`} hidden={hidden} data-mini={mini || undefined}>
      {actions}
      {onOpenNowPlaying && <button ref={nowPlayingButtonRef} onClick={onOpenNowPlaying}>Open Now Playing</button>}
      {onToggleQueueSidebar && <button ref={queueToggleRef} onClick={onToggleQueueSidebar}>Toggle queue</button>}
    </footer>
  );
  return { __esModule: true, default: Player, formatTime: () => "0:00" };
});
jest.mock("./HeaderPlayers/AppleHeaderPlayer", () => ({ compact }) => <div data-testid="apple-header-player" data-compact={compact || undefined} />);

let mounts = 0;
function RoutedPage() {
  useEffect(() => {
    mounts += 1;
  }, []);
  return <p>Page content</p>;
}

function mockMatchMedia(isMobile, initialWidth = isMobile ? 390 : 1600) {
  let width = initialWidth;
  window.innerWidth = width;
  const lists = [];
  window.matchMedia = jest.fn().mockImplementation((query) => {
    const [, limit, value] = query.match(/(min|max)-width:\s*(\d+)px/) ?? [];
    const listeners = new Set();
    const list = {
      get matches() { return limit === "min" ? width >= Number(value) : limit === "max" && width <= Number(value); },
      media: query,
      addEventListener: (_event, listener) => listeners.add(listener),
      removeEventListener: (_event, listener) => listeners.delete(listener),
    };
    lists.push({ list, listeners });
    return list;
  });
  return next => act(() => {
    width = next;
    window.innerWidth = width;
    for (const { list, listeners } of lists) for (const listener of listeners) listener(list);
    window.dispatchEvent(new Event("resize"));
  });
}

function playerState(overrides = {}) {
  return {
    currentSong: null,
    activeSidebar: "none",
    setActiveSidebar: jest.fn(),
    autoOpenSidebar: true,
    queue: [],
    queueIndex: -1,
    recentlyPlayed: [],
    playSong: jest.fn(),
    ...overrides,
  };
}

function renderLayout(preset, path = "/") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AppLayout preset={preset}>
        <RoutedPage />
      </AppLayout>
    </MemoryRouter>,
  );
}

test.each(["/library/albums", "/new-releases", "/downloads", "/smart-playlist/1", "/listening-activity"])("uses the wide content rail for %s", (path) => {
  const { container } = renderLayout("spotify", path);
  expect(queryLayoutElement(container, ".main-content")).toHaveClass("main-content--wide");
  expect(queryLayoutElement(container, ".main-content")).not.toHaveClass("main-content--detail");
});

test.each(["/liked", "/playlist/1", "/album/1", "/artist/1", "/artist/1/album/2"])("uses the detail content rail for %s", (path) => {
  const { container } = renderLayout("spotify", path);
  expect(queryLayoutElement(container, ".main-content")).toHaveClass("main-content--wide", "main-content--detail");
});

beforeEach(() => {
  mounts = 0;
  localStorage.removeItem(SIDEBAR_LAYOUT_KEY);
  mockMatchMedia(false);
  usePlayer.mockReturnValue(playerState());
  getPlaylists.mockResolvedValue([{ id: "p1", name: "Road Trip" }]);
});

afterEach(() => {
  delete document.documentElement.dataset.layoutShell;
});

test("spotify renders the sidebar, standard header and docked player bar", () => {
  renderLayout("spotify");

  expect(document.documentElement.dataset.layoutShell).toBe("spotify");
  expect(screen.getByTestId("library-sidebar")).toBeInTheDocument();
  expect(screen.getByTestId("player-bar")).toBeInTheDocument();
  expect(screen.queryByRole("navigation", { name: "Header navigation" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Open Now Playing sidebar" })).toBeInTheDocument();
});

test("apple moves the player into the header", () => {
  renderLayout("apple");

  expect(screen.getByTestId("apple-header-player")).toBeInTheDocument();
  expect(screen.queryByTestId("player-bar")).not.toBeInTheDocument();
  expect(screen.getByTestId("library-sidebar")).toBeInTheDocument();
});

test("apple opens Library on demand below 900px and switches to its mini player below 600px", () => {
  const resize = mockMatchMedia(false, 900);
  renderLayout("apple");
  const sidebar = screen.getByTestId("library-sidebar");
  expect(sidebar).toBeVisible();

  resize(899);
  expect(sidebar).not.toBeVisible();
  const trigger = screen.getByRole("button", { name: "Open Library" });
  fireEvent.click(trigger);
  expect(sidebar).toBeVisible();
  expect(sidebar).toHaveFocus();
  expect(screen.getByRole("main")).toHaveAttribute("inert");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(sidebar).not.toBeVisible();
  expect(trigger).toHaveFocus();
  expect(screen.getByRole("main")).not.toHaveAttribute("inert");

  resize(819);
  expect(screen.getByTestId("apple-header-player")).toHaveAttribute("data-compact");
  resize(600);
  expect(screen.getByTestId("apple-header-player")).toBeVisible();
  expect(screen.queryByTestId("player-bar")).not.toBeInTheDocument();
  resize(599);
  expect(screen.queryByTestId("apple-header-player")).not.toBeInTheDocument();
  expect(screen.getByTestId("player-bar")).toHaveAttribute("data-mini");
  expect(screen.getByRole("button", { name: "Open Library" })).toHaveAttribute("aria-expanded", "false");

  resize(900);
  expect(sidebar).toBeVisible();
  expect(screen.queryByRole("button", { name: "Open Library" })).not.toBeInTheDocument();
});

test("YouTube Music moves from an expanded sidebar to a rail and an on-demand drawer", () => {
  const resize = mockMatchMedia(false, 1280);
  renderLayout("ytmusic");
  const sidebar = screen.getByTestId("library-sidebar");
  const main = screen.getByRole("main");
  expect(screen.getByTestId("player-drawer")).toBeInTheDocument();
  expect(sidebar).toBeVisible();
  expect(sidebar).not.toHaveAttribute("data-youtube-rail");
  fireEvent.click(screen.getByRole("button", { name: "Close menu" }));
  expect(sidebar).toHaveAttribute("data-youtube-rail");
  fireEvent.click(screen.getByRole("button", { name: "Open menu" }));
  expect(sidebar).not.toHaveAttribute("data-youtube-rail");

  for (const width of [1024, 820, 819, 768, 640]) {
    resize(width);
    expect(sidebar).toBeVisible();
    expect(sidebar).toHaveAttribute("data-youtube-rail");
    expect(main).not.toHaveAttribute("inert");
    expect(screen.getByTestId("player-drawer")).toBeVisible();
    expect(screen.getByTestId("topbar").getAttribute("data-collapse-search")).toBe(width < 820 ? "true" : null);
  }

  resize(639);
  expect(sidebar).not.toBeVisible();
  const menu = screen.getByRole("button", { name: "Open menu" });
  expect(menu).toHaveAttribute("aria-controls", sidebar.id);
  fireEvent.click(menu);
  expect(sidebar).toBeVisible();
  expect(main).toHaveAttribute("inert");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(sidebar).not.toBeVisible();
  expect(main).not.toHaveAttribute("inert");
  expect(menu).toHaveFocus();

  resize(1200);
  expect(sidebar).toBeVisible();
  expect(sidebar).not.toHaveAttribute("data-youtube-rail");
});

test("ytmusic expand button opens Now Playing", () => {
  const setActiveSidebar = jest.fn();
  usePlayer.mockReturnValue(playerState({ setActiveSidebar }));
  renderLayout("ytmusic");

  fireEvent.click(screen.getByRole("button", { name: "Expand player" }));
  expect(setActiveSidebar).toHaveBeenCalledWith("now-playing");
});

test("soundcloud renders the inline widget column beside the feed", async () => {
  renderLayout("soundcloud");

  expect(screen.getByRole("complementary", { name: "Activity and recommendations" })).toBeInTheDocument();
  expect(screen.getByTestId("player-bar")).toBeInTheDocument();
  expect(await screen.findByRole("link", { name: "Road Trip" })).toHaveAttribute("href", "/playlist/p1");
});

test("SoundCloud dismisses docked Queue on resize and can reopen it without reserving a column", async () => {
  const resize = mockMatchMedia(false, 1280);
  usePlayer.mockImplementation(function usePlaybackState() {
    const [activeSidebar, setActiveSidebar] = useState("none");
    return playerState({ activeSidebar, setActiveSidebar });
  });
  const { container } = renderLayout("soundcloud");
  await screen.findByRole("link", { name: "Road Trip" });
  const main = screen.getByRole("main");
  const layout = queryLayoutElement(container, "[data-soundcloud-layout]");
  const trigger = screen.getByRole("button", { name: "Toggle queue" });
  fireEvent.click(trigger);
  expect(layout).toHaveAttribute("data-panel-open");

  resize(960);
  expect(layout).not.toHaveAttribute("data-panel-open");
  expect(screen.queryByTestId("queue-panel")).not.toBeInTheDocument();
  expect(screen.queryByRole("complementary", { name: "Activity and recommendations" })).not.toBeInTheDocument();

  fireEvent.click(trigger);
  expect(screen.getByTestId("queue-panel")).toBeVisible();
  expect(main).toHaveAttribute("inert");
  expect(layout).not.toHaveAttribute("data-panel-open");

  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByTestId("queue-panel")).not.toBeInTheDocument();
  expect(main).not.toHaveAttribute("inert");
  expect(trigger).toHaveFocus();
});

test("switching presets swaps the shell without remounting the routed page", () => {
  const { rerender } = renderLayout("spotify");
  const main = screen.getByRole("main");

  for (const preset of ["apple", "ytmusic", "soundcloud", "spotify"]) {
    rerender(
      <MemoryRouter initialEntries={["/"]}>
        <AppLayout preset={preset}>
          <RoutedPage />
        </AppLayout>
      </MemoryRouter>,
    );
    expect(document.documentElement.dataset.layoutShell).toBe(preset);
  }

  expect(mounts).toBe(1);
  expect(screen.getByRole("main")).toBe(main);
});

test("every preset falls back to the unified mobile shell below 768px", () => {
  mockMatchMedia(true);
  renderLayout("apple", "/explore");

  expect(document.documentElement.dataset.layoutShell).toBe("mobile");
  expect(screen.queryByTestId("apple-header-player")).not.toBeInTheDocument();
  expect(screen.getByTestId("player-bar")).toBeInTheDocument();
  const nav = screen.getByRole("navigation", { name: "Mobile navigation" });
  expect(nav).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Discover" })).toHaveAttribute("aria-current", "page");
  expect(screen.getByRole("link", { name: "Search" })).toHaveAttribute("href", "/search");
  expect(screen.queryByRole("button", { name: "Open menu" })).not.toBeInTheDocument();
});

test("closing mobile Queue restores the mounted Now Playing view and its Queue button", () => {
  mockMatchMedia(true);
  renderLayout("spotify", "/library/albums");
  fireEvent.click(screen.getByRole("button", { name: "Open Now Playing" }));
  const deck = screen.getByTestId("now-playing-panel");
  const queueButton = screen.getByRole("button", { name: "Queue" });
  deck.scrollTop = 137;
  fireEvent.click(queueButton);
  expect(deck).not.toBeVisible();
  const close = screen.getByRole("button", { name: "Close queue" });
  expect(close).toHaveFocus();
  fireEvent.click(close);
  expect(screen.getByTestId("now-playing-panel")).toBe(deck);
  expect(deck).toBeVisible();
  expect(deck.scrollTop).toBe(137);
  expect(queueButton).toHaveFocus();
});

test("detail pages retain their mobile tab and exact return route through nested links", () => {
  mockMatchMedia(true);

  function NavigationFixture() {
    const { pathname, search } = useLocation();
    const navigate = useNavigate();
    return (
      <>
        <output>{pathname + search}</output>
        <button onClick={() => navigate(-1)}>History back</button>
        <AppLayout>
          <Link to="/artist/one">Artist result</Link>
          <Link to="/album/one">Album result</Link>
          <Link to="/library/artists">Browse library artists</Link>
          <DetailBackLink fallback="/library/playlists">Back from detail</DetailBackLink>
        </AppLayout>
      </>
    );
  }

  render(<MemoryRouter initialEntries={["/search?q=road"]}><NavigationFixture /></MemoryRouter>);
  fireEvent.click(screen.getByRole("link", { name: "Artist result" }));
  expect(screen.getByRole("link", { name: "Search" })).toHaveAttribute("aria-current", "page");
  fireEvent.click(screen.getByRole("link", { name: "Album result" }));
  expect(screen.getByRole("link", { name: "Search" })).toHaveAttribute("aria-current", "page");
  expect(screen.getByRole("link", { name: "Back from detail" })).toHaveAttribute("href", "/artist/one");
  fireEvent.click(screen.getByRole("link", { name: "Back from detail" }));
  expect(screen.getByRole("link", { name: "Back from detail" })).toHaveAttribute("href", "/search?q=road");
  fireEvent.click(screen.getByRole("button", { name: "History back" }));
  expect(screen.getByText("/search?q=road")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("link", { name: "Browse library artists" }));
  fireEvent.click(screen.getByRole("link", { name: "Home" }));
  expect(screen.getByRole("link", { name: "Library" })).toHaveAttribute("href", "/library/artists");
});

test("auto-opens Now Playing on a new track only in docked-panel shells", () => {
  const setActiveSidebar = jest.fn();
  usePlayer.mockReturnValue(playerState({ setActiveSidebar, currentSong: { id: "s1" } }));
  const { unmount } = renderLayout("soundcloud");
  expect(setActiveSidebar).not.toHaveBeenCalledWith("now-playing");
  unmount();

  mockMatchMedia(true, 767);
  const view = renderLayout("spotify");
  expect(setActiveSidebar).not.toHaveBeenCalledWith("now-playing");
  view.unmount();

  mockMatchMedia(false, 1000);
  renderLayout("spotify");
  expect(setActiveSidebar).toHaveBeenCalledWith("now-playing");
});

test("the docked rail switches directly to mobile navigation without opening a playback overlay", () => {
  const resize = mockMatchMedia(false);
  usePlayer.mockImplementation(function usePlaybackState() {
    const [activeSidebar, setActiveSidebar] = useState("now-playing");
    return playerState({ activeSidebar, setActiveSidebar });
  });
  renderLayout("spotify");
  const main = screen.getByRole("main");
  const library = screen.getByTestId("library-sidebar");

  for (const width of [800, 799, 786, 768]) {
    resize(width);
    expect(document.documentElement.dataset.layoutShell).toBe("spotify");
    expect(library).toBeVisible();
    expect(screen.getByTestId("now-playing-panel")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Open menu" })).not.toBeInTheDocument();
    expect(main).not.toHaveAttribute("inert");
  }

  resize(767);
  expect(document.documentElement.dataset.layoutShell).toBe("mobile");
  expect(screen.getByRole("navigation", { name: "Mobile navigation" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Open menu" })).not.toBeInTheDocument();
  expect(main).not.toHaveAttribute("inert");
  expect(library).not.toBeVisible();
  expect(screen.queryByTestId("now-playing-panel")).not.toBeInTheDocument();

  resize(768);
  expect(document.documentElement.dataset.layoutShell).toBe("spotify");
  expect(screen.queryByRole("navigation", { name: "Mobile navigation" })).not.toBeInTheDocument();
  expect(screen.getByRole("main")).toBe(main);
  expect(library).toBeVisible();
  expect(screen.queryByTestId("now-playing-panel")).not.toBeInTheDocument();
  expect(mounts).toBe(1);
});

test("widening and shrinking again leaves a previously opened mobile player closed", () => {
  const resize = mockMatchMedia(true);
  renderLayout("spotify");
  fireEvent.click(screen.getByRole("button", { name: "Open Now Playing" }));
  expect(screen.getByTestId("now-playing-panel")).toBeVisible();
  resize(900);
  resize(390);
  expect(screen.queryByTestId("now-playing-panel")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Open Now Playing" }));
  expect(screen.getByTestId("now-playing-panel")).toBeVisible();
});

test("uses a Library rail at tight widths and restores the saved width on expansion", () => {
  const resize = mockMatchMedia(false);
  usePlayer.mockReturnValue(playerState({ activeSidebar: "now-playing" }));
  localStorage.setItem(SIDEBAR_LAYOUT_KEY, JSON.stringify({ libraryWidth: 360, playbackWidth: 400 }));
  renderLayout("spotify");
  expect(screen.getByRole("separator", { name: "Resize Library" })).toHaveAttribute("aria-valuenow", "360");

  resize(1000);
  expect(screen.getByRole("button", { name: "Expand Library" })).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("separator", { name: "Resize Library" })).not.toBeInTheDocument();
  expect(screen.getByRole("main")).not.toHaveAttribute("inert");
  resize(800);
  expect(screen.getByRole("separator", { name: "Resize Now Playing" })).toHaveAttribute("aria-valuemax", "280");
  expect(screen.getByTestId("now-playing-panel")).toBeVisible();
  expect(screen.getByRole("main")).not.toHaveAttribute("inert");
  expect(JSON.parse(localStorage.getItem(SIDEBAR_LAYOUT_KEY))).toMatchObject({ libraryWidth: 360, playbackWidth: 400 });

  resize(768);
  expect(screen.getByRole("separator", { name: "Resize Now Playing" })).toHaveAttribute("aria-valuemax", "252");
  expect(screen.getByRole("main")).not.toHaveAttribute("inert");

  resize(1600);
  expect(screen.getByRole("separator", { name: "Resize Library" })).toHaveAttribute("aria-valuenow", "360");
  expect(screen.getByRole("separator", { name: "Resize Now Playing" })).toHaveAttribute("aria-valuenow", "400");
  fireEvent.click(screen.getByRole("button", { name: "Collapse Library" }));
  resize(1000);
  resize(1600);
  expect(screen.getByRole("button", { name: "Expand Library" })).toHaveAttribute("aria-expanded", "false");
  expect(JSON.parse(localStorage.getItem(SIDEBAR_LAYOUT_KEY))).toMatchObject({ libraryMode: "compact" });
});

test("keyboard resizing enforces sidebar bounds and persists the preferred widths", () => {
  mockMatchMedia(false, 1280);
  usePlayer.mockReturnValue(playerState({ activeSidebar: "now-playing" }));
  renderLayout("spotify");
  const library = screen.getByRole("separator", { name: "Resize Library" });
  const playback = screen.getByRole("separator", { name: "Resize Now Playing" });

  fireEvent.keyDown(library, { key: "End" });
  expect(library).toHaveAttribute("aria-valuenow", library.getAttribute("aria-valuemax"));
  fireEvent.keyDown(playback, { key: "Home" });
  expect(playback).toHaveAttribute("aria-valuenow", "216");
  fireEvent.keyDown(playback, { key: "ArrowLeft" });
  expect(playback).toHaveAttribute("aria-valuenow", "232");
  expect(JSON.parse(localStorage.getItem(SIDEBAR_LAYOUT_KEY))).toMatchObject({ playbackWidth: 232 });
});

test("cleans up the shell attribute on unmount", () => {
  const { unmount } = renderLayout("ytmusic");
  act(() => unmount());
  expect(document.documentElement.dataset.layoutShell).toBeUndefined();
});
