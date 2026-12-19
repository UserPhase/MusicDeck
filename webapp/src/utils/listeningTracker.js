// The server scrobbles to the provider when a report first reaches this point:
// 50% of the track or 20 seconds of actual listening, whichever comes first.
export const SCROBBLE_MAX_SECONDS = 20;
const MAX_LISTENING_SECONDS = 86_400;

function reportDuration(value) {
  const seconds = Number(value);
  return seconds > 0 && seconds <= MAX_LISTENING_SECONDS ? seconds : null;
}

function snapshotText(value, limit = 500) {
  return typeof value === "string" ? value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "") : "";
}

function snapshotId(value) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return snapshotText(value) || null;
}

export function scrobblePointSeconds(durationSeconds) {
  return Number(durationSeconds) > 0 ? Math.min(SCROBBLE_MAX_SECONDS, Number(durationSeconds) / 2) : SCROBBLE_MAX_SECONDS;
}

// One tracker per player, not per view. Each report replaces a cumulative
// duration on the server, so retries cannot create another statistical play.
export function createListeningTracker({ report, onCounted, onTasteExcluded, now = () => Date.now(), storage, userId, thresholdSeconds = 30, getTasteContext = (_song) => ({}) }) {
  let active = null;
  let cleanup = null;
  const key = `musicdeck:listening-session:${userId}`;
  const pendingKey = `musicdeck:listening-pending:${userId}`;
  const pending = new Map();
  const inFlight = new Set();
  let lastReport = 0;
  let lastRetry = now();
  let retryAfter = 0;
  let consecutiveFailures = 0;
  let timer = null;
  let suspended = false;
  try {
    for (const payload of JSON.parse(storage?.getItem(pendingKey) || "[]")) {
      if (payload?.playbackSessionId && typeof payload.listenedSeconds === "number") pending.set(payload.playbackSessionId, payload);
    }
  } catch (error) {
    console.error("Could not restore pending listening reports:", error);
  }

  function persistPending() {
    try { storage?.setItem(pendingKey, JSON.stringify([...pending.values()])); }
    catch (error) { console.error("Could not preserve pending listening reports:", error); }
  }

  function transmit(payload) {
    if (now() < retryAfter) return;
    const id = payload.playbackSessionId;
    inFlight.add(id);
    Promise.resolve().then(() => report({ ...payload, ownerUserId: userId })).then((result) => {
      consecutiveFailures = 0;
      retryAfter = 0;
      if (result?.tasteExcluded) {
        const isActive = active?.payload.playbackSessionId === id;
        if (isActive) { active.payload.excludeFromTaste = true; persist(); }
        onTasteExcluded?.(payload, isActive);
      }
      const latest = pending.get(id);
      if (latest && latest.listenedSeconds <= payload.listenedSeconds && (!latest.finished || payload.finished) &&
          (!latest.privateListening || payload.privateListening) && (!latest.excludeFromTaste || payload.excludeFromTaste)) {
        pending.delete(id);
        persistPending();
      }
      // Carry server retraction forward to a more recent unsent snapshot.
      if (result?.tasteExcluded && pending.has(id)) {
        pending.set(id, { ...pending.get(id), excludeFromTaste: true });
        persistPending();
      }
      if (result?.counted && !active?.announced && active?.payload.playbackSessionId === id) {
        active.announced = true;
        onCounted?.(active.song, payload.startedAt);
      }
    }).catch((error) => {
      if (error?.status === 400 || error?.status === 422) {
        // A rejected report cannot be retried as-is. Keep any newer snapshot.
        if (pending.get(id) === payload) {
          pending.delete(id);
          persistPending();
        }
        return;
      }
      consecutiveFailures = Math.min(consecutiveFailures + 1, 4);
      retryAfter = now() + Math.min(60_000, 10_000 * 2 ** (consecutiveFailures - 1));
    })
      .finally(() => { inFlight.delete(id); syncTimer(); });
  }

  function persist() {
    try {
      if (active) storage?.setItem(key, JSON.stringify(active.payload));
      else storage?.removeItem(key);
    } catch (error) {
      console.error("Could not preserve interrupted listening session:", error);
    }
  }

  function send(finished = false) {
    if (!active) return;
    const taste = getTasteContext(active.song);
    active.payload.privateListening = Boolean(active.payload.privateListening || taste.privateListening);
    active.payload.excludeFromTaste = Boolean(active.payload.excludeFromTaste || taste.excludeFromTaste);
    active.payload.reportedAt = new Date(now()).toISOString();
    active.payload.finished = finished;
    active.payload.listenedSeconds = Math.min(active.payload.listenedSeconds, MAX_LISTENING_SECONDS);
    active.payload.durationSeconds = reportDuration(active.payload.durationSeconds);
    active.lastSentSeconds = active.payload.listenedSeconds;
    const payload = { ...active.payload, track: { ...active.payload.track } };
    lastReport = now();
    persist();
    pending.set(payload.playbackSessionId, payload);
    if (pending.size > 100) {
      console.error("Listening report outbox is full: the oldest offline session could not be retained.");
      pending.delete(pending.keys().next().value);
    }
    persistPending();
    if (!inFlight.has(payload.playbackSessionId)) transmit(payload);
  }

  function sample() {
    if (!active) return;
    const audio = active.audio;
    const time = now();
    const position = Number(audio.currentTime) || 0;
    const wall = Math.max(0, (time - active.lastTime) / 1000);
    const delta = position - active.lastPosition;
    const rate = Number(audio.playbackRate) || 1;
    if (!active.seeking && delta >= 0 && delta <= wall * rate + 1) {
      active.payload.listenedSeconds += Math.min(wall, delta / rate);
    }
    const duration = Number(audio.duration);
    const wrapDistance = duration - active.lastPosition + position;
    // Credit the tail before a native loop wraps, including subsecond tracks.
    const wrapped = !active.seeking && audio.loop && delta < 0 && !audio.seeking &&
      Number.isFinite(duration) && duration > 0 && wrapDistance >= 0 && wrapDistance <= wall * rate + 1;
    const tailSeconds = wrapped ? Math.min(wall, Math.max(0, duration - active.lastPosition) / rate) : 0;
    if (wrapped) active.payload.listenedSeconds += tailSeconds;
    active.lastTime = time;
    active.lastPosition = position;
    if (Number.isFinite(duration) && duration > 0) active.payload.durationSeconds = reportDuration(duration);
    if (wrapped) {
      const song = active.song;
      closeActive();
      const initialSeconds = Math.min(Math.max(0, wall - tailSeconds), position / rate);
      begin(song, audio, false, initialSeconds, time - initialSeconds * 1000);
      return;
    }
    const threshold = Math.min(thresholdSeconds, active.payload.durationSeconds || Infinity);
    const scrobbleCrossed = !active.scrobbleSent &&
      active.payload.listenedSeconds >= scrobblePointSeconds(active.payload.durationSeconds);
    if (scrobbleCrossed ||
        (time - lastReport >= 10_000 && active.payload.listenedSeconds > active.lastSentSeconds) ||
        (!active.announced && active.payload.listenedSeconds >= threshold && !active.thresholdSent)) {
      active.thresholdSent = active.payload.listenedSeconds >= threshold;
      if (scrobbleCrossed) active.scrobbleSent = true;
      send();
    }
  }

  function closeActive() {
    if (!active) return;
    send(true);
    cleanup?.();
    cleanup = null;
    active = null;
    persist();
    syncTimer();
  }

  function finish() {
    sample();
    closeActive();
  }

  function begin(song, audio, resume = true, initialSeconds = 0, startedAt = now()) {
    if (active?.song.id === song.id && active.audio === audio) return;
    finish();
    let saved = null;
    if (resume) {
      try {
        saved = JSON.parse(storage?.getItem(key) || "null");
      } catch (error) {
        console.error("Could not restore interrupted listening session:", error);
      }
    }
    const taste = getTasteContext(song);
    const reusable = saved && saved.trackId === String(song.id) && (saved.playlistId ?? null) === (taste.playlistId ?? null) && !saved.finished &&
      now() - Date.parse(saved.startedAt) < 30 * 86_400_000;
    active = {
      song, audio, lastTime: now(), lastPosition: Number(audio.currentTime) || 0, seeking: false,
      lastSentSeconds: reusable ? saved.listenedSeconds : initialSeconds,
      announced: Boolean(reusable && saved.listenedSeconds >= Math.min(thresholdSeconds, saved.durationSeconds || Infinity)),
      thresholdSent: false,
      scrobbleSent: Boolean(reusable && saved.listenedSeconds >= scrobblePointSeconds(saved.durationSeconds)),
      payload: reusable ? saved : {
        playbackSessionId: typeof window.crypto?.randomUUID === "function" ? window.crypto.randomUUID() :
          `listen_${now()}_${Math.random().toString(36).slice(2)}`,
        trackId: String(song.id), startedAt: new Date(startedAt).toISOString(), listenedSeconds: initialSeconds,
        clientName: "MusicDeck Web",
        durationSeconds: reportDuration(song.duration), finished: false,
        track: { title: snapshotText(song.title), artist: snapshotText(song.artist), album: snapshotText(song.album),
          artistId: snapshotId(song.artistId), albumId: snapshotId(song.albumId),
          coverArt: snapshotId(song.coverArt), coverUrl: snapshotText(song.coverUrl, 2000) || null },
      },
    };
    active.payload.playlistId = active.payload.playlistId ?? taste.playlistId ?? null;
    active.payload.privateListening = Boolean(active.payload.privateListening || taste.privateListening);
    active.payload.excludeFromTaste = Boolean(active.payload.excludeFromTaste || taste.excludeFromTaste);
    lastReport = now();
    const events = {
      timeupdate: sample,
      pause: () => { sample(); send(); },
      waiting: () => { sample(); send(); },
      seeking: () => { if (active) { active.seeking = true; active.lastTime = now(); active.lastPosition = audio.currentTime; } },
      seeked: () => { if (active) { active.seeking = false; active.lastTime = now(); active.lastPosition = audio.currentTime; } },
      playing: () => { if (active) { active.lastTime = now(); active.lastPosition = audio.currentTime; } },
    };
    Object.entries(events).forEach(([name, listener]) => audio.addEventListener(name, listener));
    cleanup = () => {
      Object.entries(events).forEach(([name, listener]) => audio.removeEventListener(name, listener));
    };
    persist();
    syncTimer();
  }

  function retry() {
    if (now() < retryAfter) return;
    const retryable = [...pending.values()].filter((payload) => !inFlight.has(payload.playbackSessionId));
    retryable.slice(0, 5).forEach(transmit);
    lastRetry = now();
  }
  function syncTimer() {
    if (!suspended && (active || pending.size > 0)) {
      if (timer === null) timer = setInterval(() => {
        sample();
        if (now() - lastRetry >= 10_000) retry();
      }, 1000);
    } else if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }
  syncTimer();
  if (pending.size) retry();

  return {
    begin, sample, finish,
    markTaste() { if (active) { const taste = getTasteContext(active.song); active.payload.privateListening ||= Boolean(taste.privateListening); active.payload.excludeFromTaste ||= Boolean(taste.excludeFromTaste); persist(); send(); } },
    suspend() { suspended = true; sample(); send(); cleanup?.(); cleanup = null; active = null; syncTimer(); },
    flush() { sample(); send(); },
    isTracking(song) { return active?.song.id === song?.id; },
    setThreshold(value) { if (Number.isFinite(value) && value >= 1 && value <= 240) thresholdSeconds = value; },
  };
}
