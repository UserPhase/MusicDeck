import {
  extractTrackIdentity,
  normalizeMusicText,
  TRACK_DURATION_TOLERANCE_SECONDS,
} from "./trackIdentity";

export function normalizeRecordingText(value) {
  return normalizeMusicText(value);
}

const conflicts = (left, right) => Boolean(left && right && left !== right);

/** Keeps the first occurrence in caller-supplied order using canonical recording equivalence. */
export function createTrackDeduplicator() {
  const ids = new Set();
  const isrcs = new Set();
  const recordings = new Set();
  const bySignature = new Map();
  return (track) => {
    if (!track) return false;
    const trackIds = [track.id ?? track.trackId ?? track.songId, track.localTrackId]
      .filter((id) => id != null && String(id).trim() !== "").map(String);
    const knownId = trackIds.some((id) => ids.has(id));
    trackIds.forEach((id) => ids.add(id));
    if (knownId) return false;

    const identity = extractTrackIdentity({
      ...track,
      title: track.title || track.trackName || track.name,
      artistCredits: Array.isArray(track.artistCredits)
        ? track.artistCredits.map((credit) => (typeof credit === "string" ? { name: credit } : credit))
        : track.artistCredits,
    });
    if ((identity.isrc && isrcs.has(identity.isrc)) || (identity.mbid && recordings.has(identity.mbid))) {
      return false;
    }

    if (
      identity.baseTitle &&
      identity.primaryArtist &&
      identity.baseTitle !== "unknown title" &&
      identity.baseTitle !== "unavailable track" &&
      identity.primaryArtist !== "unknown artist"
    ) {
      const key = JSON.stringify([identity.baseTitle, identity.primaryArtist, identity.versionSignature]);
      const group = bySignature.get(key) || [];
      if (group.some((other) =>
        !conflicts(identity.isrc, other.isrc)
        && !conflicts(identity.mbid, other.mbid)
        && (identity.durationSeconds === null || other.durationSeconds === null
          || Math.abs(identity.durationSeconds - other.durationSeconds) <= TRACK_DURATION_TOLERANCE_SECONDS)
      )) {
        return false;
      }
      group.push({
        isrc: identity.isrc,
        mbid: identity.mbid,
        durationSeconds: identity.durationSeconds,
      });
      bySignature.set(key, group);
    }

    if (identity.isrc) isrcs.add(identity.isrc);
    if (identity.mbid) recordings.add(identity.mbid);
    return true;
  };
}

export function uniqueTracks(tracks, limit = Infinity) {
  const keep = createTrackDeduplicator();
  const result = [];
  for (const track of tracks) {
    if (result.length >= limit) break;
    if (keep(track)) result.push(track);
  }
  return result;
}
