import { AndroidAudioOutput, restoreNativeQueueEntries, type AndroidPlaybackSnapshot } from "./AndroidAudioOutput";
import { PlaybackEngine } from "./PlaybackEngine";
import type { LocalQueue } from "../storage/QueueDatabase";
import { offlineDownloadEngine, type OfflineManifest } from "../storage/OfflineDownloadEngine";
import type { PlayableTrack } from "./types";

const track = (id: string, key: string): PlayableTrack => ({
  key, src: `/api/tracks/${id}/stream?maxBitRate=128`, durationHint: 200,
  nativeMetadata: { title: `Title ${id}`, artist: "Artist", album: "Album",
    artwork: `/api/artwork/${id}?size=360`, track: { id } },
});

function nativePort() {
  type Listener = (this: MessagePort, event: MessageEvent) => void;
  const port = { onmessage: null as Listener | null, postMessage: jest.fn() };
  const push = (value: object) => port.onmessage?.call(port as unknown as MessagePort,
    new MessageEvent("message", { data: JSON.stringify(value) }));
  return { port, push, lastCommand: () => JSON.parse(port.postMessage.mock.calls.at(-1)?.[0] ?? "{}") };
}

function download(id: string) {
  const blob = new Blob(["verified audio"], { type: "audio/mpeg" });
  return {
    key: `listener:${id}`, owner: "listener", track_id: id, trackId: id, track: { id },
    blob, file_size: blob.size, size: blob.size, checksum: "a".repeat(64), status: "verified",
    bitrate: null, quality: "original", downloaded_at: "2026-12-07", content_type: blob.type,
  } satisfies OfflineManifest & { blob: Blob; trackId: string; size: number };
}

beforeEach(() => {
  jest.spyOn(offlineDownloadEngine, "readVerifiedManifest").mockImplementation(async id =>
    offlineDownloadEngine.getSnapshot().tracks.find(item => item.track_id === id && item.status === "verified") ?? null);
});

test("native handoff requires a prepared seekable timeline, waits for the seek to land, and waits through startup buffering", async () => {
  const wire = nativePort();
  const output = new AndroidAudioOutput(wire.port);
  const engine = new PlaybackEngine({ nativeOutput: output, audioContext: null });
  const current = track("one", "q1");
  output.setQueue([current], "listener", "off", "q1");
  const reply = (snapshot: AndroidPlaybackSnapshot) => wire.push({ id: wire.lastCommand().id, snapshot });
  const paused: AndroidPlaybackSnapshot = { key: "q1", owner: "listener", state: "paused", position: 42, duration: 200 };
  const prepared = { ...paused, prepared: true, seekable: true };
  let stateRequested: () => void;
  wire.port.postMessage.mockImplementation(text => {
    if (JSON.parse(text).action === "state") stateRequested();
  });
  const nextStateRequest = () => new Promise<void>(resolve => { stateRequested = resolve; });
  try {
    const loading = engine.load(current, { autoplay: false, startAt: 42 });
    await Promise.resolve();
    reply({ ...paused, prepared: false, seekable: true });
    await loading;
    expect(engine.isReadyForResume()).toBe(false);
    wire.push({ snapshot: { ...prepared, seekable: false } });
    expect(engine.isReadyForResume()).toBe(false);
    await expect(engine.seekAndConfirm(54.125)).rejects.toThrow("not seekable");
    wire.push({ snapshot: prepared });
    expect(engine.isReadyForResume()).toBe(true);

    let landed = false;
    const seeking = engine.seekAndConfirm(54.125).then(() => { landed = true; });
    await Promise.resolve();
    expect(wire.lastCommand()).toMatchObject({ action: "seek", position: 54.125, requireSeekable: true });
    const seekPoll = nextStateRequest();
    reply({ ...prepared, position: 54.125, prepared: false });
    await seekPoll;
    expect(wire.lastCommand()).toMatchObject({ action: "state" });
    expect(landed).toBe(false);
    reply({ ...prepared, position: 54.125 });
    await seeking;

    let started = false;
    const starting = engine.playAndConfirm().then(() => { started = true; });
    await Promise.resolve();
    expect(wire.lastCommand()).toMatchObject({ action: "play" });
    const playPoll = nextStateRequest();
    reply({ ...prepared, position: 54.125, state: "buffering", prepared: false });
    await playPoll;
    expect(wire.lastCommand()).toMatchObject({ action: "state" });
    expect(started).toBe(false);
    reply({ ...prepared, position: 54.125, state: "playing" });
    await starting;
  } finally { engine.destroy(); }
});

test("awaitable Android controls stay pending and surface failed pause, seek and volume replies", async () => {
  const wire = nativePort();
  const output = new AndroidAudioOutput(wire.port);
  const engine = new PlaybackEngine({ nativeOutput: output, audioContext: null });
  const current = track("one", "q1");
  output.setQueue([current], "listener", "off", "q1");
  const playing: AndroidPlaybackSnapshot = { key: "q1", owner: "listener", state: "playing",
    position: 10, duration: 200, prepared: true, seekable: true };
  try {
    const loading = engine.load(current);
    await Promise.resolve();
    wire.push({ id: wire.lastCommand().id, snapshot: playing });
    await loading;
    const controls = [
      { action: "pause", run: () => engine.pauseAndConfirm() },
      { action: "seek", run: () => engine.seekAndConfirm(25) },
      { action: "volume", run: () => engine.setVolumeAndConfirm(.3) },
    ];
    for (const { action, run } of controls) {
      let completed = false;
      const task = run().finally(() => { completed = true; });
      await Promise.resolve();
      expect(wire.lastCommand()).toMatchObject({ action });
      expect(completed).toBe(false);
      wire.push({ id: wire.lastCommand().id, error: `Native ${action} failed` });
      await expect(task).rejects.toThrow(`Native ${action} failed`);
    }
    const pausing = engine.pauseAndConfirm();
    await Promise.resolve();
    expect(engine.getSnapshot().state).toBe("playing");
    wire.push({ id: wire.lastCommand().id, snapshot: { ...playing, state: "paused" } });
    await pausing;
    expect(engine.getSnapshot().state).toBe("paused");
  } finally { engine.destroy(); }
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
});

test("expires a native load and cancels its controller request after eight seconds", async () => {
  jest.useFakeTimers();
  const wire = nativePort();
  const output = new AndroidAudioOutput(wire.port);
  const current = track("one", "q1");
  output.setQueue([current], "listener", "off", "q1");
  const loading = output.load(current, {});
  const failure = loading.catch(error => error);
  await Promise.resolve();
  const command = wire.lastCommand();
  expect(command).toMatchObject({ action: "load", owner: "listener", deadline: Date.now() + 8000 });
  jest.advanceTimersByTime(8000);
  expect(await failure).toEqual(new Error("Android playback did not respond."));
  expect(wire.lastCommand()).toEqual({ action: "cancel", command: command.id });
  wire.push({ id: command.id, snapshot: { key: "q1", owner: "listener", state: "playing", duration: 200, position: 0 } });
  expect(output.getSnapshot().key).toBeNull();
  output.destroy();
});

test("reports an oversized queue without sending it or waiting for the bridge timeout", async () => {
  const wire = nativePort();
  const output = new AndroidAudioOutput(wire.port);
  const source = track("one", "q1");
  const current = { ...source, nativeMetadata: { ...source.nativeMetadata!, title: "x".repeat(16_000_000) } };
  output.setQueue([current], "listener", "off", "q1");
  await expect(output.load(current, {})).rejects.toThrow("The Android playback queue is too large to send.");
  expect(wire.port.postMessage).not.toHaveBeenCalled();
  output.destroy();
});

test("flushes edits and repeat settings after a load, then reconciles if Android advances first", async () => {
  const wire = nativePort();
  const output = new AndroidAudioOutput(wire.port);
  const first = track("one", "q1");
  const next = track("two", "q2");
  const moved = { ...track("three", "q3"), unshuffledIndex: 7 };
  const context = { context: { type: "playlist", id: "p1", name: "Mix", coverArt: null }, shuffle: true,
    shuffleMode: "smart" as const, shuffleSeed: 42, albumAware: false };
  output.setQueue([first, next], "listener", "off", "q1");
  const loading = output.load(first, {});
  await Promise.resolve();
  const initial = wire.lastCommand();
  output.setQueue([first, next, moved], "listener", "all", "q1", context);
  expect(wire.port.postMessage).toHaveBeenCalledTimes(1);
  wire.push({ id: initial.id, snapshot: { key: "q1", owner: "listener", state: "playing", duration: 200, position: 3 } });
  await loading;
  const update = wire.lastCommand();
  expect(update).toMatchObject({ action: "queue", key: "q1", repeat: "all", owner: "listener", context,
    items: [{ key: "q1" }, { key: "q2" }, { key: "q3", unshuffledIndex: 7 }] });
  wire.push({ id: update.id, snapshot: { key: "q2", owner: "listener", state: "playing", duration: 200, position: 4, queueApplied: false } });
  for (let turn = 0; turn < 8; turn++) await Promise.resolve();
  expect(output.getSnapshot().key).toBe("q2");
  expect(wire.lastCommand()).toMatchObject({ action: "queue", key: "q2", repeat: "all" });
  wire.push({ id: wire.lastCommand().id, snapshot: { key: "q2", owner: "listener", state: "playing", duration: 200, position: 4, queueApplied: true } });
  for (let turn = 0; turn < 8; turn++) await Promise.resolve();
  output.destroy();
});

test("keeps the active output attached until Android confirms Stop, including on failure", async () => {
  const wire = nativePort();
  const output = new AndroidAudioOutput(wire.port);
  const engine = new PlaybackEngine({ nativeOutput: output, audioContext: null });
  const current = track("one", "q1");
  output.setQueue([current], "listener", "off", "q1");
  const loading = engine.load(current);
  await Promise.resolve();
  wire.push({ id: wire.lastCommand().id, snapshot: { key: "q1", owner: "listener", state: "playing", position: 5, duration: 20 } });
  await loading;
  const stop = engine.stopNativePlayback();
  const failed = stop?.catch(error => error);
  await Promise.resolve();
  expect(wire.lastCommand()).toMatchObject({ action: "stop", owner: "listener" });
  expect(engine.isNativeOutput).toBe(true);
  wire.push({ id: wire.lastCommand().id, error: "Cannot stop" });
  expect(await failed).toEqual(new Error("Cannot stop"));
  expect(engine.getSnapshot().key).toBe("q1");
  const retry = engine.stopNativePlayback();
  await Promise.resolve();
  wire.push({ id: wire.lastCommand().id, snapshot: { key: null, owner: "listener", state: "idle", position: 0, duration: 0 } });
  await retry;
  expect(engine.isNativeOutput).toBe(false);
  engine.destroy();
});

test("sends settings and sleep to Android, picks allowed artwork, and blocks unsupported seeking", async () => {
  const wire = nativePort();
  const output = new AndroidAudioOutput(wire.port);
  const engine = new PlaybackEngine({ nativeOutput: output, transitionMode: "crossfade", crossfadeSeconds: 6, audioContext: null });
  const source = track("one", "q1");
  const current = { ...source, gain: 1.4, trimStart: 2, silenceTrim: { leading: 2, trailing: 4 },
    nativeMetadata: { ...source.nativeMetadata!, artwork: "https://artwork.invalid/cover.png",
      artworkCandidates: ["/assets/cover.png", "/api/albums/alpha/artwork?size=360",
        "/api/artwork/one?size=360", "/api/metadata/album-artwork?artist=Artist&album=Album"] } };
  output.setQueue([current], "listener", "off", "q1");
  const loading = engine.load(current);
  await Promise.resolve();
  expect(wire.lastCommand()).toMatchObject({ action: "load", settings: { mode: "crossfade", seconds: 6 },
    items: [{ gain: 1.4, start: 2, silence: { trailing: 4 }, metadata: {
      artwork: `${window.location.origin}/api/albums/alpha/artwork?size=360`,
      artworkCandidates: [`${window.location.origin}/api/albums/alpha/artwork?size=360`, `${window.location.origin}/api/artwork/one?size=360`,
        `${window.location.origin}/api/metadata/album-artwork?artist=Artist&album=Album`],
    } }] });
  const snapshot = { key: "q1", owner: "listener", state: "playing", duration: 200, position: 2, seekable: false };
  wire.push({ id: wire.lastCommand().id, snapshot });
  await loading;
  engine.seek(25);
  expect(engine.getSnapshot().seekable).toBe(false);
  expect(wire.port.postMessage).toHaveBeenCalledTimes(1);
  engine.startSleepTimer("track");
  await Promise.resolve();
  expect(wire.lastCommand()).toMatchObject({ action: "sleep", owner: "listener", plan: { mode: "track", keys: ["q1"] } });
  wire.push({ id: wire.lastCommand().id, snapshot: { ...snapshot, sleep: { plan: { mode: "track", keys: ["q1"] }, fading: false } } });
  for (let turn = 0; turn < 6; turn++) await Promise.resolve();
  expect(engine.sleepTimer.getSnapshot()).toMatchObject({ status: "armed", mode: "track" });
  engine.destroy();
});

test("sends the ordered queue and syncs the engine when Android advances without a web load", async () => {
  const wire = nativePort();
  const output = new AndroidAudioOutput(wire.port);
  const engine = new PlaybackEngine({ nativeOutput: output, audioContext: null });
  const current = track("one", "q1");
  const next = track("two", "q2");
  const played = jest.fn();
  const ended = jest.fn();
  engine.on("nativeTrackChange", played);
  engine.on("trackEnd", ended);
  output.setQueue([current, next], "listener", "all", "q1");

  const loading = engine.load(current, { startAt: 27 });
  await Promise.resolve();
  const command = wire.lastCommand();
  expect(command).toMatchObject({ action: "load", key: "q1", position: 27, repeat: "all", owner: "listener",
    items: [{ key: "q1", duration: 200, metadata: { title: "Title one", artist: "Artist", album: "Album" } },
      { key: "q2", metadata: { artwork: `${window.location.origin}/api/artwork/two?size=360` } }] });
  expect(command.items[1].src).toBe(`${window.location.origin}/api/tracks/two/stream?maxBitRate=128`);
  wire.push({ id: command.id, snapshot: { key: "q1", owner: "listener", state: "playing", duration: 200, position: 27 } });
  await loading;

  wire.push({ snapshot: { key: "q2", owner: "listener", state: "playing", duration: 200, position: 4 } });
  expect(played).toHaveBeenCalledWith({ key: "q2", state: "playing" });
  expect(engine.getSnapshot()).toMatchObject({ key: "q2", position: 4, duration: 200, state: "playing" });
  expect(ended).not.toHaveBeenCalled();
  expect(wire.port.postMessage).toHaveBeenCalledTimes(1);
  engine.destroy();
  expect(wire.lastCommand()).toEqual({ action: "unsubscribe", owner: "listener" });
});

test("restores native state only for the matching account and preserves the position", async () => {
  const wire = nativePort();
  const output = new AndroidAudioOutput(wire.port);
  const current = track("one", "q1");
  const snapshot = { owner: "listener", key: "q1", state: "paused", position: 58, duration: 200,
    items: [{ key: "q1", src: current.src, metadata: current.nativeMetadata }], repeat: "one" };
  output.setQueue([], "listener", "off", null);
  const wrongAccount = output.restore("different-account");
  await Promise.resolve();
  wire.push({ id: wire.lastCommand().id, snapshot });
  await expect(wrongAccount).resolves.toBeNull();

  const match = output.restore("listener");
  await Promise.resolve();
  wire.push({ id: wire.lastCommand().id, snapshot });
  const restored = await match;
  expect(restored).toMatchObject(snapshot);
  if (!restored) throw new Error("Native snapshot missing");
  expect(output.adopt(restored, "different-account")).toBe(false);
  expect(output.adopt(restored, "listener")).toBe(true);
  expect(output.getSnapshot().position).toBe(58);
  expect(output.trackFor("q1")?.nativeMetadata?.title).toBe("Title one");
  output.destroy();
});

test("requires a prepared local file for downloaded-only tracks and rejects cross-origin streams", () => {
  const wire = nativePort();
  const output = new AndroidAudioOutput(wire.port);
  const current = track("one", "q1");
  output.setQueue([current], "listener", "off", "q1");
  expect(output.canPlay(current)).toBe(true);
  expect(output.canPlay({ ...current, offlineOnly: true })).toBe(false);
  expect(output.canPlay({ ...current, src: "https://elsewhere.invalid/api/tracks/one/stream" })).toBe(false);
  expect(output.canPlay({ ...current, src: "/api/auth/session" })).toBe(false);
  output.destroy();
});

test.each([true, false])("prefers native local playback when navigator.onLine is %s and keeps it seekable", async online => {
  const wire = nativePort();
  const offline = nativePort();
  const saved = download("one");
  jest.spyOn(offlineDownloadEngine, "getSnapshot").mockReturnValue({ tracks: [saved], jobs: [], collections: [], error: null });
  const cover = online ? undefined : new Blob(["saved cover"], { type: "image/png" });
  jest.spyOn(offlineDownloadEngine, "readVerifiedTrack").mockResolvedValue({ ...saved, artwork: cover });
  const webUrl = jest.spyOn(offlineDownloadEngine, "localPlaybackUrl");
  Object.defineProperty(navigator, "onLine", { configurable: true, value: online });
  let finishArtwork!: (request: { id: number; data: string }) => void;
  const artworkRequested = new Promise<{ id: number; data: string }>(resolve => { finishArtwork = resolve; });
  offline.port.postMessage.mockImplementation(text => {
    const request = JSON.parse(text);
    if (request.action === "artwork") { finishArtwork(request); return; }
    offline.push({ id: request.id, ready: request.action === "commit" });
  });
  const events: string[] = [];
  wire.port.postMessage.mockImplementation(text => {
    const request = JSON.parse(text);
    events.push(request.action);
    wire.push({ id: request.id, snapshot: { key: "q1", owner: "listener", state: "playing", duration: 200, position: request.position } });
  });
  const output = new AndroidAudioOutput(wire.port, offline.port);
  const engine = new PlaybackEngine({ nativeOutput: output, audioContext: null });
  const current = { ...track("one", "q1"), offlineTrackId: "one", offlineOnly: !online };
  output.setQueue([current], "listener", "off", "q1");
  try {
    await engine.load(current, { startAt: 27 });
    const staged = offline.port.postMessage.mock.calls.map(([text]) => JSON.parse(text));
    expect(staged.slice(0, 4).map(request => request.action)).toEqual(["probe", "begin", "write", "commit"]);
    expect(wire.lastCommand()).toMatchObject({ action: "load", position: 27, items: [{
      key: "q1", local: { checksum: saved.checksum, size: saved.blob.size },
      src: online ? `${window.location.origin}${current.src}` : null,
    }] });
    const seeked = new Promise<number>(resolve => engine.on("timeUpdate", ({ position }) => resolve(position)));
    engine.seek(83);
    await expect(seeked).resolves.toBe(83);
    expect(webUrl).not.toHaveBeenCalled();
    expect(events).toEqual(["load", "seek"]);
    if (cover) {
      const artwork = await artworkRequested;
      expect(artwork).toMatchObject({
        owner: "listener", trackId: "one", reference: { checksum: saved.checksum, size: saved.size }, data: btoa("saved cover"),
      });
      offline.push({ id: artwork.id, ready: true });
    }
  } finally { engine.destroy(); }
});

test("reuses a verified native copy without reading or transferring the audio blob", async () => {
  const wire = nativePort();
  const offline = nativePort();
  const saved = download("one");
  jest.spyOn(offlineDownloadEngine, "getSnapshot").mockReturnValue({ tracks: [saved], jobs: [], collections: [], error: null });
  const read = jest.spyOn(offlineDownloadEngine, "readVerifiedTrack");
  jest.spyOn(offlineDownloadEngine, "readPlaybackArtwork").mockResolvedValue(undefined);
  offline.port.postMessage.mockImplementation(text => offline.push({ id: JSON.parse(text).id, ready: true }));
  const output = new AndroidAudioOutput(wire.port, offline.port);
  const current = { ...track("one", "q1"), offlineTrackId: "one", offlineOnly: true };
  output.setQueue([current], "listener", "off", "q1");
  try {
    await expect(output.prepareDownload(current, () => true)).resolves.toBe(true);
    await expect(output.prepareDownload(current, () => true)).resolves.toBe(true);
    expect(offline.port.postMessage.mock.calls.map(([text]) => JSON.parse(text).action)).toEqual(["probe", "probe"]);
    expect(read).not.toHaveBeenCalled();
    expect(output.canPlay(current)).toBe(true);
  } finally { output.destroy(); }
});

test("warms the next offline track in the same native queue without restarting the current track", async () => {
  const wire = nativePort();
  const offline = nativePort();
  const saved = [download("one"), download("two")];
  jest.spyOn(offlineDownloadEngine, "getSnapshot").mockReturnValue({ tracks: saved, jobs: [], collections: [], error: null });
  jest.spyOn(offlineDownloadEngine, "readVerifiedTrack").mockImplementation(async id => saved.find(item => item.track_id === id) ?? null);
  offline.port.postMessage.mockImplementation(text => offline.push({ id: JSON.parse(text).id, ready: true }));
  const output = new AndroidAudioOutput(wire.port, offline.port);
  const engine = new PlaybackEngine({ nativeOutput: output, audioContext: null });
  const queue = saved.map((item, index) => ({ ...track(item.track_id, `q${index + 1}`), offlineTrackId: item.track_id, offlineOnly: true }));
  output.setQueue(queue, "listener", "off", "q1");
  let updated!: (value: object) => void;
  const warmed = new Promise<object>(resolve => { updated = resolve; });
  wire.port.postMessage.mockImplementation(text => {
    const request = JSON.parse(text);
    wire.push({ id: request.id, snapshot: { key: "q1", owner: "listener", state: "playing", duration: 200, position: 14 } });
    if (request.action === "queue") updated(request);
  });
  try {
    await engine.load(queue[0], { startAt: 14 });
    expect(JSON.parse(wire.port.postMessage.mock.calls[0][0])).toMatchObject({
      action: "load", queueOrder: ["q1", "q2"], unpreparedEntries: [{ entryId: "q2", track: { id: "two" } }],
    });
    await expect(warmed).resolves.toMatchObject({ action: "queue", items: [
      { key: "q1", src: null, local: { size: saved[0].size } }, { key: "q2", src: null, local: { size: saved[1].size } },
    ] });
    expect(wire.port.postMessage.mock.calls.map(([text]) => JSON.parse(text).action)).toEqual(["load", "queue"]);
    expect(engine.getSnapshot()).toMatchObject({ key: "q1", position: 14 });
  } finally { engine.destroy(); }
});

test("restores and prepares the full native queue when the saved queue is missing or stale", async () => {
  const wire = nativePort();
  const offline = nativePort();
  const downloads = [download("one"), { ...download("two"), checksum: "b".repeat(64) }];
  jest.spyOn(offlineDownloadEngine, "getSnapshot").mockReturnValue({ tracks: downloads, jobs: [], collections: [], error: null });
  jest.spyOn(offlineDownloadEngine, "readVerifiedTrack").mockImplementation(async id => downloads.find(item => item.track_id === id) ?? null);
  offline.port.postMessage.mockImplementation(text => offline.push({ id: JSON.parse(text).id, ready: true }));
  const snapshot: AndroidPlaybackSnapshot = { owner: "listener", key: "q2", state: "playing", duration: 200, position: 58,
    queueOrder: ["q1", "q2"], offlineKeys: ["q1", "q2"],
    unpreparedEntries: [{ entryId: "q1", track: { id: "one", title: "Native title" }, unshuffledIndex: 1 }],
    items: [{
      key: "q2", src: null, offlineTrackId: "two", metadata: track("two", "q2").nativeMetadata!,
      local: { checksum: downloads[1].checksum, size: downloads[1].size },
    }] };
  const saved: LocalQueue = {
    content: { version: 2, entries: [{ entryId: "old", track: { id: "old" } }, { entryId: "q2", track: { id: "two" } }] },
    head: { owner: "listener", contentKey: "download-queue", sequence: 1, updatedAt: 0, checkpoint: {
      index: 0, position: 3, repeatOne: false, shuffle: false, shuffleSeed: null, shuffleMode: "standard",
      albumAware: false, volume: 1, wasPlaying: true, context: null, capturedAt: 0,
    } },
    serialized: "", timing: { ioMs: 0, decodeMs: 0 },
  };
  const entries = restoreNativeQueueEntries(snapshot, null);
  expect(entries).toMatchObject([
    { entryId: "q1", track: { id: "one", title: "Native title", offlineOnly: true }, unshuffledIndex: 1 },
    { entryId: "q2", track: { id: "two", offlineOnly: true } },
  ]);
  expect(restoreNativeQueueEntries(snapshot, saved)).toEqual(entries);
  const legacySnapshot = { ...snapshot, unpreparedEntries: undefined };
  const partiallySaved: LocalQueue = { ...saved, content: { version: 2, entries: [entries[0], ...saved.content.entries] } };
  expect(restoreNativeQueueEntries(legacySnapshot, partiallySaved).map(entry => entry.entryId)).toEqual(["q1", "q2"]);
  expect(restoreNativeQueueEntries(legacySnapshot, {
    ...partiallySaved, head: { ...saved.head, owner: "someone-else" },
  }).map(entry => entry.entryId)).toEqual(["q2"]);
  expect(restoreNativeQueueEntries(legacySnapshot, {
    ...partiallySaved, content: { version: 2, entries: [entries[0], { entryId: "q2", track: { id: "another-track" } }] },
  }).map(entry => entry.entryId)).toEqual(["q2"]);

  const output = new AndroidAudioOutput(wire.port, offline.port);
  output.bindOwner("listener");
  expect(output.adopt(snapshot, "listener")).toBe(true);
  const warmed = new Promise<object>(resolve => {
    wire.port.postMessage.mockImplementation(text => {
      const request = JSON.parse(text);
      wire.push({ id: request.id, snapshot });
      if (request.action === "queue" && request.items.length === 2) resolve(request);
    });
  });
  try {
    output.setQueue(entries.map(({ entryId, track: entry }) => ({
      ...track(entry.id, entryId), offlineTrackId: entry.id, offlineOnly: true,
    })), "listener", "off", "q2");
    await expect(warmed).resolves.toMatchObject({ action: "queue", key: "q2", queueOrder: ["q1", "q2"],
      items: [{ key: "q1", src: null }, { key: "q2", src: null }] });
    expect(output.getSnapshot()).toMatchObject({ key: "q2", position: 58 });
    expect(wire.port.postMessage.mock.calls.map(([text]) => JSON.parse(text).action)).not.toContain("load");
  } finally { output.destroy(); }
});

test("streams an eligible track when its saved copy fails verification and passes its original fallback", async () => {
  const wire = nativePort();
  const offline = nativePort();
  const saved = download("one");
  jest.spyOn(offlineDownloadEngine, "getSnapshot").mockReturnValue({ tracks: [saved], jobs: [], collections: [], error: null });
  jest.spyOn(offlineDownloadEngine, "readVerifiedTrack").mockResolvedValue(null);
  jest.spyOn(offlineDownloadEngine, "localPlaybackUrl").mockResolvedValue(null);
  const original = track("one", "q1");
  offline.port.postMessage.mockImplementation(text => offline.push({ id: JSON.parse(text).id, ready: false }));
  const current = { ...original, src: `/api/playback/normalized/${"b".repeat(64)}`, offlineTrackId: "one",
    nativeFallback: { src: original.src, gain: 0.75 } };
  const output = new AndroidAudioOutput(wire.port, offline.port);
  const engine = new PlaybackEngine({ nativeOutput: output, audioContext: null });
  output.setQueue([current], "listener", "off", "q1");
  wire.port.postMessage.mockImplementation(text => wire.push({ id: JSON.parse(text).id,
    snapshot: { key: "q1", owner: "listener", state: "playing", duration: 200, position: 27 } }));
  try {
    await engine.load(current, { startAt: 27 });
    expect(offline.lastCommand().action).toBe("probe");
    expect(wire.lastCommand()).toMatchObject({ action: "load", position: 27, items: [{
      src: `${window.location.origin}${current.src}`,
      fallback: { src: `${window.location.origin}${original.src}`, gain: 0.75 },
    }] });
    expect(wire.lastCommand().items[0].local).toBeUndefined();
  } finally { engine.destroy(); }
});

test("serializes pause and seek behind a native load and clears the active item on stop", async () => {
  const wire = nativePort();
  const output = new AndroidAudioOutput(wire.port);
  const current = track("one", "q1");
  output.setQueue([current], "listener", "off", "q1");
  const loaded = { key: "q1", owner: "listener", state: "playing", position: 0, duration: 200 };
  const loading = output.load(current, {});
  const pausing = output.pause();
  await Promise.resolve();
  expect(wire.port.postMessage).toHaveBeenCalledTimes(1);
  wire.push({ id: wire.lastCommand().id, snapshot: loaded });
  await loading;
  expect(wire.lastCommand()).toMatchObject({ action: "pause" });
  wire.push({ id: wire.lastCommand().id, snapshot: { ...loaded, state: "paused" } });
  await pausing;
  expect(output.getSnapshot().state).toBe("paused");

  const seeking = output.seek(105);
  await Promise.resolve();
  expect(wire.lastCommand()).toMatchObject({ action: "seek", position: 105 });
  wire.push({ id: wire.lastCommand().id, snapshot: { ...loaded, state: "paused", position: 105 } });
  await seeking;
  expect(output.getSnapshot().position).toBe(105);

  const stopping = output.stop();
  await Promise.resolve();
  expect(wire.lastCommand()).toMatchObject({ action: "stop" });
  wire.push({ id: wire.lastCommand().id, snapshot: { key: null, state: "idle", position: 0, duration: 0 } });
  await stopping;
  expect(output.getSnapshot()).toMatchObject({ key: null, state: "idle" });
  output.destroy();
});
