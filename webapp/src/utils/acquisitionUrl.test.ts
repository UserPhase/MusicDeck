import {
  canonicalManualSourceUrl,
  canonicalSpotifyUrl,
  parseManualAcquisitionInput,
} from "./acquisitionUrl";

describe("acquisitionUrl", () => {
  test("validates and canonicalizes Spotify links including locale prefixes and query strings", () => {
    expect(
      parseManualAcquisitionInput(
        "  https://open.spotify.com/intl-en/track/4cOdK2wGLETKBW3PvgPWqT?si=abc123  ",
      ),
    ).toEqual({
      ok: true,
      payload: { spotifyUrl: "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT" },
      label: "Spotify track",
    });

    expect(
      canonicalSpotifyUrl("https://open.spotify.com/album/6akEvsycLGftJxYudPjmqK/"),
    ).toEqual({
      url: "https://open.spotify.com/album/6akEvsycLGftJxYudPjmqK",
      kind: "album",
    });
  });

  test("accepts direct YouTube Music tracks and YouTube/YTM playlists", () => {
    expect(
      parseManualAcquisitionInput("https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RDAMVM"),
    ).toEqual({
      ok: true,
      payload: { sourceUrl: "https://music.youtube.com/watch?v=dQw4w9WgXcQ" },
      label: "YouTube Music track",
    });

    expect(
      parseManualAcquisitionInput("https://www.youtube.com/playlist?list=PL1234567890&si=xyz"),
    ).toEqual({
      ok: true,
      payload: { sourceUrl: "https://www.youtube.com/playlist?list=PL1234567890" },
      label: "YouTube playlist",
    });

    expect(
      parseManualAcquisitionInput("https://music.youtube.com/playlist?list=OLAK5uy_fixture"),
    ).toEqual({
      ok: true,
      payload: { sourceUrl: "https://www.youtube.com/playlist?list=OLAK5uy_fixture" },
      label: "YouTube playlist",
    });
  });

  test("requires a matching Spotify track link for YouTube, SoundCloud, and Bandcamp tracks", () => {
    const unpaired = parseManualAcquisitionInput("https://youtu.be/dQw4w9WgXcQ?t=10");
    expect(unpaired).toEqual({
      ok: false,
      needsSpotifyTrackUrl: true,
      sourceUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      message: expect.stringMatching(/matching Spotify track link/i),
    });

    const pairedSeparate = parseManualAcquisitionInput(
      "https://youtu.be/dQw4w9WgXcQ",
      "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=1",
    );
    expect(pairedSeparate).toEqual({
      ok: true,
      payload: {
        sourceUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        spotifyTrackUrl: "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
      },
      label: "YouTube track",
    });

    const pairedPipe = parseManualAcquisitionInput(
      "https://artist.bandcamp.com/track/demo-song | https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
    );
    expect(pairedPipe).toEqual({
      ok: true,
      payload: {
        sourceUrl: "https://artist.bandcamp.com/track/demo-song",
        spotifyTrackUrl: "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
      },
      label: "Bandcamp track",
    });

    const invalidPairKind = parseManualAcquisitionInput(
      "https://soundcloud.com/artist/song",
      "https://open.spotify.com/album/6akEvsycLGftJxYudPjmqK",
    );
    expect(invalidPairKind).toEqual({
      ok: false,
      message: expect.stringMatching(/Spotify track link/i),
    });
  });

  test("rejects empty, non-https, unsafe, unsupported, and non-direct collection links", () => {
    expect(parseManualAcquisitionInput("   ")).toEqual({
      ok: false,
      message: "Paste a link to download.",
    });
    expect(parseManualAcquisitionInput("http://open.spotify.com/track/abc")).toEqual({
      ok: false,
      message: "Use an https:// link.",
    });
    expect(parseManualAcquisitionInput("not a url")).toEqual({
      ok: false,
      message: expect.stringMatching(/valid https:\/\//i),
    });
    expect(parseManualAcquisitionInput("https://example.com/song.mp3")).toEqual({
      ok: false,
      message: expect.stringMatching(/Unsupported link/i),
    });
    expect(canonicalManualSourceUrl("https://user:pass@music.youtube.com/watch?v=dQw4w9WgXcQ")).toBeNull();
    expect(
      parseManualAcquisitionInput("https://artist.bandcamp.com/album/full-record"),
    ).toEqual({
      ok: false,
      message: expect.stringMatching(/YouTube playlists/i),
    });
  });
});
