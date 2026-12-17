import { adjacentLayoutElement, closestLayoutElement, directLayoutChildren, queryLayoutElement, queryLayoutElements } from "../test-utils/domLayout";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import Home from "./Home";
import { getReleaseFeed } from "../api/artistFollows";
import { artistOverviewQueryClient } from "../api/artistOverviewQuery";
import { getAlbum, getAlbums, getArtistPortrait, getArtistTracks, getArtists, getCoverUrl, getMediaCheckpoints, getMusicBrainzArtistPortrait, getRecentlyAddedSongs, getRecommendations } from "../api/musicdeck";
import { useAuth } from "../context/AuthContext";
import { usePlayer } from "../context/PlayerContext";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { toUnifiedTrack } from "../types/track";
import { addSongToPlaylist, editPlaylistTracks, getPlaylists, getRecentlyPlayedPlaylists } from "../api/playlists";
import { offlineDownloadEngine } from "../services/storage/OfflineDownloadEngine";
import { writeHomeMetadataCache } from "../services/storage/homeMetadataCache";

jest.mock("../api/musicdeck", () => ({
  getAlbum: jest.fn(),
  getAlbums: jest.fn(),
  getArtistTracks: jest.fn(),
  getArtists: jest.fn(),
  getArtistPortrait: jest.fn(async () => null),
  getCoverUrl: jest.fn(),
  getMediaCheckpoints: jest.fn(),
  getMusicBrainzArtistPortrait: jest.fn(),
  getRecentlyAddedSongs: jest.fn(),
  getRecommendations: jest.fn(),
  getSavedDiscoveries: jest.fn(async () => ({ discoveries: [] })),
  LISTENING_ACTIVITY_CHANGED_EVENT: "musicdeck:listening-activity-changed",
}));

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../api/artistFollows", () => ({ getReleaseFeed: jest.fn(async () => ({ releases: [], artists: [], hasMore: false })) }));
jest.mock("../context/PlayerContext", () => ({ usePlayer: jest.fn() }));
jest.mock("../hooks/useMediaQuery", () => ({ useMediaQuery: jest.fn() }));
jest.mock("../utils/downloadManager", () => ({
  isDownloadedToDevice: async () => false, readOfflineTrack: async () => null, deleteOfflineTrack: async () => {}, downloadToDevice: jest.fn(),
  isDeviceDownloadPending: () => false, subscribeDeviceDownload: () => () => {},
}));
jest.mock("../api/playlists", () => ({
  getPlaylists: jest.fn(), getRecentlyPlayedPlaylists: jest.fn(), getPinnedPlaylists: jest.fn(async () => []),
  getPlaylist: jest.fn(async () => ({ entry: [], itemIds: [] })), addSongToPlaylist: jest.fn(), editPlaylistTracks: jest.fn(),
}));

const playSong = jest.fn();
const playQueue = jest.fn();
const togglePlay = jest.fn();
const album = { id: "album-1", name: "Discovery", artist: "Daft Punk", coverArt: "art-1" };
const song = { id: "track-1", title: "Digital Love", artist: "Daft Punk", artistId: "artist-1", coverArt: "art-1", duration: 241 };
const artist = { id: "artist-1", name: "Daft Punk", coverArt: "artist-art", playCount: 0 };

beforeEach(() => artistOverviewQueryClient.clear());

function renderHome({ recentlyPlayed = [song], recentHistoryLoading = false, albums = [album], artists = [artist], recommendations = [song],
  checkpoints = [], mobile = false, recentPlaylists = [], currentSong = null, isPlaying = false, recentlyAdded = [song] } = {}) {
  jest.clearAllMocks();
  getReleaseFeed.mockResolvedValue({ releases: [], artists: [], hasMore: false });
  getCoverUrl.mockImplementation((id) => id ? `/api/artwork/${id}` : null);
  useAuth.mockReturnValue({ session: { id: "sam", displayName: "Sam", username: "sam" } });
  usePlayer.mockReturnValue({ playSong, playQueue, recentlyPlayed, recentHistoryLoading, currentSong, isPlaying, togglePlay });
  useMediaQuery.mockReturnValue(mobile);
  getMediaCheckpoints.mockResolvedValue({ items: checkpoints });
  getAlbums.mockResolvedValue(albums);
  getRecentlyAddedSongs.mockResolvedValue(recentlyAdded);
  getArtists.mockResolvedValue(artists);
  getArtistPortrait.mockResolvedValue(null);
  getMusicBrainzArtistPortrait.mockResolvedValue(null);
  getArtistTracks.mockResolvedValue([song]);
  getRecommendations.mockResolvedValue({ sections: [{ id: "mix", items: recommendations }] });
  getAlbum.mockResolvedValue({ song: [song] });
  getPlaylists.mockResolvedValue([{ id: "playlist-1", name: "Favorites", songCount: 0 }]);
  getRecentlyPlayedPlaylists.mockResolvedValue(recentPlaylists);
  addSongToPlaylist.mockResolvedValue({ success: true });
  editPlaylistTracks.mockResolvedValue({ id: "playlist-1" });

  return render(<MemoryRouter><Home /></MemoryRouter>);
}

async function waitForHome() {
  expect(await screen.findByRole("heading", { name: "Discover Albums" })).toBeInTheDocument();
}

test("checks the same portrait fallback as artist pages for artists missing pictures", async () => {
  renderHome();
  await waitFor(() => expect(getMusicBrainzArtistPortrait).toHaveBeenCalledWith(artist.id));
});

test("renders the artist shelves and discovery sections with a personalized greeting", async () => {
  renderHome();

  expect(screen.getByRole("heading", { name: "Welcome back, Sam" })).toBeInTheDocument();
  await waitForHome();

  [
    "Continue Listening",
    "Recently Added Albums",
    "Discover Artists",
    "Recently Added Songs",
    "Discover Tracks",
    "Discover Albums",
    "Unexplored Artists",
    "Try Something Different",
  ].forEach((heading) => expect(screen.getByRole("heading", { name: heading })).toBeInTheDocument());
  expect(getRecentlyPlayedPlaylists).not.toHaveBeenCalled();
});

test("shows a placeholder before recent history has resolved", async () => {
  const view = renderHome({ recentlyPlayed: [], recentHistoryLoading: true });
  await waitForHome();
  const shelf = within(screen.getByRole("region", { name: "Continue Listening" }));
  expect(shelf.getByLabelText("Loading section")).toBeInTheDocument();
  expect(shelf.queryByText(/start listening/i)).not.toBeInTheDocument();

  usePlayer.mockReturnValue({ ...usePlayer(), recentHistoryLoading: false, recentlyPlayed: [song] });
  view.rerender(<MemoryRouter><Home /></MemoryRouter>);
  expect(shelf.getByText(song.title)).toBeInTheDocument();
  expect(shelf.queryByLabelText("Loading section")).not.toBeInTheDocument();
});

test("shows all played playlists in server order before recently added albums on mobile", async () => {
  renderHome({ mobile: true, recentPlaylists: [
    { id: "regular-1", name: "Night Drive", coverArt: "cover-1" },
    { id: "smart-1", name: "Slow Mornings", isSmart: true },
    { id: "regular-2", name: "Road Trip" },
  ] });

  const shelf = await screen.findByRole("region", { name: "Recently Played Playlists" });
  const links = within(shelf).getAllByRole("link");
  expect(links[0]).toHaveAccessibleName("Night Drive");
  expect(links[1]).toHaveAccessibleName("Slow Mornings");
  expect(links[2]).toHaveAccessibleName("Road Trip");
  expect(links.map((link) => link.getAttribute("href"))).toEqual(["/playlist/regular-1", "/smart-playlist/smart-1", "/playlist/regular-2"]);
  expect((within(links[0]).queryAllByAltText(/.*/, { selector: "img" })[0] ?? null)).toHaveAttribute("src", "/api/artwork/cover-1");
  expect(adjacentLayoutElement(shelf, "next")).toHaveAttribute("aria-labelledby", "recent-albums-title");
});

test("hides the shelf when the mobile listener has no playlist history", async () => {
  renderHome({ mobile: true });
  await waitForHome();

  expect(getRecentlyPlayedPlaylists).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("region", { name: "Recently Played Playlists" })).not.toBeInTheDocument();
});

test("uses same-origin fallback covers for missing recent album and listening artwork", async () => {
  renderHome({
    albums: [{ id: "album-missing", name: "Discovery", artist: "Daft Punk", coverArt: null }],
    recentlyPlayed: [{ ...song, coverArt: null, album: "Discovery" }],
  });
  await waitForHome();
  const albums = screen.getByRole("region", { name: "Recently Added Albums" });
  const listening = screen.getByRole("region", { name: "Continue Listening" });
  const expected = "/api/metadata/album-artwork?artist=Daft+Punk&album=Discovery";
  expect((within(albums).queryAllByAltText(/.*/, { selector: "img" })[0] ?? null)).toHaveAttribute("src", expected);
  expect((within(listening).queryAllByAltText(/.*/, { selector: "img" })[0] ?? null)).toHaveAttribute("src", expected);
});

test("keeps song discovery in two ordered sections within the split layout", async () => {
  renderHome();
  await waitForHome();

  const discovery = screen.getByRole("region", { name: "Track discovery" });
  expect(discovery).toHaveClass("home-discovery-split");
  const sections = Array.from(directLayoutChildren(discovery));
  expect(sections).toHaveLength(2);
  expect(sections[0]).toHaveAttribute("aria-labelledby", "recent-tracks-title");
  expect(sections[1]).toHaveAttribute("aria-labelledby", "discover-tracks-title");
  sections.forEach((section) => expect(section).toHaveClass("home-track-panel"));
});

test("shows three tracks with covers and compact metadata in each mobile song list", async () => {
  const tracks = Array.from({ length: 6 }, (_, index) => ({
    ...song, id: `track-${index}`, title: `Song ${index}`, metadata: { audioMetadata: { codec: "flac" } },
  }));
  const { rerender } = renderHome({ mobile: true, recentlyPlayed: tracks, recentlyAdded: tracks, recommendations: tracks });
  const lists = ["Recently Added Songs", "Discover Tracks", "Try Something Different"];

  for (const name of lists) {
    const list = screen.getByRole("region", { name });
    const rows = await within(list).findAllByRole("row");
    expect(rows.map((row) => queryLayoutElement(row, ".track-title").textContent)).toEqual(tracks.slice(0, 3).map(track => track.title));
    expect(queryLayoutElements(list, ".track-cover-art img")).toHaveLength(3);
    expect(queryLayoutElement(list, ".track-number-text, .track-duration, .audio-quality-badge")).toBeNull();
    expect(within(list).getByRole("button", { name: "More options for Song 0" })).toBeInTheDocument();
  }
  expect(within(screen.getByRole("region", { name: "Continue Listening" })).getAllByRole("row")).toHaveLength(6);

  useMediaQuery.mockReturnValue(false);
  rerender(<MemoryRouter><Home /></MemoryRouter>);
  const recentList = screen.getByRole("region", { name: "Recently Added Songs" });
  expect(within(recentList).getAllByRole("row")).toHaveLength(6);
  expect(queryLayoutElement(recentList, ".track-number-text")).toBeInTheDocument();
  expect(queryLayoutElement(recentList, ".track-duration")).toHaveTextContent("4:01");
  expect(queryLayoutElement(recentList, ".audio-quality-badge")).toHaveTextContent("FLAC");
});

test("opens artists using the same linked portrait card as Explore", async () => {
  renderHome();
  await waitForHome();

  const section = screen.getByRole("region", { name: "Discover Artists" });
  const link = await waitFor(() => {
    const card = queryLayoutElement(section, ".explore-artist");
    expect(card).toHaveAttribute("href", "/artist/artist-1");
    return card;
  });
  expect(queryLayoutElement(link, ".explore-artist-image")).toBeInTheDocument();
  expect((within(section).queryAllByRole("button", { hidden: true })[0] ?? null)).toBeNull();
});

test("plays a recently heard track from Continue Listening", async () => {
  renderHome();
  await waitForHome();

  const section = screen.getByRole("region", { name: "Continue Listening" });
  expect(queryLayoutElement(section, ".track-cover-art img")).toHaveAttribute("src", "/api/artwork/art-1");
  expect(queryLayoutElement(section, ".track-number-text")).toBeNull();
  fireEvent.click(screen.getAllByRole("button", { name: /digital love/i })[0]);
  expect(playSong).toHaveBeenCalledWith(toUnifiedTrack(song, "home"), 0);
  fireEvent.click(screen.getAllByRole("button", { name: "More options for Digital Love" })[0]);
  fireEvent.click(screen.getByRole("menuitem", { name: "Add to playlist" }));
  const favorite = await screen.findByRole("button", { name: "Favorites" });
  await waitFor(() => expect(favorite).toBeEnabled());
  expect(screen.getByRole("dialog", { name: "Add to playlist" })).toContainElement(favorite);
  fireEvent.click(favorite);
  await waitFor(() => expect(editPlaylistTracks).toHaveBeenCalledWith("playlist-1", { action: "add", trackIds: ["track-1"] }));
  expect(playSong).toHaveBeenCalledTimes(1);
});

test("plays an album through its fetched queue", async () => {
  renderHome();
  await screen.findAllByText("Discovery");

  fireEvent.click(screen.getAllByRole("button", { name: /play discovery/i })[0]);
  await waitFor(() => expect(getAlbum).toHaveBeenCalledWith("album-1"));
  await waitFor(() => expect(playQueue).toHaveBeenCalledWith([song], 0, {
      type: "album", id: "album-1", name: "Discovery", coverArt: "art-1",
    }));
});

test("keeps the first recording in each track grid and fills the remaining slots", async () => {
  const newest = { ...song, id: "newest", coverArt: "newest-art", playedAt: "2026-11-20T13:00:00Z" };
  const older = { ...newest, id: "older", title: "Digital-Love", coverArt: "older-art", playedAt: "2026-11-19T13:00:00Z" };
  const distinct = Array.from({ length: 5 }, (_, index) => ({ ...song, id: `unique-${index}`, title: `Unique song ${index}` }));
  const feed = [newest, { ...newest }, older, ...distinct];
  renderHome({ recentlyPlayed: feed, recommendations: feed, recentlyAdded: feed });
  await waitFor(() => {
    for (const title of ["Continue Listening", "Recently Added Songs", "Discover Tracks", "Try Something Different"]) {
      const section = screen.getByRole("region", { name: title });
      expect(Array.from(queryLayoutElements(section, ".track-title")).map((item) => item.textContent)).toEqual(
        [newest, ...distinct].map((track) => track.title),
      );
    }
  });
  const history = within(screen.getByRole("region", { name: "Continue Listening" }));
  fireEvent.click(history.getByRole("button", { name: "Play Digital Love" }));
  expect(playSong).toHaveBeenCalledWith(expect.objectContaining({ id: newest.id, coverArt: newest.coverArt }), 0);
});

test("follows the current album and credited artists on mobile Home", async () => {
  const guest = { id: "guest-1", name: "Romanthony" };
  const currentSong = { ...song, metadata: { albumId: album.id }, artistCredits: [guest] };
  const { rerender } = renderHome({ mobile: true, currentSong, isPlaying: true,
    albums: [album, { ...album, id: "album-2" }], artists: [artist, guest, { ...artist, id: "artist-2" }],
  });

  const albums = within(await screen.findByRole("region", { name: "Recently Added Albums" }));
  const pause = await albums.findByRole("button", { name: "Pause Discovery" });
  expect(closestLayoutElement(pause, "article")).toHaveClass("is-current");
  expect(queryLayoutElement(pause, ".track-equalizer")).toHaveClass("is-animating");
  expect(closestLayoutElement(albums.getByRole("button", { name: "Play Discovery" }), "article")).not.toHaveClass("is-current");
  fireEvent.click(pause);
  expect(togglePlay).toHaveBeenCalledTimes(1);
  expect(getAlbum).not.toHaveBeenCalled();

  for (const title of ["Discover Artists", "Unexplored Artists"]) {
    const artists = within(screen.getByRole("region", { name: title }));
    const [primary, sameName] = await artists.findAllByRole("link", { name: artist.name });
    expect(primary).toHaveClass("is-current");
    expect(primary).toHaveAttribute("aria-description", "Now playing");
    expect(sameName).not.toHaveClass("is-current");
    expect(queryLayoutElement(artists.getByRole("link", { name: guest.name }), ".track-equalizer")).toHaveClass("is-animating");
  }

  usePlayer.mockReturnValue({ ...usePlayer(), isPlaying: false });
  rerender(<MemoryRouter><Home /></MemoryRouter>);
  fireEvent.click(albums.getByRole("button", { name: "Resume Discovery" }));
  expect(togglePlay).toHaveBeenCalledTimes(2);
  expect(getAlbum).not.toHaveBeenCalled();
  expect(within(screen.getByRole("region", { name: "Discover Artists" })).getByRole("link", { name: guest.name }))
    .toHaveAttribute("aria-description", "Playback paused");

  useMediaQuery.mockReturnValue(false);
  rerender(<MemoryRouter><Home /></MemoryRouter>);
  expect(albums.getAllByRole("button", { name: "Play Discovery" })).toHaveLength(2);
  expect(screen.getAllByRole("link", { name: guest.name }).every((link) => !link.classList.contains("is-current"))).toBe(true);
});

test("shows an empty listening state instead of recently added songs when history is empty", async () => {
  renderHome({ recentlyPlayed: [] });
  await waitForHome();

  await waitFor(() => {
    const section = screen.getByRole("region", { name: "Continue Listening" });
    expect(queryLayoutElements(section, ".track")).toHaveLength(0);
  });
  await waitFor(() => {
    const section = screen.getByRole("region", { name: "Continue Listening" });
    expect(section).toHaveTextContent("Start listening and your recent music will appear here.");
  });
});

test("shows the last six listened songs without the album and playlist progress shelf", async () => {
  const history = Array.from({ length: 8 }, (_, index) => ({ ...song, id: `recent-${index}`, title: `Recent song ${index}` }));
  renderHome({ recentlyPlayed: history, checkpoints: [{
    type: "album", mediaId: album.id, title: album.name, trackId: song.id,
    trackIndex: 0, trackCount: 1, positionSeconds: 102.125, progress: .42, capturedAt: 1,
  }] });
  await waitForHome();

  const section = screen.getByRole("region", { name: "Continue Listening" });
  expect(queryLayoutElement(section, ".home-track-list")).toHaveClass("home-continue-grid");
  expect(Array.from(queryLayoutElements(section, ".track-title")).map((title) => title.textContent)).toEqual(history.slice(0, 6).map((track) => track.title));
  expect(queryLayoutElements(section, ".track-cover-art")).toHaveLength(6);
  expect(queryLayoutElements(section, ".track-number-text")).toHaveLength(0);
  expect(screen.queryByRole("heading", { name: "Resume albums and playlists" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Resume from Track/ })).not.toBeInTheDocument();
  expect(getMediaCheckpoints).not.toHaveBeenCalled();
});

test("ranks local discover albums and artists from listening-based recommendations", async () => {
  const secondAlbum = { id: "album-2", name: "Homework", artist: "Daft Punk", coverArt: "art-2" };
  const secondArtist = { id: "artist-2", name: "Justice", coverArt: "art-3" };
  renderHome({
    albums: [album],
    artists: [artist, secondArtist],
    recommendations: [{ ...song, album: secondAlbum.name, coverArt: secondAlbum.coverArt,
      metadata: { albumId: secondAlbum.id, artistId: secondArtist.id } }],
  });

  const albumSection = screen.getByRole("region", { name: "Discover Albums" });
  const recommendedAlbum = await within(albumSection).findByRole("link", { name: "Open Homework" });
  expect(recommendedAlbum).toHaveAttribute("href", "/album/album-2");
  expect(queryLayoutElement(albumSection, ".explore-card-name")).toHaveTextContent("Homework");
  await waitFor(() => {
    const artistSection = screen.getByRole("region", { name: "Discover Artists" });
    expect(queryLayoutElement(artistSection, ".explore-artist")).toHaveTextContent("Justice");
  });
  expect(getArtists).toHaveBeenCalledTimes(1);
  expect(getAlbums).toHaveBeenCalledTimes(1);
  expect(getAlbums).toHaveBeenCalledWith(7, expect.any(AbortSignal));
  expect(getRecommendations).toHaveBeenCalledWith(["discover"], 14);
  expect(getAlbum).not.toHaveBeenCalled();
});

test("reuses fresh Home catalog requests on remount and scopes them to the signed-in account", async () => {
  const { unmount } = renderHome();
  await within(screen.getByRole("region", { name: "Unexplored Artists" })).findByText("Daft Punk");
  unmount();

  const home = () => <MemoryRouter><Home /></MemoryRouter>;
  const { rerender } = render(home());
  await within(screen.getByRole("region", { name: "Unexplored Artists" })).findByText("Daft Punk");
  expect(getArtists).toHaveBeenCalledTimes(1);
  expect(getAlbums).toHaveBeenCalledTimes(1);

  getArtists.mockResolvedValue([{ id: "artist-alice", name: "Alice Artist" }]);
  useAuth.mockReturnValue({ session: { id: "alice", username: "Alice" } });
  rerender(home());
  expect(screen.queryByText("Daft Punk", { selector: ".explore-card-name" })).not.toBeInTheDocument();
  await within(screen.getByRole("region", { name: "Unexplored Artists" })).findByText("Alice Artist");
  expect(getArtists).toHaveBeenCalledTimes(2);
  expect(getAlbums).toHaveBeenCalledTimes(2);
});

test("renders offline Home with non-blocking indicator, top Downloaded shelf, cached shelves, and dimmed un-downloaded items", async () => {
  localStorage.clear();
  const retrySession = jest.fn();
  const downloadedAlbum = { id: "album-dl", name: "Discovery", artist: "Daft Punk", coverArt: "art-1" };
  const unDownloadedAlbum = { id: "album-cloud", name: "Homework", artist: "Daft Punk", coverArt: "art-2" };
  const downloadedSong = { id: "track-dl", title: "Digital Love", artist: "Daft Punk", album: "Discovery", albumId: "album-dl", duration: 241 };
  const unDownloadedSong = { id: "track-cloud", title: "Around the World", artist: "Daft Punk", album: "Homework", albumId: "album-cloud", duration: 429 };

  writeHomeMetadataCache("sam", {
    recentAlbums: [downloadedAlbum, unDownloadedAlbum],
    recentTracks: [downloadedSong, unDownloadedSong],
    discoverArtists: [artist],
  });

  const savedManifest = {
    key: "sam:track-dl",
    owner: "sam",
    track_id: "track-dl",
    track: downloadedSong,
    file_size: 1024,
    checksum: "abc",
    status: "verified",
    quality: "320kbps",
    downloaded_at: new Date().toISOString(),
  };
  const snapshotSpy = jest.spyOn(offlineDownloadEngine, "getSnapshot").mockReturnValue({
    tracks: [savedManifest],
    jobs: [],
    collections: [{
      key: "sam:album:album-dl",
      owner: "sam",
      kind: "album",
      id: "album-dl",
      name: "Discovery",
      trackIds: ["track-dl"],
      trackCount: 1,
    }],
    error: null,
  });
  const ownerSpy = jest.spyOn(offlineDownloadEngine, "getOwner").mockReturnValue("sam");
  const onLineSpy = jest.spyOn(navigator, "onLine", "get").mockReturnValue(false);

  try {
    jest.clearAllMocks();
    getCoverUrl.mockImplementation((id) => id ? `/api/artwork/${id}` : null);
    getArtistPortrait.mockResolvedValue(null);
    getMusicBrainzArtistPortrait.mockResolvedValue(null);
    getArtistTracks.mockResolvedValue([]);
    useAuth.mockReturnValue({
      status: "reconnecting",
      session: null,
      offlineOwner: "sam",
      offlineProfile: { id: "sam", displayName: "Sam", username: "sam" },
      isAuthenticated: false,
      isReconnecting: true,
      retrySession,
    });
    usePlayer.mockReturnValue({ playSong, playQueue, recentlyPlayed: [downloadedSong, unDownloadedSong], currentSong: null, isPlaying: false, togglePlay });
    useMediaQuery.mockReturnValue(false);

    render(<MemoryRouter><Home /></MemoryRouter>);

    // Greeting uses remembered offline profile and non-blocking offline bar is visible.
    expect(screen.getByRole("heading", { name: "Welcome back, Sam" })).toBeInTheDocument();
    const offlineBar = screen.getByRole("status");
    expect(offlineBar).toHaveTextContent(/Offline/i);
    expect(within(offlineBar).getByRole("link", { name: "Downloads" })).toHaveAttribute("href", "/downloads");
    fireEvent.click(within(offlineBar).getByRole("button", { name: "Retry" }));
    expect(retrySession).toHaveBeenCalledTimes(1);

    // Downloaded / Offline Ready shelf appears at the top above Continue Listening.
    const downloadedShelf = screen.getByRole("region", { name: "Downloaded" });
    const continueShelf = screen.getByRole("region", { name: "Continue Listening" });
    expect(downloadedShelf.compareDocumentPosition(continueShelf) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(downloadedShelf).getByText("Offline Ready")).toBeInTheDocument();
    expect(within(downloadedShelf).getByText("Digital Love")).toBeInTheDocument();

    // Play all starts playing verified offline tracks without hitting network APIs.
    fireEvent.click(within(downloadedShelf).getByRole("button", { name: /Play all/i }));
    expect(playQueue).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: "track-dl", offlineOnly: true })]),
      0,
      expect.objectContaining({ type: "downloads" }),
    );
    expect(getAlbums).not.toHaveBeenCalled();

    // Cached albums shelf renders; un-downloaded album is dimmed while downloaded album stays crisp.
    const recentAlbumsShelf = screen.getByRole("region", { name: "Recently Added Albums" });
    const albumCards = Array.from(queryLayoutElements(recentAlbumsShelf, ".explore-album"));
    expect(albumCards).toHaveLength(2);
    expect(albumCards[0]).not.toHaveClass("is-offline-unavailable");
    expect(albumCards[1]).toHaveClass("is-offline-unavailable");
    expect(albumCards[1]).toHaveAttribute("data-offline-unavailable", "true");

    // Un-downloaded track in cached Recently Added Songs is dimmed and disabled; downloaded track stays playable.
    const recentSongsShelf = screen.getByRole("region", { name: "Recently Added Songs" });
    const trackRows = within(recentSongsShelf).getAllByRole("row");
    expect(trackRows[0]).not.toHaveClass("track-offline-unavailable");
    expect(trackRows[1]).toHaveClass("track-offline-unavailable");
    expect(trackRows[1]).toHaveAttribute("aria-disabled", "true");
  } finally {
    snapshotSpy.mockRestore();
    ownerSpy.mockRestore();
    onLineSpy.mockRestore();
    localStorage.clear();
  }
});
