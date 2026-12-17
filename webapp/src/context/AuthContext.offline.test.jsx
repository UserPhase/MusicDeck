import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AuthProvider, useAuth } from "./AuthContext";
import { getAuthSession, clearAuthSession } from "../api/session";
import { offlineDownloadEngine } from "../services/storage/OfflineDownloadEngine";
import { rememberDownloadOwner, rememberedDownloadOwner } from "../services/storage/offlineIdentity";
import { isAndroidTauriRuntime, openAndroidServerSetup } from "../services/desktop/desktopRuntime";

jest.mock("../api/session", () => ({ getAuthSession: jest.fn(), clearAuthSession: jest.fn() }));
jest.mock("../services/storage/OfflineDownloadEngine", () => ({
  offlineDownloadEngine: { activate: jest.fn(), getSnapshot: jest.fn() },
}));
jest.mock("../services/storage/OfflineAuditor", () => ({ offlineAuditor: { reset: jest.fn() } }));
jest.mock("../services/storage/offlineIdentity", () => ({ rememberedDownloadOwner: jest.fn(), rememberDownloadOwner: jest.fn() }));
jest.mock("../services/TasteProfileStore", () => ({ tasteProfileStore: { activate: jest.fn() } }));
jest.mock("../services/desktop/desktopRuntime", () => ({
  ...jest.requireActual("../services/desktop/desktopRuntime"),
  isAndroidTauriRuntime: jest.fn(),
  openAndroidServerSetup: jest.fn(),
}));
function Status() {
  const auth = useAuth();
  return <><output>{auth.isLoading ? "loading" : auth.isAuthenticated ? "authenticated" : auth.gatewayAccessBlocked ? "gateway blocked"
    : auth.isReconnecting ? "reconnecting"
    : ["signing-out", "logout-pending"].includes(auth.status) ? auth.status : "local-only"}</output>
    <output>{auth.offlineStorageLoading ? "opening downloads" : "downloads ready"}</output>
    <button onClick={auth.signOut}>Sign out</button></>;
}
beforeEach(() => {
  localStorage.clear();
  jest.clearAllMocks();
  getAuthSession.mockReset();
  clearAuthSession.mockReset();
  window.history.replaceState(null, "", "/");
  isAndroidTauriRuntime.mockReturnValue(false);
  rememberedDownloadOwner.mockResolvedValue("alice");
  offlineDownloadEngine.activate.mockResolvedValue(undefined);
  offlineDownloadEngine.getSnapshot.mockReturnValue({ tracks: [] });
});

test("reopens a saved Android session automatically", async () => {
  isAndroidTauriRuntime.mockReturnValue(true);
  window.history.replaceState(null, "", "/?android-resume=1");
  getAuthSession.mockResolvedValueOnce({ id: "alice", role: "user" });
  render(<AuthProvider><Status /></AuthProvider>);

  expect(await screen.findByText("authenticated")).toBeInTheDocument();
  expect(offlineDownloadEngine.activate).toHaveBeenCalledWith("alice", true);
  expect(offlineDownloadEngine.activate).not.toHaveBeenCalledWith("alice", false);
  expect(openAndroidServerSetup).not.toHaveBeenCalled();
});

test("publishes the authenticated shell while Downloads hydration is still pending", async () => {
  let finish;
  getAuthSession.mockResolvedValue({ id: "alice", role: "user" });
  offlineDownloadEngine.activate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(<AuthProvider><Status /></AuthProvider>);
  expect(await screen.findByText("authenticated")).toBeInTheDocument();
  expect(screen.getByText("opening downloads")).toBeInTheDocument();
  await act(async () => finish());
  expect(screen.getByText("downloads ready")).toBeInTheDocument();
});

test("opens saved Android downloads while a stalled session request continues in the background", async () => {
  jest.useFakeTimers();
  try {
    isAndroidTauriRuntime.mockReturnValue(true);
    window.history.replaceState(null, "", "/?android-resume=1");
    offlineDownloadEngine.getSnapshot.mockReturnValue({ tracks: [{ status: "verified" }] });
    let request;
    getAuthSession.mockImplementationOnce(signal => {
      request = signal;
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    }).mockResolvedValueOnce({ id: "alice", role: "user" });
    render(<AuthProvider><Status /></AuthProvider>);

    await act(async () => { jest.advanceTimersByTime(1000); });
    expect(screen.getByText("reconnecting")).toBeInTheDocument();
    expect(offlineDownloadEngine.activate).toHaveBeenCalledWith("alice", false);
    expect(rememberDownloadOwner).not.toHaveBeenCalled();
    expect(request.aborted).toBe(false);
    expect(getAuthSession).toHaveBeenCalledTimes(1);

    await act(async () => { jest.advanceTimersByTime(7000); });
    expect(request.aborted).toBe(true);
    expect(screen.getByText("reconnecting")).toBeInTheDocument();
    await act(async () => { jest.advanceTimersByTime(2000); });
    expect(screen.getByText("authenticated")).toBeInTheDocument();
    expect(offlineDownloadEngine.activate).toHaveBeenLastCalledWith("alice", true);
    expect(openAndroidServerSetup).not.toHaveBeenCalled();
  } finally { jest.useRealTimers(); }
});

test("keeps waiting for a slow valid session when there are no verified downloads", async () => {
  jest.useFakeTimers();
  try {
    isAndroidTauriRuntime.mockReturnValue(true);
    let respond;
    getAuthSession.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
    render(<AuthProvider><Status /></AuthProvider>);

    await act(async () => { jest.advanceTimersByTime(1000); });
    expect(screen.getByText("loading")).toBeInTheDocument();
    await act(async () => { respond({ id: "alice", role: "user" }); });
    expect(screen.getByText("authenticated")).toBeInTheDocument();
  } finally { jest.useRealTimers(); }
});

test("uses downloads on a tunnel failure and restores auth when the Android network returns", async () => {
  isAndroidTauriRuntime.mockReturnValue(true);
  window.history.replaceState(null, "", "/?android-resume=1");
  getAuthSession.mockRejectedValueOnce(Object.assign(new Error("Bad gateway"), { status: 502 }));
  getAuthSession.mockResolvedValueOnce({ id: "alice", role: "user" });
  render(<AuthProvider><Status /></AuthProvider>);

  expect(await screen.findByText("reconnecting")).toBeInTheDocument();
  expect(offlineDownloadEngine.activate).toHaveBeenCalledWith("alice", false);
  expect(rememberDownloadOwner).not.toHaveBeenCalled();
  await act(async () => { window.dispatchEvent(new Event("musicdeck:android-network-available")); });
  expect(screen.getByText("authenticated")).toBeInTheDocument();
  expect(offlineDownloadEngine.activate).toHaveBeenLastCalledWith("alice", true);
  expect(openAndroidServerSetup).not.toHaveBeenCalled();
});

test("retries a saved Android session immediately when returning from background", async () => {
  jest.useFakeTimers();
  try {
    isAndroidTauriRuntime.mockReturnValue(true);
    getAuthSession.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    getAuthSession.mockResolvedValueOnce({ id: "alice", role: "user" });
    render(<AuthProvider><Status /></AuthProvider>);

    expect(await screen.findByText("reconnecting")).toBeInTheDocument();
    await act(async () => { window.dispatchEvent(new Event("musicdeck:android-app-resumed")); });
    expect(screen.getByText("authenticated")).toBeInTheDocument();
    expect(getAuthSession).toHaveBeenCalledTimes(2);
  } finally { jest.useRealTimers(); }
});

test("retries a saved Android session even when the network does not emit a new event", async () => {
  jest.useFakeTimers();
  try {
    isAndroidTauriRuntime.mockReturnValue(true);
    getAuthSession.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    getAuthSession.mockResolvedValueOnce({ id: "alice", role: "user" });
    render(<AuthProvider><Status /></AuthProvider>);

    expect(await screen.findByText("reconnecting")).toBeInTheDocument();
    await act(async () => { jest.advanceTimersByTime(2000); });
    expect(screen.getByText("authenticated")).toBeInTheDocument();
    expect(getAuthSession).toHaveBeenCalledTimes(2);
  } finally { jest.useRealTimers(); }
});

test.each([401, 403])("keeps local downloads and retries after a gateway HTTP %s", async (status) => {
  isAndroidTauriRuntime.mockReturnValue(true);
  window.history.replaceState(null, "", "/?android-resume=1");
  getAuthSession.mockRejectedValueOnce(Object.assign(new Error("Access denied"), { status }));
  getAuthSession.mockResolvedValueOnce({ id: "alice", role: "user" });
  render(<AuthProvider><Status /></AuthProvider>);

  expect(await screen.findByText("gateway blocked")).toBeInTheDocument();
  expect(offlineDownloadEngine.activate).toHaveBeenLastCalledWith("alice", false);
  expect(rememberDownloadOwner).not.toHaveBeenCalled();
  expect(openAndroidServerSetup).not.toHaveBeenCalled();
  await act(async () => { window.dispatchEvent(new Event("musicdeck:android-network-available")); });
  expect(screen.getByText("authenticated")).toBeInTheDocument();
});

test("keeps the gateway and download owner when MusicDeck confirms there is no session", async () => {
  isAndroidTauriRuntime.mockReturnValue(true);
  window.history.replaceState(null, "", "/?android-resume=1");
  getAuthSession.mockResolvedValueOnce(null);
  render(<AuthProvider><Status /></AuthProvider>);
  expect(await screen.findByText("local-only")).toBeInTheDocument();
  expect(offlineDownloadEngine.activate).toHaveBeenLastCalledWith("alice", false);
  expect(rememberDownloadOwner).not.toHaveBeenCalled();
  expect(openAndroidServerSetup).not.toHaveBeenCalled();
});

test("returns to Android setup after explicit logout, including when the server is unreachable", async () => {
  isAndroidTauriRuntime.mockReturnValue(true);
  getAuthSession.mockResolvedValueOnce({ id: "alice", role: "user" });
  clearAuthSession.mockRejectedValueOnce(new Error("Offline"));
  render(<AuthProvider><Status /></AuthProvider>);

  await screen.findByText("authenticated");
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  await waitFor(() => expect(openAndroidServerSetup).toHaveBeenCalledWith(true));
  expect(rememberDownloadOwner).toHaveBeenLastCalledWith(null);
});
test("opens the remembered local collection after server failure without granting server authentication", async () => {
  getAuthSession.mockRejectedValue(new TypeError("Failed to fetch"));
  render(<AuthProvider><Status /></AuthProvider>);
  expect(await screen.findByText("local-only")).toBeInTheDocument();
  expect(offlineDownloadEngine.activate).toHaveBeenCalledWith("alice", false);
});
test("explicit sign-out clears the local selector and stops downloads", async () => {
  getAuthSession.mockResolvedValue({ id: "alice", role: "user" });
  render(<AuthProvider><Status /></AuthProvider>);
  await screen.findByText("authenticated");
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  await screen.findByText("local-only");
  expect(rememberDownloadOwner).toHaveBeenCalledWith(null);
  expect(offlineDownloadEngine.activate).toHaveBeenCalledWith(null, false);
  await waitFor(() => expect(clearAuthSession).toHaveBeenCalled());
});

test("an interrupted browser logout blocks session restore on boot until a retry succeeds", async () => {
  getAuthSession.mockResolvedValue({ id: "alice", role: "user" });
  let interrupt;
  clearAuthSession
    .mockImplementationOnce(() => new Promise((resolve, reject) => { interrupt = reject; }))
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce(undefined);

  const firstBoot = render(<AuthProvider><Status /></AuthProvider>);
  await screen.findByText("authenticated");
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  expect(screen.getByText("signing-out")).toBeInTheDocument();
  await waitFor(() => expect(clearAuthSession).toHaveBeenCalledTimes(1));
  firstBoot.unmount();
  await act(async () => { interrupt(new DOMException("Aborted", "AbortError")); });

  const secondBoot = render(<AuthProvider><Status /></AuthProvider>);
  expect(screen.getByText("logout-pending")).toBeInTheDocument();
  await act(async () => { window.dispatchEvent(new Event("online")); });
  expect(getAuthSession).toHaveBeenCalledTimes(1);
  expect(rememberedDownloadOwner).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  expect(await screen.findByText("logout-pending")).toBeInTheDocument();
  expect(clearAuthSession).toHaveBeenCalledTimes(2);

  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  expect(await screen.findByText("local-only")).toBeInTheDocument();
  expect(clearAuthSession).toHaveBeenCalledTimes(3);

  secondBoot.unmount();
  getAuthSession.mockResolvedValueOnce(null);
  render(<AuthProvider><Status /></AuthProvider>);
  expect(await screen.findByText("local-only")).toBeInTheDocument();
  expect(getAuthSession).toHaveBeenCalledTimes(2);
});

test("exits loading via the hard startup safety timeout even if a session check ignores abort", async () => {
  jest.useFakeTimers();
  try {
    isAndroidTauriRuntime.mockReturnValue(true);
    // Simulate a hung promise that never responds to AbortSignal.
    getAuthSession.mockImplementationOnce(() => new Promise(() => {}));
    render(<AuthProvider><Status /></AuthProvider>);

    expect(screen.getByText("loading")).toBeInTheDocument();
    await act(async () => { jest.advanceTimersByTime(10_000); });
    expect(screen.getByText("reconnecting")).toBeInTheDocument();
  } finally {
    jest.useRealTimers();
  }
});

test("routes explicit MusicDeck 401 UNAUTHORIZED straight to unauthenticated login instead of gateway blocked", async () => {
  isAndroidTauriRuntime.mockReturnValue(true);
  getAuthSession.mockRejectedValueOnce(Object.assign(new Error("Session expired"), { status: 401, code: "UNAUTHORIZED" }));
  render(<AuthProvider><Status /></AuthProvider>);

  expect(await screen.findByText("local-only")).toBeInTheDocument();
  expect(openAndroidServerSetup).not.toHaveBeenCalled();
});

test("enters offline mode immediately in airplane mode with a saved local owner and restores auth when online returns", async () => {
  const onLineSpy = jest.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  try {
    getAuthSession.mockResolvedValueOnce({ id: "alice", role: "user", username: "Alice" });
    render(<AuthProvider><Status /></AuthProvider>);

    expect(await screen.findByText("reconnecting")).toBeInTheDocument();
    expect(offlineDownloadEngine.activate).toHaveBeenCalledWith("alice", false);
    expect(getAuthSession).not.toHaveBeenCalled();

    onLineSpy.mockReturnValue(true);
    await act(async () => { window.dispatchEvent(new Event("online")); });
    expect(await screen.findByText("authenticated")).toBeInTheDocument();
    expect(getAuthSession).toHaveBeenCalledTimes(1);
    expect(offlineDownloadEngine.activate).toHaveBeenLastCalledWith("alice", true);
  } finally {
    onLineSpy.mockRestore();
  }
});

test("still routes to unauthenticated login when returning online from airplane mode with a revoked 401 session", async () => {
  const onLineSpy = jest.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  try {
    getAuthSession.mockRejectedValueOnce(Object.assign(new Error("Session expired"), { status: 401, code: "UNAUTHORIZED" }));
    render(<AuthProvider><Status /></AuthProvider>);

    expect(await screen.findByText("reconnecting")).toBeInTheDocument();

    onLineSpy.mockReturnValue(true);
    await act(async () => { window.dispatchEvent(new Event("online")); });
    expect(await screen.findByText("local-only")).toBeInTheDocument();
  } finally {
    onLineSpy.mockRestore();
  }
});
