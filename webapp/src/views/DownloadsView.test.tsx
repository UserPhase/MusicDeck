import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import DownloadsView from "./DownloadsView";
import { offlineDownloadEngine as engine, storageBoundary } from "../services/storage/OfflineDownloadEngine";
import { autoDownloadPolicies } from "../services/storage/AutoDownloadPolicyManager";
import { useAuth } from "../context/AuthContext";
import { usePlayer } from "../context/PlayerContext";
import {
  cancelAcquisition,
  createAcquisition,
  getAcquisitions,
  getAdminPlugins,
  retryAcquisition,
  testAdminPlugin,
  updateAdminPlugin,
} from "../api/musicdeck";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { ANDROID_APP_RESUMED_EVENT, resetNetworkResumeTrackingForTests } from "../services/networkResume";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../context/PlayerContext", () => ({ usePlayer: jest.fn() }));
jest.mock("../api/playlists", () => ({ getPlaylists: async () => [{ id: "p", name: "Road trip" }] }));
jest.mock("../api/musicdeck", () => ({
  cancelAcquisition: jest.fn(),
  createAcquisition: jest.fn(),
  getAcquisitions: jest.fn(),
  getAdminPlugins: jest.fn(),
  retryAcquisition: jest.fn(),
  testAdminPlugin: jest.fn(),
  updateAdminPlugin: jest.fn(),
}));
jest.mock("../hooks/useMediaQuery", () => ({ useMediaQuery: jest.fn(() => false) }));
jest.mock("../components/TrackRow", () => ({ __esModule: true, default: ({ song, onPlay, action, menuAction }: any) =>
  <div><button onClick={onPlay}>Play {song.title}</button>{action}
    {menuAction && <div data-testid="track-actions">{menuAction(jest.fn())}</div>}</div> }));
jest.mock("../services/storage/OfflineDownloadEngine", () => ({
  messageOf: (error: Error) => error.message, storageBoundary: jest.fn(),
  offlineDownloadEngine: { subscribe: () => () => {}, getSnapshot: jest.fn(), readVerifiedTrack: jest.fn(), verifyIntegrity: jest.fn(), purgeDownloadedTrack: jest.fn() },
}));
jest.mock("../services/storage/AutoDownloadPolicyManager", () => ({
  AUTO_POLICIES_CHANGED: "policies", autoDownloadPolicies: { list: async () => [], allowsUnknownNetwork: async () => false, setPolicy: jest.fn(), setAllowUnknownNetwork: jest.fn() },
}));
const track = { key: "a", owner: "alice", track_id: "one", track: { id: "one", title: "Saved song" }, file_size: 100, checksum: "hash", status: "verified", quality: "320kbps" };
const playContext = jest.fn();
function mount() { return render(<MemoryRouter><DownloadsView /></MemoryRouter>); }
beforeEach(() => {
  jest.clearAllMocks();
  (useAuth as jest.Mock).mockReturnValue({ isAuthenticated: false });
  (usePlayer as jest.Mock).mockReturnValue({ playContext });
  (engine.getSnapshot as jest.Mock).mockReturnValue({ tracks: [track], jobs: [], collections: [{ key: "p", kind: "playlist", name: "Road trip", trackIds: ["one", "two"] }], error: null });
  (engine.readVerifiedTrack as jest.Mock).mockResolvedValue(track);
  (storageBoundary as jest.Mock).mockResolvedValue({ mode: "web", usage: 100, quota: 1000, persistent: false });
  Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
});
afterEach(() => {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  resetNetworkResumeTrackingForTests();
});

test("opens verified downloads offline without treating the local account as authenticated", async () => {
  mount();
  const play = await screen.findByRole("button", { name: "Play downloads" });
  await waitFor(() => expect(play).toBeEnabled()); fireEvent.click(play);
  await waitFor(() => expect(playContext).toHaveBeenCalledWith([expect.objectContaining({ id: "one", offlineOnly: true })], 0, expect.objectContaining({ type: "downloads" })));
  expect(screen.getByText(/Local Downloads mode/)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/login");
  expect(getAcquisitions).not.toHaveBeenCalled();
});

test("shows server download progress and treats a partial result as settled", async () => {
  jest.useFakeTimers();
  try {
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    (useAuth as jest.Mock).mockReturnValue({ isAuthenticated: true, session: { id: "alice" } });
    const job = { id: "job", requestedTitle: "Server song", progress: { percent: 42 } };
    (getAcquisitions as jest.Mock).mockResolvedValueOnce([{ ...job, status: "downloading" }])
      .mockResolvedValue([{ ...job, status: "partial", errorMessage: "Imported 1 of 2 tracks" }]);
    const view = mount();
    expect(await screen.findByRole("progressbar", { name: "Server song download progress" })).toHaveAttribute("value", "42");
    expect(getAcquisitions).toHaveBeenCalledWith({ ownOnly: true, signal: expect.any(AbortSignal) });
    await act(async () => { jest.advanceTimersByTime(2000); });
    expect(screen.getByText("Partially imported")).toBeInTheDocument();
    expect(screen.getByText("0 active")).toBeInTheDocument();
    expect(screen.getByText("Imported 1 of 2 tracks")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar", { name: "Server song download progress" })).not.toBeInTheDocument();
    view.unmount();
  } finally {
    jest.useRealTimers();
  }
});

test("retries a partial server download and can cancel it during the cooldown", async () => {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  (useAuth as jest.Mock).mockReturnValue({ isAuthenticated: true, session: { id: "alice" } });
  const job = { id: "job", requestedTitle: "Server album" };
  const waiting = { ...job, status: "downloading", stage: "provider_cooldown" };
  const cancelled = { ...job, status: "cancelled" };
  (getAcquisitions as jest.Mock).mockResolvedValueOnce([{
    ...job, status: "partial", trackErrors: [{ position: 2, title: "Missing song", message: "The provider timed out." }],
  }]).mockResolvedValueOnce([waiting]).mockResolvedValue([cancelled]);
  (retryAcquisition as jest.Mock).mockResolvedValueOnce({ job: waiting });
  (cancelAcquisition as jest.Mock).mockResolvedValueOnce({ job: cancelled });
  mount();

  const retry = await screen.findByRole("button", { name: "Retry download for Server album" });
  fireEvent.click(screen.getByText("Track errors (1)"));
  expect(screen.getByText(/Missing song .* The provider timed out/)).toBeInTheDocument();
  fireEvent.click(retry);
  expect(retryAcquisition).toHaveBeenCalledWith("job");
  expect(await screen.findByText("Waiting for the source provider cooldown")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Cancel download for Server album" }));
  expect(cancelAcquisition).toHaveBeenCalledWith("job");
  expect(await screen.findByText("Cancelled")).toBeInTheDocument();
});
test("does not make an unreadable manifest entry playable", async () => {
  (engine.readVerifiedTrack as jest.Mock).mockResolvedValue(null);
  mount();
  await screen.findByText("Take your music with you");
  expect(screen.getByRole("button", { name: "Play downloads" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: "Play Saved song" })).not.toBeInTheDocument();
});
test("mobile downloads remove a verified track through its track actions and confirmation", async () => {
  (useMediaQuery as jest.Mock).mockReturnValue(true);
  try {
    mount();
    await screen.findByRole("button", { name: "Play Saved song" });
    expect(screen.getByRole("table", { name: "Verified offline tracks" })).toHaveClass("track-list--mobile");
    const remove = screen.getByRole("button", { name: "Remove download" });
    expect(screen.getByTestId("track-actions")).toContainElement(remove);
    fireEvent.click(remove);
    expect(engine.purgeDownloadedTrack).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "Remove download" }));
    expect(engine.purgeDownloadedTrack).toHaveBeenCalledWith("one");
    await screen.findByText("Offline audio removed.");
  } finally {
    (useMediaQuery as jest.Mock).mockReturnValue(false);
  }
});
test("keeps partial saved playlist membership visible without a server request", async () => {
  mount(); await screen.findByRole("button", { name: "Play Saved song" });
  fireEvent.click(screen.getByRole("button", { name: "Playlists" }));
  expect(screen.getByText("Road trip")).toBeInTheDocument();
  expect(screen.getByText(/1 \/ 2 tracks verified/)).toHaveTextContent("Partially downloaded");
});
test("saves the Favorites rule and reports integrity diagnostic results", async () => {
  (useAuth as jest.Mock).mockReturnValue({ isAuthenticated: true });
  (engine.verifyIntegrity as jest.Mock).mockResolvedValue({ verified: 1, damaged: 2 });
  mount(); await screen.findByRole("button", { name: "Play Saved song" });
  fireEvent.click(screen.getByRole("checkbox", { name: "Auto-download Favorites" }));
  await waitFor(() => expect(autoDownloadPolicies.setPolicy).toHaveBeenCalledWith({ kind: "favorites", id: "favorites", name: "Favorites", enabled: true }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Verify Offline Files Integrity" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Verify Offline Files Integrity" }));
  expect(await screen.findByText("1 files verified. 2 files need downloading again.")).toBeInTheDocument();
});

test("shows reconnecting status instead of a network error for queued retrying jobs and suppresses transient post-resume server download blips", async () => {
  jest.useFakeTimers();
  try {
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    (useAuth as jest.Mock).mockReturnValue({ isAuthenticated: true, session: { id: "alice" } });
    (engine.getSnapshot as jest.Mock).mockReturnValue({
      tracks: [track],
      jobs: [{
        key: "job-1",
        owner: "alice",
        track: { id: "two", title: "Retrying song" },
        quality: "320kbps",
        automatic: false,
        state: "queued",
        received: 1024,
        total: 4096,
        attempts: 1,
        retryAt: Date.now() + 2000,
        leaseUntil: 0,
        token: "",
        error: "Failed to fetch",
      }],
      collections: [],
      error: null,
    });
    (getAcquisitions as jest.Mock)
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce([]);

    window.dispatchEvent(new Event(ANDROID_APP_RESUMED_EVENT));
    const view = mount();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText(/Reconnecting…/)).toBeInTheDocument();
    expect(screen.queryByText("Failed to fetch")).not.toBeInTheDocument();
    expect(screen.queryByText(/Couldn’t refresh server downloads/)).not.toBeInTheDocument();

    await act(async () => {
      jest.advanceTimersByTime(1100);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText("No server downloads yet.")).toBeInTheDocument();
    view.unmount();
  } finally {
    jest.useRealTimers();
  }
});

test("uses lightweight hasReadableTrack on mount instead of full SHA-256 readVerifiedTrack and allows removing collection cards", async () => {
  const hasReadableTrack = jest.fn().mockResolvedValue(true);
  const removeCollection = jest.fn().mockResolvedValue(undefined);
  (engine as any).hasReadableTrack = hasReadableTrack;
  (engine as any).removeCollection = removeCollection;
  try {
    mount();
    await screen.findByRole("button", { name: "Play Saved song" });
    expect(hasReadableTrack).toHaveBeenCalledWith("one");
    expect(engine.readVerifiedTrack).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Playlists" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(removeCollection).toHaveBeenCalledWith("playlist", undefined));
  } finally {
    delete (engine as any).hasReadableTrack;
    delete (engine as any).removeCollection;
  }
});

test("validates empty and unsupported manual URLs on the Downloads page without submitting", async () => {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  (useAuth as jest.Mock).mockReturnValue({ isAuthenticated: true, session: { id: "alice" } });
  (getAcquisitions as jest.Mock).mockResolvedValue([]);
  mount();

  const input = await screen.findByLabelText("Track or playlist link");
  const submit = screen.getByRole("button", { name: "Download" });

  fireEvent.click(submit);
  expect(screen.getByRole("alert")).toHaveTextContent("Paste a link to download.");
  expect(createAcquisition).not.toHaveBeenCalled();

  fireEvent.change(input, { target: { value: "https://example.com/file.mp3" } });
  fireEvent.submit(input.closest("form")!);
  expect(screen.getByRole("alert")).toHaveTextContent(/Unsupported link/i);
  expect(createAcquisition).not.toHaveBeenCalled();
});

test("submits a valid Spotify or YouTube Music link via Enter/submit and displays the newly queued job", async () => {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  (useAuth as jest.Mock).mockReturnValue({ isAuthenticated: true, session: { id: "alice" } });
  const queuedJob = { id: "job-manual-1", status: "queued", requestedTitle: "Spotify track" };
  (getAcquisitions as jest.Mock).mockResolvedValueOnce([]).mockResolvedValue([queuedJob]);
  (createAcquisition as jest.Mock).mockResolvedValueOnce({ job: queuedJob });
  mount();

  const input = await screen.findByLabelText("Track or playlist link");
  fireEvent.change(input, {
    target: { value: "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=share" },
  });
  fireEvent.submit(input.closest("form")!);

  await waitFor(() =>
    expect(createAcquisition).toHaveBeenCalledWith({
      spotifyUrl: "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
    }),
  );
  expect(await screen.findByText("Spotify track")).toBeInTheDocument();
  expect(screen.getByText("Spotify track queued for download.")).toBeInTheDocument();
  expect(input).toHaveValue("");
});

test("reveals Spotify track pairing for standard YouTube links and surfaces server bot-challenge errors", async () => {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  (useAuth as jest.Mock).mockReturnValue({ isAuthenticated: true, session: { id: "alice" } });
  (getAcquisitions as jest.Mock).mockResolvedValue([]);
  (createAcquisition as jest.Mock).mockRejectedValueOnce(
    new Error("YouTube requested bot verification. Try again later or configure cookies."),
  );
  mount();

  const input = await screen.findByLabelText("Track or playlist link");
  fireEvent.change(input, { target: { value: "https://youtu.be/dQw4w9WgXcQ" } });

  const spotifyInput = screen.getByLabelText("Matching Spotify track link");
  fireEvent.change(spotifyInput, {
    target: { value: "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Download" }));

  await waitFor(() =>
    expect(createAcquisition).toHaveBeenCalledWith({
      sourceUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      spotifyTrackUrl: "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
    }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(/bot verification/i);
  expect(input).toHaveValue("https://youtu.be/dQw4w9WgXcQ");
});

test("lets an admin fix a Deezer bot-challenge failure directly from Downloads by saving cookies and retrying", async () => {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  (useAuth as jest.Mock).mockReturnValue({
    isAuthenticated: true,
    session: { id: "alice", role: "admin" },
  });
  const failedJob = {
    id: "job-bot-1",
    status: "failed",
    requestedTitle: "Midnight City",
    errorMessage:
      "Deezer download failed (bot-challenge): The source provider returned a bot challenge. Check the downloader's runtime and sign-in configuration.",
  };
  const retriedJob = { id: "job-bot-1", status: "queued", requestedTitle: "Midnight City" };
  (getAcquisitions as jest.Mock).mockResolvedValueOnce([failedJob]).mockResolvedValue([retriedJob]);
  (getAdminPlugins as jest.Mock).mockResolvedValue([
    {
      id: "spotdl-downloader",
      enabled: false,
      permissions: ["library.acquire", "network.request"],
      config: { youtubeCookies: false },
    },
  ]);
  (updateAdminPlugin as jest.Mock).mockResolvedValue({
    id: "spotdl-downloader",
    enabled: true,
    permissions: ["library.acquire", "network.request"],
    config: { youtubeCookies: true },
  });
  (retryAcquisition as jest.Mock).mockResolvedValueOnce({ job: retriedJob });
  mount();

  const fixBtn = await screen.findByRole("button", { name: "Fix YouTube sign-in" });
  fireEvent.click(fixBtn);

  const textarea = await screen.findByLabelText("YouTube cookies (Netscape format)");
  fireEvent.change(textarea, { target: { value: '[{"name":"SID"}]' } });
  fireEvent.click(screen.getByRole("button", { name: "Save & retry download" }));
  expect(screen.getByRole("alert")).toHaveTextContent(/not JSON/i);
  expect(updateAdminPlugin).not.toHaveBeenCalled();

  const netscapeRow = ".youtube.com\tTRUE\t/\tTRUE\t2147483647\tLOGIN_INFO\tabc123";
  fireEvent.change(textarea, { target: { value: netscapeRow } });
  fireEvent.click(screen.getByRole("button", { name: "Save & retry download" }));

  await waitFor(() =>
    expect(updateAdminPlugin).toHaveBeenCalledWith("spotdl-downloader", {
      enabled: true,
      config: { youtubeCookies: `# Netscape HTTP Cookie File\n${netscapeRow}` },
      permissions: ["library.acquire", "network.request"],
    }),
  );
  await waitFor(() => expect(retryAcquisition).toHaveBeenCalledWith("job-bot-1"));
  expect(await screen.findByText("YouTube sign-in cookies saved and download retried.")).toBeInTheDocument();
});

test("shows admin-contact guidance on bot-challenge errors for non-admin users and lets admins clear/test cookies", async () => {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  const failedJob = {
    id: "job-bot-2",
    status: "failed",
    requestedTitle: "Outro",
    errorMessage: "Deezer download failed (bot-challenge): YouTube requested sign-in verification.",
  };
  (useAuth as jest.Mock).mockReturnValue({
    isAuthenticated: true,
    session: { id: "bob", role: "user" },
  });
  (getAcquisitions as jest.Mock).mockResolvedValue([failedJob]);
  const nonAdminView = mount();
  expect(
    await screen.findByText(/Ask a server administrator to update YouTube sign-in cookies/i),
  ).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Fix YouTube sign-in" })).not.toBeInTheDocument();
  nonAdminView.unmount();

  (useAuth as jest.Mock).mockReturnValue({
    isAuthenticated: true,
    session: { id: "alice", role: "admin" },
  });
  (getAdminPlugins as jest.Mock).mockResolvedValue([
    {
      id: "spotdl-downloader",
      enabled: true,
      permissions: ["library.acquire", "network.request"],
      config: { youtubeCookies: true },
    },
  ]);
  (testAdminPlugin as jest.Mock).mockResolvedValue({
    ok: true,
    message: "Downloader runtime is ready and YouTube cookies are configured.",
  });
  (updateAdminPlugin as jest.Mock).mockResolvedValue({
    id: "spotdl-downloader",
    enabled: true,
    permissions: ["library.acquire", "network.request"],
    config: { youtubeCookies: false },
  });
  mount();

  fireEvent.click(await screen.findByRole("button", { name: "YouTube sign-in" }));
  fireEvent.click(screen.getByRole("tab", { name: /PC terminal command/i }));
  fireEvent.click(screen.getByRole("button", { name: "Chrome" }));
  expect(
    screen.getByText(/yt-dlp --cookies-from-browser chrome --cookies youtube-cookies\.txt/),
  ).toBeInTheDocument();
  await screen.findByRole("button", { name: "Clear saved cookies" });
  fireEvent.click(screen.getByRole("button", { name: "Test downloader" }));
  expect(await screen.findByText(/Downloader runtime is ready/)).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Clear saved cookies" }));
  await waitFor(() =>
    expect(updateAdminPlugin).toHaveBeenCalledWith("spotdl-downloader", {
      enabled: true,
      config: { youtubeCookies: "" },
      permissions: ["library.acquire", "network.request"],
    }),
  );
  expect(await screen.findByText("Saved YouTube cookies cleared.")).toBeInTheDocument();
});
