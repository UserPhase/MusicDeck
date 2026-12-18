import {
  getAlbum,
  getAlbums,
  getAlbumPage,
  getTrackPage,
  getTrackCollection,
  getTrackCollectionPages,
  getArtist,
  getArtistPage,
  getArtistOverview,
  getArtistPortrait,
  getCoverUrl,
  getCurrentSession,
  getPersonalizedDiscovery,
  getRecentlyPlayed,
  getPlayableSources,
  getStreamUrl,
  prepareNormalizedPlayback,
  getSilenceAnalysis,
  getSilenceScan,
  startSilenceScan,
  getTrackLyrics,
  login,
  request,
  matchLibraryItems,
  recordRecentlyPlayed,
  reportPlaybackSession,
  LISTENING_ACTIVITY_CHANGED_EVENT,
  searchNavidrome,
  getAutoplayTracks,
  sendRecommendationFeedback,
  RECOMMENDATION_FEEDBACK_CHANGED_EVENT,
  getPlaylist,
  reorderPlaylistItems,
  editPlaylistTracks,
  removeSongFromPlaylist,
  getDataExportSummary,
  downloadUserData,
  getMediaCheckpoints,
  saveMediaCheckpoint,
} from "./musicdeck";


beforeEach(() => {
  global.fetch = jest.fn();
});

test("artist browsing sends an authenticated bounded request with the current filter and order", async () => {
  const { signal } = new AbortController();
  global.fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({
    artists: [{ id: "artist-1", name: "Ártist", albumCount: 2 }], total: 101, revision: "window",
  }) });
  await expect(getArtistPage({ offset: 100, limit: 100, query: "Ártist", sort: "most", signal })).resolves.toEqual({
    items: [expect.objectContaining({ id: "artist-1", name: "Ártist", albumCount: 2 })], total: 101, revision: "window",
  });
  expect(global.fetch).toHaveBeenCalledWith("/api/artists?offset=100&limit=100&sort=most&q=%C3%81rtist",
    expect.objectContaining({ credentials: "include", signal }));
});

test("Discover accepts the three media shelves and rejects the general recommendations payload", async () => {
  const data = { tracks: [{ id: "song" }], artists: [{ id: "artist" }], albums: [{ id: "album" }], personalized: true };
  global.fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => data });
  await expect(getPersonalizedDiscovery()).resolves.toEqual(data);
  expect(global.fetch).toHaveBeenLastCalledWith("/api/discovery/personalized", expect.objectContaining({
    credentials: "include", cache: "no-store",
  }));
  global.fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ sections: [], degraded: false }) });
  await expect(getPersonalizedDiscovery()).rejects.toThrow("The server returned an unexpected Discover response.");
});

test("listening checkpoints use authenticated cancellable requests and keepalive JSON saves", async () => {
  global.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ items: [] }) });
  const controller = new AbortController();
  await getMediaCheckpoints(controller.signal, "playlist", "mix/#1");
  expect(global.fetch).toHaveBeenLastCalledWith("/api/v1/user/media-sessions?type=playlist&mediaId=mix%2F%231",
    expect.objectContaining({ credentials: "include", signal: controller.signal }));
  const input = { type: "album", mediaId: "album-one", positionSeconds: 102.125 };
  await saveMediaCheckpoint(input, controller.signal);
  expect(global.fetch).toHaveBeenLastCalledWith("/api/v1/user/media-sessions", expect.objectContaining({
    method: "POST", body: JSON.stringify(input), keepalive: true, signal: controller.signal,
    credentials: "include", headers: expect.any(Headers),
  }));
});

test("request merges caller headers with JSON defaults and omits the default for empty bodies", async () => {
  global.fetch.mockResolvedValue({ ok: true, status: 204 });
  const custom = new Headers({ "X-Fixture": "forwarded" });
  await request("/api/fixture", { method: "POST", headers: custom, body: "{}" });
  let headers = global.fetch.mock.calls.at(-1)[1].headers;
  expect(headers.get("x-fixture")).toBe("forwarded");
  expect(headers.get("content-type")).toBe("application/json");
  expect(custom.has("content-type")).toBe(false);

  await request("/api/fixture", {
    method: "POST", body: "text", headers: [["cOnTeNt-TyPe", "text/plain"]],
  });
  headers = global.fetch.mock.calls.at(-1)[1].headers;
  expect(headers.get("content-type")).toBe("text/plain");

  await request("/api/fixture", { method: "POST" });
  expect(global.fetch.mock.calls.at(-1)[1].headers.has("content-type")).toBe(false);
});

test.each([
  ["application/json", '{"error":{"message":"Invalid ID","code":"INVALID_JSON_DATA","requestId":"from-body"}}',
    { message: "Invalid ID", code: "INVALID_JSON_DATA", requestId: "from-body" }],
  ["text/plain", " Gateway unavailable\n\tPlease retry. ",
    { message: "Gateway unavailable Please retry.", requestId: "from-header" }],
  ["text/html", "<html>gateway error</html>", { message: "MusicDeck returned 502" }],
  ["text/plain", "<html>gateway error</html>", { message: "MusicDeck returned 502" }],
  ["text/plain", "Gate\u0000way error", { message: "MusicDeck returned 502" }],
  ["text/plain", "Gate\u007fway error", { message: "MusicDeck returned 502" }],
  ["text/plain", "x".repeat(257), { message: "MusicDeck returned 502" }],
  ["application/json", "null", { message: "MusicDeck returned 502" }],
])("request handles %s error responses safely", async (contentType, text, expected) => {
  global.fetch.mockResolvedValue({
    ok: false, status: 502,
    headers: new Headers({ "content-type": contentType, "x-request-id": "from-header" }),
    text: async () => text,
  });
  await expect(request("/api/fixture")).rejects.toMatchObject({ status: 502, ...expected });
});

test("export estimates use authenticated API requests and native downloads use safe URLs without a Blob", async () => {
  global.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ counts: { history: 50000 } }) });
  const controller = new AbortController();
  expect(await getDataExportSummary(controller.signal)).toEqual({ counts: { history: 50000 } });
  expect(global.fetch).toHaveBeenLastCalledWith("/api/v1/user/export/summary", expect.objectContaining({
    credentials: "include", signal: controller.signal,
  }));
  const click = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () {
    expect(this.getAttribute("href")).toBe("/api/v1/user/export/playlists/list%2F%22bad?format=xspf");
    expect(this.hasAttribute("download")).toBe(true);
  });
  downloadUserData("playlists", "xspf", 'list/"bad');
  expect(click).toHaveBeenCalledTimes(1);
  expect(document.querySelector("a[download]")).not.toBeInTheDocument();
  expect(global.fetch).toHaveBeenCalledTimes(1);
  click.mockRestore();
});

test("playlist edits retain occurrence identities and send exact compare-and-swap order", async () => {
  const playlist = { id: "list", name: "List", itemIds: ["first", "missing", "second"],
    tracks: [{ id: "same", title: "Same", playlistItemId: "first" }, { id: "same", title: "Same", playlistItemId: "second" }] };
  global.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ playlist }) });
  const detail = await getPlaylist("list");
  expect(detail.itemIds).toEqual(playlist.itemIds);
  expect(detail.entry.map((song) => song.playlistItemId)).toEqual(["first", "second"]);
  await reorderPlaylistItems("list", ["second", "missing", "first"], playlist.itemIds);
  expect(global.fetch).toHaveBeenLastCalledWith("/api/v1/playlists/list/reorder", expect.objectContaining({
    method: "POST", body: JSON.stringify({ itemIds: ["second", "missing", "first"], expectedItemIds: playlist.itemIds }),
  }));
  await editPlaylistTracks("list", { action: "remove", itemIds: ["second"], expectedItemIds: playlist.itemIds });
  expect(global.fetch).toHaveBeenLastCalledWith("/api/v1/playlists/list/tracks/batch", expect.objectContaining({
    body: JSON.stringify({ action: "remove", itemIds: ["second"], expectedItemIds: playlist.itemIds }),
  }));
  await removeSongFromPlaylist("list", 1);
  expect(global.fetch).toHaveBeenLastCalledWith("/api/playlists/list/tracks/second", expect.objectContaining({ method: "DELETE" }));
});

test("local autoplay forwards the seed and exclusions and preserves explanations", async () => {
  global.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({
    tracks: [{ id: "next", type: "track", title: "Next", metadata: { recommendationReason: "Based on synthwave" } }],
  }) });
  expect(await getAutoplayTracks("seed", 10, ["queued"])).toEqual([
    expect.objectContaining({ id: "next", recommendationGenerated: true, autoplayGenerated: true,
      metadata: { recommendationReason: "Based on synthwave" } }),
  ]);
  expect(global.fetch).toHaveBeenCalledWith("/api/recommendations/autoplay", expect.objectContaining({
    body: JSON.stringify({ seedId: "seed", limit: 10, excludeIds: ["queued"] }),
  }));
});

test("broadcasts feedback changes only after persistence succeeds", async () => {
  const listener = jest.fn();
  window.addEventListener(RECOMMENDATION_FEEDBACK_CHANGED_EVENT, listener);
  global.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true }) });
  const feedback = { action: "hide", itemType: "track", itemId: "hidden" };
  await sendRecommendationFeedback(feedback);
  expect(listener).toHaveBeenCalledWith(expect.objectContaining({ detail: feedback }));
  window.removeEventListener(RECOMMENDATION_FEEDBACK_CHANGED_EVENT, listener);
});

test("library pages preserve totals and revisions, normalize items, and forward cancellation", async () => {
  const controller = new AbortController();
  global.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({
    tracks: [{ id: "track-452", title: "Song", artistName: "Artist", durationSeconds: 120 }],
    total: 10000, revision: "snapshot-a",
  }) });
  const tracks = await getTrackPage({ offset: 400, limit: 200, signal: controller.signal });
  expect(tracks).toMatchObject({
    total: 10000, revision: "snapshot-a", items: [{ id: "track-452", title: "Song", artist: "Artist", duration: 120 }],
  });
  expect(global.fetch).toHaveBeenLastCalledWith("/api/tracks?offset=400&limit=200",
    expect.objectContaining({ credentials: "include", signal: controller.signal }));
  const filters = [{ field: "favorite", op: "boolean", value: true }];
  await getTrackPage({ offset: 200, filters, signal: controller.signal });
  expect(global.fetch).toHaveBeenLastCalledWith("/api/library/tracks/filter",
    expect.objectContaining({ method: "POST", signal: controller.signal,
      body: JSON.stringify({ filters, offset: 200, limit: 100 }) }));
  global.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({
    albums: [{ id: "album-1", name: "Album", artistName: "Artist", artworkId: "cover-1" }],
    total: 2000, revision: "snapshot-b",
  }) });
  const albums = await getAlbumPage({ offset: 1000, signal: controller.signal });
  expect(albums).toMatchObject({ total: 2000, revision: "snapshot-b",
    items: [{ id: "album-1", artist: "Artist", coverArt: "cover-1" }] });
  expect(global.fetch).toHaveBeenLastCalledWith("/api/albums?offset=1000&limit=200",
    expect.objectContaining({ signal: controller.signal }));
});

test("enumerates a filtered playback queue in order across 500-track batches and rejects a changed revision", async () => {
  const signal = new AbortController().signal;
  const query = { query: "live", sort: "duration-desc", favoritesOnly: true, unplayedOnly: false };
  let changed = false;
  global.fetch.mockImplementation(async (_url, options) => {
    const { offset, limit, ...selection } = JSON.parse(options.body);
    expect(selection).toEqual({ query: "live", sort: "duration-desc", filters: [{ field: "favorite", op: "boolean", value: true }] });
    expect(options.signal).toBe(signal);
    return { ok: true, status: 200, json: async () => ({ total: 1205, revision: changed && offset ? "new" : "stable",
      tracks: Array.from({ length: Math.min(limit, 1205 - offset) }, (_, index) => ({ id: String(offset + index) })),
    }) };
  });
  const queue = await getTrackCollection(query, signal);
  expect(queue.map(track => track.id)).toEqual(Array.from({ length: 1205 }, (_, index) => String(index)));
  expect(global.fetch.mock.calls.map(([url, options]) => [url, JSON.parse(options.body).offset])).toEqual([
    ["/api/library/tracks/filter", 0], ["/api/library/tracks/filter", 500], ["/api/library/tracks/filter", 1000],
  ]);
  changed = true;
  await expect(getTrackCollection(query, signal)).rejects.toThrow("library changed");
});

test("validates the visible library revision at the selected offset before requesting the queue tail", async () => {
  global.fetch = jest.fn(async () => ({
    ok: true, status: 200, json: async () => ({ total: 501, revision: "new", tracks: [{ id: "last", name: "Last" }] }),
  }));
  const pages = getTrackCollectionPages({}, new AbortController().signal, { start: 500, revision: "old" });
  await expect(pages.next()).rejects.toThrow("library changed");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith("/api/tracks?offset=500&limit=500", expect.objectContaining({ cache: "no-store" }));
});

test("playlist detail supports revision-bound windows and keeps the full-detail request shape", async () => {
  const playlist = { id: "p/1", songCount: 6, itemIds: ["two", "three"], editRevision: 4, sharingRevision: 2,
    tracks: [{ id: "song", playlistItemId: "three" }] };
  global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ playlist, window: { offset: 2, nextOffset: 4 } }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ playlist }) });
  const signal = new AbortController().signal;
  expect(await getPlaylist("p/1", signal, { cache: "no-store",
    window: { offset: 2, limit: 2, editRevision: 4, sharingRevision: 2 } })).toMatchObject({
    window: { offset: 2, nextOffset: 4 }, itemIds: ["two", "three"], entry: [{ playlistItemId: "three" }],
  });
  expect(fetch).toHaveBeenLastCalledWith("/api/playlists/p%2F1?offset=2&limit=2&editRevision=4&sharingRevision=2",
    expect.objectContaining({ signal, cache: "no-store" }));
  expect(await getPlaylist("p/1", signal)).not.toHaveProperty("window");
  expect(fetch).toHaveBeenLastCalledWith("/api/playlists/p%2F1", expect.objectContaining({ signal }));
});

test("silence scan uses selected parameters and saved analysis requests the matching profile", async () => {
  const parameters = { thresholdDb: -28, minSilenceSeconds: 0.8 };
  const controller = new AbortController();
  global.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ scan: { id: "scan" }, analysis: null }) });
  await getSilenceScan(controller.signal);
  expect(global.fetch).toHaveBeenLastCalledWith("/api/playback/silence-scan", expect.objectContaining({ signal: controller.signal, credentials: "include" }));
  await startSilenceScan(parameters);
  expect(global.fetch).toHaveBeenLastCalledWith("/api/playback/silence-scan", expect.objectContaining({ method: "POST", body: JSON.stringify(parameters) }));
  await getSilenceAnalysis("track", parameters);
  expect(global.fetch).toHaveBeenLastCalledWith("/api/tracks/track/silence-analysis?thresholdDb=-28&minSilenceSeconds=0.8", expect.anything());
});

test("normalization sends the selected source, bitrate and cancellation signal", async () => {
  global.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ status: "ready" }) });
  const controller = new AbortController();
  await prepareNormalizedPlayback("track-1", { id: "playable-1" }, null, controller.signal, "128");
  expect(global.fetch).toHaveBeenCalledWith("/api/playback/normalize", expect.objectContaining({
    credentials: "include", method: "POST", signal: controller.signal,
    body: JSON.stringify({ trackId: "track-1", playableSource: "playable-1", bitRate: 128, background: true, targetLufs: -16 }),
  }));
  await prepareNormalizedPlayback("external-1", null, "https://cdns-preview-a.dzcdn.net/audio.mp3", controller.signal);
  expect(JSON.parse(global.fetch.mock.calls[1][1].body)).toEqual({ trackId: "external-1", previewUrl: "https://cdns-preview-a.dzcdn.net/audio.mp3", background: true, targetLufs: -16 });
});

test("playback reports only refresh activity for qualification or a final duration update", async () => {
  const changed = jest.fn();
  window.addEventListener(LISTENING_ACTIVITY_CHANGED_EVENT, changed);
  const payload = { playbackSessionId: "playback-session-1", listenedSeconds: 10, finished: false };
  global.fetch.mockResolvedValue({
    ok: true, status: 200, json: async () => ({ counted: false, newlyCounted: false }),
  });
  try {
    await reportPlaybackSession(payload);
    expect(changed).not.toHaveBeenCalled();
    global.fetch.mockResolvedValue({
      ok: true, status: 200, json: async () => ({ counted: true, newlyCounted: true }),
    });
    await reportPlaybackSession({ ...payload, listenedSeconds: 30 });
    expect(changed).toHaveBeenCalledTimes(1);
    global.fetch.mockResolvedValue({
      ok: true, status: 200, json: async () => ({ counted: true, newlyCounted: false }),
    });
    await reportPlaybackSession({ ...payload, listenedSeconds: 40, finished: true });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(global.fetch).toHaveBeenLastCalledWith("/api/listening-events", expect.objectContaining({
      credentials: "include", keepalive: true, method: "POST", signal: expect.any(AbortSignal),
    }));
  } finally {
    window.removeEventListener(LISTENING_ACTIVITY_CHANGED_EVENT, changed);
  }
});

test("stalled playback-report requests abort after 15 seconds without leaking timers", async () => {
  jest.useFakeTimers();
  global.fetch.mockImplementation((url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(new DOMException("Timed out", "AbortError")));
  }));
  try {
    const request = reportPlaybackSession({ finished: false });
    jest.advanceTimersByTime(15_000);
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});


test("login posts credentials to MusicDeck without storing Navidrome tokens", async () => {
  global.fetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      user: {
        id: "user-1",
        username: "admin",
        role: "admin",
      },
    }),
  });

  await expect(login("admin", "password123")).resolves.toEqual({
    id: "user-1",
    username: "admin",
    role: "admin",
  });

  expect(global.fetch).toHaveBeenCalledWith(
    "/api/auth/login",
    expect.objectContaining({
      credentials: "include",
      method: "POST",
    })
  );
});


test("session lookup uses the MusicDeck session endpoint", async () => {
  global.fetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ authenticated: false, user: null }),
  });

  await expect(getCurrentSession()).resolves.toEqual({
    authenticated: false,
    user: null,
  });

  expect(global.fetch).toHaveBeenCalledWith(
    "/api/auth/session",
    expect.objectContaining({ credentials: "include" })
  );
});


test("album responses are adapted to existing UI shapes", async () => {
  global.fetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      albums: [
        {
          id: "album-1",
          name: "Album",
          artistId: "artist-1",
          artistName: "Artist",
          year: 2024,
          artworkId: "art-1",
          songCount: 10,
        },
      ],
    }),
  });

  await expect(getAlbums()).resolves.toEqual([
    expect.objectContaining({
      id: "album-1",
      artist: "Artist",
      coverArt: "art-1",
    }),
  ]);
});

test("preserves URL-only album artwork when the media server has no cover ID", async () => {
  global.fetch.mockResolvedValue({
    ok: true, status: 200,
    json: async () => ({ albums: [{
      id: "album-url", name: "Album", artistName: "Artist", artworkId: null,
      artworkUrl: "https://images.example.test/cover.jpg",
    }] }),
  });

  expect(await getAlbums()).toEqual([expect.objectContaining({
    id: "album-url", coverArt: null, coverUrl: "https://images.example.test/cover.jpg",
  })]);
});

test("album detail preserves root references and child-track artwork URLs", async () => {
  global.fetch.mockImplementation(async (url) => ({
    ok: true, status: 200,
    json: async () => url.endsWith("/tracks") ? { tracks: [
      { id: "babydoll", title: "Babydoll", artwork: { id: "mdart_track", url: "/api/artwork/mdart_track" } },
    ] } : { album: {
      id: "demos", name: "Demos", artistName: "Dominic Fike",
      coverArt: "al-root", coverUrl: "https://images.example.test/root.jpg",
    } },
  }));
  expect(await getAlbum("demos")).toEqual(expect.objectContaining({
    coverArt: "al-root", coverUrl: "https://images.example.test/root.jpg",
    song: [expect.objectContaining({ coverArt: "mdart_track", coverUrl: "/api/artwork/mdart_track" })],
  }));
});

test("artist albums resolve cover art the same way whether the server returns a legacy artworkId or a merged catalog artwork object", async () => {
  global.fetch
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        artist: { id: "artist-1", name: "Queen", artworkId: null, albumCount: 2 },
      }),
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        albums: [
          {
            id: "album-legacy",
            name: "Legacy Album",
            artistId: "artist-1",
            artistName: "Queen",
            year: 1975,
            artworkId: "art-legacy",
            songCount: 12,
          },
          {
            id: "album-merged",
            type: "album",
            title: "Merged Album",
            artist: "Queen",
            year: 1980,
            artwork: { id: "art-merged", url: "/api/artwork/art-merged" },
            source: { kind: "library", count: 1 },
            identity: { id: "some-id", strength: "normalized" },
          },
        ],
      }),
    });

  const artist = await getArtist("artist-1");

  expect(artist.album).toEqual([
    expect.objectContaining({ id: "album-legacy", coverArt: "art-legacy" }),
    expect.objectContaining({ id: "album-merged", coverArt: "art-merged" }),
  ]);

  // Both cover IDs must resolve through the same artwork endpoint used by
  // the Album detail page.
  expect(getCoverUrl(artist.album[0].coverArt)).toBe("/api/artwork/art-legacy");
  expect(getCoverUrl(artist.album[1].coverArt)).toBe("/api/artwork/art-merged");
});

test("lyrics lookup sends exact track metadata and accepts synchronized text", async () => {
  global.fetch.mockResolvedValue({
    ok: true, status: 200,
    json: () => Promise.resolve({ syncedLyrics: "[00:15.22] Hello", plainLyrics: "Hello" }),
  });
  await expect(getTrackLyrics("track-1", {
    title: "Hello", artist: "Artist", album: "Album", duration: 180.4,
  })).resolves.toEqual({ syncedLyrics: "[00:15.22] Hello", plainLyrics: "Hello",
    isSynced: true, provider: "none", instrumental: false });
  expect(global.fetch.mock.calls[0][0]).toContain("track_name=Hello&artist_name=Artist&album_name=Album&duration=180");
});

test("lyrics lookup keeps title, artist, and duration when album metadata is absent", async () => {
  global.fetch.mockResolvedValue({
    ok: true, status: 200,
    json: () => Promise.resolve({ plainLyrics: "Found without album" }),
  });
  await expect(getTrackLyrics("track-no-album", {
    title: "X Valentine", artist: "GEMS", duration: 188,
  })).resolves.toEqual({ syncedLyrics: null, plainLyrics: "Found without album",
    isSynced: false, provider: "none", instrumental: false });
  expect(global.fetch.mock.calls[0][0]).toContain("track_name=X+Valentine&artist_name=GEMS&duration=188");
  expect(global.fetch.mock.calls[0][0]).not.toContain("album_name=");
});

test("lyrics API preserves unsynced lyrics.ovh text and provider state", async () => {
  global.fetch.mockResolvedValue({
    ok: true, status: 200,
    json: () => Promise.resolve({ syncedLyrics: null, plainLyrics: "First line\nSecond line",
      isSynced: false, provider: "lyricsovh" }),
  });
  await expect(getTrackLyrics("ovh-track")).resolves.toEqual({
    syncedLyrics: null, plainLyrics: "First line\nSecond line", isSynced: false,
    provider: "lyricsovh", instrumental: false,
  });
});

test("lyrics API accepts parsed timed lines and treats an empty line list as unsynced", async () => {
  global.fetch.mockResolvedValueOnce({
    ok: true, status: 200,
    json: () => Promise.resolve({ syncedLyrics: [{ time: 15.22, text: "Hello" }],
      isSynced: true, provider: "lrclib" }),
  }).mockResolvedValueOnce({
    ok: true, status: 200,
    json: () => Promise.resolve({ syncedLyrics: [], plainLyrics: "Untimed", isSynced: true }),
  });
  await expect(getTrackLyrics("timed")).resolves.toMatchObject({
    syncedLyrics: [{ time: 15.22, text: "Hello" }], isSynced: true, provider: "lrclib",
  });
  await expect(getTrackLyrics("untimed")).resolves.toMatchObject({
    syncedLyrics: null, plainLyrics: "Untimed", isSynced: false,
  });
});

test("artist portrait API preserves provider and tile-fallback metadata", async () => {
  global.fetch.mockResolvedValue({ ok: true, status: 200,
    json: () => Promise.resolve({ imageUrl: "/api/artwork/external/itunes-art",
      imageSource: "itunes", imageKind: "artist-tile-fallback" }) });
  await expect(getArtistPortrait("artist-1", { skipNative: true, skipDeezer: true })).resolves.toEqual({
    url: "/api/artwork/external/itunes-art", source: "itunes", kind: "artist-tile-fallback",
  });
  expect(global.fetch.mock.calls[0][0]).toContain("/api/artists/artist-1/portrait?skipNative=1&skipDeezer=1");
});

test("artist overview adapts a verified keyless portrait, undownloaded albums, and popular tracks", async () => {
  global.fetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      artist: { id: "queen-id", name: "Queen", imageUrl: "/api/artwork/external/portrait-token", albumCount: 1 },
      albums: [
        { id: "local-album", name: "Local Album", artistId: "queen-id", artistName: "Queen" },
        { id: "external_deezer_album_42", title: "More Queen", artist: "Queen", artistId: "queen-id", artworkId: "cover-token" },
      ],
      tracks: [{ id: "local-song", title: "Local Song", artistId: "queen-id", artistName: "Queen" }],
      topTracks: [{ type: "track", id: "external_deezer_track_43", title: "Popular Song", artist: "Queen", source: { kind: "external", count: 0 }, metadata: { artistId: "queen-id" } }],
      localAlbumCount: 1,
      localSongCount: 1,
    }),
  });

  const overview = await getArtistOverview("queen-id");
  expect(overview.artist.imageUrl).toBe("/api/artwork/external/portrait-token");
  expect(overview.artist.album[1]).toMatchObject({
    id: "external_deezer_album_42", source: { kind: "external", count: 0 }, coverArt: "cover-token",
  });
  expect(overview.topTracks[0]).toMatchObject({ title: "Popular Song", artistId: "queen-id" });
  expect(global.fetch).toHaveBeenCalledWith("/api/artists/queen-id/overview", expect.any(Object));

  await getArtistOverview("queen-id", { scope: "local" });
  expect(global.fetch).toHaveBeenLastCalledWith("/api/artists/queen-id/overview?scope=local", expect.any(Object));
});

test("search adapts provider-neutral groups while retaining legacy arrays", async () => {
  global.fetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      artists: [],
      albums: [],
      tracks: [],
      playlists: [],
      degraded: true,
      results: {
        track: [{
          type: "track",
          id: "md_track-1",
          title: "Digital Love",
          subtitle: "Daft Punk",
          artist: "Daft Punk",
          album: "Discovery",
          artwork: { id: "mdart_1", url: "/api/artwork/mdart_1" },
          provider: "library",
          source: { kind: "library", count: 2 },
          availability: { state: "available", availableSourceCount: 2 },
          metadata: { artistId: "md_artist-1", albumId: "md_album-1", durationSeconds: 210 },
        }],
        album: [],
        artist: [],
        playlist: [{
          type: "playlist",
          id: "mdpl_1",
          title: "Night Drive",
          subtitle: "Playlist",
          artist: null,
          album: null,
          artwork: null,
          provider: "musicdeck",
          source: { kind: "musicdeck", count: 1 },
          availability: null,
          metadata: { songCount: 8 },
        }],
      },
    }),
  });

  const result = await searchNavidrome("digital");

  expect(result.degraded).toBe(true);
  expect(result.results.track[0]).toMatchObject({
    type: "track",
    title: "Digital Love",
    coverArt: "mdart_1",
    provider: "library",
    source: { kind: "library", count: 2 },
  });
  expect(result.results.playlist[0]).toMatchObject({
    type: "playlist",
    provider: "musicdeck",
    title: "Night Drive",
  });
});


test("library match batching preserves input order and explicit misses", async () => {
  const match = (item) => {
    const inLibrary = item.id !== "album-99";
    return {
      id: item.id, inLibrary, localTrackId: null, localAlbumId: inLibrary ? `md_${item.id}` : null,
    };
  };
  global.fetch.mockImplementation(async (_path, options) => ({
    ok: true,
    status: 200,
    json: async () => ({ matches: JSON.parse(options.body).items.map(match) }),
  }));
  const items = Array.from({ length: 101 }, (_, index) => ({
    id: `album-${index}`, type: "album", title: "Album", artist: "Artist",
  }));
  expect(await matchLibraryItems(items)).toEqual(items.map(match));
  expect(global.fetch).toHaveBeenCalledTimes(2);
  expect(JSON.parse(global.fetch.mock.calls[0][1].body).items).toHaveLength(100);
  expect(JSON.parse(global.fetch.mock.calls[1][1].body).items).toHaveLength(1);
});

test("stream and artwork URLs never include backend credentials", () => {
  expect(getStreamUrl("track-1")).toBe("/api/tracks/track-1/stream");
  expect(getStreamUrl("track-1", { id: "playable_1" })).toBe("/api/tracks/track-1/stream?playableSource=playable_1");
  expect(getStreamUrl("track-1", { id: "connection", type: "library" }, "320")).toBe("/api/tracks/track-1/stream?source=connection&maxBitRate=320");
  expect(getStreamUrl("track-1", null, "128")).toBe("/api/tracks/track-1/stream?maxBitRate=128");
  expect(getStreamUrl("track-1", { id: "playable_1" }, "320")).toBe("/api/tracks/track-1/stream?playableSource=playable_1&maxBitRate=320");
  expect(getStreamUrl("track-1", null, "256")).toBe("/api/tracks/track-1/stream?maxBitRate=256");
  expect(getStreamUrl("track-1", null, "192")).toBe("/api/tracks/track-1/stream?maxBitRate=192");
  expect(getCoverUrl("art-1")).toBe("/api/artwork/art-1");

  // Thumbnail hints are forwarded to the artwork proxy, and external artwork
  // keeps its own opaque-token route.
  expect(getCoverUrl("art-1", 64)).toBe("/api/artwork/art-1?size=64");
  expect(getCoverUrl("mdplart_sig_mdpl_1", 300)).toBe(
    "/api/artwork/mdplart_sig_mdpl_1?size=300"
  );
  expect(getCoverUrl("extart_1", 64)).toBe("/api/artwork/external/extart_1");
  expect(getCoverUrl(null, 64)).toBeNull();
});

test("playable source resolution sends normalized result data only to MusicDeck", async () => {
  global.fetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      sources: [{ id: "playable_1", type: "external", label: "External source", availability: "available" }],
      degraded: false,
    }),
  });

  await expect(getPlayableSources({
    id: "external_1",
    type: "track",
    title: "External Song",
    provider: "external",
    source: { kind: "external", count: 0 },
  })).resolves.toEqual({
    sources: [{ id: "playable_1", type: "external", label: "External source", availability: "available" }],
    selectedSource: null,
    degraded: false,
  });

  expect(global.fetch).toHaveBeenCalledWith(
    "/api/sources",
    expect.objectContaining({ method: "POST", credentials: "include" })
  );
});


test("recently played reads and writes through MusicDeck endpoints", async () => {
  global.fetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ tracks: [] }),
  });
  global.fetch.mockResolvedValueOnce({
    ok: true,
    status: 201,
    json: () => Promise.resolve({ ok: true }),
  });

  await expect(getRecentlyPlayed()).resolves.toEqual([]);
  await expect(recordRecentlyPlayed("track-1")).resolves.toBeUndefined();

  expect(global.fetch).toHaveBeenNthCalledWith(
    1,
    "/api/recently-played",
    expect.objectContaining({ credentials: "include" })
  );
  expect(global.fetch).toHaveBeenNthCalledWith(
    2,
    "/api/recently-played",
    expect.objectContaining({
      credentials: "include",
      method: "POST",
    })
  );

  global.fetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ tracks: [] }),
  });
  await expect(getRecentlyPlayed({ tasteOnly: true, limit: 6 })).resolves.toEqual([]);
  expect(global.fetch).toHaveBeenNthCalledWith(
    3,
    "/api/recently-played?tasteOnly=1&limit=6",
    expect.objectContaining({ credentials: "include" })
  );
});
