import { act, render, screen, waitFor } from "@testing-library/react";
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
