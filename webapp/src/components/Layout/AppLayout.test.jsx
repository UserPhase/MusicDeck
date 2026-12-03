import { queryLayoutElement } from "../../test-utils/domLayout";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Link, MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { useEffect } from "react";

import AppLayout from "./AppLayout";
import { DetailBackLink } from "./MobileNavigation";
import { usePlayer } from "../../context/PlayerContext";
import { getPlaylists } from "../../api/playlists";

jest.mock("../../context/PlayerContext", () => ({ usePlayer: jest.fn() }));
jest.mock("../../api/playlists", () => ({
  getPlaylists: jest.fn(),
}));
jest.mock("../Sidebar", () => ({ id }) => <aside data-testid="library-sidebar" id={id} />);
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
jest.mock("../Topbar", () => ({ leading, showPrimaryNav, playerSlot }) => (
  <header data-testid="topbar">
    {leading}
    {showPrimaryNav && <nav aria-label="Header navigation" />}
    {playerSlot}
  </header>
));
jest.mock("../Player", () => {
  const Player = ({ variant = "bar", actions, hidden, onOpenNowPlaying, nowPlayingButtonRef }) => (
    <footer data-testid={`player-${variant}`} hidden={hidden}>
      {actions}
      {onOpenNowPlaying && <button ref={nowPlayingButtonRef} onClick={onOpenNowPlaying}>Open Now Playing</button>}
    </footer>
  );
  return { __esModule: true, default: Player, formatTime: () => "0:00" };
});
jest.mock("./HeaderPlayers/AppleHeaderPlayer", () => () => <div data-testid="apple-header-player" />);

let mounts = 0;
function RoutedPage() {
  useEffect(() => {
    mounts += 1;
  }, []);
  return <p>Page content</p>;
}

function mockMatchMedia(isMobile, initialWidth = isMobile ? 390 : 1600) {
  let width = initialWidth;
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
    for (const { list, listeners } of lists) for (const listener of listeners) listener(list);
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

test("ytmusic uses header navigation, a drawer sidebar and the floating player", () => {
  renderLayout("ytmusic");

  expect(screen.getByRole("navigation", { name: "Header navigation" })).toBeInTheDocument();
  expect(screen.getByTestId("player-drawer")).toBeInTheDocument();

  const menu = screen.getByRole("button", { name: "Open menu" });
  expect(menu).toHaveAttribute("aria-expanded", "false");
  expect(menu).toHaveAttribute("aria-controls", screen.getByTestId("library-sidebar").id);
  fireEvent.click(menu);
  expect(screen.getByRole("button", { name: "Close menu" })).toHaveAttribute("aria-expanded", "true");
  expect(document.documentElement.dataset.navDrawer).toBe("open");

  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.getByRole("button", { name: "Open menu" })).toHaveAttribute("aria-expanded", "false");
  expect(document.documentElement.dataset.navDrawer).toBeUndefined();
});

test("ytmusic expand button opens Now Playing as a sheet", () => {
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

  mockMatchMedia(false, 1200);
  const view = renderLayout("spotify");
  expect(setActiveSidebar).not.toHaveBeenCalledWith("now-playing");
  view.unmount();

  mockMatchMedia(false);
  renderLayout("spotify");
  expect(setActiveSidebar).toHaveBeenCalledWith("now-playing");
});

test("resizing moves the existing desktop panels to overlays and restores the docked layout", () => {
  const resize = mockMatchMedia(false);
  const setActiveSidebar = jest.fn();
  usePlayer.mockReturnValue(playerState({ activeSidebar: "now-playing", setActiveSidebar }));
  renderLayout("spotify");
  const main = screen.getByRole("main");
  const panel = screen.getByTestId("now-playing-panel");
  const library = screen.getByTestId("library-sidebar");

  expect(main).not.toHaveAttribute("inert");
  resize(1200);
  expect(document.documentElement).toHaveAttribute("data-playback-overlay");
  expect(document.documentElement).not.toHaveAttribute("data-library-drawer");
  expect(main).toHaveAttribute("inert");
  expect(screen.getByTestId("now-playing-panel")).toBe(panel);
  expect(screen.getByRole("button", { name: "Close Now Playing" })).toHaveFocus();

  resize(1000);
  expect(document.documentElement).toHaveAttribute("data-library-drawer");
  fireEvent.click(screen.getByRole("button", { name: "Open menu" }));
  expect(document.documentElement.dataset.navDrawer).toBe("open");
  expect(screen.getByTestId("library-sidebar")).toBe(library);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(document.documentElement.dataset.navDrawer).toBeUndefined();
  expect(screen.getByRole("button", { name: "Open menu" })).toHaveFocus();

  resize(1600);
  expect(document.documentElement).not.toHaveAttribute("data-playback-overlay");
  expect(document.documentElement).not.toHaveAttribute("data-library-drawer");
  expect(screen.getByRole("main")).toBe(main);
  expect(screen.getByTestId("now-playing-panel")).toBe(panel);
  expect(setActiveSidebar).not.toHaveBeenCalled();
  expect(mounts).toBe(1);
});

test("cleans up the shell attribute on unmount", () => {
  const { unmount } = renderLayout("ytmusic");
  act(() => unmount());
  expect(document.documentElement.dataset.layoutShell).toBeUndefined();
});
