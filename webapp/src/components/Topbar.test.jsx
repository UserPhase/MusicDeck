import { closestLayoutElement, layoutParent, queryLayoutElement } from "../test-utils/domLayout";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import Topbar from "./Topbar";
import { useAuth } from "../context/AuthContext";
import { usePlayer } from "../context/PlayerContext";
import { searchNavidrome } from "../api/musicdeck";
import { useImport } from "../context/ImportContext";


jest.mock("../context/AuthContext", () => ({
  useAuth: jest.fn(),
}));
jest.mock("../context/ImportContext", () => ({ useImport: jest.fn() }));

jest.mock("../context/PlayerContext", () => ({ usePlayer: jest.fn() }));

jest.mock("../api/musicdeck", () => ({
  getCoverUrl: jest.fn(() => null),
  searchNavidrome: jest.fn(),
}));


beforeEach(() => {
  usePlayer.mockReturnValue({ playSong: jest.fn() });
});

function renderTopbar(user, props) {
  useImport.mockReturnValue({ job: null, isMinimized: false, openProgress: jest.fn() });
  useAuth.mockReturnValue({
    session: user,
    signOut: jest.fn(),
  });

  return render(
    <MemoryRouter>
      <Topbar {...props} />
    </MemoryRouter>
  );
}

test("desktop title bar drags from nested header space while controls stay interactive", () => {
  const startDragging = jest.fn(async () => {});
  const invoke = jest.fn(async () => {});
  window.__TAURI__ = { core: { invoke }, window: { getCurrentWindow: () => ({ startDragging }) } };
  try {
    const view = renderTopbar({ username: "sam", displayName: "Sam", role: "user" });
    const center = queryLayoutElement(view.container, ".topbar-center");
    center.addEventListener("mousedown", event => event.stopPropagation());
    fireEvent.mouseDown(center, { button: 0, detail: 1 });
    fireEvent.mouseDown(queryLayoutElement(view.container, ".topbar-brand-group"), { button: 0, detail: 1 });
    fireEvent.mouseDown(screen.getByRole("textbox"), { button: 0, detail: 1 });
    fireEvent.mouseDown(screen.getByRole("link", { name: "Home" }), { button: 0, detail: 1 });
    fireEvent.mouseDown(screen.getByRole("button", { name: "Minimize window" }), { button: 0, detail: 1 });
    expect(startDragging).toHaveBeenCalledTimes(2);
    expect(invoke).not.toHaveBeenCalled();
    fireEvent.doubleClick(center, { button: 0 });
    expect(invoke).toHaveBeenCalledWith("desktop_window_action", { action: "toggle-maximize" });
  } finally {
    delete window.__TAURI__;
  }
});

test("shows a minimized playlist import in the header and reopens it", () => {
  const openProgress = jest.fn();
  useAuth.mockReturnValue({ session: { username: "sam", displayName: "Sam", role: "user" }, signOut: jest.fn() });
  useImport.mockReturnValue({ job: { id: "job-1", status: "running" }, isMinimized: true, openProgress });
  render(<MemoryRouter><Topbar /></MemoryRouter>);
  fireEvent.click(screen.getByRole("button", { name: "Show playlist import progress" }));
  expect(openProgress).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Importing 1 Playlist...")).toBeInTheDocument();
});


test("opens and closes the account menu from the profile button", () => {
  renderTopbar({
    username: "sam",
    displayName: "Sam",
    role: "user",
  });

  fireEvent.click(screen.getByRole("button", { name: /sam/i }));

  expect(screen.getByRole("menuitem", { name: /profile/i })).toBeInTheDocument();
  expect(screen.getByRole("menuitem", { name: /settings/i })).toBeInTheDocument();
  expect(screen.queryByRole("menuitem", { name: /admin dashboard/i })).not.toBeInTheDocument();
  expect(layoutParent(screen.getByRole("menu"))).toBe(document.body);
  expect(screen.getByRole("menu")).toHaveClass("glass-dropdown", "account-menu");

  fireEvent.keyDown(document, { key: "Escape" });

  expect(screen.queryByRole("menuitem", { name: /profile/i })).not.toBeInTheDocument();
});


test("keeps theme controls out of the profile menu", () => {
  renderTopbar({ username: "sam", displayName: "Sam", role: "user" });
  fireEvent.click(screen.getByRole("button", { name: /sam/i }));
  expect(screen.getAllByRole("menuitem").map((item) => item.textContent.trim()))
    .toEqual(["Profile", "Settings", "Log out"]);
});


test("shows Admin Dashboard only for admin users", () => {
  renderTopbar({
    username: "admin",
    displayName: "Admin",
    role: "admin",
  });

  fireEvent.click(screen.getByRole("button", { name: /admin/i }));

  expect(screen.getByRole("menuitem", { name: /admin dashboard/i })).toBeInTheDocument();
});

test("uses a play button and separate artist links for a live-search result", async () => {
  jest.useFakeTimers();
  searchNavidrome.mockResolvedValue({
    songs: [{ id: "track-1", title: "Digital Love", artist: "Daft Punk, Guest",
      artistCredits: [{ id: "daft-punk", name: "Daft Punk" }, { id: "guest", name: "Guest" }] }],
  });

  renderTopbar({ username: "sam", displayName: "Sam", role: "user" });

  fireEvent.change(screen.getByLabelText("Search your music"), {
    target: { value: "digital" },
  });

  await act(async () => {
    jest.advanceTimersByTime(250);
  });

  expect(await screen.findByRole("button", { name: "Digital Love" })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Daft Punk" })).toHaveAttribute("href", "/artist/daft-punk");
  expect(screen.getByRole("link", { name: "Guest" })).toHaveAttribute("href", "/artist/guest");
  const suggestionPanel = closestLayoutElement(screen.getByRole("button", { name: "Digital Love" }), ".search-dropdown");
  expect(layoutParent(suggestionPanel)).toBe(document.body);
  expect(suggestionPanel).toHaveClass("glass-dropdown");
  jest.useRealTimers();
});

test("links to Downloads from the top bar", () => {
  renderTopbar({ username: "sam", displayName: "Sam", role: "user" });

  expect(screen.getByRole("link", { name: "Downloads" })).toHaveAttribute("href", "/downloads");
  expect(screen.getByRole("link", { name: "Listening Activity" })).toHaveAttribute("href", "/listening-activity");
});

test("compact search opens on demand and leaves desktop window actions available", async () => {
  const invoke = jest.fn(async () => {});
  window.__TAURI__ = { core: { invoke } };
  const bounds = jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function measure() {
    const sizes = { topbar: 330, logo: 160, "desktop-window-controls": 112, avatar: 30 };
    const width = Object.entries(sizes).find(([className]) => this.classList.contains(className))?.[1] ?? 60;
    return { width, height: 32, left: 0, right: width, top: 0, bottom: 32 };
  });
  try {
    renderTopbar({ username: "sam", displayName: "Sam", role: "user" }, { showPrimaryNav: true });
    const search = screen.getByRole("button", { name: "Open search" });
    expect(screen.queryByLabelText("Search your music")).not.toBeInTheDocument();
    fireEvent.click(search);
    expect(search).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(screen.getByLabelText("Search your music")).toHaveFocus());
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByLabelText("Search your music")).not.toBeInTheDocument();
    expect(search).toHaveFocus();

    fireEvent.click(screen.getByRole("button", { name: /sam/i }));
    expect(screen.getByRole("menuitem", { name: "Discover" })).toHaveAttribute("href", "/explore");
    expect(screen.getByRole("menuitem", { name: "Downloads" })).toHaveAttribute("href", "/downloads");
    fireEvent.keyDown(document, { key: "Escape" });
    for (const [label, action] of [["Minimize", "minimize"], ["Maximize", "toggle-maximize"], ["Close", "close"]]) {
      fireEvent.click(screen.getByRole("button", { name: `${label} window` }));
      expect(invoke).toHaveBeenCalledWith("desktop_window_action", { action });
    }
  } finally {
    delete window.__TAURI__;
    bounds.mockRestore();
  }
});

test("puts the shared sleep timer next to the mobile profile badge", () => {
  const timer = { status: "armed" };
  usePlayer.mockReturnValue({ audioEngine: { sleepTimer: { subscribe: () => () => {}, getSnapshot: () => timer } } });
  renderTopbar({ username: "sam", displayName: "Sam", role: "user" }, { mobile: true });

  expect(screen.getByRole("button", { name: "Sleep timer, timer active" })).toHaveAttribute("aria-haspopup", "dialog");
  expect(screen.queryByLabelText("Search your music")).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Listening Activity" })).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Downloads" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Sam" }));
  expect(screen.getByRole("menuitem", { name: "Listening Activity" })).toHaveAttribute("href", "/listening-activity");
  const downloads = screen.getByRole("menuitem", { name: "Downloads" });
  expect(downloads).toHaveAttribute("href", "/downloads");
  fireEvent.click(downloads);
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
});

test("mobile account menu stays open through the start of a tap on Downloads", () => {
  const matchMedia = window.matchMedia;
  window.matchMedia = (query) => ({
    matches: query === "(max-width: 767px)", addEventListener() {}, removeEventListener() {},
  });
  try {
    renderTopbar({ username: "sam", displayName: "Sam", role: "user" }, { mobile: true });
    fireEvent.click(screen.getByRole("button", { name: "Sam" }));
    const downloads = screen.getByRole("menuitem", { name: "Downloads" });
    expect(closestLayoutElement(downloads, "dialog")).toHaveAttribute("open");
    fireEvent.mouseDown(downloads);
    expect(downloads).toBeInTheDocument();
    fireEvent.click(downloads);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  } finally {
    if (matchMedia) window.matchMedia = matchMedia;
    else delete window.matchMedia;
  }
});
