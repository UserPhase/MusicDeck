import { directLayoutChildren, layoutParent, queryLayoutElement } from "../test-utils/domLayout";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import Search from "./Search";
import { getCoverUrl, searchNavidrome, startRadio } from "../api/musicdeck";
import { useMediaQuery } from "../hooks/useMediaQuery";

jest.mock("../hooks/useMediaQuery", () => ({ useMediaQuery: jest.fn(() => false) }));

jest.mock("../api/musicdeck", () => ({
  getCoverUrl: jest.fn(),
  getArtistPortrait: async () => null,
  getMusicBrainzArtistPortrait: async () => null,
  getUserSettings: jest.fn(async () => []),
  startRadio: jest.fn(async () => []),
  updateUserSettings: jest.fn(async () => []),
  searchNavidrome: jest.fn(),
}));

jest.mock("../api/playlists", () => ({
  getPlaylists: jest.fn(async () => []),
  addSongToPlaylist: jest.fn(),
}));

const mockPlaySong = jest.fn();
const mockPlaySongFromSource = jest.fn();
const mockPlayQueue = jest.fn();
const mockPlayContext = jest.fn();

jest.mock("../context/PlayerContext", () => ({
  usePlayer: () => ({
    playSong: mockPlaySong,
    playSongFromSource: mockPlaySongFromSource,
    playQueue: mockPlayQueue,
    playContext: mockPlayContext,
  }),
}));

function renderSearch(query = "love") {
  return render(
    <MemoryRouter initialEntries={[`/search?q=${query}`]}>
      <Search />
    </MemoryRouter>
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  getCoverUrl.mockImplementation((id, size) => {
    if (!id) return null;
    if (id.startsWith("extart_")) return `/api/artwork/external/${id}`;
    return `/api/artwork/${id}${size ? `?size=${size}` : ""}`;
  });
});

test("uses shared empty state for an empty query", () => {
  renderSearch("");

  expect(screen.getByText(/search for an artist, album or song/i)).toHaveClass("library-empty");
});

test("requests a sized album cover in desktop search", async () => {
  searchNavidrome.mockResolvedValue({ results: { album: [{ id: "album-1", title: "Discovery", coverArt: "album-cover" }] } });
  renderSearch();

  const cover = await screen.findByRole("img", { name: "Discovery cover" });
  expect(getCoverUrl).toHaveBeenCalledWith("album-cover", 300);
  expect(cover).toHaveAttribute("src", "/api/artwork/album-cover?size=300");
  expect(cover).toHaveAttribute("loading", "lazy");
  expect(cover).toHaveAttribute("decoding", "async");
});

test("submits and clears queries from the mobile search page", async () => {
  useMediaQuery.mockReturnValue(true);
  searchNavidrome.mockResolvedValue({ results: {} });
  try {
    renderSearch("");
    const form = screen.getByRole("search", { name: "Music search" });
    fireEvent.change(within(form).getByRole("searchbox"), { target: { value: "  Digital Love  " } });
    fireEvent.submit(form);

    await screen.findByText(/no results found/i);
    expect(searchNavidrome).toHaveBeenCalledWith("Digital Love", { mode: expect.any(String), phase: "local", signal: expect.any(AbortSignal) });
    expect(within(form).getByRole("searchbox")).toHaveValue("Digital Love");

    fireEvent.change(within(form).getByRole("searchbox"), { target: { value: "" } });
    fireEvent.submit(form);
    expect(screen.getByText(/search for an artist, album or song/i)).toBeInTheDocument();
  } finally {
    useMediaQuery.mockReturnValue(false);
  }
});

test("aborts both phases of the previous query and ignores its late results", async () => {
  useMediaQuery.mockReturnValue(true);
  let finishOld;
  const old = new Promise(resolve => { finishOld = resolve; });
  searchNavidrome.mockImplementation(query => query === "old" ? old : Promise.resolve({ results: {
    album: [{ id: "new-album", title: "New album" }],
  } }));
  try {
    renderSearch("old");
    await waitFor(() => expect(searchNavidrome).toHaveBeenCalledTimes(2));
    const obsolete = searchNavidrome.mock.calls.map(([, { signal }]) => signal);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search your music" }), { target: { value: "new" } });
    fireEvent.submit(screen.getByRole("search", { name: "Music search" }));
    await screen.findByRole("link", { name: "New album" });
    expect(obsolete.every(signal => signal.aborted)).toBe(true);
    await act(async () => finishOld({ results: { album: [{ id: "old-album", title: "Old album" }] } }));
    expect(screen.queryByRole("link", { name: "Old album" })).not.toBeInTheDocument();
  } finally {
    useMediaQuery.mockReturnValue(false);
  }
});

test("mobile song results use compact artwork rows and desktop keeps duration", async () => {
  searchNavidrome.mockResolvedValue({ results: { track: [{
    id: "track-1", title: "Song", artist: "Artist", album: "Album", coverArt: "mdart_album",
    metadata: { durationSeconds: 120, format: "FLAC" },
    source: { kind: "library", count: 1 },
  }] } });
  useMediaQuery.mockReturnValue(true);
  try {
    const renderView = () => <MemoryRouter initialEntries={["/search?q=love"]}><Search /></MemoryRouter>;
    const { rerender } = render(renderView());
    const table = await screen.findByRole("table", { name: "Search tracks" });
    expect(within(table).getByRole("row", { name: "Song by Artist" })).toHaveClass("track-with-artwork");
    expect(within(table).queryByText("2:00")).not.toBeInTheDocument();
    expect(within(table).queryByText("FLAC")).not.toBeInTheDocument();
    expect(within(table).queryByRole("columnheader", { name: "Duration" })).not.toBeInTheDocument();

    useMediaQuery.mockReturnValue(false);
    rerender(renderView());
    expect(within(table).getByText("2:00")).toBeInTheDocument();
    expect(within(table).getByRole("columnheader", { name: "Duration" })).toBeInTheDocument();
  } finally {
    useMediaQuery.mockReturnValue(false);
  }
});

test("mobile previews lead to full categories without refetching or trimming the playback queue", async () => {
  useMediaQuery.mockReturnValue(true);
  const track = Array.from({ length: 6 }, (_, index) => ({
    id: `song-${index}`, title: `Song ${index + 1}`, artist: "Artist", source: { kind: "library" },
  }));
  const album = Array.from({ length: 4 }, (_, index) => ({ id: `album-${index}`, title: `Album ${index + 1}` }));
  searchNavidrome.mockResolvedValue({ results: {
    track, album, artist: [{ id: "artist", title: "Artist match" }],
  } });
  try {
    renderSearch();
    await screen.findByRole("heading", { name: "Songs" });
    expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent))
      .toEqual(["Songs", "Albums", "Artists"]);
    expect(within(screen.getByRole("table", { name: "Search tracks" })).getAllByRole("row")).toHaveLength(3);
    expect(within(screen.getByRole("region", { name: "Albums" })).getAllByRole("link")).toHaveLength(2);
    fireEvent.click(within(screen.getByRole("row", { name: "Song 2 by Artist" })).getByText("Artist", { selector: ".track-artist" }));
    expect(mockPlayContext).toHaveBeenCalledWith(track, 1, expect.objectContaining({ type: "search", id: "love" }));

    const requestCount = searchNavidrome.mock.calls.length;
    const types = within(screen.getByRole("group", { name: "Result type" }));
    fireEvent.click(screen.getByRole("button", { name: "See all albums" }));
    expect(types.getByRole("button", { name: "Albums" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(1);
    expect(within(screen.getByRole("region", { name: "Albums" })).getAllByRole("link")).toHaveLength(4);
    fireEvent.click(types.getByRole("button", { name: "Songs" }));
    expect(within(screen.getByRole("table", { name: "Search tracks" })).getAllByRole("row")).toHaveLength(6);
    fireEvent.click(types.getByRole("button", { name: "Playlists" }));
    expect(screen.getByText("No playlists found.")).toBeInTheDocument();
    expect(searchNavidrome).toHaveBeenCalledTimes(requestCount);
  } finally {
    useMediaQuery.mockReturnValue(false);
  }
});

test("mobile artist results show portraits and initials in both the preview and Artists filter", async () => {
  useMediaQuery.mockReturnValue(true);
  searchNavidrome.mockResolvedValue({ results: { artist: [
    { id: "external_deezer_artist_7", title: "Queen", coverArt: "extart_queen", source: { kind: "external" } },
    { id: "external_itunes_artist_8", title: "Queen(Ares)", source: { kind: "external" } },
    { id: "local-artist", title: "Another Artist", source: { kind: "library" } },
  ] } });

  try {
    renderSearch();
    const region = within(await screen.findByRole("region", { name: "Artists" }));
    expect(region.getAllByRole("link")).toHaveLength(2);
    const queen = region.getByRole("link", { name: "Queen", exact: true });
    expect(layoutParent(queen)).toHaveClass("artist-grid");
    expect(queen).toHaveAttribute("href", "/artist/ext%3Adeezer%3A7");
    expect((directLayoutChildren(queen).at(0) ?? null)).toHaveClass("artist-cover");
    expect((directLayoutChildren(queen).at(-1) ?? null)).toHaveClass("artist-name");
    await waitFor(() => expect((within(queen).queryAllByAltText(/.*/, { selector: "img" })[0] ?? null)).toHaveAttribute("src", "/api/artwork/external/extart_queen"));
    const otherQueen = region.getByRole("link", { name: "Queen(Ares)", exact: true });
    expect(queryLayoutElement(otherQueen, ".artist-avatar-fallback")).toBeInTheDocument();
    expect((within(otherQueen).queryAllByAltText(/.*/, { selector: "img" })[0] ?? null)).not.toBeInTheDocument();

    fireEvent.click(region.getByRole("button", { name: "See all artists" }));
    expect(region.getAllByRole("link")).toHaveLength(3);
    expect(layoutParent(region.getByRole("link", { name: "Another Artist" }))).toHaveClass("artist-grid");
  } finally {
    useMediaQuery.mockReturnValue(false);
  }
});

test("renders songs, albums, artists, playlists, and availability from universal results", async () => {
  searchNavidrome.mockResolvedValue({
    degraded: true,
    results: {
      track: [{ type: "track", id: "track-1", title: "Song", artist: "Artist", album: "Album", coverArt: null, metadata: { artistId: "artist-1", albumId: "album-1", durationSeconds: 120 }, source: { kind: "library", count: 1 }, provider: "library", availability: { state: "degraded", availableSourceCount: 1 } }],
      album: [{ type: "album", id: "album-1", title: "Album", artist: "Artist", coverArt: null, metadata: {}, source: { kind: "library", count: 2 }, provider: "library", availability: { state: "available", availableSourceCount: 2 } }],
      artist: [{ type: "artist", id: "artist-1", title: "Artist", metadata: {}, source: { kind: "library", count: 1 }, provider: "library", availability: { state: "degraded", availableSourceCount: 1 } }],
      playlist: [{ type: "playlist", id: "playlist-1", title: "Road Trip", metadata: {}, source: { kind: "musicdeck", count: 1 }, provider: "musicdeck", availability: null }],
    },
  });

  renderSearch();

  expect(await screen.findByRole("heading", { name: "Songs" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Albums" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Artists" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Playlists" })).toBeInTheDocument();
  expect(screen.getByText("Road Trip")).toBeInTheDocument();
  expect(screen.getAllByLabelText("Availability: Partially available").length).toBeGreaterThan(0);
  expect(screen.getByLabelText("Availability: 2 sources")).toBeInTheDocument();
  expect(screen.getByText(/some music is temporarily unavailable/i)).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "Songs" })).toHaveClass("search-group-songs");
  expect(screen.getByRole("region", { name: "Albums" })).toHaveClass("search-group-albums");
  expect(screen.getByRole("region", { name: "Artists" })).toHaveClass("search-group-artists");
  expect(screen.getByRole("region", { name: "Playlists" })).toHaveClass("search-group-playlists");
});

test("uses shared loading and error states", async () => {
  searchNavidrome.mockImplementation(() => new Promise(() => {}));
  const { unmount } = renderSearch();

  expect(await screen.findByText(/searching for "love"/i)).toHaveClass("loading");
  unmount();

  const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
  searchNavidrome.mockRejectedValue(new Error("Search unavailable"));
  renderSearch();

  expect(await screen.findByText("Search unavailable")).toHaveClass("error");
  consoleError.mockRestore();
});

test("shows a clear no-results state", async () => {
  searchNavidrome.mockResolvedValue({
    results: { track: [], album: [], artist: [], playlist: [] },
  });

  renderSearch();

  expect(await screen.findByText(/no results found/i)).toHaveClass("library-empty");
});

test("renders external results without provider-specific UI and disables unavailable playback", async () => {
  searchNavidrome.mockResolvedValue({
    results: {
      track: [{
        type: "track",
        id: "external_itunes_1",
        title: "External Song",
        artist: "Artist",
        album: "Album",
        artwork: null,
        provider: "external",
        source: { kind: "external", count: 0 },
        availability: null,
        metadata: { durationSeconds: 180, artistId: "external_itunes_artist_2", albumId: "external_itunes_album_3" },
      }],
      album: [{ id: "external_itunes_album_3", title: "Album", artist: "Artist",
        provider: "external", metadata: { artistId: "external_itunes_artist_2" } }],
      artist: [],
      playlist: [],
    },
  });

  renderSearch();

  expect(await screen.findByLabelText("Available externally")).toHaveTextContent("External");
  expect(screen.queryByText("Available externally")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Play preview of External Song" })).toBeEnabled();
  const tracks = within(screen.getByRole("table", { name: "Search tracks" }));
  const albums = within(screen.getByRole("region", { name: "Albums" }));
  expect(tracks.getByRole("link", { name: "Artist" })).toHaveAttribute("href", "/artist/ext%3Aitunes%3A2");
  expect(tracks.getByRole("link", { name: "Album" })).toHaveAttribute("href", "/album/external_itunes_album_3");
  expect(albums.getByRole("link", { name: "Album" })).toHaveAttribute("href", "/album/external_itunes_album_3");
  expect(albums.getByRole("link", { name: "Artist" })).toHaveAttribute("href", "/artist/ext%3Aitunes%3A2");
  expect(screen.queryByText(/itunes|navidrome|jellyfin/i)).toBeNull();
});

test("starts track radio from the existing track menu", async () => {
  const song = {
    type: "track",
    id: "md_track_1",
    title: "Digital Love",
    artist: "Daft Punk",
    album: "Discovery",
    provider: "library",
    source: { kind: "library", count: 1 },
    metadata: { artistId: "artist-1", albumId: "album-1" },
  };
  searchNavidrome.mockResolvedValue({
    results: { track: [song], album: [], artist: [], playlist: [] },
  });
  startRadio.mockResolvedValue([{ ...song, id: "md_track_2", title: "Something About Us" }]);

  renderSearch();

  fireEvent.click(await screen.findByRole("button", { name: /more options for digital love/i }));
  fireEvent.click(screen.getByRole("menuitem", { name: /start radio/i }));

  await waitFor(() => expect(startRadio).toHaveBeenCalledWith(expect.objectContaining({ type: "track", id: "md_track_1" })));
  await waitFor(() => expect(mockPlayQueue).toHaveBeenCalledWith([expect.objectContaining({ title: "Something About Us" })], 0));
});

test("renders merged library results with a neutral external-source hint", async () => {
  searchNavidrome.mockResolvedValue({
    results: {
      track: [{
        type: "track",
        id: "md_track_1",
        title: "Digital Love",
        artist: "Daft Punk",
        album: "Discovery",
        artwork: null,
        provider: "library",
        providers: ["library", "external"],
        source: { kind: "library", count: 1, externalAvailable: true },
        availability: { state: "available", availableSourceCount: 1 },
        metadata: { durationSeconds: 300 },
      }],
      album: [],
      artist: [],
      playlist: [],
    },
  });

  renderSearch();

  expect(await screen.findByLabelText("Available externally")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Play Digital Love" })).toBeEnabled();
  expect(screen.queryByText(/itunes|navidrome|jellyfin/i)).toBeNull();
});

test("renders local hits before external lookups finish and marks matched items", async () => {
  let resolveExternal;
  searchNavidrome.mockImplementation((_query, options) => options.phase === "local"
    ? Promise.resolve({ results: {
      track: [{ id: "local-1", title: "Local hit", artist: "GEMS", provider: "library", source: { kind: "library", count: 1 } }],
      album: [], artist: [], playlist: [],
    } })
    : new Promise((resolve) => { resolveExternal = resolve; }));

  renderSearch();
  expect(await screen.findByText("Local hit")).toBeInTheDocument();
  expect(screen.getByText(/looking for more music/i)).toBeInTheDocument();

  await act(async () => resolveExternal({ results: {
    track: [{ id: "external-1", title: "Matched hit", artist: "GEMS", provider: "external", source: { kind: "external", count: 0 }, inLibrary: true }],
    album: [{ id: "external-album", title: "Matched album", artist: "GEMS", provider: "external", source: { kind: "external", count: 0 }, inLibrary: true }],
    artist: [], playlist: [],
  } }));
  expect(screen.getAllByLabelText("In your library")).toHaveLength(2);
  expect(screen.queryByText(/looking for more music/i)).not.toBeInTheDocument();
});
