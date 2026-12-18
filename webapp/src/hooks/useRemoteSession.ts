import { useCallback, useEffect, useRef, useState } from "react";
import type { PlaybackState, RemoteCommand, RemoteDevice, RemotePlaybackSnapshot, RemotePlayerAdapter, RemoteSessionValue } from "../types/remoteSession";
import { libraryTrackSorts } from "../types/libraryTracks";
import { playlistTrackSortLabels } from "../utils/playlistPlayback";
import { isMediaResumeContext } from "../services/mediaSessions";
import { getVisualActivity, subscribeVisualActivity } from "../services/visualActivity";
import { invalidatePlaylistViews } from "../services/playlists/playlistInvalidation";
import { queueDeviceId, queueSyncClient } from "../services/QueueSyncClient";
import { DESKTOP_CONFIG_CHANGED_EVENT, isDesktopRuntime, resolveRemoteSocketUrl } from "../services/desktop/desktopRuntime";
import { AndroidRemoteSocket, hasAndroidRemoteSocket } from "../services/audio/AndroidRemoteSocket";

const PLAYBACK_LEASE_MS = 5_000;
const LEASE_RENEWAL_MS = 2_000;
const LEASE_CLOCK_MARGIN_MS = 100;
const HANDSHAKE_TIMEOUT_MS = 12_000;
const UNAVAILABLE_WARNING_DELAY_MS = 5_000;

type SessionSocket = WebSocket | AndroidRemoteSocket;

function retireSocket(ws: SessionSocket, code: number, reason: string) {
  ws.onmessage = ws.onerror = ws.onopen = ws.onclose = null;
  if (ws instanceof AndroidRemoteSocket || ws.readyState === WebSocket.OPEN) {
    ws.close(code, reason);
  } else if (ws.readyState === WebSocket.CONNECTING) {
    // Closing an unfinished upgrade immediately produces a browser connection
    // error. Let it settle without registering the abandoned account.
    const forget = () => {
      window.clearTimeout(deadline);
      ws.onopen = ws.onclose = null;
    };
    const finish = () => { forget(); ws.close(code, reason); };
    const deadline = window.setTimeout(finish, HANDSHAKE_TIMEOUT_MS);
    ws.onopen = finish;
    ws.onclose = forget;
  }
}

function deviceKind(): RemoteDevice["device_type"] {
  if (/iPad|Tablet/i.test(navigator.userAgent)) return "tablet";
  if (/Mobi|iPhone|Android/i.test(navigator.userAgent)) return "phone";
  return "computer";
}
function defaultDeviceName(): string {
  if (isDesktopRuntime()) return "MusicDeck Desktop";
  const kind = deviceKind();
  return kind === "phone" ? "Phone" : kind === "tablet" ? "Tablet" : "Computer Browser";
}
let identitySequence = 0;
function identity(): string {
  // Per-tab identity prevents two browser tabs from replacing each other's sockets.
  if (typeof crypto !== "undefined") {
    return typeof crypto.randomUUID === "function" ? crypto.randomUUID() :
      Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) => part.toString(16).padStart(8, "0")).join("-");
  }
  // Device/request IDs are correlation keys, never authentication credentials.
  return `remote-${Date.now().toString(36)}-${++identitySequence}-${Math.random().toString(36).slice(2, 12)}`;
}
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function device(value: unknown): value is RemoteDevice {
  return object(value) && typeof value.device_id === "string" && typeof value.device_name === "string" &&
    ["computer", "phone", "tablet", "web"].includes(String(value.device_type)) &&
    typeof value.is_active_player === "boolean" && typeof value.can_receive === "boolean" &&
    typeof value.position_ms === "number" && Number.isFinite(value.position_ms) && value.position_ms >= 0 &&
    typeof value.duration_ms === "number" && Number.isFinite(value.duration_ms) && value.duration_ms >= 0 &&
    typeof value.volume === "number" && value.volume >= 0 && value.volume <= 1 && typeof value.playing === "boolean" &&
    (value.current_track === null || (object(value.current_track) && typeof value.current_track.id === "string" && typeof value.current_track.title === "string"));
}
function livePlayback(value: unknown): value is Omit<PlaybackState, "queue"> {
  if (!object(value)) return false;
  return (value.device_id === null || typeof value.device_id === "string") &&
    typeof value.revision === "number" && Number.isSafeInteger(value.revision) && value.revision > 0 &&
    typeof value.updated_at === "number" && Number.isFinite(value.updated_at) &&
    device({ ...value, device_id: "active", device_name: "", device_type: "web", is_active_player: true,
      can_receive: false, current_track: value.track, playing: value.is_playing });
}
function validUnshuffledIndex(value: unknown) {
  return value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}
function validPlaylistId(value: unknown) {
  return value === undefined || (typeof value === "string" && value.length > 0 && value.length <= 1024);
}
function liveQueue(value: unknown): value is NonNullable<PlaybackState["queue"]> {
  return object(value) && Array.isArray(value.entries) && value.entries.length <= 5000 &&
    typeof value.index === "number" && Number.isInteger(value.index) && value.index >= 0 &&
    (value.entries.length === 0 || value.index < value.entries.length) &&
    typeof value.repeatOne === "boolean" && typeof value.shuffle === "boolean" && typeof value.albumAware === "boolean" &&
    (value.repeatAll === undefined || typeof value.repeatAll === "boolean") &&
    (value.loopPlaylistId === undefined || typeof value.loopPlaylistId === "string") &&
    (value.shuffleMode === "standard" || value.shuffleMode === "smart") &&
    (value.context === null || (object(value.context) && typeof value.context.type === "string" &&
      typeof value.context.id === "string" && typeof value.context.name === "string")) &&
    value.entries.every(entry => object(entry) && typeof entry.occurrenceId === "string" && typeof entry.trackId === "string" &&
      typeof entry.title === "string" && typeof entry.artist === "string" && typeof entry.album === "string" &&
      typeof entry.duration === "number" && Number.isFinite(entry.duration) && entry.duration >= 0 &&
      validUnshuffledIndex(entry.unshuffledIndex) && validPlaylistId(entry.playlistId));
}
function snapshot(value: unknown): value is RemotePlaybackSnapshot {
  if (!object(value) || !object(value.queueState)) return false;
  const queue = value.queueState;
  return Array.isArray(queue.entries) && queue.entries.length > 0 && queue.entries.length <= 5000 &&
    queue.entries.every((entry) => object(entry) && typeof entry.trackId === "string" && typeof entry.occurrenceId === "string" &&
      typeof entry.title === "string" && typeof entry.artist === "string" && typeof entry.album === "string" &&
      typeof entry.duration === "number" && Number.isFinite(entry.duration) && entry.duration >= 0 &&
      validUnshuffledIndex(entry.unshuffledIndex) && validPlaylistId(entry.playlistId) &&
      (entry.resume === undefined || isMediaResumeContext(entry.resume))) &&
    typeof queue.index === "number" && Number.isInteger(queue.index) && queue.index >= 0 && queue.index < queue.entries.length &&
    new Set(queue.entries.map((entry) => entry.occurrenceId)).size === queue.entries.length &&
    queue.entries[queue.index].trackId === value.trackId &&
    (queue.shuffleSeed === null || (typeof queue.shuffleSeed === "number" && Number.isInteger(queue.shuffleSeed))) &&
    typeof value.trackId === "string" && typeof value.exactPositionMs === "number" && Number.isFinite(value.exactPositionMs) &&
    value.exactPositionMs >= 0 && typeof value.playing === "boolean" && typeof value.volume === "number" && value.volume >= 0 && value.volume <= 1 &&
    typeof queue.repeatOne === "boolean" && typeof queue.shuffle === "boolean" && typeof queue.albumAware === "boolean" &&
    (queue.repeatAll === undefined || typeof queue.repeatAll === "boolean") &&
    (queue.loopPlaylistId === undefined || typeof queue.loopPlaylistId === "string") &&
    (queue.shuffleMode === "standard" || queue.shuffleMode === "smart") &&
    (queue.context === null || (object(queue.context) && typeof queue.context.id === "string" && typeof queue.context.type === "string" && typeof queue.context.name === "string"));
}
function remoteCommand(value: unknown): value is RemoteCommand {
  if (!object(value)) return false;
  const occurrence = (id: unknown) => typeof id === "string" && id.length > 0 && id.length <= 160;
  const tracks = (items: unknown): items is unknown[] => Array.isArray(items) && items.length > 0 && items.length <= 1000 &&
    items.every(track => object(track) && typeof track.id === "string" && track.id.length > 0 && track.id.length <= 1024);
  const context = value.context;
  if (value.type === "PLAY_LIBRARY_TRACKS") {
    const selection = value.selection;
    if (!object(selection) || !object(selection.query)) return false;
    const { query, sort, favoritesOnly, unplayedOnly } = selection.query;
    return typeof query === "string" && [...query].length <= 200 &&
      typeof sort === "string" && Object.hasOwn(libraryTrackSorts, sort) &&
      typeof favoritesOnly === "boolean" && typeof unplayedOnly === "boolean" &&
      (selection.trackId === null || (typeof selection.trackId === "string" && selection.trackId.length > 0 && selection.trackId.length <= 1024)) &&
      (selection.shuffle === undefined || typeof selection.shuffle === "boolean");
  }
  if (value.type === "PLAY_PLAYLIST") {
    const selection = value.selection;
    if (!object(selection) || !object(selection.view)) return false;
    const { playlistId, startIndex, fromHere, order, view } = selection;
    return typeof playlistId === "string" && playlistId.length > 0 && playlistId.length <= 1024 &&
      typeof startIndex === "number" && Number.isInteger(startIndex) && startIndex >= 0 && startIndex <= 0xffffffff &&
      typeof fromHere === "boolean" && typeof order === "string" && /^[a-f0-9]{16}$/i.test(order) &&
      typeof view.locale === "string" && /^[a-z0-9-]{1,128}$/i.test(view.locale) &&
      typeof view.query === "string" && [...view.query].length <= 4096 &&
      typeof view.sort === "string" && Object.hasOwn(playlistTrackSortLabels, view.sort) && typeof view.descending === "boolean";
  }
  return value.type === "PLAY" || value.type === "PAUSE" ||
    value.type === "TOGGLE_SHUFFLE" || value.type === "TOGGLE_REPEAT" ||
    (value.type === "SET_PLAYLIST_LOOP" && typeof value.enabled === "boolean" &&
      typeof value.playlist_id === "string" && value.playlist_id.length > 0 && value.playlist_id.length <= 1024) ||
    (value.type === "PLAY_QUEUE_ENTRY" && occurrence(value.entry_id)) ||
    (value.type === "MOVE_QUEUE_ENTRY" && occurrence(value.entry_id) && occurrence(value.target_id)) ||
    (value.type === "ENQUEUE" && typeof value.next === "boolean" && typeof value.dedupe === "boolean" && tracks(value.tracks)) ||
    (value.type === "PLAY_SELECTION" && tracks(value.tracks) && typeof value.from_here === "boolean" &&
      typeof value.start_index === "number" && Number.isInteger(value.start_index) &&
      value.start_index >= 0 && value.start_index < value.tracks.length &&
      (context === null || (object(context) && typeof context.type === "string" && typeof context.id === "string" &&
        typeof context.name === "string" && (context.coverArt === null || typeof context.coverArt === "string")))) ||
    (value.type === "SKIP" && (value.direction === "next" || value.direction === "previous")) ||
    (value.type === "SEEK" && typeof value.position_ms === "number" && Number.isFinite(value.position_ms) && value.position_ms >= 0) ||
    (value.type === "SET_VOLUME" && typeof value.volume === "number" && value.volume >= 0 && value.volume <= 1);
}
export function useRemoteSession(userId: string | null, adapter: RemotePlayerAdapter): RemoteSessionValue {
  const account = useRef(userId);
  account.current = userId;
  const [deviceId] = useState(() => hasAndroidRemoteSocket() ? `android-${queueDeviceId()}` : identity());
  const [name, setName] = useState(defaultDeviceName);
  const [enabled, setEnabled] = useState(false);
  const [status, setStatus] = useState<RemoteSessionValue["status"]>("unavailable");
  const [devices, setDevices] = useState<RemoteDevice[]>([]);
  const selectedDevice = useRef<string | undefined>(undefined);
  const playbackOwner = useRef<string | null | undefined>(undefined);
  const [playback, setPlayback] = useState<PlaybackState | null>(null);
  const playbackClock = useRef({ position: 0, sampledAt: 0, duration: 0, playing: false });
  const readPosition = useCallback(() => {
    const { position, sampledAt, duration, playing } = playbackClock.current;
    const estimate = position + (playing ? Math.max(0, performance.now() - sampledAt) / 1000 : 0);
    return duration > 0 ? Math.min(estimate, duration) : estimate;
  }, []);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const socket = useRef<SessionSocket | null>(null);
  const publish = useRef<(() => void) | null>(null);
  const publishPosition = useCallback(() => publish.current?.(), []);
  const queueDirty = useRef(true);
  const adapterRef = useRef(adapter); adapterRef.current = adapter;
  const metadata = useRef({ name, enabled }); metadata.current = { name, enabled };
  const pending = useRef(new Map<string, { resolve(): void; reject(error: Error): void; timer: number; deadline: number }>());
  const clockOffset = useRef<number | null>(null);
  const timeOrigin = useRef(Number.isFinite(performance.timeOrigin) ? performance.timeOrigin : Date.now() - performance.now());
  const continuous = useRef(new Map<string, { command: RemoteCommand; timer: number; send(): void;
    waiters: Array<{ resolve(): void; reject(error: unknown): void }> }>());
  const prepared = useRef<{ id: string; controller: AbortController; role: "source" | "target";
    pause?: Promise<void>; readyAt?: number; deadline?: number; resumeAt?: { trackId: string; positionMs: number } } | null>(null);
  const leaseGeneration = useRef<string | null>(null);
  const leaseServerId = useRef<string | null>(null);
  const sendEncoded = useCallback((encoded: string) => {
    const ws = socket.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error("Device control is disconnected. Reconnect and retry.");
    if (ws.bufferedAmount > 1024 * 1024) throw new Error("Device control is congested. Wait and retry.");
    const byteSize = encoded.length * 3 <= 1024 * 1024 ? encoded.length : new Blob([encoded]).size;
    if (byteSize > 1024 * 1024) throw new Error("This queue is too large to transfer. Use a smaller library queue.");
    ws.send(encoded);
  }, []);
  const send = useCallback((payload: object) => {
    sendEncoded(JSON.stringify(payload));
  }, [sendEncoded]);
  const sendWithOptionalQueue = useCallback((basePayload: Record<string, unknown>, wireQueue: unknown, fallbackPatch?: Record<string, unknown>) => {
    if (wireQueue !== undefined) {
      const encodedWithQueue = JSON.stringify({ ...basePayload, queue: wireQueue });
      const byteSize = encodedWithQueue.length * 3 <= 1024 * 1024 ? encodedWithQueue.length : new Blob([encodedWithQueue]).size;
      if (byteSize < 1000 * 1024) {
        sendEncoded(encodedWithQueue);
        return;
      }
      send(fallbackPatch ? { ...basePayload, ...fallbackPatch } : basePayload);
      return;
    }
    send(basePayload);
  }, [send, sendEncoded]);
  const registration = useCallback(() => {
    const state = adapterRef.current.state();
    send({ type: "REGISTER", device_id: deviceId, device_name: metadata.current.name, queue_device_id: queueDeviceId(),
      device_type: deviceKind(), can_receive: metadata.current.enabled, state, live_sync: true, command_deadlines: true,
      playback_lease: true, playbackLeaseProtocol: 1, playlist_updates: true,
      ...(leaseGeneration.current ? { leaseGeneration: leaseGeneration.current,
        ...(leaseServerId.current ? { leaseServerId: leaseServerId.current } : {}) } : {}) });
    return state;
  }, [deviceId, send]);
  const request = useCallback((type: "COMMAND" | "TRANSFER_PLAYBACK", payload: object,
    timeout = type === "COMMAND" ? 10_000 : 25_000): Promise<void> => new Promise((resolve, reject) => {
    if (!userId || userId !== account.current) {
      reject(new Error("The remote account changed"));
      return;
    }
    const requestId = identity();
    const deadline = performance.now() + timeout;
    const expiresAt = Math.floor(timeOrigin.current + deadline + (clockOffset.current ?? 0));
    const timer = window.setTimeout(() => {
      pending.current.delete(requestId); const failure = new Error("The device did not finish this request. Check both devices before retrying.");
      setError(failure.message); reject(failure);
    }, timeout);
    pending.current.set(requestId, { resolve, reject, timer, deadline });
    try { send({ type, requestId, ...(type === "COMMAND" ? { expiresAt } : {}), ...payload }); }
    catch (failure) { window.clearTimeout(timer); pending.current.delete(requestId); reject(failure); }
  }), [send, userId]);
  useEffect(() => {
    const operations = pending.current;
    const controlWindows = continuous.current;
    setError("");
    if (!userId || typeof WebSocket === "undefined") { setStatus("unavailable"); setDevices([]); setPlayback(null); return; }
    let closed = false;
    let sessionRevoked = false;
    let pageSuspended = false;
    let reconnect: number | undefined;
    let handshake: number | undefined;
    let watchdog: number | undefined;
    let heartbeatDeadline: number | undefined;
    let controlTimeout = 0;
    const nativeTransport = hasAndroidRemoteSocket();
    let leaseDuration: number | undefined;
    let leaseRenewal: number | undefined;
    let leaseSequence = 0;
    let leaseFenceTimer: number | undefined;
    let leaseDeadline: number | undefined;
    let claimSentAt: number | undefined;
    let androidLeaseObserved = false;
    const renewals = new Map<number, number>();
    let leasedOutput = false;
    let executing: AbortController | null = null;
    let connectionLifetime = new AbortController();
    let attempt = 0;
    let warned = false;
    let warningTimer: number | undefined;
    let lastFailure = "";
    let socketPhase: "upgrade" | "registration" | "connected" = "upgrade";
    let hasConnected = false;
    const clearUnavailableWarning = () => {
      window.clearTimeout(warningTimer);
      warningTimer = undefined;
      warned = false;
    };
    const markConnected = () => {
      window.clearTimeout(handshake);
      if (hasConnected && socketPhase !== "connected") invalidatePlaylistViews();
      hasConnected = true;
      socketPhase = "connected";
      attempt = 0;
      clearUnavailableWarning();
      setError("");
      setStatus("connected");
    };
    let lastPlaying = false;
    let lastState = "";
    let localPlaying = false;
    let positionTimer: number | undefined;
    let retryState = false;
    let liveSync = false;
    let playlistQueueSources = false;
    let synced: PlaybackState | null = null;
    // Older servers validate a strict entry schema. Keep their queue frames compatible.
    const queueForServer = (queue: RemotePlaybackSnapshot["queueState"]) => playlistQueueSources ? queue : {
      ...queue, entries: queue.entries.map(entry => entry.playlistId === undefined ? entry : { ...entry, playlistId: undefined }),
    };
    const captureForServer = () => {
      const captured = adapterRef.current.capture();
      return { ...captured, queueState: queueForServer(captured.queueState) };
    };
    let reportedQueue: ReturnType<NonNullable<RemotePlayerAdapter["queue"]>> | undefined;
    let clockSamples: { offset: number; sampledAt: number }[] = [];
    const observeClock = (serverTime: number) => {
      const sampledAt = performance.now();
      const offset = serverTime - (timeOrigin.current + sampledAt);
      clockSamples = [...clockSamples.filter(sample => sampledAt - sample.sampledAt < 60_000), { offset, sampledAt }].slice(-7);
      const sorted = clockSamples.map(sample => sample.offset).sort((a, b) => a - b);
      clockOffset.current = sorted[Math.floor(sorted.length / 2)];
      return { sampledAt, transit: Math.max(0, Math.min(2000, clockOffset.current - offset)) };
    };
    const resetPlayback = () => {
      window.clearTimeout(positionTimer);
      positionTimer = undefined;
      localPlaying = false;
      retryState = false;
      synced = null;
      playbackOwner.current = undefined;
      liveSync = false;
      playlistQueueSources = false;
      window.clearTimeout(handshake);
      window.clearTimeout(watchdog);
      heartbeatDeadline = undefined;
      controlTimeout = 0;
      clockOffset.current = null;
      clockSamples = [];
      playbackClock.current.playing = false;
      setPlayback(null);
    };
    let commandChain: Promise<void> = Promise.resolve();
    const fail = (failure: unknown) => {
      if (closed) return;
      const message = failure instanceof Error ? failure.message : "Remote playback failed";
      setError(message);
    };
    let targetRollback: { id: string; completion: Promise<void> } | undefined;
    const cancelPreparation = async (pauseTarget = true) => {
      const transfer = prepared.current;
      if (!transfer) return;
      prepared.current = null;
      window.clearTimeout(transfer.deadline);
      transfer.controller.abort();
      if (transfer.role === "target") {
        const completion = (async () => {
          const adapter = adapterRef.current;
          if (adapter.rollbackTransfer) await adapter.rollbackTransfer(transfer.controller.signal);
          else if (pauseTarget && !adapter.commitTransfer) await adapter.pause();
        })();
        targetRollback = { id: transfer.id, completion };
        await completion;
      }
    };
    const abortSocketOperations = (keepPausedSource = false) => {
      executing?.abort();
      executing = null;
      connectionLifetime.abort();
      // Abort rolls back a staged target through its adapter signal. A paused source
      // waits for the same lease to rejoin and for the hub to clear the target fence.
      if (keepPausedSource && leaseGeneration.current && prepared.current?.role === "source" &&
          prepared.current.resumeAt) return;
      void cancelPreparation(false).catch(fail);
    };
    const clearOwnershipLease = () => {
      leasedOutput = false;
      leaseGeneration.current = null;
      window.clearTimeout(leaseRenewal);
      leaseRenewal = undefined;
      window.clearTimeout(leaseFenceTimer);
      leaseDeadline = undefined;
      claimSentAt = undefined;
      renewals.clear();
    };
    const fenceOutput = () => {
      adapterRef.current.setPlaybackLeaseDeadline?.(0);
    };
    const pauseOutput = async () => {
      fenceOutput();
      clearOwnershipLease();
      try {
        await adapterRef.current.pause();
        return true;
      } catch (failure) {
        fail(failure);
        return false;
      }
    };
    const releaseSocketOwnership = () => {
      const generation = leaseGeneration.current;
      if (generation) fenceOutput();
      abortSocketOperations();
      clearOwnershipLease();
      if (generation && socket.current?.readyState === WebSocket.OPEN && !(socket.current instanceof AndroidRemoteSocket)) {
        try { send({ type: "RELEASE_PLAYBACK_LEASE", device_id: deviceId, leaseGeneration: generation }); }
        catch (failure) { fail(failure); }
      }
    };
    const armLease = (deadline: number) => {
      if (nativeTransport) return;
      if (!getVisualActivity() && adapterRef.current.canFenceBackgroundOutput?.() === false) {
        void pauseOutput();
        return;
      }
      if (leaseDeadline !== undefined && deadline <= leaseDeadline) return;
      leaseDeadline = deadline;
      adapterRef.current.setPlaybackLeaseDeadline?.(deadline);
      window.clearTimeout(leaseFenceTimer);
      leaseFenceTimer = window.setTimeout(() => {
        executing?.abort();
        void pauseOutput();
      }, Math.max(0, deadline - performance.now()));
    };
    const reportPlayingOwnership = () => {
      if (leaseDuration !== 0 && (!synced?.device_id || synced.device_id === deviceId)) {
        leasedOutput = true;
        claimSentAt ??= performance.now();
        if (leaseDeadline === undefined) armLease(claimSentAt + (leaseDuration ?? PLAYBACK_LEASE_MS) - LEASE_CLOCK_MARGIN_MS);
      }
    };
    const renewLease = () => {
      window.clearTimeout(leaseRenewal);
      leaseRenewal = undefined;
      const generation = leaseGeneration.current;
      if (!generation || !leaseDuration || socket.current?.readyState !== WebSocket.OPEN || socket.current instanceof AndroidRemoteSocket) return;
      try {
        renewals.set(++leaseSequence, performance.now());
        send({ type: "RENEW_PLAYBACK_LEASE", sequence: leaseSequence, device_id: deviceId, leaseGeneration: generation });
      }
      catch { /* The output keeps its existing deadline until a renewal is confirmed. */ }
      const interval = leaseDuration === PLAYBACK_LEASE_MS ? LEASE_RENEWAL_MS : Math.max(1_000, Math.floor(leaseDuration * 0.4));
      leaseRenewal = window.setTimeout(renewLease, interval);
    };
    const armWatchdog = () => {
      window.clearTimeout(watchdog);
      const ws = socket.current;
      if (!controlTimeout || !ws) return;
      heartbeatDeadline = Date.now() + controlTimeout;
      watchdog = window.setTimeout(() => {
        disconnect(ws, 4003, "Device control heartbeat timed out");
      }, controlTimeout);
    };
    const settle = (message: Record<string, unknown>) => {
      if (typeof message.requestId !== "string") return;
      const operation = pending.current.get(message.requestId);
      if (!operation) return;
      pending.current.delete(message.requestId); window.clearTimeout(operation.timer);
      if (performance.now() >= operation.deadline) {
        operation.reject(new Error("The device did not finish this request in time."));
      } else if (message.ok === true) operation.resolve();
      else {
        const failure = new Error(typeof message.message === "string" ? message.message : "Remote request failed");
        fail(failure); operation.reject(failure);
      }
    };
    const handle = async (message: Record<string, unknown>) => {
      if (sessionRevoked) return;
      if (message.type === "SESSION_REVOKED") {
        sessionRevoked = true;
        const revokedSocket = socket.current;
        abortSocketOperations();
        const stopped = await pauseOutput();
        if (stopped && socket.current === revokedSocket && revokedSocket?.readyState === WebSocket.OPEN) {
          send({ type: "PLAYBACK_STOPPED" });
        }
        return;
      }
      if (message.type === "ANDROID_OUTPUT_LEASE" && nativeTransport &&
          typeof message.remainingMs === "number" && message.remainingMs >= 0 && message.remainingMs <= PLAYBACK_LEASE_MS) {
        androidLeaseObserved = true;
        const remaining = typeof message.expiresAt === "number" && Number.isFinite(message.expiresAt)
          ? Math.max(0, Math.min(message.remainingMs, message.expiresAt - Date.now())) : message.remainingMs;
        adapterRef.current.setPlaybackLeaseDeadline?.(performance.now() + remaining);
        return;
      }
      if (message.type === "ANDROID_OUTPUT_LEASE" && nativeTransport && message.remainingMs === null) {
        androidLeaseObserved = false;
        adapterRef.current.setPlaybackLeaseDeadline?.(null);
        return;
      }
      if (message.type === "PLAYBACK_LEASE") {
        if (leaseDeadline !== undefined && leaseDeadline <= performance.now()) {
          executing?.abort();
          void pauseOutput();
          return;
        }
        if (typeof message.sequence === "number" && message.device_id === deviceId &&
            message.leaseGeneration === leaseGeneration.current && message.leaseMs === leaseDuration) {
          const sentAt = renewals.get(message.sequence);
          if (sentAt !== undefined) {
            for (const sequence of renewals.keys()) if (sequence <= message.sequence) renewals.delete(sequence);
            const deadline = sentAt + (leaseDuration ?? PLAYBACK_LEASE_MS) - LEASE_CLOCK_MARGIN_MS;
            if (deadline > performance.now()) armLease(deadline);
          }
        }
        return;
      }
      if (message.type === "PLAYBACK_LEASE_EXPIRED") {
        if (leaseGeneration.current && message.leaseGeneration === leaseGeneration.current) {
          executing?.abort();
          void pauseOutput();
        }
        return;
      }
      if (message.type === "REMOTE_HEARTBEAT" && typeof message.server_time === "number" && Number.isFinite(message.server_time)) {
        observeClock(message.server_time);
        armWatchdog();
        return;
      }
      if (message.type === "INITIAL_STATE" || message.type === "STATE_SYNC") {
        const state = message.state;
        const incomingQueue = message.queue;
        if (!livePlayback(state) || typeof message.server_time !== "number" || !Number.isFinite(message.server_time) ||
            (incomingQueue != null && !liveQueue(incomingQueue))) {
          throw new Error("Invalid account playback state");
        }
        const initialState = message.type === "INITIAL_STATE";
        if (synced && (state.revision < synced.revision || (!initialState && state.revision === synced.revision))) return;
        const samplingChanged = !liveSync || synced?.device_id !== state.device_id ||
          synced?.is_playing !== state.is_playing;
        liveSync = true;
        const queue = "queue" in message
          ? incomingQueue ?? null
          : synced?.queue ?? null;
        synced = { ...state, queue };
        playbackOwner.current = state.device_id;
        const { sampledAt, transit } = observeClock(message.server_time);
        const age = Math.max(0, message.server_time - state.updated_at + transit);
        playbackClock.current = { position: state.position_ms / 1000, sampledAt: sampledAt - age,
          duration: state.duration_ms / 1000, playing: state.is_playing };
        setPlayback(synced);
        if (initialState) {
          if (message.playlistQueueSources === true && !playlistQueueSources) {
            playlistQueueSources = true;
            queueDirty.current = true;
            reportedQueue = undefined;
          }
          if (prepared.current?.role === "source" && prepared.current.resumeAt &&
              (state.device_id !== deviceId || message.leaseGeneration !== leaseGeneration.current)) {
            void cancelPreparation(false).catch(fail);
          }
          controlTimeout = message.controlTimeoutMs === 25_000 ? 25_000 : 0;
          leaseDuration = message.playbackLeaseProtocol === 1 && typeof message.playbackLeaseMs === "number" &&
            Number.isFinite(message.playbackLeaseMs) && message.playbackLeaseMs >= 2_000 && message.playbackLeaseMs <= 60_000
            ? message.playbackLeaseMs : 0;
          leaseServerId.current = typeof message.leaseServerId === "string" ? message.leaseServerId : null;
          armWatchdog();
          markConnected();
          // An empty registry after a restart still needs a fresh grant before
          // the existing local deadline can move.
          if (!state.device_id && adapterRef.current.state().playing) lastState = "";
        }
        if (state.device_id === deviceId) {
          const generation = typeof message.leaseGeneration === "string" ? message.leaseGeneration : null;
          if (leaseDuration && generation) {
            const changed = generation !== leaseGeneration.current;
            if (changed && leaseGeneration.current) {
              renewals.clear();
              if (leaseDeadline !== undefined && leaseDeadline <= performance.now()) void pauseOutput();
            }
            leaseGeneration.current = generation;
            if (state.is_playing) reportPlayingOwnership();
            if (changed || initialState || leaseRenewal === undefined) renewLease();
          } else if (initialState && !leaseDuration) {
            clearOwnershipLease();
            adapterRef.current.setPlaybackLeaseDeadline?.(null);
          }
        } else if (state.device_id && (leasedOutput || leaseGeneration.current)) {
          if (leasedOutput || adapterRef.current.state().playing) {
            executing?.abort();
            void pauseOutput();
          } else {
            clearOwnershipLease();
          }
        }
        if (initialState) publish.current?.();
        else if (samplingChanged) schedulePositionSample();
        return;
      }
      if (message.type === "QUEUE_CHANGED") {
        if (queueSyncClient.getSnapshot().owner === userId) queueSyncClient.invalidate();
        return;
      }
      if (message.type === "PLAYLISTS_CHANGED") {
        invalidatePlaylistViews();
        return;
      }
      if (message.type === "DEVICES") {
        if (!Array.isArray(message.devices) || !message.devices.every(device)) throw new Error("Invalid remote device registry");
        selectedDevice.current = message.devices.find(item => item.is_active_player)?.device_id;
        setDevices(message.devices);
        if (message.live_state_protocol !== true) {
          leaseDuration = 0;
          clearOwnershipLease();
          adapterRef.current.setPlaybackLeaseDeadline?.(null);
          markConnected();
        }
        return;
      }
      if (message.type === "ERROR") {
        if (typeof message.requestId === "string") settle({ ...message, ok: false });
        else fail(new Error(typeof message.message === "string" ? message.message : "Remote protocol error"));
        return;
      }
      if (message.type === "COMMAND_RESULT" || message.type === "TRANSFER_RESULT") { settle(message); return; }
      if (message.type === "DEACTIVATE") {
        executing?.abort();
        void cancelPreparation().catch(fail);
        void pauseOutput();
        return;
      }
      if (message.type === "EXECUTE" && typeof message.requestId === "string") {
        const requestId = message.requestId, command = message.command;
        const expiresAt = typeof message.expiresAt === "number" ? message.expiresAt : undefined;
        if (!remoteCommand(command)) {
          send({ type: "COMMAND_RESULT", requestId, expiresAt, ok: false, message: "Invalid playback command" });
          return;
        }
        const commandSocket = socket.current;
        const serverNow = clockOffset.current === null ? null : timeOrigin.current + performance.now() + clockOffset.current;
        const budget = Math.min(typeof message.timeoutMs === "number" ? message.timeoutMs : 8000,
          typeof message.deadlineAt === "number" && serverNow !== null ? message.deadlineAt - serverNow : Infinity);
        const deadline = performance.now() + budget;
        commandChain = commandChain.then(async () => {
          if (closed || socket.current !== commandSocket || commandSocket?.readyState !== WebSocket.OPEN) return;
          const remaining = deadline - performance.now();
          if (!(remaining > 0) || connectionLifetime.signal.aborted) {
            send({ type: "COMMAND_RESULT", requestId, expiresAt, ok: false, message: "Playback command expired before execution" });
            return;
          }
          const controller = new AbortController();
          executing = controller;
          const timeout = window.setTimeout(() => {
            if (socket.current !== commandSocket || controller.signal.aborted) return;
            controller.abort();
          }, remaining);
          try {
            await adapterRef.current.command(command, controller.signal);
            if (socket.current === commandSocket && !controller.signal.aborted) {
              if (performance.now() >= deadline) {
                controller.abort();
              } else {
                const state = adapterRef.current.state();
                if (state.playing) reportPlayingOwnership();
                send({ type: "COMMAND_RESULT", requestId, expiresAt, ok: true, state });
              }
            }
          }
          catch (failure) {
            if (socket.current !== commandSocket || controller.signal.aborted) return;
            fail(failure); send({ type: "COMMAND_RESULT", requestId, expiresAt, ok: false, message: failure instanceof Error ? failure.message : "Player command failed" });
          } finally {
            window.clearTimeout(timeout);
            if (executing === controller) executing = null;
          }
        }).catch(fail);
        return;
      }
      if (typeof message.transferId !== "string") throw new Error("Invalid remote protocol message");
      const transferId = message.transferId;
      const transferSocket = socket.current;
      const onTransferSocket = () => socket.current === transferSocket && transferSocket?.readyState === WebSocket.OPEN;
      if (message.type === "REQUEST_SNAPSHOT") {
        await cancelPreparation();
        if (!onTransferSocket()) return;
        prepared.current = { id: transferId, controller: new AbortController(), role: "source" };
        try { send({ type: "SNAPSHOT", transferId, snapshot: captureForServer() }); }
        catch (failure) {
          void cancelPreparation().catch(fail);
          send({ type: "TRANSFER_FAILED", transferId, message: failure instanceof Error ? failure.message : "Could not capture playback" });
        }
      } else if (message.type === "INITIALIZE_PLAYER" && snapshot(message.snapshot)) {
        await cancelPreparation();
        if (!onTransferSocket()) return;
        const controller = new AbortController();
        prepared.current = { id: transferId, controller, role: "target" };
        try {
          if (!metadata.current.enabled) throw new Error("Enable playback on the target device first");
          await adapterRef.current.prepare(message.snapshot, controller.signal);
          if (!controller.signal.aborted && prepared.current?.id === transferId) {
            prepared.current.readyAt = performance.now();
            send({ type: "READY", transferId });
          }
        } catch (failure) {
          if (controller.signal.aborted || prepared.current?.controller !== controller) return;
          void cancelPreparation().catch(fail);
          fail(failure);
          send({ type: "TRANSFER_FAILED", transferId, message: failure instanceof Error ? failure.message : "Target preparation failed" });
        }
      } else if (message.type === "PAUSE_FOR_TRANSFER" && prepared.current?.id === transferId && prepared.current.role === "source" && !prepared.current.pause) {
        const transfer = prepared.current;
        try {
          const captured = captureForServer();
          let stopped = captured;
          transfer.pause = (async () => {
            await adapterRef.current.pause();
            stopped = captureForServer();
            if (captured.playing && captured.trackId === stopped.trackId) {
              transfer.resumeAt = { trackId: stopped.trackId, positionMs: stopped.exactPositionMs };
            }
          })();
          await transfer.pause;
          if (prepared.current !== transfer || !onTransferSocket()) return;
          send({ type: "SOURCE_PAUSED", transferId, snapshot: { ...stopped, playing: captured.playing } });
        } catch (failure) {
          if (prepared.current !== transfer || !onTransferSocket()) return;
          fail(failure);
          send({ type: "TRANSFER_FAILED", transferId, message: failure instanceof Error ? failure.message : "Could not pause the source" });
        }
      } else if (message.type === "START_TRANSFER" && prepared.current?.id === transferId && prepared.current.role === "target" && snapshot(message.snapshot)) {
        const transfer = prepared.current;
        const signal = transfer.controller.signal;
        if (transfer.deadline !== undefined) return;
        const expire = () => {
          if (prepared.current !== transfer) return;
          if (message.playbackLeaseMs === PLAYBACK_LEASE_MS) fenceOutput();
          void cancelPreparation().catch(fail);
          if (onTransferSocket()) {
            try { send({ type: "TRANSFER_FAILED", transferId, message: "Playback handoff timed out" }); }
            catch (failure) { fail(failure); }
          }
        };
        const maxWait = typeof message.timeoutMs === "number" && Number.isFinite(message.timeoutMs)
          ? Math.min(message.timeoutMs, 20_000) - LEASE_CLOCK_MARGIN_MS : PLAYBACK_LEASE_MS;
        const leaseWait = message.playbackLeaseMs === PLAYBACK_LEASE_MS
          ? (transfer.readyAt ?? -Infinity) + PLAYBACK_LEASE_MS - LEASE_CLOCK_MARGIN_MS - performance.now() : Infinity;
        const remaining = Math.min(maxWait, leaseWait);
        if (remaining <= 0) { expire(); return; }
        if (message.playbackLeaseMs === PLAYBACK_LEASE_MS && !nativeTransport) {
          adapterRef.current.setPlaybackLeaseDeadline?.(performance.now() + remaining);
          if (!getVisualActivity() && adapterRef.current.canFenceBackgroundOutput?.() === false) { expire(); return; }
        }
        transfer.deadline = window.setTimeout(expire, remaining);
        try {
          await adapterRef.current.start(message.snapshot, signal);
          if (signal.aborted || prepared.current !== transfer || !onTransferSocket()) return;
          const localQueue = adapterRef.current.queue?.();
          const queue = localQueue && queueForServer(localQueue);
          sendWithOptionalQueue({ type: "STARTED", transferId }, queue);
        } catch (failure) {
          if (signal.aborted || prepared.current !== transfer || !onTransferSocket()) return;
          void cancelPreparation().catch(fail);
          fail(failure);
          send({ type: "TRANSFER_FAILED", transferId, message: failure instanceof Error ? failure.message : "Target playback failed" });
        }
      } else if (message.type === "ABORT_TRANSFER" && prepared.current?.id === transferId) {
        const transfer = prepared.current;
        await cancelPreparation();
        if (!onTransferSocket()) return;
        if (transfer.role === "target") send({ type: "TRANSFER_ROLLED_BACK", transferId });
        else if (message.resume === true) await transfer.pause;
        const resumeAt = transfer.role === "source" && message.resume === true ? transfer.resumeAt : undefined;
        if (resumeAt && onTransferSocket() && !connectionLifetime.signal.aborted) {
          const state = adapterRef.current.state();
          if (!state.playing && state.current_track?.id === resumeAt.trackId &&
              Math.abs(state.position_ms - resumeAt.positionMs) < 750) {
            await adapterRef.current.command({ type: "PLAY" }, connectionLifetime.signal);
          }
        }
      } else if (message.type === "TRANSFER_COMPLETE" && prepared.current?.id === transferId) {
        const target = prepared.current.role === "target";
        window.clearTimeout(prepared.current.deadline);
        adapterRef.current.commitTransfer?.(prepared.current.controller.signal);
        prepared.current.controller.abort(); prepared.current = null;
        if (target && leaseDuration && adapterRef.current.state().playing) leasedOutput = true;
      } else if (message.type === "ABORT_TRANSFER" || message.type === "TRANSFER_COMPLETE") {
        // A local timeout can start rollback before the server asks for it.
        if (message.type === "ABORT_TRANSFER" && message.resume === undefined && targetRollback?.id === transferId) {
          await targetRollback.completion;
          if (onTransferSocket()) send({ type: "TRANSFER_ROLLED_BACK", transferId });
        }
      } else throw new Error("Invalid or stale playback transfer message");
    };
    const scheduleReconnect = () => {
      window.clearTimeout(reconnect);
      if (closed || pageSuspended) return;
      const delay = Math.min(30_000, 500 * 2 ** Math.min(attempt, 6) + Math.random() * 200);
      attempt++;
      reconnect = window.setTimeout(connect, delay);
    };
    const disconnect = (ws: SessionSocket, code: number, reason: string, closeSocket = true, reconfigured = false) => {
      if (closed || socket.current !== ws) return;
      if (leaseDeadline !== undefined && leaseDeadline <= performance.now()) void pauseOutput();
      socket.current = null;
      abortSocketOperations(!sessionRevoked && code !== 4001 && code !== 4009);
      if (closeSocket) retireSocket(ws, pageSuspended || reconfigured ? 1000 : 4003,
        pageSuspended || reconfigured ? reason : "Reconnecting device control");
      window.clearTimeout(leaseRenewal);
      leaseRenewal = undefined;
      renewals.clear();
      selectedDevice.current = undefined;
      resetPlayback();
      const error = new Error("Device control disconnected. Check playback before retrying.");
      for (const operation of operations.values()) {
        window.clearTimeout(operation.timer); operation.reject(error);
      }
      operations.clear();
      for (const operation of controlWindows.values()) {
        window.clearTimeout(operation.timer);
        operation.waiters.forEach(waiter => waiter.reject(error));
      }
      controlWindows.clear();
      setDevices([]);
      if (pageSuspended) { setStatus("unavailable"); return; }
      if (reconfigured) { attempt = 0; setError(""); connect(); return; }
      if (sessionRevoked || code === 4001 || code === 4009) {
        clearUnavailableWarning();
        setStatus("unavailable"); setError(reason || "Remote session ended"); return;
      }
      setError(error.message);
      setStatus("reconnecting");
      warnUnavailable(`WebSocket ${socketPhase} (${code})${reason ? `: ${reason}` : ""}`);
      scheduleReconnect();
    };
    const warnUnavailable = (reason: string) => {
      lastFailure = reason;
      if (warned || warningTimer !== undefined) return;
      warningTimer = window.setTimeout(() => {
        warningTimer = undefined;
        warned = true;
        console.warn("MusicDeck device control is unavailable. Reconnecting in the background.", lastFailure);
      }, UNAVAILABLE_WARNING_DELAY_MS);
    };
    const armHandshake = (ws: SessionSocket, reason: string) => {
      window.clearTimeout(handshake);
      handshake = window.setTimeout(() => disconnect(ws, 4000, reason), HANDSHAKE_TIMEOUT_MS);
    };
    const connect = () => {
      window.clearTimeout(reconnect);
      reconnect = undefined;
      if (closed || sessionRevoked || pageSuspended || socket.current) return;
      setStatus(attempt ? "reconnecting" : "connecting");
      const url = resolveRemoteSocketUrl();
      if (!url) {
        scheduleReconnect();
        return;
      }
      let ws: SessionSocket;
      try { ws = hasAndroidRemoteSocket() ? new AndroidRemoteSocket(userId, deviceId) : new WebSocket(url); }
      catch {
        setStatus("reconnecting");
        warnUnavailable("Could not open the device control WebSocket");
        scheduleReconnect();
        return;
      }
      socket.current = ws;
      socketPhase = "upgrade";
      commandChain = Promise.resolve();
      connectionLifetime = new AbortController();
      armHandshake(ws, "WebSocket upgrade timed out");
      ws.onopen = () => {
        if (closed) { ws.close(); return; }
        if (socket.current !== ws) return;
        socketPhase = "registration";
        armHandshake(ws, "Device control registration timed out");
        queueDirty.current = true;
        reportedQueue = undefined;
        try {
          const state = registration();
          if (state.playing) reportPlayingOwnership();
          lastPlaying = state.playing;
          lastState = JSON.stringify(state);
          publishState();
        } catch { disconnect(ws, 1006, "Could not register this device"); }
      };
      ws.onmessage = (event) => {
        if (closed || socket.current !== ws) return;
        try {
          const message: unknown = JSON.parse(String(event.data));
          if (!object(message)) throw new Error("Invalid remote payload");
          void handle(message).catch((failure) => {
            if (socket.current === ws) fail(failure);
          });
        } catch (failure) { fail(failure); }
      };
      ws.onerror = () => disconnect(ws, 1006, "");
      ws.onclose = (event) => disconnect(ws, event.code, event.reason, false);
    };
    const reconnectForServerChange = () => {
      window.clearTimeout(reconnect);
      clearUnavailableWarning();
      if (socket.current) {
        releaseSocketOwnership();
        disconnect(socket.current, 1000, "Server connection changed", true, true);
      }
      else connect();
    };
    window.addEventListener(DESKTOP_CONFIG_CHANGED_EVENT, reconnectForServerChange);
    const pageHidden = () => {
      pageSuspended = true;
      window.clearTimeout(reconnect);
      clearUnavailableWarning();
      releaseSocketOwnership();
      if (socket.current) disconnect(socket.current, 1000, "Player view closed");
    };
    const pageShown = () => {
      if (!pageSuspended) return;
      pageSuspended = false;
      attempt = 0;
      connect();
    };
    window.addEventListener("pagehide", pageHidden);
    window.addEventListener("pageshow", pageShown);
    const recoverTransport = () => {
      if (closed || pageSuspended) return;
      const ws = socket.current;
      // WebView can suspend timers while the device is locked.
      if (ws && heartbeatDeadline !== undefined && Date.now() >= heartbeatDeadline) {
        disconnect(ws, 4003, "Device control heartbeat timed out");
      } else if (ws?.readyState === WebSocket.OPEN && leaseGeneration.current && leaseDuration) {
        renewLease();
      }
      // Expedite transient retries without reopening an ended session.
      if (!socket.current && reconnect !== undefined) connect();
    };
    window.addEventListener("online", recoverTransport);
    window.addEventListener("musicdeck:android-network-available", recoverTransport);
    window.addEventListener("musicdeck:android-app-resumed", recoverTransport);
    const publishState = () => {
      if (sessionRevoked || socket.current?.readyState !== WebSocket.OPEN) return;
      const state = adapterRef.current.state();
      if (state.playing && !getVisualActivity() && (leaseDeadline !== undefined || androidLeaseObserved) &&
          adapterRef.current.canFenceBackgroundOutput?.() === false) {
        void pauseOutput();
        return;
      }
      localPlaying = state.playing;
      const claim = state.playing && !lastPlaying && !prepared.current;
      const serialized = JSON.stringify(state);
      const queue = queueDirty.current ? adapterRef.current.queue?.() : undefined;
      const updatedQueue = queue !== reportedQueue ? queue : undefined;
      if (serialized === lastState && !claim && !updatedQueue) {
        queueDirty.current = false;
        retryState = false;
        schedulePositionSample();
        return;
      }
      try {
        const payload = { type: "STATE", state, claim };
        if (state.playing && claim) reportPlayingOwnership();
        // Very large queues can still be followed through the saved account queue.
        const wireQueue = updatedQueue && queueForServer(updatedQueue);
        sendWithOptionalQueue(payload, wireQueue, updatedQueue ? { clear_queue: true } : undefined);
        if (updatedQueue) reportedQueue = updatedQueue;
        queueDirty.current = false;
        lastState = serialized;
        retryState = false;
        if (!prepared.current) lastPlaying = state.playing;
      } catch (failure) {
        retryState = (socket.current?.bufferedAmount ?? 0) > 1024 * 1024;
        fail(failure);
      }
      schedulePositionSample();
    };
    publish.current = publishState;
    const ownsPlayingOutput = () => localPlaying &&
      (!liveSync || (synced?.device_id === deviceId && synced.is_playing));
    const schedulePositionSample = () => {
      window.clearTimeout(positionTimer);
      positionTimer = undefined;
      if (closed || socket.current?.readyState !== WebSocket.OPEN ||
          (!retryState && !ownsPlayingOutput())) return;
      const active = getVisualActivity();
      const delay = retryState || !liveSync
        ? (active ? 1000 : 5000)
        : (active ? 10_000 : 20_000);
      positionTimer = window.setTimeout(publishState, delay);
    };
    // Server WebSocket pings and remote commands are independent of position samples.
    const unsubscribeVisibility = subscribeVisualActivity(() => {
      const visible = getVisualActivity();
      if (leaseDeadline !== undefined && leaseDeadline <= performance.now()) void pauseOutput();
      if (!visible && (leaseDeadline !== undefined || androidLeaseObserved) &&
          adapterRef.current.canFenceBackgroundOutput?.() === false) void pauseOutput();
      if (visible) recoverTransport();
      else if (leaseGeneration.current && leaseDuration && socket.current?.readyState === WebSocket.OPEN) {
        // Renew immediately before browser background timer throttling clamps setTimeout.
        renewLease();
      }
      if (visible && ownsPlayingOutput()) publishState();
      else schedulePositionSample();
    });
    // Let an immediately cleaned-up effect cancel startup before opening a socket.
    reconnect = window.setTimeout(connect, 0);
    return () => {
      closed = true; window.clearTimeout(reconnect); unsubscribeVisibility();
      clearUnavailableWarning();
      publish.current = null;
      window.removeEventListener(DESKTOP_CONFIG_CHANGED_EVENT, reconnectForServerChange);
      window.removeEventListener("pagehide", pageHidden);
      window.removeEventListener("pageshow", pageShown);
      window.removeEventListener("online", recoverTransport);
      window.removeEventListener("musicdeck:android-network-available", recoverTransport);
      window.removeEventListener("musicdeck:android-app-resumed", recoverTransport);
      releaseSocketOwnership();
      clearOwnershipLease();
      adapterRef.current.setPlaybackLeaseDeadline?.(null);
      const ws = socket.current;
      socket.current = null;
      if (ws) retireSocket(ws, 1000, "Account or view closed");
      for (const operation of operations.values()) {
        window.clearTimeout(operation.timer); operation.reject(new Error("Remote session closed"));
      }
      operations.clear(); setDevices([]); setEnabled(false); setBusy(false);
      selectedDevice.current = undefined;
      resetPlayback();
      for (const operation of controlWindows.values()) {
        window.clearTimeout(operation.timer);
        operation.waiters.forEach((waiter) => waiter.reject(new Error("Remote session closed")));
      }
      controlWindows.clear();
    };
  }, [userId, deviceId, registration, send, sendWithOptionalQueue]);
  useEffect(() => {
    if (socket.current?.readyState !== WebSocket.OPEN) return;
    try { registration(); } catch { /* The next connection registers the latest name. */ }
  }, [name, registration]);
  const state = userId ? adapter.state() : null;
  // Track and transport changes are immediate. Only the playing output samples position.
  const transportKey = state ? JSON.stringify([state.current_track, state.playing, state.volume, state.duration_ms]) : "";
  useEffect(() => { queueDirty.current = true; publish.current?.(); }, [adapter.queue]);
  useEffect(() => { publish.current?.(); }, [transportKey]);
  const command = useCallback(async (command: RemoteCommand, targetId?: string) => {
    try {
      if (!userId || account.current !== userId) throw new Error("The remote account changed");
      if (targetId === undefined) {
        const owner = playbackOwner.current;
        if (owner && owner !== deviceId && owner !== selectedDevice.current) {
          throw new Error("The active device is reconnecting.");
        }
        targetId = owner === undefined ? selectedDevice.current : owner ?? undefined;
      }
      const key = `${targetId || "active"}:${command.type}`;
      for (const [queuedKey, operation] of continuous.current) {
        if (queuedKey !== key) operation.send();
      }
      if (command.type !== "SEEK" && command.type !== "SET_VOLUME") {
        const collection = command.type === "PLAY_LIBRARY_TRACKS" || command.type === "PLAY_PLAYLIST";
        await request("COMMAND", { command, targetId }, collection ? 22_000 : undefined);
        return;
      }
      // Continuous controls keep only the latest value in each 80 ms window.
      await new Promise<void>((resolve, reject) => {
        const queued = continuous.current.get(key);
        if (queued) { queued.command = command; queued.waiters.push({ resolve, reject }); return; }
        const dispatch = () => {
          window.clearTimeout(group.timer);
          continuous.current.delete(key);
          void request("COMMAND", { command: group.command, targetId }).then(
            () => group.waiters.forEach((waiter) => waiter.resolve()),
            (failure: unknown) => group.waiters.forEach((waiter) => waiter.reject(failure)),
          );
        };
        const group = { command, waiters: [{ resolve, reject }], send: dispatch, timer: window.setTimeout(dispatch, 80) };
        continuous.current.set(key, group);
      });
    }
    catch (failure) {
      if (account.current === userId) setError(failure instanceof Error ? failure.message : "Remote command failed");
      throw failure;
    }
  }, [deviceId, request, userId]);
  const transfer = useCallback(async (targetId: string) => {
    if (!userId || account.current !== userId) throw new Error("The remote account changed");
    setBusy(true); setError("");
    try { await request("TRANSFER_PLAYBACK", { targetId }); }
    catch (failure) {
      if (account.current === userId) setError(failure instanceof Error ? failure.message : "Playback transfer failed");
      throw failure;
    }
    finally { if (account.current === userId) setBusy(false); }
  }, [request, userId]);
  const enable = useCallback(async () => {
    if (!userId || account.current !== userId) throw new Error("The remote account changed");
    setError("");
    try {
      await adapterRef.current.enable();
      if (account.current !== userId) throw new Error("The remote account changed");
      metadata.current.enabled = true;
      setEnabled(true);
      if (socket.current?.readyState === WebSocket.OPEN) registration();
    }
    catch (failure) {
      if (account.current === userId) setError(failure instanceof Error ? failure.message : "Could not enable playback");
      throw failure;
    }
  }, [registration, userId]);
  const ownerId = playback ? playback.device_id : devices.find(item => item.is_active_player)?.device_id;
  const activeDevice = devices.find(item => item.device_id === ownerId && item.is_active_player) ?? null;
  return { status, deviceId, devices, activeDevice, playback, readPosition, publishPosition,
    ordersCommands: playback !== null,
    isRemote: Boolean(ownerId && ownerId !== deviceId), enabled, busy, error, name,
    enable, command, transfer, rename: (next) => { const value = next.trim(); if (value && value.length <= 80) setName(value); },
    clearError: () => setError("") };
}
