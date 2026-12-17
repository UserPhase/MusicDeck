import { isDownloaderSignInError, validateYoutubeCookies } from "./youtubeCookies";

describe("youtubeCookies", () => {
  test("validates Netscape cookies.txt content and prepends header if missing", () => {
    const raw =
      "#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t2147483647\tLOGIN_INFO\tabc123\r\n.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSAPISID\txyz";
    const result = validateYoutubeCookies(raw);
    expect(result).toEqual({
      ok: true,
      normalized: expect.stringMatching(/^# Netscape HTTP Cookie File\n/),
      count: 2,
    });
    if (result.ok) {
      expect(result.normalized).not.toContain("\r");
    }
  });

  test("preserves existing Netscape header", () => {
    const raw =
      "# Netscape HTTP Cookie File\n.google.com\tTRUE\t/\tTRUE\t2147483647\tSID\tvalue";
    expect(validateYoutubeCookies(raw)).toEqual({
      ok: true,
      normalized: raw,
      count: 1,
    });
  });

  test("rejects empty, JSON, Cookie headers, malformed rows, and non-YouTube domains", () => {
    expect(validateYoutubeCookies("   ").ok).toBe(false);
    expect(validateYoutubeCookies('[{"name":"SID"}]')).toEqual({
      ok: false,
      message: expect.stringMatching(/not JSON/i),
    });
    expect(validateYoutubeCookies("Cookie: SID=abc")).toEqual({
      ok: false,
      message: expect.stringMatching(/not a Cookie header/i),
    });
    expect(validateYoutubeCookies("bad line without tabs")).toEqual({
      ok: false,
      message: expect.stringMatching(/Invalid Netscape cookies\.txt/i),
    });
    expect(
      validateYoutubeCookies(".example.com\tTRUE\t/\tTRUE\t2147483647\tSID\tvalue"),
    ).toEqual({
      ok: false,
      message: expect.stringMatching(/youtube\.com or google\.com/i),
    });
  });

  test("detects bot-challenge and sign-in errors on failed or partial jobs", () => {
    expect(
      isDownloaderSignInError({
        status: "failed",
        errorMessage:
          "Deezer download failed (bot-challenge): The source provider returned a bot challenge. Check the downloader's runtime and sign-in configuration.",
      }),
    ).toBe(true);
    expect(
      isDownloaderSignInError({
        status: "partial",
        errorCode: "auth-required",
      }),
    ).toBe(true);
    expect(
      isDownloaderSignInError({
        status: "failed",
        errorMessage: "The downloader could not match this recording.",
      }),
    ).toBe(false);
    expect(
      isDownloaderSignInError({
        status: "completed",
        errorCode: "bot-challenge",
      }),
    ).toBe(false);
  });
});
