/**
 * Client-side validation & payload builder for manual server acquisition links.
 *
 * Mirrors `server-rust/src/acquisition/spotdl.rs` (`canonical_spotify_url`,
 * `canonical_manual_acquisition_url`) and `input.rs` (`supports_direct_manual`)
 * so users receive immediate inline validation feedback before hitting the server.
 */

export type ManualAcquisitionPayload =
  | { spotifyUrl: string }
  | { sourceUrl: string }
  | { sourceUrl: string; spotifyTrackUrl: string };

export type ManualAcquisitionParseResult =
  | { ok: true; payload: ManualAcquisitionPayload; label: string }
  | { ok: false; needsSpotifyTrackUrl: true; sourceUrl: string; message: string }
  | { ok: false; needsSpotifyTrackUrl?: false; message: string };

const SPOTIFY_PATH_RE = /^\/(?:intl-[a-zA-Z0-9-]+\/)?(track|album|playlist|artist)\/([a-zA-Z0-9]{1,64})\/?$/;
const YT_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{1,100}$/;
const YT_VIDEO_PATH_RE = /^\/(shorts|live|embed)\/([a-zA-Z0-9_-]{1,100})\/?$/;
const YT_LIST_ID_RE = /^[a-zA-Z0-9_-]{1,150}$/;
const SOUNDCLOUD_PATH_RE = /^\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_/-]+\/?$/;
const BANDCAMP_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.bandcamp\.com$/;
const BANDCAMP_PATH_RE = /^\/(track|album)\/[a-zA-Z0-9_-]+\/?$/;

function parseSafeHttpsUrl(raw: string): URL | null {
  if (!raw || raw.length > 2048 || !raw.startsWith("https://")) return null;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x20 || code === 0x5c || code === 0x7c) {
      return null;
    }
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) return null;
    if (!parsed.hostname || parsed.hostname.endsWith(".")) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function canonicalSpotifyUrl(raw: string): { url: string; kind: "track" | "album" | "playlist" | "artist" } | null {
  const parsed = parseSafeHttpsUrl(raw.trim());
  if (!parsed || parsed.hostname.toLowerCase() !== "open.spotify.com") return null;
  const match = SPOTIFY_PATH_RE.exec(parsed.pathname);
  if (!match) return null;
  const kind = match[1].toLowerCase() as "track" | "album" | "playlist" | "artist";
  const id = match[2];
  return { url: `https://open.spotify.com/${kind}/${id}`, kind };
}

export function canonicalManualSourceUrl(
  raw: string,
): { url: string; direct: boolean; isCollection: boolean; label: string } | null {
  const parsed = parseSafeHttpsUrl(raw.trim());
  if (!parsed) return null;
  const host = parsed.hostname.toLowerCase();

  const isYt = host === "youtube.com" || host === "www.youtube.com" || host === "m.youtube.com" || host === "music.youtube.com";
  const isYoutuBe = host === "youtu.be" || host === "www.youtu.be";

  if (isYt || isYoutuBe) {
    let videoId: string | null = null;
    if (isYoutuBe) {
      videoId = parsed.pathname.replace(/^\/+/, "");
    } else if (parsed.pathname === "/watch") {
      videoId = parsed.searchParams.get("v");
    } else {
      const pathMatch = YT_VIDEO_PATH_RE.exec(parsed.pathname);
      if (pathMatch) videoId = pathMatch[2];
    }

    if (videoId && YT_VIDEO_ID_RE.test(videoId)) {
      const canonicalHost = host === "music.youtube.com" ? "music.youtube.com" : "www.youtube.com";
      const canonicalUrl = `https://${canonicalHost}/watch?v=${videoId}`;
      const direct = canonicalHost === "music.youtube.com";
      return { url: canonicalUrl, direct, isCollection: false, label: direct ? "YouTube Music track" : "YouTube track" };
    }

    if (isYt && parsed.pathname === "/playlist") {
      const listId = parsed.searchParams.get("list");
      if (listId && YT_LIST_ID_RE.test(listId)) {
        const canonicalUrl = `https://www.youtube.com/playlist?list=${listId}`;
        const direct = listId.startsWith("PL") || listId.startsWith("OLAK5uy_");
        return { url: canonicalUrl, direct, isCollection: true, label: "YouTube playlist" };
      }
    }
    return null;
  }

  const isSoundCloud = host === "soundcloud.com" || host === "www.soundcloud.com" || host === "m.soundcloud.com";
  if (isSoundCloud && SOUNDCLOUD_PATH_RE.test(parsed.pathname)) {
    const isCollection = parsed.pathname.includes("/sets/");
    return {
      url: `https://${host}${parsed.pathname}`,
      direct: false,
      isCollection,
      label: isCollection ? "SoundCloud set" : "SoundCloud track",
    };
  }

  if (BANDCAMP_HOST_RE.test(host) && BANDCAMP_PATH_RE.test(parsed.pathname)) {
    const isCollection = parsed.pathname.startsWith("/album/");
    return {
      url: `https://${host}${parsed.pathname}`,
      direct: false,
      isCollection,
      label: isCollection ? "Bandcamp album" : "Bandcamp track",
    };
  }

  return null;
}

/**
 * Parses and validates user input from the Downloads page manual link bar.
 * Accepts:
 * - Spotify track, album, playlist, or artist URLs
 * - YouTube Music track URLs (`music.youtube.com/watch?v=...`)
 * - YouTube / YouTube Music playlist URLs (`list=PL...` or `list=OLAK5uy_...`)
 * - YouTube, SoundCloud, or Bandcamp audio URLs paired with a Spotify track URL
 *   (via the optional `spotifyTrackInput` or `audioUrl|spotifyTrackUrl` shorthand)
 */
export function parseManualAcquisitionInput(
  rawUrl: string,
  spotifyTrackInput = "",
): ManualAcquisitionParseResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, message: "Paste a link to download." };
  }

  let primary = trimmed;
  let pairedSpotify = spotifyTrackInput.trim();
  if (trimmed.includes("|") && !pairedSpotify) {
    const parts = trimmed.split("|").map((part) => part.trim());
    if (parts.length === 2 && parts[0] && parts[1]) {
      primary = parts[0];
      pairedSpotify = parts[1];
    }
  }

  if (!/^https:\/\//i.test(primary)) {
    if (/^http:\/\//i.test(primary)) {
      return { ok: false, message: "Use an https:// link." };
    }
    return {
      ok: false,
      message: "Enter a valid https:// link from Spotify, YouTube Music, YouTube, SoundCloud, or Bandcamp.",
    };
  }

  const spotify = canonicalSpotifyUrl(primary);
  if (spotify) {
    return {
      ok: true,
      payload: { spotifyUrl: spotify.url },
      label: `Spotify ${spotify.kind}`,
    };
  }

  const manual = canonicalManualSourceUrl(primary);
  if (manual) {
    if (manual.isCollection) {
      if (manual.direct && !pairedSpotify) {
        return {
          ok: true,
          payload: { sourceUrl: manual.url },
          label: manual.label,
        };
      }
      return {
        ok: false,
        message: "Only YouTube playlists (PL… / OLAK5uy_…), Spotify links, or single audio tracks paired with a Spotify track link are supported.",
      };
    }

    if (pairedSpotify) {
      const paired = canonicalSpotifyUrl(pairedSpotify);
      if (!paired || paired.kind !== "track") {
        return {
          ok: false,
          message: "Enter a valid Spotify track link (https://open.spotify.com/track/…) to match this audio source.",
        };
      }
      return {
        ok: true,
        payload: { sourceUrl: manual.url, spotifyTrackUrl: paired.url },
        label: manual.label,
      };
    }

    if (manual.direct) {
      return {
        ok: true,
        payload: { sourceUrl: manual.url },
        label: manual.label,
      };
    }

    return {
      ok: false,
      needsSpotifyTrackUrl: true,
      sourceUrl: manual.url,
      message: "YouTube, SoundCloud, and Bandcamp links need a matching Spotify track link for metadata tagging — or use a YouTube Music link directly.",
    };
  }

  return {
    ok: false,
    message: "Unsupported link. Paste a Spotify, YouTube Music, YouTube, SoundCloud, or Bandcamp URL.",
  };
}
