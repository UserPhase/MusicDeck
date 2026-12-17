import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import App from "./App";
import { offlineDownloadEngine } from "./services/storage/OfflineDownloadEngine";

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  global.fetch = jest.fn(() =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        authenticated: false,
        user: null,
      }),
    })
  );
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test("renders the MusicDeck login screen when unauthenticated", async () => {
  render(<App />);

  const form = await screen.findByRole("form", { name: /welcome back/i });
  const logo = screen.getByRole("img", { name: "MusicDeck" });
  const usernameInput = screen.getByPlaceholderText("Username");
  expect(usernameInput).toHaveAttribute("autocapitalize", "none");
  expect(usernameInput).toHaveAttribute("autocorrect", "off");
  expect(form).not.toContainElement(logo);
  expect(logo.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("switches the sign-in mark to the transparent artwork in light mode", async () => {
  render(<App />);

  const mark = await screen.findByRole("img", { name: "MusicDeck" });
  expect(mark).toHaveAttribute("src", expect.stringMatching(/\/musicdeck-192\.png$/));

  document.documentElement.dataset.theme = "light";
  await waitFor(() => expect(mark).toHaveAttribute("src", expect.stringMatching(/\/musicdeck-light-192\.png$/)));
});

function startAndroidWithDownloads(path = "/?android-resume=1") {
  jest.useFakeTimers();
  window.history.replaceState(null, "", path);
  localStorage.setItem("musicdeck:downloads-owner", "alice");
  jest.spyOn(navigator, "userAgent", "get").mockReturnValue("MusicDeckAndroid");
  jest.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const saved = {
    key: "saved", owner: "alice", track_id: "one", track: { id: "one", title: "Saved song" },
    file_size: 100, checksum: "hash", status: "verified", quality: "320kbps",
  };
  const snapshot = { tracks: [saved], jobs: [], collections: [], error: null };
  jest.spyOn(offlineDownloadEngine, "activate").mockResolvedValue(undefined);
  jest.spyOn(offlineDownloadEngine, "getSnapshot").mockReturnValue(snapshot);
  jest.spyOn(offlineDownloadEngine, "hasReadableTrack").mockResolvedValue(true);
  jest.spyOn(offlineDownloadEngine, "readVerifiedTrack").mockResolvedValue(saved);
  let sessionRequest;
  let resolveSession;
  global.fetch.mockImplementation((url, options) => {
    if (url === "/api/v1/privacy") {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({
        localOnly: true, allowMetadata: false, allowImports: false, allowArtwork: false, enforcedByEnvironment: false,
        effective: { metadata: false, imports: false, artwork: false, external: false },
      }) });
    }
    if (url !== "/api/auth/session") return new Promise(() => {});
    return new Promise((resolve, reject) => {
      resolveSession = resolve;
      sessionRequest = options.signal;
      options.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
  });
  render(<App />);
  return {
    sessionRequest,
    respond(user) {
      resolveSession({ ok: true, status: 200, json: async () => ({ authenticated: Boolean(user), user }) });
    },
  };
}

const rememberedUser = { id: "alice", role: "user", username: "Alice" };
const localOnlyPrivacy = {
  localOnly: true, allowMetadata: false, allowImports: false, allowArtwork: false, enforcedByEnvironment: false,
  effective: { metadata: false, imports: false, artwork: false, external: false },
};

test("keeps the browser logout retry across a reboot after 503 and shows login after revocation", async () => {
  window.history.replaceState(null, "", "/downloads");
  const postLogout = jest.fn()
    .mockResolvedValueOnce({
      ok: false,
      status: 503,
      headers: new Headers({ "content-type": "application/json", "retry-after": "1" }),
      text: async () => JSON.stringify({ error: { message: "Could not end session. Retry logout." } }),
    })
    .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: true }) });
  global.fetch.mockImplementation(async (url, options) => {
    if (url === "/api/auth/logout") return postLogout(options);
    return {
      ok: true, status: 200,
      json: async () => {
        if (url === "/api/auth/session") return { authenticated: true, user: rememberedUser };
        if (url === "/api/v1/privacy") return localOnlyPrivacy;
        return {};
      },
    };
  });
  const firstBoot = render(<App />);

  fireEvent.click(await screen.findByRole("button", { name: "Alice" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Log out" }));
  expect(await screen.findByText(/couldn’t confirm sign-out/i)).toHaveAttribute("role", "alert");
  expect(screen.queryByRole("form", { name: /welcome back/i })).not.toBeInTheDocument();

  firstBoot.unmount();
  render(<App />);
  expect(screen.getByRole("alert")).toHaveTextContent(/confirm sign-out/i);
  expect(global.fetch.mock.calls.filter(([url]) => url === "/api/auth/session")).toHaveLength(1);
  expect(postLogout).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "Retry sign-out" }));
  expect(await screen.findByRole("form", { name: /welcome back/i })).toBeInTheDocument();
  expect(postLogout).toHaveBeenCalledTimes(2);
  expect(postLogout).toHaveBeenLastCalledWith(expect.objectContaining({
    method: "POST", credentials: "include", redirect: "error",
  }));
});

test("shows Downloads at the cold-start URL and opens Home when the delayed session succeeds", async () => {
  const { respond, sessionRequest } = startAndroidWithDownloads();

  await act(async () => { jest.advanceTimersByTime(1000); });
  expect(screen.getByRole("button", { name: "Play downloads" })).toBeEnabled();
  expect(window.location.pathname).toBe("/");
  expect(window.location.search).toBe("?android-resume=1");
  expect(sessionRequest.aborted).toBe(false);

  await act(async () => {
    jest.advanceTimersByTime(100);
    respond(rememberedUser);
  });
  expect(screen.getByRole("heading", { name: "Welcome back, Alice" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Play downloads" })).not.toBeInTheDocument();
  expect(window.location.pathname).toBe("/");
});

test("opens Home directly when the saved session responds before the Downloads fallback", async () => {
  const { respond } = startAndroidWithDownloads();

  await act(async () => { respond(rememberedUser); });
  expect(screen.getByRole("heading", { name: "Welcome back, Alice" })).toBeInTheDocument();
  expect(window.location.pathname).toBe("/");
});

test("appearance and playback share a single user preference request on boot", async () => {
  global.fetch.mockImplementation(async url => ({
    ok: true, status: 200, json: async () => url === "/api/auth/session"
      ? { authenticated: true, user: { ...rememberedUser } } : url === "/api/v1/privacy" ? localOnlyPrivacy
        : { settings: [{ key: "ui.theme", value: JSON.stringify("light") }] },
  }));
  render(<App />);
  await waitFor(() => expect(fetch.mock.calls.map(([url]) => url)).toContain("/api/settings/user"));
  await waitFor(() => expect(document.documentElement).toHaveAttribute("data-theme", "light"));
  expect(fetch.mock.calls.filter(([url]) => url === "/api/settings/user")).toHaveLength(1);
});

test("keeps an explicit Downloads link through delayed authentication", async () => {
  const { respond } = startAndroidWithDownloads("/downloads");

  await act(async () => { jest.advanceTimersByTime(1100); });
  expect(screen.getByRole("button", { name: "Play downloads" })).toBeEnabled();
  expect(window.location.pathname).toBe("/downloads");

  await act(async () => { respond(rememberedUser); });
  expect(screen.getByRole("button", { name: "Play downloads" })).toBeEnabled();
  expect(window.location.pathname).toBe("/downloads");
});

test("opens the normal offline Downloads route when the saved session times out", async () => {
  const { sessionRequest } = startAndroidWithDownloads();

  await act(async () => { jest.advanceTimersByTime(1000); });
  expect(screen.getByRole("button", { name: "Play downloads" })).toBeEnabled();
  expect(window.location.pathname).toBe("/");

  await act(async () => { jest.advanceTimersByTime(7000); });
  expect(sessionRequest.aborted).toBe(true);
  expect(window.location.pathname).toBe("/downloads");
  expect(screen.getByRole("button", { name: "Play downloads" })).toBeEnabled();
});

test("keeps Downloads with a sign-in link when the delayed session is no longer valid", async () => {
  const { respond } = startAndroidWithDownloads();

  await act(async () => { jest.advanceTimersByTime(1100); });
  await act(async () => { respond(null); });
  expect(window.location.pathname).toBe("/downloads");
  expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/login");
});

test("displays the branded logo splash during initial Android boot and dismisses to Home on valid session", async () => {
  delete document.documentElement.dataset.musicdeckReady;
  const { respond } = startAndroidWithDownloads();

  const splash = screen.getByRole("status", { name: "Loading MusicDeck" });
  expect(splash).toBeInTheDocument();
  expect(splash.querySelector("img.brand-mark")).toHaveAttribute("src", expect.stringMatching(/\/musicdeck-192\.png$/));
  expect(screen.queryByText(/connecting to/i)).not.toBeInTheDocument();
  expect(screen.queryByText("Loading...")).not.toBeInTheDocument();
  expect(document.documentElement.dataset.musicdeckReady).toBeUndefined();

  await act(async () => { respond(rememberedUser); });
  expect(screen.queryByRole("status", { name: "Loading MusicDeck" })).not.toBeInTheDocument();
  expect(document.documentElement.dataset.musicdeckReady).toBe("true");
  expect(screen.getByRole("heading", { name: "Welcome back, Alice" })).toBeInTheDocument();
  expect(window.location.pathname).toBe("/");
});

test("dismisses the logo splash immediately to Login when an Android session is expired (401 UNAUTHORIZED)", async () => {
  delete document.documentElement.dataset.musicdeckReady;
  jest.spyOn(navigator, "userAgent", "get").mockReturnValue("MusicDeckAndroid");
  jest.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  global.fetch.mockResolvedValueOnce({
    ok: false,
    status: 401,
    headers: new Headers({ "content-type": "application/json" }),
    text: async () => JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Session expired" } }),
  });

  render(<App />);
  expect(await screen.findByRole("form", { name: /welcome back/i })).toBeInTheDocument();
  expect(screen.queryByRole("status", { name: "Loading MusicDeck" })).not.toBeInTheDocument();
  expect(document.documentElement.dataset.musicdeckReady).toBe("true");
});

test("dismisses the logo splash to the offline/reconnect fallback when the Android server is unreachable", async () => {
  delete document.documentElement.dataset.musicdeckReady;
  jest.spyOn(navigator, "userAgent", "get").mockReturnValue("MusicDeckAndroid");
  jest.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  global.fetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));

  render(<App />);
  expect(await screen.findByText(/Offline · Reconnecting/i)).toBeInTheDocument();
  expect(screen.queryByRole("status", { name: "Loading MusicDeck" })).not.toBeInTheDocument();
  expect(document.documentElement.dataset.musicdeckReady).toBe("true");
  expect(screen.getByRole("link", { name: "Change server" })).toHaveAttribute("href", "https://tauri.localhost/");
});

test("enters the offline-aware Home screen in airplane mode with a saved local profile without login lockout", async () => {
  delete document.documentElement.dataset.musicdeckReady;
  localStorage.setItem("musicdeck:downloads-owner", "alice");
  localStorage.setItem("musicdeck:offline-profile", JSON.stringify({ id: "alice", username: "Alice", displayName: "Alice" }));
  localStorage.setItem("musicdeck:home-cache:v1:alice", JSON.stringify({
    updatedAt: Date.now(),
    recentAlbums: [{ id: "album-1", name: "Discovery", artist: "Daft Punk", coverArt: null }],
    recentTracks: [{ id: "track-stream", title: "Aerodynamic", artist: "Daft Punk", albumId: "album-1" }],
  }));
  jest.spyOn(navigator, "onLine", "get").mockReturnValue(false);

  const saved = {
    key: "saved",
    owner: "alice",
    track_id: "track-offline",
    track: { id: "track-offline", title: "Saved Song", artist: "Daft Punk", album: "Discovery", albumId: "album-1" },
    file_size: 100,
    checksum: "hash",
    status: "verified",
    quality: "320kbps",
  };
  const snapshot = { tracks: [saved], jobs: [], collections: [], error: null };
  jest.spyOn(offlineDownloadEngine, "activate").mockResolvedValue(undefined);
  jest.spyOn(offlineDownloadEngine, "getSnapshot").mockReturnValue(snapshot);
  jest.spyOn(offlineDownloadEngine, "getOwner").mockReturnValue("alice");
  jest.spyOn(offlineDownloadEngine, "readVerifiedTrack").mockResolvedValue(saved);

  render(<App />);

  expect(await screen.findByRole("heading", { name: "Welcome back, Alice" })).toBeInTheDocument();
  expect(screen.queryByRole("form", { name: /welcome back/i })).not.toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Downloaded" })).toBeInTheDocument();
  expect(screen.getByText("Offline Ready")).toBeInTheDocument();
  expect(screen.getByText("Saved Song")).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Recently Added Albums" })).toBeInTheDocument();
  expect(window.location.pathname).toBe("/");
  expect(document.documentElement.dataset.musicdeckReady).toBe("true");
});

test("wraps standalone unauthenticated Downloads fallback in a scrollable mobile-aware container", async () => {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = jest.fn().mockImplementation((query) => ({
    matches: query === "(max-width: 767px)",
    media: query,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    addListener: jest.fn(),
    removeListener: jest.fn(),
    dispatchEvent: jest.fn(),
  }));
  window.history.replaceState(null, "", "/downloads");
  try {
    const { container } = render(<App />);
    expect(await screen.findByRole("heading", { name: /Downloads/i })).toBeInTheDocument();
    expect(container.querySelector(".standalone-downloads-layout")).toBeInTheDocument();
    expect(container.querySelector(".standalone-downloads-scroll")).toBeInTheDocument();
    expect(document.documentElement.dataset.layoutShell).toBe("mobile");
    // Desktop 3-column player bar is not rendered on mobile viewports.
    expect(container.querySelector("footer.player:not(.mobile-player)")).not.toBeInTheDocument();
  } finally {
    window.matchMedia = originalMatchMedia;
    delete document.documentElement.dataset.layoutShell;
  }
});
