import { act, renderHook as renderTestHook, type RenderHookOptions } from "@testing-library/react";
import { createElement, StrictMode, type ReactNode } from "react";
import { useRemoteSession } from "./useRemoteSession";
import { setDesktopForeground } from "../services/visualActivity";
import type { RemotePlaybackSnapshot, RemotePlayerAdapter, RemotePlayerState } from "../types/remoteSession";

const initial: RemotePlayerState = { current_track: { id: "one", title: "Set" }, position_ms: 123456.789, duration_ms: 600000, playing: false, volume: .6 };
const snapshot: RemotePlaybackSnapshot = { trackId: "one", exactPositionMs: 123456.789, playing: true, volume: .6,
  queueState: { entries: ["first", "repeat"].map((occurrenceId) => ({ occurrenceId, trackId: "one", title: "Set", artist: "DJ", album: "Live", duration: 600 })),
    index: 1, repeatOne: false, shuffle: true, shuffleMode: "smart", shuffleSeed: 42, albumAware: true, context: null } };
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static readonly instances: FakeSocket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  sent: Record<string, unknown>[] = [];
  constructor(readonly url: URL) { FakeSocket.instances.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  send(value: string) { this.sent.push(JSON.parse(value)); }
  message(value: object) { this.onmessage?.({ data: JSON.stringify(value) }); }
  close(code = 1000, reason = "") { this.readyState = 3; this.onclose?.({ code, reason }); }
}
const original = global.WebSocket;
function adapter() {
  return { state: jest.fn(() => initial), capture: jest.fn(() => snapshot), command: jest.fn(async () => {}),
    prepare: jest.fn(async (_snapshot: RemotePlaybackSnapshot, _signal: AbortSignal) => {}),
    start: jest.fn(async (_snapshot: RemotePlaybackSnapshot) => {}), pause: jest.fn(), enable: jest.fn(async () => {}) } satisfies RemotePlayerAdapter;
}
beforeEach(() => {
  jest.useFakeTimers(); FakeSocket.instances.length = 0;
  Object.defineProperty(global, "WebSocket", { configurable: true, value: FakeSocket });
});
afterEach(() => {
  jest.useRealTimers(); Object.defineProperty(global, "WebSocket", { configurable: true, value: original });
});
async function receive(ws: FakeSocket, message: object) { await act(async () => { ws.message(message); }); }

function renderHook<Result, Props>(callback: (props: Props) => Result, options?: RenderHookOptions<Props>) {
  const view = renderTestHook(callback, options);
  act(() => { jest.advanceTimersByTime(0); });
  return view;
}

test("opens a single socket when Strict Mode replays the startup effect", () => {
  const player = adapter();
  renderTestHook(() => useRemoteSession("user", player), {
    wrapper: ({ children }: { children: ReactNode }) => createElement(StrictMode, null, children),
  });
  expect(FakeSocket.instances).toHaveLength(0);
  act(() => { jest.advanceTimersByTime(0); });
  expect(FakeSocket.instances).toHaveLength(1);
});

test("playlist notifications and reconnect refresh the views without issuing playback commands", async () => {
  const player = adapter();
  const changed = jest.fn();
  window.addEventListener("playlistsChanged", changed);
  try {
    const { result } = renderHook(() => useRemoteSession("user", player));
    const ws = FakeSocket.instances[0];
    act(() => ws.open());
    expect(ws.sent[0]).toMatchObject({ type: "REGISTER", playlist_updates: true });
    await receive(ws, { type: "DEVICES", devices: [] });
    const sent = ws.sent.length;
    await receive(ws, { type: "PLAYLISTS_CHANGED" });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(ws.sent).toHaveLength(sent);
    expect(result.current.status).toBe("connected");

    act(() => {
      ws.close(1006);
      window.dispatchEvent(new Event("online"));
    });
    const replacement = FakeSocket.instances[1];
    act(() => replacement.open());
    await receive(replacement, { type: "DEVICES", devices: [] });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(player.command).not.toHaveBeenCalled();
    expect(player.pause).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("playlistsChanged", changed);
  }
});

test("an abandoned startup upgrade closes after opening without registering the old account", () => {
  const player = adapter();
  const { rerender } = renderHook(({ user }) => useRemoteSession(user, player), { initialProps: { user: "old" } });
  const abandoned = FakeSocket.instances[0];
  rerender({ user: "new" });
  act(() => jest.advanceTimersByTime(0));
  expect(FakeSocket.instances).toHaveLength(2);
  expect(abandoned.readyState).toBe(FakeSocket.CONNECTING);
  act(() => abandoned.open());
  expect(abandoned.readyState).toBe(3);
  expect(abandoned.sent).toEqual([]);
  const current = FakeSocket.instances[1];
  act(() => current.open());
  expect(current.sent.filter(frame => frame.type === "REGISTER")).toHaveLength(1);
});

test("pagehide stops remote reconnects and pageshow opens a single replacement", async () => {
  const player = adapter();
  const { result } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  await receive(ws, { type: "DEVICES", devices: [] });
  act(() => window.dispatchEvent(new Event("pagehide")));
  expect(ws.readyState).toBe(3);
  expect(result.current.status).toBe("unavailable");
  act(() => jest.advanceTimersByTime(30_000));
  expect(FakeSocket.instances).toHaveLength(1);
  act(() => {
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("pageshow"));
  });
  expect(FakeSocket.instances).toHaveLength(2);
  expect(player.pause).not.toHaveBeenCalled();
});

test.each([4001, 4002, 4009])("close code %i cannot pause local playback", (code) => {
  const player = adapter();
  player.state.mockReturnValue({ ...initial, playing: true });
  const log = jest.spyOn(console, "warn").mockImplementation(() => {});
  const { result, unmount } = renderHook(() => useRemoteSession("user", player));
  try {
    const ws = FakeSocket.instances[0];
    act(() => ws.open());
    act(() => ws.close(code));
    expect(player.pause).not.toHaveBeenCalled();
    expect(result.current.status).toBe(code === 4002 ? "reconnecting" : "unavailable");
    act(() => jest.advanceTimersByTime(800));
    expect(FakeSocket.instances).toHaveLength(code === 4002 ? 2 : 1);
  } finally {
    unmount();
    log.mockRestore();
  }
});

test.each(["online", "musicdeck:android-network-available"])("%s expedites one retry and respects an ended session", async (event) => {
  const player = adapter();
  renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  await receive(ws, { type: "DEVICES", devices: [] });
  act(() => {
    ws.close(1006);
    window.dispatchEvent(new Event(event));
    window.dispatchEvent(new Event(event));
  });
  expect(FakeSocket.instances).toHaveLength(2);
  const replacement = FakeSocket.instances[1];
  act(() => replacement.open());
  expect(replacement.sent.filter(frame => frame.type === "REGISTER")).toHaveLength(1);
  act(() => {
    replacement.close(4001);
    window.dispatchEvent(new Event(event));
    jest.advanceTimersByTime(1000);
  });
  expect(FakeSocket.instances).toHaveLength(2);
  expect(player.pause).not.toHaveBeenCalled();
});

test("replaces an expired socket on foreground return when background timers were suspended", async () => {
  const player = adapter();
  const { result, unmount } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  try {
    act(() => ws.open());
    const now = Date.now();
    await receive(ws, { type: "INITIAL_STATE", controlTimeoutMs: 25_000, server_time: now, state: {
      device_id: result.current.deviceId, track: initial.current_track, position_ms: initial.position_ms,
      duration_ms: initial.duration_ms, volume: initial.volume, updated_at: now, is_playing: false, revision: 1,
    } });
    act(() => setDesktopForeground(false));
    jest.setSystemTime(now + 15_000);
    act(() => setDesktopForeground(true));
    expect(FakeSocket.instances).toHaveLength(1);

    act(() => setDesktopForeground(false));
    jest.setSystemTime(now + 30_000);
    act(() => setDesktopForeground(true));
    expect(ws.readyState).toBe(3);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(player.pause).not.toHaveBeenCalled();
  } finally {
    unmount();
    setDesktopForeground(null);
  }
});

test("registers same-origin cookies-only control, publishes explicit playback claims and reconnects cleanly", async () => {
  const player = adapter();
  const { result, rerender, unmount } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  expect(ws.url.pathname).toBe("/api/v1/remote");
  expect(ws.url.search).toBe("");
  expect(ws.sent[0]).toMatchObject({ type: "REGISTER", can_receive: false, state: initial });
  player.state.mockReturnValue({ ...initial, playing: true });
  rerender();
  expect(ws.sent).toContainEqual({ type: "STATE", state: { ...initial, playing: true }, claim: true });
  act(() => ws.close(1006));
  expect(result.current.status).toBe("reconnecting");
  expect(result.current.error).toMatch(/disconnected/);
  act(() => jest.advanceTimersByTime(800));
  expect(FakeSocket.instances).toHaveLength(2);
  const next = FakeSocket.instances[1];
  act(() => next.open());
  expect(result.current.status).not.toBe("connected");
  await receive(next, { type: "DEVICES", devices: [] });
  expect(result.current.status).toBe("connected");
  // A late close from an old transport must not tear down the replacement.
  act(() => ws.onclose?.({ code: 1006, reason: "" }));
  act(() => ws.onerror?.());
  expect(result.current.status).toBe("connected");
  expect(result.current.error).toBe("");
  unmount(); expect(next.readyState).toBe(3);
});

test("samples only the playing device and backs off in the background without closing its socket", async () => {
  const player = adapter();
  const { result, rerender, unmount } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  try {
    act(() => ws.open());
    await receive(ws, { type: "DEVICES", devices: [] });
    const listenersBefore = player.state.mock.calls.length;
    act(() => jest.advanceTimersByTime(30_000));
    expect(player.state).toHaveBeenCalledTimes(listenersBefore);

    act(() => setDesktopForeground(false));
    player.state.mockReturnValue({ ...initial, playing: true });
    rerender();
    expect(ws.sent[1]).toMatchObject({ type: "STATE", claim: true });
    const now = Date.now();
    const state = { device_id: result.current.deviceId, track: initial.current_track, position_ms: initial.position_ms,
      duration_ms: initial.duration_ms, volume: initial.volume, updated_at: now, is_playing: true, revision: 1 };
    await receive(ws, { type: "INITIAL_STATE", state, server_time: now });
    player.state.mockReturnValue({ ...initial, playing: true, position_ms: 140000 });
    act(() => jest.advanceTimersByTime(19_999));
    expect(ws.sent).toHaveLength(2);
    act(() => jest.advanceTimersByTime(1));
    expect(ws.sent[2]).toMatchObject({ type: "STATE", state: { position_ms: 140000 } });

    player.state.mockReturnValue({ ...initial, playing: true, position_ms: 142000 });
    act(() => setDesktopForeground(true));
    expect(ws.sent[3]).toMatchObject({ type: "STATE", state: { position_ms: 142000 } });

    player.state.mockReturnValue({ ...initial, playing: false });
    rerender();
    const listenersAfterPause = player.state.mock.calls.length;
    act(() => jest.advanceTimersByTime(30_000));
    expect(player.state).toHaveBeenCalledTimes(listenersAfterPause);
    expect(ws.readyState).toBe(FakeSocket.OPEN);
    expect(FakeSocket.instances).toHaveLength(1);
  } finally {
    unmount();
    setDesktopForeground(null);
  }
});
test("publishes track and pause changes immediately without waking the position timer", () => {
  const player = adapter();
  const { rerender } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  const state = { ...initial, playing: true, current_track: { id: "two", title: "Live", artist: "DJ" } };
  player.state.mockReturnValue(state);
  rerender();
  expect(ws.sent.at(-1)).toEqual({ type: "STATE", state, claim: true });
  player.state.mockReturnValue({ ...state, playing: false });
  rerender();
  expect(ws.sent.at(-1)).toEqual({ type: "STATE", state: { ...state, playing: false }, claim: false });
});
test("coalesces 500 continuous seeks into one latest-value command in an 80 ms window", async () => {
  const { result } = renderHook(() => useRemoteSession("user", adapter()));
  const ws = FakeSocket.instances[0]; act(() => ws.open());
  let commands: Promise<void>[] = [];
  act(() => {
    commands = Array.from({ length: 500 }, (_, index) => result.current.command({ type: "SEEK", position_ms: index + .125 }));
    jest.advanceTimersByTime(79);
  });
  expect(ws.sent.filter((message) => message.type === "COMMAND")).toHaveLength(0);
  act(() => jest.advanceTimersByTime(1));
  const sent = ws.sent.filter((message) => message.type === "COMMAND");
  expect(sent).toHaveLength(1);
  expect(sent[0].command).toEqual({ type: "SEEK", position_ms: 499.125 });
  await receive(ws, { type: "COMMAND_RESULT", requestId: sent[0].requestId, ok: true });
  await expect(Promise.all(commands)).resolves.toHaveLength(500);
});
test("uses the server snapshot clock, ignores older revisions, and clears the clock on disconnect", async () => {
  const { result } = renderHook(() => useRemoteSession("user", adapter()));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  const now = Date.now();
  const state = { device_id: "desk", track: initial.current_track, position_ms: 10000,
    duration_ms: 600000, volume: .6, updated_at: now - 2000, is_playing: true, revision: 3 };
  await receive(ws, { type: "INITIAL_STATE", state, server_time: now, queue: snapshot.queueState });
  expect(result.current.readPosition?.()).toBeCloseTo(12);
  act(() => jest.advanceTimersByTime(500));
  expect(result.current.readPosition?.()).toBeCloseTo(12.5);
  await receive(ws, { type: "STATE_SYNC", state: { ...state, revision: 2, position_ms: 0 }, server_time: Date.now() });
  expect(result.current.playback?.revision).toBe(3);
  await receive(ws, { type: "STATE_SYNC", state: { ...state, revision: 4, position_ms: 12500, is_playing: false }, server_time: Date.now() });
  act(() => jest.advanceTimersByTime(500));
  expect(result.current.readPosition?.()).toBeCloseTo(12.5);
  expect(result.current.playback?.queue).toEqual(snapshot.queueState);
  act(() => ws.close(1006));
  expect(result.current.playback).toBeNull();
});
test("requires an explicit target gesture and preserves exact preparation/start payloads", async () => {
  const player = adapter();
  const { result } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0]; act(() => ws.open());
  await act(async () => { await result.current.enable(); });
  expect(player.enable).toHaveBeenCalledTimes(1);
  expect(ws.sent[ws.sent.length - 1]).toMatchObject({ type: "REGISTER", can_receive: true });
  await receive(ws, { type: "INITIALIZE_PLAYER", transferId: "transfer", snapshot });
  expect(player.prepare).toHaveBeenCalledWith(snapshot, expect.any(AbortSignal));
  expect(ws.sent).toContainEqual({ type: "READY", transferId: "transfer" });
  expect(player.start).not.toHaveBeenCalled();
  const fresh = { ...snapshot, exactPositionMs: 125789.123 };
  await receive(ws, { type: "START_TRANSFER", transferId: "transfer", snapshot: fresh });
  expect(player.start).toHaveBeenCalledWith(fresh, expect.any(AbortSignal));
  expect(ws.sent).toContainEqual({ type: "STARTED", transferId: "transfer" });
  await receive(ws, { type: "TRANSFER_COMPLETE", transferId: "transfer" });
});
test("source acknowledges only after pause and sends its final position and prior play intent", async () => {
  const player = adapter();
  let confirmPause!: () => void;
  player.pause.mockImplementationOnce(() => new Promise<void>(resolve => { confirmPause = resolve; }));
  renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0]; act(() => ws.open());
  await receive(ws, { type: "REQUEST_SNAPSHOT", transferId: "transfer" });
  expect(player.pause).not.toHaveBeenCalled();
  expect(ws.sent).toContainEqual({ type: "SNAPSHOT", transferId: "transfer", snapshot });
  await receive(ws, { type: "PAUSE_FOR_TRANSFER", transferId: "transfer" });
  expect(player.capture).toHaveBeenCalledTimes(2);
  expect(player.pause).toHaveBeenCalledTimes(1);
  expect(ws.sent.some(frame => frame.type === "SOURCE_PAUSED")).toBe(false);
  const exactPositionMs = snapshot.exactPositionMs + 123.5;
  player.state.mockReturnValue({ ...initial, position_ms: exactPositionMs });
  player.capture.mockReturnValue({ ...snapshot, exactPositionMs, playing: false });
  await act(async () => confirmPause());
  expect(ws.sent).toContainEqual({ type: "SOURCE_PAUSED", transferId: "transfer", snapshot: { ...snapshot, exactPositionMs } });
  await receive(ws, { type: "ABORT_TRANSFER", transferId: "transfer", resume: true });
  expect(player.command).toHaveBeenCalledWith({ type: "PLAY" }, expect.any(AbortSignal));
});

test("sends a transfer failure instead of acknowledging a rejected source pause", async () => {
  const player = adapter();
  player.pause.mockRejectedValueOnce(new Error("Native pause failed"));
  renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0]; act(() => ws.open());
  await receive(ws, { type: "REQUEST_SNAPSHOT", transferId: "transfer" });
  await receive(ws, { type: "PAUSE_FOR_TRANSFER", transferId: "transfer" });
  expect(ws.sent.some(frame => frame.type === "SOURCE_PAUSED")).toBe(false);
  expect(ws.sent).toContainEqual({ type: "TRANSFER_FAILED", transferId: "transfer", message: "Native pause failed" });
});

test.each([true, false])("waits for staged target rollback, acknowledged on success only (%s)", async succeeds => {
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const rollbackTransfer = jest.fn(() => new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; }));
  const player = { ...adapter(), rollbackTransfer };
  const { result } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0]; act(() => ws.open());
  await act(async () => { await result.current.enable(); });
  await receive(ws, { type: "INITIALIZE_PLAYER", transferId: "handoff", snapshot });
  await receive(ws, { type: "ABORT_TRANSFER", transferId: "handoff" });
  expect(rollbackTransfer).toHaveBeenCalledTimes(1);
  expect(ws.sent.some(frame => frame.type === "TRANSFER_ROLLED_BACK")).toBe(false);
  await act(async () => { if (succeeds) finish(); else fail(new Error("Native rollback failed")); });
  expect(ws.sent.some(frame => frame.type === "TRANSFER_ROLLED_BACK")).toBe(succeeds);
  if (!succeeds) expect(result.current.error).toBe("Native rollback failed");
});

test("aborts delayed target startup at the server deadline without sending STARTED", async () => {
  let finish!: () => void;
  const player = adapter();
  player.start.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const { result } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0]; act(() => ws.open());
  await act(async () => { await result.current.enable(); });
  await receive(ws, { type: "INITIALIZE_PLAYER", transferId: "handoff", snapshot });
  await receive(ws, { type: "START_TRANSFER", transferId: "handoff", snapshot, timeoutMs: 1000 });
  expect(ws.sent.some(frame => frame.type === "STARTED")).toBe(false);
  await act(async () => { jest.advanceTimersByTime(900); finish(); });
  expect(player.prepare.mock.calls[0][1].aborted).toBe(true);
  expect(ws.sent.some(frame => frame.type === "STARTED")).toBe(false);
  expect(ws.sent).toContainEqual({ type: "TRANSFER_FAILED", transferId: "handoff", message: "Playback handoff timed out" });
});

test.each([
  [{ type: "PAUSE" }, { playing: false }],
  [{ type: "SEEK", position_ms: 5000 }, { position_ms: 5000 }],
  [{ type: "SET_VOLUME", volume: .25 }, { volume: .25 }],
])("reports %j only after confirmed completion and reports errors", async (command, applied) => {
  let finish!: () => void;
  const player = adapter();
  player.command.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0]; act(() => ws.open());
  await receive(ws, { type: "EXECUTE", requestId: "action", command });
  expect(ws.sent.some(frame => frame.type === "COMMAND_RESULT")).toBe(false);
  player.state.mockReturnValue({ ...initial, ...applied });
  await act(async () => finish());
  expect(ws.sent).toContainEqual({ type: "COMMAND_RESULT", requestId: "action", ok: true, state: { ...initial, ...applied } });
  player.command.mockRejectedValueOnce(new Error("Output rejected the operation"));
  await receive(ws, { type: "EXECUTE", requestId: "failed", command });
  expect(ws.sent).toContainEqual({ type: "COMMAND_RESULT", requestId: "failed", ok: false, message: "Output rejected the operation" });
});

test.each([true, false])("sends playlist attribution only when the server supports it (%s)", async (supported) => {
  const entries = snapshot.queueState.entries.map(entry => ({ ...entry, playlistId: "mix" }));
  const queueState = { ...snapshot.queueState, entries };
  const player = { ...adapter(), capture: () => ({ ...snapshot, queueState }), queue: () => queueState };
  const { result } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  const now = Date.now();
  await receive(ws, { type: "INITIAL_STATE", server_time: now, playlistQueueSources: supported || undefined, state: {
    device_id: result.current.deviceId, track: initial.current_track, position_ms: 0, duration_ms: 600000,
    volume: .6, updated_at: now, is_playing: false, revision: 1,
  } });
  await receive(ws, { type: "REQUEST_SNAPSHOT", transferId: "transfer" });
  const expectedQueue = supported ? queueState : snapshot.queueState;
  expect(ws.sent).toContainEqual({ type: "SNAPSHOT", transferId: "transfer", snapshot: { ...snapshot, queueState: expectedQueue } });
  expect(ws.sent).toContainEqual(expect.objectContaining({ type: "STATE", queue: expectedQueue }));
});

test("resumes a paused handoff source after the same lease rejoins and the hub confirms rollback", async () => {
  const player = adapter();
  const { result } = renderHook(() => useRemoteSession("user", player));
  const first = FakeSocket.instances[0];
  const device = result.current.deviceId;
  act(() => first.open());
  await receive(first, { type: "INITIAL_STATE", server_time: Date.now(), playbackLeaseProtocol: 1, playbackLeaseMs: 5000,
    leaseGeneration: "lease", state: ownedState(device, Date.now()) });
  await receive(first, { type: "REQUEST_SNAPSHOT", transferId: "handoff" });
  await receive(first, { type: "PAUSE_FOR_TRANSFER", transferId: "handoff" });
  expect(player.pause).toHaveBeenCalledTimes(1);
  act(() => first.close(1006));
  act(() => jest.advanceTimersByTime(800));
  const next = FakeSocket.instances[1];
  act(() => next.open());
  expect(next.sent[0]).toMatchObject({ type: "REGISTER", leaseGeneration: "lease" });
  await receive(next, { type: "INITIAL_STATE", server_time: Date.now(), playbackLeaseProtocol: 1, playbackLeaseMs: 5000,
    leaseGeneration: "lease", state: { ...ownedState(device, Date.now()), is_playing: false } });
  expect(player.command).not.toHaveBeenCalled();
  await receive(next, { type: "ABORT_TRANSFER", transferId: "handoff", resume: true });
  expect(player.command).toHaveBeenCalledWith({ type: "PLAY" }, expect.any(AbortSignal));
});

test("correlates invalid executions without invoking playback", async () => {
  const player = adapter();
  renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  await receive(ws, { type: "EXECUTE", requestId: "invalid", expiresAt: 123, command: { type: "SKIP", direction: "sideways" } });
  expect(player.command).not.toHaveBeenCalled();
  expect(ws.sent).toContainEqual({ type: "COMMAND_RESULT", requestId: "invalid", expiresAt: 123, ok: false, message: "Invalid playback command" });
});

test("executes and acknowledges a compact playlist command after the ordinary command window", async () => {
  const player = adapter();
  player.command.mockImplementation(() => new Promise(resolve => { window.setTimeout(resolve, 9000); }));
  renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  const command = { type: "PLAY_PLAYLIST", selection: { playlistId: "large", startIndex: 1000, fromHere: true,
    view: { query: "", sort: "custom", descending: false, locale: "en-US" }, order: "1234567890abcdef" } };
  const expiresAt = Date.now() + 22_000;
  await receive(ws, { type: "EXECUTE", requestId: "playlist", expiresAt, timeoutMs: 20_000, command });
  await act(async () => { jest.advanceTimersByTime(9000); });
  expect(player.command).toHaveBeenCalledWith(command, expect.any(AbortSignal));
  expect(ws.sent).toContainEqual(expect.objectContaining({ type: "COMMAND_RESULT", requestId: "playlist", expiresAt, ok: true }));
});

test("expires queued executions and preserves the output on a transient close", async () => {
  const player = adapter();
  let complete!: () => void;
  player.command.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const { result } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  const now = Date.now();
  await receive(ws, { type: "INITIAL_STATE", server_time: now, state: {
    device_id: result.current.deviceId, track: initial.current_track, position_ms: 1000,
    duration_ms: 30000, is_playing: true, volume: 1, updated_at: now, revision: 1,
  } });
  await receive(ws, { type: "EXECUTE", requestId: "first", command: { type: "PLAY" },
    expiresAt: now + 8000, deadlineAt: now + 8000, timeoutMs: 8000 });
  await receive(ws, { type: "EXECUTE", requestId: "queued", command: { type: "SKIP", direction: "next" },
    expiresAt: now + 100, deadlineAt: now + 100, timeoutMs: 100 });
  act(() => jest.advanceTimersByTime(101));
  await act(async () => { complete(); });
  expect(player.command).toHaveBeenCalledTimes(1);
  expect(ws.sent).toContainEqual({
    type: "COMMAND_RESULT", requestId: "queued", expiresAt: now + 100, ok: false,
    message: "Playback command expired before execution",
  });
  act(() => ws.close(1006));
  expect(player.pause).not.toHaveBeenCalled();
});

test("recovers from a failed startup without logging a warning", async () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  const { result } = renderHook(() => useRemoteSession("user", adapter()));
  try {
    act(() => FakeSocket.instances[0].close(1006));
    expect(result.current.status).toBe("reconnecting");
    act(() => jest.advanceTimersByTime(800));
    const reconnected = FakeSocket.instances[1];
    act(() => reconnected.open());
    await receive(reconnected, { type: "DEVICES", live_state_protocol: true, devices: [] });
    expect(result.current.status).toBe("reconnecting");
    await receive(reconnected, { type: "INITIAL_STATE", server_time: Date.now(), state: ownedState("desk", Date.now()) });
    expect(result.current.status).toBe("connected");
    act(() => jest.advanceTimersByTime(5_000));
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test("gives registration a full timeout after a slow WebSocket upgrade", async () => {
  const { result } = renderHook(() => useRemoteSession("user", adapter()));
  const ws = FakeSocket.instances[0];
  act(() => jest.advanceTimersByTime(11_000));
  act(() => ws.open());
  act(() => jest.advanceTimersByTime(11_000));
  expect(ws.readyState).toBe(FakeSocket.OPEN);
  expect(ws.sent[0]).toMatchObject({ type: "REGISTER" });
  expect(FakeSocket.instances).toHaveLength(1);
  await receive(ws, { type: "INITIAL_STATE", server_time: Date.now(), state: ownedState("desk", Date.now()) });
  expect(result.current.status).toBe("connected");
});

test("warns once per sustained outage and only resets reconnect backoff after registration", async () => {
  jest.spyOn(Math, "random").mockReturnValue(0);
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  const { result } = renderHook(() => useRemoteSession("user", adapter()));
  try {
    const first = FakeSocket.instances[0];
    act(() => first.open());
    await receive(first, { type: "DEVICES", live_state_protocol: true, devices: [] });
    act(() => jest.advanceTimersByTime(12_500));
    const second = FakeSocket.instances[1];
    act(() => second.open());
    act(() => jest.advanceTimersByTime(12_999));
    expect(FakeSocket.instances).toHaveLength(2);
    act(() => jest.advanceTimersByTime(1));
    const warning = "MusicDeck device control is unavailable. Reconnecting in the background.";
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenLastCalledWith(warning, "WebSocket registration (4000): Device control registration timed out");
    const third = FakeSocket.instances[2];
    act(() => third.open());
    const now = Date.now();
    await receive(third, { type: "INITIAL_STATE", server_time: now, state: {
      device_id: null, track: null, position_ms: 0, duration_ms: 0, is_playing: false,
      volume: 1, updated_at: now, revision: 1,
    }});
    expect(result.current.status).toBe("connected");
    act(() => third.close(1011, "Session storage temporarily unavailable"));
    act(() => jest.advanceTimersByTime(500));
    expect(FakeSocket.instances).toHaveLength(4);
    expect(warn).toHaveBeenCalledTimes(1);
    act(() => jest.advanceTimersByTime(4_500));
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(warning, "WebSocket connected (1011): Session storage temporarily unavailable");
  } finally {
    jest.restoreAllMocks();
  }
});

test("a wall clock jump does not move the remote playhead", async () => {
  const { result } = renderHook(() => useRemoteSession("user", adapter()));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  const now = Date.now();
  const state = { device_id: "desk", track: initial.current_track, position_ms: 1000,
    duration_ms: 60000, is_playing: true, volume: 1, updated_at: now, revision: 1 };
  await receive(ws, { type: "INITIAL_STATE", state, server_time: now });
  act(() => { jest.setSystemTime(now + 3600_000); jest.advanceTimersByTime(100); });
  await receive(ws, { type: "STATE_SYNC", state: { ...state, revision: 2, position_ms: 1100, updated_at: now + 100 },
    server_time: now + 100 });
  expect(result.current.readPosition?.()).toBeCloseTo(1.1);
});

function ownedState(deviceId: string, now: number, revision = 1) {
  return { device_id: deviceId, track: initial.current_track, position_ms: 1000,
    duration_ms: 60000, is_playing: true, volume: 1, updated_at: now, revision };
}

async function acknowledgeLease(ws: FakeSocket) {
  const probe = ws.sent.filter(frame => frame.type === "RENEW_PLAYBACK_LEASE").at(-1);
  expect(probe).toBeDefined();
  await receive(ws, { type: "PLAYBACK_LEASE", sequence: probe?.sequence, leaseMs: 5_000,
    device_id: probe?.device_id, leaseGeneration: probe?.leaseGeneration });
}

test("keeps a detached playback owner remote until authoritative ownership clears", async () => {
  const { result } = renderHook(() => useRemoteSession("user", adapter()));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  const phone = { ...initial, device_id: "phone", device_name: "Phone", device_type: "phone",
    is_active_player: true, can_receive: true, playing: true };
  await receive(ws, { type: "DEVICES", devices: [phone], live_state_protocol: true });
  await receive(ws, { type: "INITIAL_STATE", state: ownedState("phone", Date.now()), server_time: Date.now() });
  expect(result.current.activeDevice?.device_id).toBe("phone");
  await receive(ws, { type: "DEVICES", devices: [], live_state_protocol: true });
  expect(result.current.activeDevice).toBeNull();
  expect(result.current.isRemote).toBe(true);
  await act(async () => {
    await expect(result.current.command({ type: "PLAY" })).rejects.toThrow("The active device is reconnecting.");
  });
  expect(ws.sent.some(frame => frame.type === "COMMAND")).toBe(false);
  await receive(ws, { type: "STATE_SYNC", server_time: Date.now(),
    state: { ...ownedState("phone", Date.now(), 2), device_id: null, track: null, is_playing: false } });
  expect(result.current.isRemote).toBe(false);
});

test.each([true, false])("session revocation silences immediately and acknowledges only a confirmed stop (%s)", async stopped => {
  const player = { ...adapter(), setPlaybackLeaseDeadline: jest.fn() };
  player.state.mockReturnValue({ ...initial, playing: true });
  let confirm!: () => void;
  let reject!: (error: Error) => void;
  player.pause.mockReturnValue(new Promise<void>((resolve, fail) => { confirm = resolve; reject = fail; }));
  const { result } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  await receive(ws, { type: "INITIAL_STATE", server_time: Date.now(), playbackLeaseProtocol: 1,
    playbackLeaseMs: 5000, leaseGeneration: "owner", state: ownedState(result.current.deviceId, Date.now()) });
  await acknowledgeLease(ws);
  await receive(ws, { type: "SESSION_REVOKED" });
  expect(player.setPlaybackLeaseDeadline).toHaveBeenLastCalledWith(0);
  expect(player.pause).toHaveBeenCalledTimes(1);
  expect(ws.sent.some(frame => frame.type === "PLAYBACK_STOPPED")).toBe(false);
  await receive(ws, { type: "EXECUTE", requestId: "late", command: { type: "PLAY" } });
  expect(player.command).not.toHaveBeenCalled();
  await act(async () => { if (stopped) confirm(); else reject(new Error("Pause failed")); });
  expect(ws.sent.some(frame => frame.type === "PLAYBACK_STOPPED")).toBe(stopped);
  act(() => ws.close(4001, "Session revoked"));
  act(() => jest.advanceTimersByTime(60_000));
  expect(result.current.status).toBe("unavailable");
  expect(FakeSocket.instances).toHaveLength(1);
});

test("rejoins the same owner after a socket error and pauses on authoritative takeover", async () => {
  const player = adapter();
  player.state.mockReturnValue({ ...initial, playing: true });
  const { result } = renderHook(() => useRemoteSession("user", player));
  const first = FakeSocket.instances[0];
  act(() => first.open());
  const device = result.current.deviceId;
  await receive(first, { type: "INITIAL_STATE", server_time: Date.now(), playbackLeaseProtocol: 1, playbackLeaseMs: 5_000, leaseGeneration: "lease-one",
    state: ownedState(device, Date.now()) });
  await acknowledgeLease(first);
  act(() => jest.advanceTimersByTime(2_000));
  const delayed = first.sent.filter(frame => frame.type === "RENEW_PLAYBACK_LEASE").at(-1);
  act(() => jest.advanceTimersByTime(2_200));
  await receive(first, { type: "PLAYBACK_LEASE", sequence: delayed?.sequence, leaseMs: 5_000,
    device_id: device, leaseGeneration: "lease-one" });
  act(() => jest.advanceTimersByTime(800));
  expect(player.pause).not.toHaveBeenCalled();
  let command!: Promise<void>;
  act(() => { command = result.current.command({ type: "PLAY" }); });
  act(() => first.onerror?.());
  await expect(command).rejects.toThrow("disconnected");
  expect(player.pause).not.toHaveBeenCalled();

  act(() => jest.advanceTimersByTime(800));
  const rejoined = FakeSocket.instances[1];
  act(() => rejoined.open());
  expect(rejoined.sent[0]).toMatchObject({ type: "REGISTER", device_id: device, leaseGeneration: "lease-one" });
  await receive(rejoined, { type: "INITIAL_STATE", server_time: Date.now(), playbackLeaseProtocol: 1, playbackLeaseMs: 5_000, leaseGeneration: "lease-one",
    state: ownedState(device, Date.now()) });
  await acknowledgeLease(rejoined);
  expect(result.current.status).toBe("connected");
  expect(player.pause).not.toHaveBeenCalled();

  await receive(rejoined, { type: "STATE_SYNC", server_time: Date.now(), state: ownedState("phone", Date.now(), 2) });
  expect(player.pause).toHaveBeenCalledTimes(1);
});

test("a backend restart within the lease keeps established audio playing", async () => {
  const player = adapter();
  player.state.mockReturnValue({ ...initial, playing: true });
  const { result } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  const device = result.current.deviceId;
  await receive(ws, { type: "INITIAL_STATE", server_time: Date.now(), playbackLeaseProtocol: 1, playbackLeaseMs: 5_000,
    leaseGeneration: "old-lease", leaseServerId: "old-server", state: ownedState(device, Date.now()) });
  await acknowledgeLease(ws);
  act(() => jest.advanceTimersByTime(2_000));
  act(() => ws.close(1006));
  expect(player.pause).not.toHaveBeenCalled();
  act(() => jest.advanceTimersByTime(1_000));
  const restarted = FakeSocket.instances[1];
  act(() => restarted.open());
  expect(restarted.sent[0]).toMatchObject({ type: "REGISTER", device_id: device,
    leaseGeneration: "old-lease", leaseServerId: "old-server", state: { playing: true } });
  await receive(restarted, { type: "INITIAL_STATE", server_time: Date.now(), playbackLeaseProtocol: 1, playbackLeaseMs: 5_000,
    leaseGeneration: "new-lease", leaseServerId: "new-server", state: ownedState(device, Date.now()) });
  await acknowledgeLease(restarted);
  act(() => jest.advanceTimersByTime(2_000));
  expect(result.current.status).toBe("connected");
  expect(player.pause).not.toHaveBeenCalled();
});

test("a heartbeat timeout backs off and fences the shared output at the last confirmed lease deadline", async () => {
  const player = adapter();
  player.state.mockReturnValue({ ...initial, playing: true });
  const { result } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  const now = Date.now();
  await receive(ws, { type: "INITIAL_STATE", server_time: now, controlTimeoutMs: 25_000, playbackLeaseProtocol: 1, playbackLeaseMs: 5_000, leaseGeneration: "lease-one",
    state: ownedState(result.current.deviceId, now) });
  await acknowledgeLease(ws);
  for (let elapsed = 2_000; elapsed <= 24_000; elapsed += 2_000) {
    act(() => jest.advanceTimersByTime(2_000));
    await acknowledgeLease(ws);
  }
  act(() => jest.advanceTimersByTime(1_000));
  expect(ws.readyState).toBe(3);
  expect(result.current.status).toBe("reconnecting");
  expect(player.pause).not.toHaveBeenCalled();
  act(() => jest.advanceTimersByTime(3_899));
  expect(player.pause).not.toHaveBeenCalled();
  act(() => jest.advanceTimersByTime(1));
  expect(player.pause).toHaveBeenCalledTimes(1);
  act(() => jest.advanceTimersByTime(60_000));
  expect(FakeSocket.instances.length).toBeGreaterThan(1);
  expect(player.pause).toHaveBeenCalledTimes(1);
});

test("the Android bridge publishes background state, detaches without releasing, and rejoins the same device", async () => {
  const port = { postMessage: jest.fn(), onmessage: null as ((event: MessageEvent) => void) | null };
  Object.defineProperty(window, "musicdeckAndroidRemote", { configurable: true, value: port });
  const player = { ...adapter(), setPlaybackLeaseDeadline: jest.fn() };
  const outgoing = () => port.postMessage.mock.calls.map(([text]) => JSON.parse(text));
  const deliver = async (id: number, event: string, data?: object) =>
    act(async () => port.onmessage?.(new MessageEvent("message", {
      data: JSON.stringify({ id, event, data: data && JSON.stringify(data) }),
    })));
  try {
    const first = renderHook(() => useRemoteSession("account", player));
    const firstAttach = outgoing().at(-1);
    expect(firstAttach).toMatchObject({ action: "attach", account: "account" });
    await deliver(firstAttach.id, "open");
    const id = first.result.current.deviceId;
    await deliver(firstAttach.id, "message", { type: "INITIAL_STATE", server_time: Date.now(),
      playbackLeaseProtocol: 1, playbackLeaseMs: 5000, leaseGeneration: "native", state: ownedState(id, Date.now()) });
    expect(first.result.current.status).toBe("connected");
    const leaseDeadline = performance.now() + 1_000;
    await deliver(firstAttach.id, "message", { type: "ANDROID_OUTPUT_LEASE", remainingMs: 4900, expiresAt: Date.now() + 1000 });
    expect(player.setPlaybackLeaseDeadline).toHaveBeenLastCalledWith(leaseDeadline);
    expect(outgoing().filter(frame => frame.data).map(frame => JSON.parse(frame.data).type)).not.toContain("RENEW_PLAYBACK_LEASE");
    act(() => setDesktopForeground(false));
    await deliver(firstAttach.id, "message", { type: "STATE_SYNC", server_time: Date.now(),
      state: { ...ownedState(id, Date.now(), 2), track: { id: "locked-screen", title: "Native transition" }, is_playing: false } });
    expect(first.result.current.playback?.track?.id).toBe("locked-screen");
    expect(first.result.current.playback?.is_playing).toBe(false);
    first.unmount();
    expect(outgoing().at(-1)).toMatchObject({ action: "detach", id: firstAttach.id });
    expect(outgoing().filter(frame => frame.data).map(frame => JSON.parse(frame.data).type)).not.toContain("RELEASE_PLAYBACK_LEASE");

    const rejoined = renderHook(() => useRemoteSession("account", player));
    const next = outgoing().at(-1);
    expect(next).toMatchObject({ action: "attach", deviceId: id });
    await deliver(next.id, "open");
    await deliver(next.id, "message", { type: "INITIAL_STATE", server_time: Date.now(),
      playbackLeaseProtocol: 1, playbackLeaseMs: 5000, leaseGeneration: "native",
      state: { ...ownedState(id, Date.now()), track: { id: "after-recents", title: "Native next track" }, is_playing: false } });
    expect(rejoined.result.current.playback?.track?.id).toBe("after-recents");
    expect(rejoined.result.current.playback?.is_playing).toBe(false);
    rejoined.unmount();
  } finally {
    act(() => setDesktopForeground(true));
    Reflect.deleteProperty(window, "musicdeckAndroidRemote");
  }
});

test("an older server keeps playback working without a generation-based lease", async () => {
  const player = adapter();
  player.state.mockReturnValue({ ...initial, playing: true });
  const { result } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  await receive(ws, { type: "INITIAL_STATE", server_time: Date.now(), playbackLeaseMs: 5_000,
    state: ownedState(result.current.deviceId, Date.now()) });
  act(() => jest.advanceTimersByTime(6_000));
  expect(ws.sent.some(frame => frame.type === "RENEW_PLAYBACK_LEASE")).toBe(false);
  expect(player.pause).not.toHaveBeenCalled();
});

test("an empty registry after reconnect preserves playback once a fresh lease is confirmed", async () => {
  const player = adapter();
  player.state.mockReturnValue({ ...initial, playing: true });
  const { result } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  const device = result.current.deviceId;
  await receive(ws, { type: "INITIAL_STATE", server_time: Date.now(), playbackLeaseProtocol: 1, playbackLeaseMs: 5_000, leaseGeneration: "owner",
    state: ownedState(device, Date.now()) });
  await acknowledgeLease(ws);
  act(() => ws.close(1011, "Session storage temporarily unavailable"));
  expect(player.pause).not.toHaveBeenCalled();
  act(() => jest.advanceTimersByTime(800));
  expect(FakeSocket.instances).toHaveLength(2);
  const next = FakeSocket.instances[1];
  act(() => next.open());
  await receive(next, { type: "INITIAL_STATE", server_time: Date.now(), playbackLeaseProtocol: 1, playbackLeaseMs: 5000,
    state: { ...ownedState(device, Date.now()), device_id: null, track: null, is_playing: false } });
  expect(next.sent.at(-1)).toMatchObject({ type: "STATE", state: { playing: true } });
  act(() => jest.advanceTimersByTime(1_000));
  await receive(next, { type: "STATE_SYNC", server_time: Date.now(), leaseGeneration: "reclaimed",
    state: ownedState(device, Date.now(), 2) });
  await acknowledgeLease(next);
  act(() => jest.advanceTimersByTime(4_000));
  expect(player.pause).not.toHaveBeenCalled();
});

test("an empty registry cannot extend a disconnected output's last lease without a fresh grant", async () => {
  const player = { ...adapter(), setPlaybackLeaseDeadline: jest.fn() };
  player.state.mockReturnValue({ ...initial, playing: true });
  const { result } = renderHook(() => useRemoteSession("user", player));
  const first = FakeSocket.instances[0];
  act(() => first.open());
  const device = result.current.deviceId;
  await receive(first, { type: "INITIAL_STATE", server_time: Date.now(), playbackLeaseProtocol: 1, playbackLeaseMs: 5000,
    leaseGeneration: "owner", state: ownedState(device, Date.now()) });
  await acknowledgeLease(first);
  act(() => first.close(1006));
  act(() => jest.advanceTimersByTime(800));
  const reconnect = FakeSocket.instances[1];
  act(() => reconnect.open());
  await receive(reconnect, { type: "INITIAL_STATE", server_time: Date.now(), playbackLeaseProtocol: 1, playbackLeaseMs: 5000,
    state: { ...ownedState(device, Date.now()), device_id: null, track: null, is_playing: false } });
  act(() => jest.advanceTimersByTime(4100));
  expect(player.pause).toHaveBeenCalledTimes(1);
  expect(player.setPlaybackLeaseDeadline).toHaveBeenLastCalledWith(0);
});

test("the disconnected output is already paused when another device takes over", async () => {
  const previous = adapter();
  previous.state.mockReturnValue({ ...initial, playing: true });
  previous.pause.mockImplementation(() => {
    previous.state.mockReturnValue({ ...initial, playing: false });
  });
  const first = renderHook(() => useRemoteSession("user", previous));
  const oldSocket = FakeSocket.instances[0];
  act(() => oldSocket.open());
  const oldDevice = first.result.current.deviceId;
  await receive(oldSocket, { type: "INITIAL_STATE", server_time: Date.now(), playbackLeaseProtocol: 1,
    playbackLeaseMs: 5000, leaseGeneration: "old", state: ownedState(oldDevice, Date.now()) });
  await acknowledgeLease(oldSocket);
  act(() => oldSocket.close(1006));
  act(() => jest.advanceTimersByTime(4_899));
  expect(previous.state().playing).toBe(true);

  const next = adapter();
  const second = renderHook(() => useRemoteSession("user", next));
  const newSocket = FakeSocket.instances.at(-1)!;
  act(() => newSocket.open());
  act(() => jest.advanceTimersByTime(101));
  const newDevice = second.result.current.deviceId;
  await receive(newSocket, { type: "INITIAL_STATE", server_time: Date.now(), playbackLeaseProtocol: 1,
    playbackLeaseMs: 5000, leaseGeneration: "new", state: ownedState(newDevice, Date.now()) });
  expect(second.result.current.playback?.device_id).toBe(newDevice);
  expect(previous.state().playing).toBe(false);
  expect(previous.pause).toHaveBeenCalledTimes(1);
});

test("a disconnected handoff rolls back through its signal without pausing unrelated audio", async () => {
  const player = adapter();
  let finish!: () => void;
  player.start.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const { result } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  await act(async () => { await result.current.enable(); });
  await receive(ws, { type: "INITIALIZE_PLAYER", transferId: "handoff", snapshot });
  await receive(ws, { type: "START_TRANSFER", transferId: "handoff", snapshot, playbackLeaseMs: 5_000 });
  const signal = player.prepare.mock.calls[0][1];
  act(() => ws.close(1006));
  expect(signal.aborted).toBe(true);
  expect(player.pause).not.toHaveBeenCalled();
  await act(async () => { finish(); });
  expect(ws.sent.some(frame => frame.type === "STARTED")).toBe(false);
  act(() => jest.advanceTimersByTime(800));
  expect(FakeSocket.instances).toHaveLength(2);
});

test("aborts a target start before confirming rollback and suppresses its late success", async () => {
  const player = adapter();
  let finish!: () => void;
  player.start.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const { result } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  act(() => ws.open());
  await act(async () => { await result.current.enable(); });
  await receive(ws, { type: "INITIALIZE_PLAYER", transferId: "handoff", snapshot });
  await receive(ws, { type: "START_TRANSFER", transferId: "handoff", snapshot });
  await receive(ws, { type: "ABORT_TRANSFER", transferId: "handoff" });
  const signal = player.prepare.mock.calls[0][1];
  expect(signal.aborted).toBe(true);
  expect(player.pause).toHaveBeenCalledTimes(1);
  expect(ws.sent).toContainEqual({ type: "TRANSFER_ROLLED_BACK", transferId: "handoff" });
  await act(async () => { finish(); });
  expect(ws.sent.some(frame => frame.type === "STARTED")).toBe(false);
});
test("account changes abort pending preparation and prevent a late READY or old commands", async () => {
  const player = adapter();
  let finish: (() => void) | undefined;
  player.prepare.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const { result, rerender } = renderHook(({ user }) => useRemoteSession(user, player), { initialProps: { user: "one" } });
  const ws = FakeSocket.instances[0]; act(() => ws.open());
  await act(async () => { await result.current.enable(); });
  await receive(ws, { type: "INITIALIZE_PLAYER", transferId: "transfer", snapshot });
  const signal = player.prepare.mock.calls[0][1];
  rerender({ user: "two" });
  expect(signal.aborted).toBe(true);
  expect(player.pause).not.toHaveBeenCalled();
  await act(async () => { finish?.(); });
  expect(ws.sent.some((message) => message.type === "READY")).toBe(false);
  await receive(ws, { type: "EXECUTE", requestId: "late", command: { type: "PLAY" } });
  expect(player.command).not.toHaveBeenCalled();
});
test("an account switch discards an old audio permission grant and old command callbacks", async () => {
  const player = adapter();
  let authorize!: () => void;
  player.enable.mockImplementationOnce(() => new Promise(resolve => { authorize = resolve; }));
  const { result, rerender } = renderHook(({ user }) => useRemoteSession(user, player), { initialProps: { user: "old" } });
  act(() => FakeSocket.instances[0].open());
  const oldCommand = result.current.command;
  let enabling!: Promise<void>;
  act(() => { enabling = result.current.enable(); });

  rerender({ user: "new" });
  act(() => jest.advanceTimersByTime(0));
  const next = FakeSocket.instances[1];
  act(() => next.open());
  await Promise.all([
    expect(enabling).rejects.toThrow("account changed"),
    act(async () => authorize()),
  ]);
  await expect(oldCommand({ type: "PAUSE" })).rejects.toThrow("account changed");
  expect(result.current.enabled).toBe(false);
  expect(next.sent.some(frame => frame.can_receive === true || frame.type === "COMMAND")).toBe(false);
});

test("target playback failure pauses before reporting failure; registry errors remain visible", async () => {
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  try {
    const player = adapter(); player.start.mockRejectedValue(new Error("Browser blocked audio"));
    const { result } = renderHook(() => useRemoteSession("user", player));
    const ws = FakeSocket.instances[0]; act(() => ws.open());
    await act(async () => { await result.current.enable(); });
    await receive(ws, { type: "INITIALIZE_PLAYER", transferId: "transfer", snapshot });
    await receive(ws, { type: "START_TRANSFER", transferId: "transfer", snapshot });
    expect(player.pause).toHaveBeenCalled();
    expect(ws.sent).toContainEqual({ type: "TRANSFER_FAILED", transferId: "transfer", message: "Browser blocked audio" });
    expect(result.current.error).toBe("Browser blocked audio");
    expect(ws.sent.some((message) => message.type === "STARTED")).toBe(false);
    await receive(ws, { type: "DEVICES", devices: [{ device_id: "invalid" }] });
    expect(result.current.error).toBe("Invalid remote device registry");
  } finally { log.mockRestore(); }
});

test("losing desktop focus keeps leased playback running when background output can be fenced", async () => {
  const player = {
    ...adapter(),
    setPlaybackLeaseDeadline: jest.fn(),
    canFenceBackgroundOutput: jest.fn(() => true),
  };
  player.state.mockReturnValue({ ...initial, playing: true });
  const { result, unmount } = renderHook(() => useRemoteSession("user", player));
  const ws = FakeSocket.instances[0];
  try {
    act(() => ws.open());
    const device = result.current.deviceId;
    await receive(ws, {
      type: "INITIAL_STATE",
      server_time: Date.now(),
      playbackLeaseProtocol: 1,
      playbackLeaseMs: 5_000,
      leaseGeneration: "desk-1",
      state: ownedState(device, Date.now()),
    });
    await acknowledgeLease(ws);

    act(() => setDesktopForeground(false));
    expect(player.pause).not.toHaveBeenCalled();

    // Background lease renewal continues while unfocused.
    act(() => jest.advanceTimersByTime(2_000));
    await acknowledgeLease(ws);
    act(() => jest.advanceTimersByTime(2_000));
    expect(player.pause).not.toHaveBeenCalled();
  } finally {
    unmount();
    setDesktopForeground(null);
  }
});
