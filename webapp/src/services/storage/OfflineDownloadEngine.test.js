import { IDBFactory } from "fake-indexeddb";
import { waitFor } from "@testing-library/react";
import { OfflineDownloadEngine, checksumBlob, permitsAutomaticDownload } from "./OfflineDownloadEngine";
import { downloadKey, downloadTransaction, listDownloads, readDownload } from "./offlineDatabase";
import { cachedOfflineArtwork } from "./offlineArtwork";
import { ANDROID_APP_RESUMED_EVENT, resetNetworkResumeTrackingForTests } from "../networkResume";

// Use real platform Blobs/streams and a transactional IndexedDB implementation.
const platform = require("vm").runInThisContext("({ Blob, Response, ReadableStream, structuredClone, crypto })");
const instances = [];
const track = { id: "one", title: "Offline song", albumId: "album", source: { kind: "library" } };
function engine() { const instance = new OfflineDownloadEngine(); instances.push(instance); return instance; }
function response(body = "audio", status = 200, headers = {}) {
  return new platform.Response(body, { status, headers: { "content-type": "audio/mpeg", "content-length": String(body.length), ...headers } });
}
beforeEach(() => {
  Object.defineProperty(global, "indexedDB", { configurable: true, value: new IDBFactory() });
  Object.defineProperty(global, "Blob", { configurable: true, value: platform.Blob });
  Object.defineProperty(global, "structuredClone", { configurable: true, value: platform.structuredClone });
  Object.defineProperty(global, "crypto", { configurable: true, value: platform.crypto });
  Object.defineProperty(global, "BroadcastChannel", { configurable: true, value: undefined });
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  Object.defineProperty(navigator, "connection", { configurable: true, value: { type: "wifi" } });
  URL.createObjectURL = jest.fn(() => "blob:offline-audio"); URL.revokeObjectURL = jest.fn();
  global.fetch = jest.fn(async () => response());
});
afterEach(async () => {
  for (const instance of instances.splice(0)) { await instance.activate(null, false); await instance.drain(); }
  delete window.__MUSICDECK_DESKTOP__;
  delete window.__TAURI__;
  delete window.musicdeckAndroidDownloads;
  resetNetworkResumeTrackingForTests();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  jest.restoreAllMocks();
});

test("commits the complete blob and checksum manifest, then removes the queue job", async () => {
  const instance = engine(); await instance.activate("alice");
  await instance.enqueueDownload(track, "192kbps"); await instance.drain();
  const record = await instance.readVerifiedTrack("one");
  expect(await record.blob.text()).toBe("audio");
  expect(record).toMatchObject({ track_id: "one", file_size: 5, bitrate: null, status: "verified", checksum: await checksumBlob(new Blob(["audio"])) });
  expect(instance.getSnapshot().jobs).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("reuses verified browser audio on replay and verifies again after a manifest change", async () => {
  const instance = engine();
  await instance.activate("alice");
  await instance.enqueueDownload(track);
  await instance.drain();
  const verify = jest.spyOn(instance, "readVerifiedTrack");
  expect(await instance.localPlaybackUrl("one")).toBe("blob:offline-audio");
  expect(await instance.localPlaybackUrl("one")).toBe("blob:offline-audio");
  expect(verify).toHaveBeenCalledTimes(1);
  const key = downloadKey("alice", "one");
  const manifest = await readDownload("manifest", key);
  await downloadTransaction(["manifest"], "readwrite", tx => {
    tx.objectStore("manifest").put({ ...manifest, downloaded_at: "2026-01-01T00:00:00Z" });
  });
  await instance.localPlaybackUrl("one");
  expect(verify).toHaveBeenCalledTimes(2);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:offline-audio");
  await instance.verifyIntegrity();
  expect(verify).toHaveBeenCalledTimes(3);
});

test("desktop replay reuses verified bytes and detects a changed native file", async () => {
  let version = "first";
  let bytes;
  const invoke = jest.fn(async (command, args) => {
    if (command === "desktop_offline_location") return { supported: true, directory: "library" };
    if (command === "desktop_write_offline_file") {
      bytes = args.slice().buffer;
      return { folderId: "library", fileId: "one" };
    }
    if (command === "desktop_offline_file_version") return version;
    if (command === "desktop_read_offline_file") return bytes;
  });
  window.__MUSICDECK_DESKTOP__ = true;
  window.__TAURI__ = { core: { invoke } };
  const instance = engine();
  await instance.activate("alice");
  await instance.enqueueDownload(track);
  await instance.drain();
  const reads = () => invoke.mock.calls.filter(([command]) => command === "desktop_read_offline_file");
  expect(await instance.localPlaybackUrl("one")).toBe("blob:offline-audio");
  expect(await instance.localPlaybackUrl("one")).toBe("blob:offline-audio");
  expect(reads()).toHaveLength(1);

  version = "modified";
  bytes = await new Blob(["wrong"]).arrayBuffer();
  expect(await instance.localPlaybackUrl("one")).toBeNull();
  expect(reads()).toHaveLength(2);
  expect(instance.getSnapshot().tracks[0].status).toBe("corrupt");
});

test("stores album lookup artwork with an Android download after its primary cover fails", async () => {
  jest.spyOn(navigator, "userAgent", "get").mockReturnValue("MusicDeckAndroid");
  fetch.mockResolvedValueOnce(response())
    .mockResolvedValueOnce(response("missing", 404))
    .mockResolvedValueOnce(response("cover", 200, { "content-type": "image/jpeg" }));
  const instance = engine();
  await instance.activate("alice");
  await instance.enqueueDownload({ ...track, artist: "A & B", album: "Record", coverArt: "missing" });
  await instance.drain();
  expect(fetch.mock.calls.slice(1).map(([url]) => url)).toEqual([
    `${window.location.origin}/api/artwork/missing?size=360`,
    `${window.location.origin}/api/metadata/album-artwork?artist=A+%26+B&album=Record`,
  ]);
  fetch.mockClear();
  await instance.activate(null, false);
  const reopened = engine();
  await reopened.activate("alice", false);
  const record = await reopened.readVerifiedTrack("one");
  expect(record.artwork.type).toBe("image/jpeg");
  expect(await record.artwork.text()).toBe("cover");
  expect(fetch).not.toHaveBeenCalled();
});

test("does not substitute a different album's cached lookup artwork", async () => {
  const match = jest.fn(async (_url, options) => options?.ignoreSearch ? response("wrong", 200, { "content-type": "image/jpeg" }) : undefined);
  Object.defineProperty(global, "caches", { configurable: true, value: {
    has: async () => true, open: async () => ({ match }),
  } });
  try {
    const url = `${window.location.origin}/api/metadata/album-artwork?artist=A&album=Record`;
    await expect(cachedOfflineArtwork("alice", [url])).resolves.toBeUndefined();
    expect(match.mock.calls).toEqual([[url]]);
  } finally { delete global.caches; }
});
test("records the actual source separately from the requested bitrate cap", async () => {
  fetch.mockResolvedValue(response("audio", 200, {
    "content-type": "audio/mp4", "x-musicdeck-download-mode": "original",
    "x-musicdeck-source-audio": JSON.stringify({ codec: "aac", container: "m4a", bitrateKbps: 128 }),
  }));
  const instance = engine(); await instance.activate("alice");
  await instance.enqueueDownload(track, "320kbps"); await instance.drain();
  expect(fetch.mock.calls[0][0]).toBe("/api/tracks/one/stream?maxBitRate=320&deviceDownload=1");
  expect(await instance.readVerifiedTrack("one")).toMatchObject({
    bitrate: 128, processing: "original", sourceAudio: { codec: "aac", bitrateKbps: 128 },
  });
});

test("stores desktop downloads in the current folder and keeps earlier copies playable", async () => {
  const native = new Map();
  let directory = null;
  const invoke = jest.fn(async (command, args) => {
    if (command === "desktop_offline_location") return { supported: true, directory };
    if (command === "desktop_write_offline_file") {
      const file = { folderId: directory, fileId: String(native.size + 1) };
      native.set(file.fileId, args.slice().buffer);
      return file;
    }
    if (command === "desktop_read_offline_file") return native.get(args.file.fileId);
    if (command === "desktop_remove_offline_file") native.delete(args.file.fileId);
  });
  window.__MUSICDECK_DESKTOP__ = true;
  window.__TAURI__ = { core: { invoke } };
  const instance = engine();
  await instance.activate("alice");
  await instance.enqueueDownload(track);
  await instance.drain();

  directory = "first";
  await instance.enqueueDownload({ ...track, id: "two" });
  await instance.drain();
  directory = "second";
  await instance.enqueueDownload({ ...track, id: "three" });
  await instance.drain();

  const media = await listDownloads("media", "alice");
  expect(media.find(item => item.key === downloadKey("alice", "one")).blob.size).toBe(5);
  expect(media.find(item => item.key === downloadKey("alice", "two"))).toEqual({
    key: downloadKey("alice", "two"), owner: "alice", desktopFile: { folderId: "first", fileId: "1" },
  });
  expect(await (await instance.readVerifiedTrack("two")).blob.text()).toBe("audio");
  expect(await instance.localPlaybackUrl("three")).toBe("blob:offline-audio");
  expect(await instance.purgeAll()).toBe(3);
  expect(native.size).toBe(0);
  expect(await listDownloads("media", "alice")).toEqual([]);
});
test("Original stores genuine FLAC bytes without asking for a transcode", async () => {
  fetch.mockResolvedValue(response("fLaC", 200, {
    "content-type": "audio/flac", "x-musicdeck-download-mode": "original",
    "x-musicdeck-source-audio": JSON.stringify({ codec: "flac", container: "flac", bitrateKbps: 1100, bitDepth: 24 }),
  }));
  const instance = engine(); await instance.activate("alice");
  await instance.enqueueDownload(track, "original"); await instance.drain();
  expect(fetch.mock.calls[0][0]).toBe("/api/tracks/one/stream?deviceDownload=1");
  const record = await instance.readVerifiedTrack("one");
  expect(await record.blob.text()).toBe("fLaC");
  expect(record).toMatchObject({ processing: "original", bitrate: 1100, sourceAudio: { codec: "flac", bitDepth: 24 } });
});
test("queues a batch atomically, validates every ID before writing, and deduplicates repeated tracks", async () => {
  const instance = engine(); await instance.activate("alice", false);
  await expect(instance.enqueueDownloads([track, { id: "" }])).rejects.toThrow("track ID");
  expect(await listDownloads("queue", "alice")).toHaveLength(0);
  await instance.enqueueDownloads([track, { ...track, id: "two" }, track], "192kbps");
  const queued = await listDownloads("queue", "alice");
  expect(queued.map((item) => item.track.id).sort()).toEqual(["one", "two"]);
  expect(queued.every((item) => item.quality === "192kbps" && item.state === "queued")).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
});

test("an aborted media/manifest transaction publishes neither record", async () => {
  const key = downloadKey("alice", "one");
  await expect(downloadTransaction(["media", "manifest"], "readwrite", (tx) => {
    tx.objectStore("media").put({ key, owner: "alice", blob: new Blob(["audio"]) });
    tx.objectStore("manifest").put({ key, owner: "alice", track_id: "one" });
    tx.abort();
  })).rejects.toThrow();
  expect(await readDownload("media", key)).toBeUndefined();
  expect(await readDownload("manifest", key)).toBeUndefined();
});

test("cancellation during a request cannot resurrect audio or its queue entry", async () => {
  fetch.mockImplementation((_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")))));
  const instance = engine(); await instance.activate("alice"); await instance.enqueueDownload(track);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  await instance.cancelDownload("one"); await instance.drain();
  expect(await listDownloads("queue", "alice")).toEqual([]);
  expect(await listDownloads("manifest", "alice")).toEqual([]);
  expect(await listDownloads("media", "alice")).toEqual([]);
});

test("reopens a persistent queue and plays its saved file with the network disabled", async () => {
  const first = engine(); await first.activate("alice", false); await first.enqueueDownload(track);
  expect(fetch).not.toHaveBeenCalled(); await first.activate(null, false);
  const reopened = engine(); await reopened.activate("alice"); await reopened.drain();
  Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
  fetch.mockClear();
  expect(await reopened.localPlaybackUrl("one")).toBe("blob:offline-audio");
  expect(fetch).not.toHaveBeenCalled();
  await reopened.activate("bob", false);
  expect(await reopened.readVerifiedTrack("one")).toBeNull();
  expect(reopened.getSnapshot().tracks).toEqual([]);
});

test("two tabs lease a queued track so only one network download runs", async () => {
  const first = engine(), second = engine();
  await first.activate("alice", false); await second.activate("alice", false);
  await first.enqueueDownload(track);
  await Promise.all([first.activate("alice"), second.activate("alice")]);
  await Promise.all([first.drain(), second.drain()]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await first.readVerifiedTrack("one")).not.toBeNull();
});

test("detects same-size corruption using SHA-256 and retains a repairable manifest", async () => {
  const instance = engine(); await instance.activate("alice"); await instance.enqueueDownload(track); await instance.drain();
  const key = downloadKey("alice", "one");
  await downloadTransaction(["media"], "readwrite", (tx) => { tx.objectStore("media").put({ key, owner: "alice", blob: new Blob(["spoof"]) }); });
  expect(await instance.readVerifiedTrack("one")).toBeNull();
  expect((await readDownload("manifest", key)).status).toBe("corrupt");
  expect(await instance.verifyIntegrity()).toEqual({ verified: 0, damaged: 1 });
});

test("resumes a persisted partial blob only with a validated byte range", async () => {
  const instance = engine(); await instance.activate("alice", false); await instance.enqueueDownload(track);
  const key = downloadKey("alice", "one"), job = await readDownload("queue", key);
  await downloadTransaction(["queue"], "readwrite", (tx) => {
    tx.objectStore("queue").put({ ...job, partial: new Blob(["abc"]), received: 3, validator: '"v1"' });
  });
  fetch.mockResolvedValue(response("def", 206, { "content-range": "bytes 3-5/6", etag: '"v1"' }));
  await instance.activate("alice"); await instance.drain();
  expect(fetch.mock.calls[0][1].headers).toMatchObject({ Range: "bytes=3-", "If-Range": '"v1"' });
  expect(await (await instance.readVerifiedTrack("one")).blob.text()).toBe("abcdef");
});

test("rejects HTML responses and never presents them as offline audio", async () => {
  fetch.mockResolvedValue(new platform.Response("<html>login</html>", { headers: { "content-type": "text/html" } }));
  const instance = engine(); await instance.activate("alice"); await instance.enqueueDownload(track); await instance.drain();
  expect(instance.getSnapshot().tracks).toEqual([]);
  expect(instance.getSnapshot().jobs[0]).toMatchObject({ state: "failed", error: "The server returned a non-audio file." });
});

test("does not treat a fast cellular or unknown connection as unmetered", () => {
  Object.defineProperty(navigator, "connection", { configurable: true, value: { type: "cellular", effectiveType: "4g" } });
  expect(permitsAutomaticDownload(true)).toBe(false);
  Object.defineProperty(navigator, "connection", { configurable: true, value: undefined });
  expect(permitsAutomaticDownload()).toBe(false);
  expect(permitsAutomaticDownload(true)).toBe(true);
  Object.defineProperty(navigator, "connection", { configurable: true, value: { type: "wifi", saveData: true } });
  expect(permitsAutomaticDownload(true)).toBe(false);
});

test("persists an entire collection queue and its original order before any network is available", async () => {
  const instance = engine(); await instance.activate("alice", false);
  const second = { ...track, id: "two" };
  await instance.enqueueCollection({ id: "p", kind: "playlist", name: "Road trip", trackIds: ["one", "two", "one", "external"] }, [track, second]);
  expect((await listDownloads("queue", "alice")).map((job) => job.track.id).sort()).toEqual(["one", "two"]);
  expect((await listDownloads("collections", "alice"))[0].trackIds).toEqual(["one", "two", "one", "external"]);
  expect(fetch).not.toHaveBeenCalled();
});

test("imports an older local Blob without a server and verifies it in its new account scope", async () => {
  const instance = engine(); await instance.activate("alice", false);
  await instance.importLocalBlob(track, new Blob(["legacy audio"], { type: "audio/mpeg" }), "lossless", "2026-01-01T00:00:00.000Z");
  expect(await (await instance.readVerifiedTrack("one")).blob.text()).toBe("legacy audio");
  expect(fetch).not.toHaveBeenCalled();
});

test("reports active and completed download state to the Android background keep-alive bridge", async () => {
  const posted = [];
  window.musicdeckAndroidDownloads = { postMessage: jest.fn((raw) => posted.push(JSON.parse(raw))) };
  const instance = engine();
  await instance.activate("alice");
  await instance.enqueueDownload(track, "320kbps");
  await instance.drain();

  expect(posted.some((msg) => msg.active === true && msg.remainingCount >= 1 && msg.currentTitle === "Offline song")).toBe(true);
  expect(posted[posted.length - 1]).toEqual({ active: false });
});

test("preserves buffered bytes on mid-stream network interruption without surfacing an error and resumes immediately on Android app resume", async () => {
  const encoder = new TextEncoder();
  let pulls = 0;
  const brokenStream = new platform.ReadableStream({
    pull(controller) {
      if (pulls === 0) {
        pulls += 1;
        controller.enqueue(encoder.encode("abc"));
      } else {
        controller.error(new TypeError("network error"));
      }
    },
  });
  fetch
    .mockResolvedValueOnce(new platform.Response(brokenStream, {
      status: 200,
      headers: { "content-type": "audio/mpeg", "content-length": "6", etag: '"v1"' },
    }))
    .mockResolvedValueOnce(response("def", 206, { "content-range": "bytes 3-5/6", etag: '"v1"' }));

  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  const instance = engine();
  await instance.activate("alice");
  await instance.enqueueDownload(track);
  await instance.drain();

  // Mid-stream interruption while backgrounded preserves received bytes and does not expose a network error.
  const queued = instance.getSnapshot().jobs[0];
  expect(queued).toMatchObject({ state: "queued", received: 3, attempts: 0 });
  expect(queued.error).toBeUndefined();

  // Returning to foreground clears backoff and resumes seamlessly from byte 3.
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  window.dispatchEvent(new Event(ANDROID_APP_RESUMED_EVENT));
  await waitFor(async () => {
    const record = await instance.readVerifiedTrack("one");
    expect(record).not.toBeNull();
    expect(await record.blob.text()).toBe("abcdef");
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1][1].headers).toMatchObject({ Range: "bytes=3-", "If-Range": '"v1"' });
});

test("reclaims orphaned Android download leases immediately when the WebView restarts", async () => {
  jest.spyOn(navigator, "userAgent", "get").mockReturnValue("MusicDeckAndroid");
  const key = downloadKey("alice", "one");
  await downloadTransaction(["queue"], "readwrite", (tx) => {
    tx.objectStore("queue").put({
      key,
      owner: "alice",
      track,
      quality: "320kbps",
      automatic: false,
      state: "downloading",
      received: 0,
      total: 5,
      attempts: 0,
      retryAt: 0,
      leaseUntil: Date.now() + 85_000,
      token: "dead-webview-token",
    });
  });

  const instance = engine();
  await instance.activate("alice");
  await instance.drain();

  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await (await instance.readVerifiedTrack("one")).blob.text()).toBe("audio");
});

test("recovers a stalled in-flight download after Android resume without losing progress", async () => {
  const encoder = new TextEncoder();
  let firstChunkDelivered;
  const delivered = new Promise((resolve) => { firstChunkDelivered = resolve; });
  fetch
    .mockImplementationOnce((_url, { signal }) => {
      let sent = false;
      const stalledStream = new platform.ReadableStream({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(encoder.encode("abc"));
            firstChunkDelivered();
            return;
          }
          return new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          });
        },
      });
      return Promise.resolve(new platform.Response(stalledStream, {
        status: 200,
        headers: { "content-type": "audio/mpeg", "content-length": "6", etag: '"v1"' },
      }));
    })
    .mockResolvedValueOnce(response("def", 206, { "content-range": "bytes 3-5/6", etag: '"v1"' }));

  const instance = engine();
  await instance.activate("alice");
  await instance.enqueueDownload(track);
  await delivered;
  // Let reader.read() consume the first chunk and hang on the second pull.
  await new Promise((resolve) => setTimeout(resolve, 20));

  await instance.resumePendingDownloads(40);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  await instance.drain();
  expect(fetch.mock.calls[1][1].headers).toMatchObject({ Range: "bytes=3-", "If-Range": '"v1"' });
  expect(await (await instance.readVerifiedTrack("one")).blob.text()).toBe("abcdef");
});

test("permitsAutomaticDownload respects native Android metered/cellular network state", () => {
  const { permitsAutomaticDownload } = require("./OfflineDownloadEngine");
  const prevNet = window.__musicdeckAndroidNetwork;
  try {
    window.__musicdeckAndroidNetwork = { metered: true, type: "cellular" };
    expect(permitsAutomaticDownload(true)).toBe(false);

    window.__musicdeckAndroidNetwork = { metered: false, type: "wifi" };
    expect(permitsAutomaticDownload(false)).toBe(true);

    window.__musicdeckAndroidNetwork = { metered: true, type: "wifi" };
    expect(permitsAutomaticDownload(true)).toBe(false);
  } finally {
    if (prevNet === undefined) delete window.__musicdeckAndroidNetwork;
    else window.__musicdeckAndroidNetwork = prevNet;
  }
});

test("prunes empty ghost collections when their tracks are purged and verifies presence via hasReadableTrack without SHA-256", async () => {
  fetch.mockResolvedValueOnce(response("abcdef", 200, { "content-length": "6" }));
  const instance = engine();
  await instance.activate("alice");
  await instance.enqueueCollection(
    { kind: "album", id: "alb-1", name: "Discovery", trackIds: ["one"], trackCount: 1 },
    [track],
    "320kbps",
  );
  await instance.drain();

  expect(instance.getSnapshot().collections).toHaveLength(1);
  const digestSpy = jest.spyOn(crypto.subtle, "digest");
  try {
    expect(await instance.hasReadableTrack("one")).toBe(true);
    expect(digestSpy).not.toHaveBeenCalled();
  } finally {
    digestSpy.mockRestore();
  }

  await instance.purgeDownloadedTrack("one");
  expect(instance.getSnapshot().tracks).toHaveLength(0);
  expect(instance.getSnapshot().collections).toHaveLength(0);
});
