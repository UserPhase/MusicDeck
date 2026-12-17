/**
 * Client-side Netscape cookies.txt validation & normalization for YouTube sign-in.
 *
 * Mirrors `server-rust/src/acquisition/spotdl.rs` (`validate_youtube_cookies` and
 * `normalize_youtube_cookies_content`) so admins get immediate feedback before saving.
 */

export const MAX_YOUTUBE_COOKIES_BYTES = 512 * 1024;

export type YoutubeCookiesValidationResult =
  | { ok: true; normalized: string; count: number }
  | { ok: false; message: string };

const SIGNIN_ERROR_CODES = new Set([
  "bot-challenge",
  "auth-required",
  "downloader-cache",
  "missing-js-runtime",
]);

const SIGNIN_ERROR_PATTERN =
  /bot[- ]challenge|confirm you['’]?re not a bot|sign-?in (?:configuration|verification|credentials)|cookies? are required|valid sign-in|netscape format cookies/i;

export function isDownloaderSignInError(job: {
  status?: string;
  errorCode?: string;
  errorMessage?: string;
  trackErrors?: { message?: string }[];
}): boolean {
  if (job.status !== "failed" && job.status !== "partial") return false;
  if (job.errorCode && SIGNIN_ERROR_CODES.has(job.errorCode)) return true;
  if (job.errorMessage && SIGNIN_ERROR_PATTERN.test(job.errorMessage)) return true;
  return Boolean(
    job.trackErrors?.some((issue) => issue.message && SIGNIN_ERROR_PATTERN.test(issue.message)),
  );
}

export function validateYoutubeCookies(raw: string): YoutubeCookiesValidationResult {
  if (raw.length > MAX_YOUTUBE_COOKIES_BYTES) {
    return { ok: false, message: "YouTube cookies file is too large (maximum 512 KB)." };
  }
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!normalized) {
    return { ok: false, message: "Upload a cookies.txt file or paste Netscape cookies first." };
  }
  if (normalized.startsWith("[") || normalized.startsWith("{")) {
    return {
      ok: false,
      message:
        "YouTube cookies must be in Netscape cookies.txt format, not JSON. Export as Netscape format from your browser extension.",
    };
  }
  if (normalized.toLowerCase().startsWith("cookie:")) {
    return {
      ok: false,
      message: "YouTube cookies must be in Netscape cookies.txt format, not a Cookie header.",
    };
  }

  let rowCount = 0;
  let hasYoutubeOrGoogle = false;
  for (const rawLine of normalized.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let cookieLine = line;
    if (line.startsWith("#HttpOnly_")) {
      cookieLine = line.slice("#HttpOnly_".length);
    } else if (line.startsWith("#")) {
      continue;
    }
    const fields = cookieLine.split("\t");
    const domain = fields[0]?.trim();
    if (!domain) continue;
    if (fields.length < 7) {
      return {
        ok: false,
        message:
          "Invalid Netscape cookies.txt line. Export cookies.txt (Netscape format) from a signed-in YouTube Music browser session.",
      };
    }
    rowCount += 1;
    const host = domain.replace(/^\.+/, "").toLowerCase();
    if (
      host === "youtube.com" ||
      host.endsWith(".youtube.com") ||
      host === "google.com" ||
      host.endsWith(".google.com")
    ) {
      hasYoutubeOrGoogle = true;
    }
  }

  if (rowCount === 0) {
    return {
      ok: false,
      message:
        "No cookies were found. Export a Netscape cookies.txt file while signed into music.youtube.com.",
    };
  }
  if (!hasYoutubeOrGoogle) {
    return {
      ok: false,
      message:
        "The cookies file does not contain youtube.com or google.com cookies. Export cookies while signed into music.youtube.com.",
    };
  }

  const firstLine = normalized.split("\n")[0]?.trim() || "";
  const withHeader =
    firstLine.startsWith("# Netscape HTTP Cookie File") ||
    firstLine.startsWith("# HTTP Cookie File")
      ? normalized
      : `# Netscape HTTP Cookie File\n${normalized}`;

  return { ok: true, normalized: withHeader, count: rowCount };
}
