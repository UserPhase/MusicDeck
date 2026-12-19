import { adjacentLayoutElement, closestLayoutElement, directLayoutChildren, queryLayoutElement, queryLayoutElements } from "../test-utils/domLayout";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import Home from "./Home";
import { getReleaseFeed } from "../api/artistFollows";
import { artistOverviewQueryClient } from "../api/artistOverviewQuery";
import { getAlbum, getAlbums, getArtistPortrait, getArtistTracks, getArtists, getCoverUrl, getMediaCheckpoints, getMusicBrainzArtistPortrait, getRecentlyAddedSongs, getRecommendations } from "../api/musicdeck";
import { useAuth } from "../context/AuthContext";
import { usePlayer } from "../context/PlayerContext";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { toUnifiedTrack } from "../types/track";
import { addSongToPlaylist, editPlaylistTracks, getPlaylist, getPlaylists, getRecentlyPlayedPlaylists } from "../api/playlists";
import { offlineDownloadEngine } from "../services/storage/OfflineDownloadEngine";
import { writeHomeMetadataCache } from "../services/storage/homeMetadataCache";
import { useShelfTasteRevision } from "../hooks/useShelfTasteRevision";
import { setHomeFormatBadges } from "../hooks/useHomeFormatBadges";

jest.mock("../hooks/useShelfTasteRevision", () => ({ useShelfTasteRevision: jest.fn(() => null) }));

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
const resumeMedia = jest.fn();
const togglePlay = jest.fn();
const album = { id: "album-1", name: "Discovery", artist: "Daft Punk", coverArt: "art-1" };
const song = { id: "track-1", title: "Digital Love", artist: "Daft Punk", artistId: "artist-1", coverArt: "art-1", duration: 241 };
const artist = { id: "artist-1", name: "Daft Punk", coverArt: "artist-art", playCount: 0 };

beforeEach(() => {
  useShelfTasteRevision.mockReturnValue(null);
  artistOverviewQueryClient.clear();
  localStorage.clear();
  getMediaCheckpoints.mockResolvedValue({ items: [] });
  getRecentlyPlayedPlaylists.mockResolvedValue([]);
});

function renderHome({ recentlyPlayed = [song], recentHistoryLoading = false, albums = [album], artists = [artist], recommendations = [song],
  checkpoints = [], mobile = false, recentPlaylists = [], currentSong = null, isPlaying = false, recentlyAdded = [song] } = {}) {
  jest.clearAllMocks();
  getReleaseFeed.mockResolvedValue({ releases: [], artists: [], hasMore: false });
  getCoverUrl.mockImplementation((id) => id ? `/api/artwork/${id}` : null);
  useAuth.mockReturnValue({ session: { id: "sam", displayName: "Sam", username: "sam" } });
  usePlayer.mockReturnValue({ playSong, playQueue, resumeMedia, recentlyPlayed, recentHistoryLoading, currentSong, isPlaying, togglePlay });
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
    "Jump Back In",
    "Recently Added Albums",
    "Discover Artists",
    "Recently Added Songs",
    "Discover Tracks",
    "Discover Albums",
    "Unexplored Artists",
    "Try Something Different",
  ].forEach((heading) => expect(screen.getByRole("heading", { name: heading })).toBeInTheDocument());
  expect(getRecentlyPlayedPlaylists).toHaveBeenCalledTimes(1);
});

test("shows a placeholder before recent history has resolved", async () => {
  const view = renderHome({ recentlyPlayed: [], recentHistoryLoading: true });
  await waitForHome();
  const shelf = within(screen.getByRole("region", { name: "Jump Back In" }));
  expect(shelf.getByLabelText("Loading section")).toBeInTheDocument();
  expect(shelf.queryByText(/start listening/i)).not.toBeInTheDocument();

  usePlayer.mockReturnValue({ ...usePlayer(), recentHistoryLoading: false, recentlyPlayed: [song] });
  view.rerender(<MemoryRouter><Home /></MemoryRouter>);
  expect(shelf.getByText(song.title)).toBeInTheDocument();
  expect(shelf.queryByLabelText("Loading section")).not.toBeInTheDocument();
});

test("shows played playlists in server order on mobile Jump Back In", async () => {
  renderHome({ mobile: true, recentPlaylists: [
    { id: "regular-1", name: "Night Drive", coverArt: "cover-1" },
    { id: "smart-1", name: "Slow Mornings", isSmart: true },
    { id: "regular-2", name: "Road Trip" },
  ] });

  const shelf = await screen.findByRole("region", { name: "Jump Back In" });
  await within(shelf).findByRole("link", { name: "Night Drive" });
  const links = within(shelf).getAllByRole("link").filter(link => link.classList.contains("jump-back-in-link"));
  expect(links[0]).toHaveAccessibleName("Night Drive");
  expect(links[1]).toHaveAccessibleName("Slow Mornings");
  expect(links[2]).toHaveAccessibleName("Road Trip");
  expect(links.map((link) => link.getAttribute("href"))).toEqual(["/playlist/regular-1", "/smart-playlist/smart-1", "/playlist/regular-2"]);
  expect(within(within(shelf).getByRole("link", { name: "Night Drive" })).getByAltText("Night Drive cover")).toHaveAttribute("src", "/api/artwork/cover-1");
  expect(adjacentLayoutElement(shelf, "next")).toHaveAttribute("aria-label", "Track discovery");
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
  const listening = screen.getByRole("region", { name: "Jump Back In" });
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
  expect(sections[0]).toHaveAttribute("aria-labelledby", "discover-tracks-title");
  expect(sections[1]).toHaveAttribute("aria-labelledby", "recent-tracks-title");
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
  expect(within(screen.getByRole("region", { name: "Jump Back In" })).getAllByRole("row")).toHaveLength(6);

  useMediaQuery.mockReturnValue(false);
  rerender(<MemoryRouter><Home /></MemoryRouter>);
  const recentList = screen.getByRole("region", { name: "Recently Added Songs" });
  expect(within(recentList).getAllByRole("row")).toHaveLength(6);
  expect(queryLayoutElement(recentList, ".track-number-text")).toBeInTheDocument();
  expect(queryLayoutElement(recentList, ".track-duration")).toHaveTextContent("4:01");
  expect(queryLayoutElement(recentList, ".audio-quality-badge")).toBeNull();
  act(() => setHomeFormatBadges(true));
  expect(queryLayoutElement(recentList, ".audio-quality-badge")).toHaveTextContent("FLAC");
  act(() => setHomeFormatBadges(false));
  expect(queryLayoutElement(recentList, ".audio-quality-badge")).toBeNull();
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

test("plays a recently heard track from Jump Back In", async () => {
  renderHome();
  await waitForHome();

  const section = screen.getByRole("region", { name: "Jump Back In" });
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
    for (const title of ["Jump Back In", "Recently Added Songs", "Discover Tracks", "Try Something Different"]) {
      const section = screen.getByRole("region", { name: title });
      expect(Array.from(queryLayoutElements(section, ".track-title")).map((item) => item.textContent)).toEqual(
        [newest, ...distinct].map((track) => track.title),
      );
    }
  });
  const history = within(screen.getByRole("region", { name: "Jump Back In" }));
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
    const section = screen.getByRole("region", { name: "Jump Back In" });
    expect(queryLayoutElements(section, ".track")).toHaveLength(0);
  });
  await waitFor(() => {
    const section = screen.getByRole("region", { name: "Jump Back In" });
    expect(section).toHaveTextContent("Start listening and your recent music will appear here.");
  });
});

test("prioritizes unfinished collections, resumes exactly, and allows an explicit normal replay", async () => {
  const history = Array.from({ length: 8 }, (_, index) => ({ ...song, id: `recent-${index}`, title: `Recent song ${index}` }));
  renderHome({ recentlyPlayed: history, checkpoints: [{
    type: "album", mediaId: album.id, title: album.name, trackId: song.id,
    trackIndex: 0, trackCount: 1, positionSeconds: 102.125, progress: .42, capturedAt: 1,
  }] });
  await waitForHome();

  const section = screen.getByRole("region", { name: "Jump Back In" });
  const resume = await within(section).findByRole("button", { name: "Resume Discovery" });
  expect(within(section).getByRole("img", { name: "42% complete" })).toBeInTheDocument();
  expect(queryLayoutElement(section, ".home-track-list")).toHaveClass("home-continue-grid");
  expect(Array.from(queryLayoutElements(section, ".track-title")).map((title) => title.textContent)).toEqual(history.slice(0, 6).map((track) => track.title));
  expect(queryLayoutElements(section, ".track-cover-art")).toHaveLength(6);
  expect(within(section).queryByText(/Track 1 of 1/)).not.toBeInTheDocument();
  expect(within(section).queryByText("Play again")).not.toBeInTheDocument();
  expect(queryLayoutElements(section, ".track-number-text")).toHaveLength(0);
  expect(getMediaCheckpoints).toHaveBeenCalledTimes(1);
  expect(getAlbum).not.toHaveBeenCalled();
  expect(resumeMedia).not.toHaveBeenCalled();
  fireEvent.click(resume);
  await waitFor(() => expect(resumeMedia).toHaveBeenCalledWith([song], 0, expect.objectContaining({ type: "album", id: album.id }), 102.125));
  const options = within(section).getByRole("button", { name: "More options for Discovery" });
  await waitFor(() => expect(options).toBeEnabled());
  fireEvent.click(options);
  const menu = screen.getByRole("menu", { name: "Options for Discovery" });
  expect(menu).toHaveTextContent("Track 1 of 1");
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Play again" }));
  await waitFor(() => expect(playQueue).toHaveBeenCalledWith([song], 0, expect.objectContaining({ type: "album", id: album.id })));
});

test("replays a recent collection only when its card is explicitly clicked, deduplicating album history", async () => {
  const recent = [{ ...song, album: album.name, albumId: album.id }, { ...song, id: "second", album: album.name, albumId: album.id }];
  renderHome({ recentlyPlayed: recent, recentPlaylists: [{ id: "p1", name: "Night Drive" }] });
  const shelf = screen.getByRole("region", { name: "Jump Back In" });
  await within(shelf).findByRole("link", { name: "Night Drive" });
  expect(within(shelf).getAllByRole("link", { name: "Discovery", exact: true })).toHaveLength(1);
  expect(getAlbum).not.toHaveBeenCalled();
  expect(getPlaylist).not.toHaveBeenCalled();
  expect(playQueue).not.toHaveBeenCalled();
  getPlaylist.mockResolvedValueOnce({ id: "p1", name: "Night Drive", songCount: 2, editRevision: 1, sharingRevision: 2,
    entry: [{ ...song, playlistItemId: "one" }], window: { offset: 0, nextOffset: 1 } })
    .mockResolvedValueOnce({ id: "p1", songCount: 2, editRevision: 1, sharingRevision: 2,
      entry: [{ ...song, playlistItemId: "two" }], window: { offset: 1, nextOffset: null } });
  fireEvent.click(within(shelf).getByRole("button", { name: "Play Night Drive" }));
  await waitFor(() => expect(playQueue).toHaveBeenCalledWith([
    expect.objectContaining({ playlistItemId: "one" }), expect.objectContaining({ playlistItemId: "two" }),
  ], 0, expect.objectContaining({ type: "playlist", id: "p1" })));
  expect(getPlaylist).toHaveBeenLastCalledWith("p1", expect.any(AbortSignal), expect.objectContaining({ window: { offset: 1, limit: 200, editRevision: 1, sharingRevision: 2 } }));
});

test("refuses to resume the wrong duplicate occurrence when the bookmarked item was removed", async () => {
  renderHome({ checkpoints: [{ type: "playlist", mediaId: "p1", title: "Night Drive", trackId: song.id,
    occurrenceId: "removed", trackIndex: 1, trackCount: 2, positionSeconds: 30.75, progress: .5, capturedAt: 1 }] });
  const shelf = screen.getByRole("region", { name: "Jump Back In" });
  getPlaylist.mockResolvedValueOnce({ id: "p1", songCount: 1, entry: [{ ...song, playlistItemId: "other" }] });
  fireEvent.click(await within(shelf).findByRole("button", { name: "Resume Night Drive" }));
  expect(await within(shelf).findByRole("alert")).toHaveTextContent("bookmarked track is no longer in this collection");
  expect(resumeMedia).not.toHaveBeenCalled();
  expect(playQueue).not.toHaveBeenCalled();
});

test("mobile collection tile navigates separately from playback, and replay is available through the options sheet", async () => {
  renderHome({ mobile: true, checkpoints: [{ type: "album", mediaId: album.id, title: album.name,
    trackId: song.id, trackIndex: 0, trackCount: 1, positionSeconds: 30, progress: .2, capturedAt: 1 }] });
  const shelf = screen.getByRole("region", { name: "Jump Back In" });
  const link = await within(shelf).findByRole("link", { name: "Discovery" });
  expect(link).toHaveAttribute("href", `/album/${album.id}`);
  fireEvent.click(link);
  expect(getAlbum).not.toHaveBeenCalled();
  expect(resumeMedia).not.toHaveBeenCalled();
  expect(playQueue).not.toHaveBeenCalled();
  const options = within(shelf).getByRole("button", { name: "More options for Discovery" });
  fireEvent.click(options);
  const menu = screen.getByRole("menu", { name: "Options for Discovery" });
  expect(menu).toHaveTextContent("Track 1 of 1");
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Play again" }));
  await waitFor(() => expect(playQueue).toHaveBeenCalledWith([song], 0, expect.objectContaining({ type: "album", id: album.id })));
  expect(resumeMedia).not.toHaveBeenCalled();
});

test("changing accounts aborts an in-flight Jump Back In action and never plays the old account's collection", async () => {
  const view = renderHome({ recentPlaylists: [{ id: "p1", name: "Night Drive" }] });
  let resolvePlaylist;
  getPlaylist.mockImplementationOnce(() => new Promise(resolve => { resolvePlaylist = resolve; }));
  const shelf = screen.getByRole("region", { name: "Jump Back In" });
  fireEvent.click(await within(shelf).findByRole("button", { name: "Play Night Drive" }));
  const signal = getPlaylist.mock.calls.at(-1)[1];
  useAuth.mockReturnValue({ session: { id: "other", displayName: "Other" } });
  getRecentlyPlayedPlaylists.mockResolvedValue([]);
  view.rerender(<MemoryRouter><Home /></MemoryRouter>);
  expect(signal.aborted).toBe(true);
  resolvePlaylist({ id: "p1", entry: [song] });
  await waitFor(() => expect(screen.queryByRole("button", { name: "Play Night Drive" })).not.toBeInTheDocument());
  expect(playQueue).not.toHaveBeenCalled();
});

test("an active remote player is not replaced by a local exact-resume action", async () => {
  const view = renderHome({ checkpoints: [{ type: "album", mediaId: album.id, title: album.name, trackId: song.id,
    trackIndex: 0, trackCount: 1, positionSeconds: 15.5, progress: .1, capturedAt: 1 }] });
  usePlayer.mockReturnValue({ ...usePlayer(), isRemotePlayback: true });
  view.rerender(<MemoryRouter><Home /></MemoryRouter>);
  const shelf = screen.getByRole("region", { name: "Jump Back In" });
  fireEvent.click(await within(shelf).findByRole("button", { name: "Resume Discovery" }));
  expect(await within(shelf).findByRole("alert")).toHaveTextContent("Switch to local playback");
  expect(getAlbum).not.toHaveBeenCalled();
  expect(resumeMedia).not.toHaveBeenCalled();
  expect(playQueue).not.toHaveBeenCalled();
});

test("shows and resumes the currently paused album immediately without loading or replacing its queue", async () => {
  const view = renderHome({ recentlyPlayed: [], currentSong: song });
  usePlayer.mockReturnValue({ ...usePlayer(), playbackContext: { type: "album", id: album.id, name: album.name }, isPlaying: false });
  view.rerender(<MemoryRouter><Home /></MemoryRouter>);
  const shelf = screen.getByRole("region", { name: "Jump Back In" });
  expect(within(shelf).getByRole("link", { name: "Discovery" })).toHaveAttribute("title", "Discovery · Album · Paused");
  expect(within(shelf).queryByText("Paused")).not.toBeInTheDocument();
  fireEvent.click(within(shelf).getByRole("button", { name: "Resume Discovery" }));
  expect(togglePlay).toHaveBeenCalledTimes(1);
  expect(getAlbum).not.toHaveBeenCalled();
  expect(playQueue).not.toHaveBeenCalled();
  expect(resumeMedia).not.toHaveBeenCalled();
  usePlayer.mockReturnValue({ ...usePlayer(), isPlaying: true });
  view.rerender(<MemoryRouter><Home /></MemoryRouter>);
  fireEvent.click(within(shelf).getByRole("button", { name: "Pause Discovery" }));
  expect(togglePlay).toHaveBeenCalledTimes(2);
  expect(getAlbum).not.toHaveBeenCalled();
  await waitForHome();
});

test("cached recent playlists render immediately, with overflow accessible rather than discarded", async () => {
  const playlists = Array.from({ length: 10 }, (_, index) => ({ id: `p-${index}`, name: `Played ${index}` }));
  writeHomeMetadataCache("sam", { recentPlaylists: playlists });
  renderHome({ recentlyPlayed: [], recentPlaylists: playlists });
  const shelf = screen.getByRole("region", { name: "Jump Back In" });
  expect(within(shelf).getByRole("link", { name: "Played 0", exact: true })).toBeInTheDocument();
  expect(within(shelf).getAllByRole("button", { name: /^Play Played / })).toHaveLength(8);
  expect(within(shelf).queryByText("More recently played playlists")).not.toBeInTheDocument();
  expect(within(shelf).queryByRole("link", { name: "Played 9", exact: true })).not.toBeInTheDocument();
  const overflow = within(shelf).getByRole("button", { name: "See all" });
  expect(overflow).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(overflow);
  expect(within(shelf).getByRole("link", { name: "Played 9", exact: true })).toBeInTheDocument();
  expect(within(shelf).getAllByRole("button", { name: /^Play Played / })).toHaveLength(10);
  fireEvent.click(within(shelf).getByRole("button", { name: "Show less" }));
  expect(within(shelf).queryByRole("link", { name: "Played 9" })).not.toBeInTheDocument();
  expect(getPlaylist).not.toHaveBeenCalled();
  await waitForHome();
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
  expect(getRecommendations).toHaveBeenCalledTimes(1);
  expect(getRecommendations).toHaveBeenCalledWith(["discover", "forgotten-favorites"], 14);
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
  expect(getRecommendations).toHaveBeenCalledTimes(1);

  getArtists.mockResolvedValue([{ id: "artist-alice", name: "Alice Artist" }]);
  useAuth.mockReturnValue({ session: { id: "alice", username: "Alice" } });
  rerender(home());
  expect(screen.queryByText("Daft Punk", { selector: ".explore-card-name" })).not.toBeInTheDocument();
  await within(screen.getByRole("region", { name: "Unexplored Artists" })).findByText("Alice Artist");
  expect(getArtists).toHaveBeenCalledTimes(2);
  expect(getAlbums).toHaveBeenCalledTimes(2);
  expect(getRecommendations).toHaveBeenCalledTimes(2);
});

test("splits combined discover and forgotten-favorites recommendation sections cleanly", async () => {
  const discoverTrack = { ...song, id: "disc-1", title: "Fresh Discovery" };
  const deepCutTrack = { ...song, id: "deep-1", title: "Forgotten Gem" };
  renderHome();
  getRecommendations.mockReset();
  getRecommendations.mockResolvedValue({
    sections: [
      { id: "discover", items: [discoverTrack] },
      { id: "forgotten-favorites", items: [deepCutTrack] },
    ],
  });
  artistOverviewQueryClient.clear();
  render(<MemoryRouter><Home /></MemoryRouter>);

  const discoverRegions = screen.getAllByRole("region", { name: "Discover Tracks" });
  const deepCutRegions = screen.getAllByRole("region", { name: "Try Something Different" });
  await waitFor(() => {
    expect(within(discoverRegions[discoverRegions.length - 1]).getByText("Fresh Discovery")).toBeInTheDocument();
    expect(within(deepCutRegions[deepCutRegions.length - 1]).getByText("Forgotten Gem")).toBeInTheDocument();
  });
  expect(within(discoverRegions[discoverRegions.length - 1]).queryByText("Forgotten Gem")).not.toBeInTheDocument();
  expect(within(deepCutRegions[deepCutRegions.length - 1]).queryByText("Fresh Discovery")).not.toBeInTheDocument();
  expect(getRecommendations).toHaveBeenCalledTimes(1);
  expect(getRecommendations).toHaveBeenCalledWith(["discover", "forgotten-favorites"], 14);
});

test("Home replaces older taste-revision recommendations without requesting collections or refreshing local catalog", async () => {
  useShelfTasteRevision.mockReturnValue(3);
  const { rerender } = renderHome({ recommendations: [{ ...song, title: "Older taste recommendation" }] });
  const shelf = screen.getByRole("region", { name: "Discover Tracks" });
  expect(await within(shelf).findByText("Older taste recommendation")).toBeInTheDocument();
  getRecommendations.mockResolvedValue({ sections: [{ id: "discover", items: [{ ...song, title: "New taste recommendation" }] }] });
  useShelfTasteRevision.mockReturnValue(4);
  rerender(<MemoryRouter><Home /></MemoryRouter>);
  expect(await within(shelf).findByText("New taste recommendation")).toBeInTheDocument();
  expect(within(shelf).queryByText("Older taste recommendation")).not.toBeInTheDocument();
  expect(getRecommendations).toHaveBeenCalledTimes(2);
  expect(getAlbums).toHaveBeenCalledTimes(1);
  expect(getArtists).toHaveBeenCalledTimes(1);
  expect(getAlbum).not.toHaveBeenCalled();
  expect(getPlaylist).not.toHaveBeenCalled();
  expect(playQueue).not.toHaveBeenCalled();
});

test("Jump Back In retains cached history while checkpoint and playlist requests fail and can retry", async () => {
  const cached = { id: "cached-playlist", name: "Cached playlist" };
  writeHomeMetadataCache("sam", { recentPlaylists: [cached] });
  getMediaCheckpoints.mockRejectedValueOnce(new Error("Progress temporarily unavailable"));
  getRecentlyPlayedPlaylists.mockRejectedValueOnce(new Error("503"));
  renderHome({ recentlyPlayed: [], recentPlaylists: [cached] });
  const shelf = screen.getByRole("region", { name: "Jump Back In" });
  expect(within(shelf).getByRole("link", { name: "Cached playlist" })).toBeInTheDocument();
  expect(await within(shelf).findByText("Progress temporarily unavailable")).toBeInTheDocument();
  expect(await within(shelf).findByText("Could not load recently played playlists.")).toBeInTheDocument();
  fireEvent.click(within(shelf).getByRole("button", { name: "Retry listening progress" }));
  fireEvent.click(within(shelf).getByRole("button", { name: "Retry playlists" }));
  await waitFor(() => expect(within(shelf).queryByRole("button", { name: "Retry playlists" })).not.toBeInTheDocument());
  expect(within(shelf).getByRole("link", { name: "Cached playlist" })).toBeInTheDocument();
  expect(getPlaylist).not.toHaveBeenCalled();
  expect(getAlbum).not.toHaveBeenCalled();
});

test("seeds online Home shelves immediately from homeMetadataCache and revalidates in the background", async () => {
  const cachedSong = { ...song, id: "cached-disc", title: "Cached Discovery" };
  const freshSong = { ...song, id: "fresh-disc", title: "Fresh Discovery" };
  const cachedAlbum = { ...album, id: "cached-alb", name: "Cached Album" };
  const freshAlbum = { ...album, id: "fresh-alb", name: "Fresh Album" };

  writeHomeMetadataCache("sam", {
    recentAlbums: [cachedAlbum],
    discoverTracks: [cachedSong],
  });

  let resolveAlbums;
  let resolveRecs;
  jest.clearAllMocks();
  getReleaseFeed.mockResolvedValue({ releases: [], artists: [], hasMore: false });
  getCoverUrl.mockImplementation((id) => id ? `/api/artwork/${id}` : null);
  useAuth.mockReturnValue({ session: { id: "sam", displayName: "Sam", username: "sam" } });
  usePlayer.mockReturnValue({ playSong, playQueue, recentlyPlayed: [song], recentHistoryLoading: false, currentSong: null, isPlaying: false, togglePlay });
  useMediaQuery.mockReturnValue(false);
  getAlbums.mockImplementation(() => new Promise((resolve) => { resolveAlbums = resolve; }));
  getRecentlyAddedSongs.mockResolvedValue([song]);
  getArtists.mockResolvedValue([artist]);
  getArtistPortrait.mockResolvedValue(null);
  getMusicBrainzArtistPortrait.mockResolvedValue(null);
  getRecommendations.mockImplementation(() => new Promise((resolve) => { resolveRecs = resolve; }));

  render(<MemoryRouter><Home /></MemoryRouter>);

  // Cached items paint immediately without blocking on skeletons while requests are still in flight.
  const albumsShelf = screen.getByRole("region", { name: "Recently Added Albums" });
  const discoverShelf = screen.getByRole("region", { name: "Discover Tracks" });
  expect(within(albumsShelf).getByText("Cached Album")).toBeInTheDocument();
  expect(within(discoverShelf).getByText("Cached Discovery")).toBeInTheDocument();
  expect(within(discoverShelf).queryByLabelText("Loading section")).not.toBeInTheDocument();

  // Resolving background fetches replaces cached entries with fresh server data.
  resolveAlbums([freshAlbum]);
  resolveRecs({ sections: [{ id: "discover", items: [freshSong] }] });
  await waitFor(() => {
    expect(within(albumsShelf).getByText("Fresh Album")).toBeInTheDocument();
    expect(within(discoverShelf).getByText("Fresh Discovery")).toBeInTheDocument();
  });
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
    recentPlaylists: [{ id: "old-playlist", name: "Offline cached playlist", songCount: 2 }],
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

    // Downloaded / Offline Ready shelf appears at the top above Jump Back In.
    const downloadedShelf = screen.getByRole("region", { name: "Downloaded" });
    const continueShelf = screen.getByRole("region", { name: "Jump Back In" });
    expect(downloadedShelf.compareDocumentPosition(continueShelf) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(downloadedShelf).getByText("Offline Ready")).toBeInTheDocument();
    expect(within(downloadedShelf).getByText("Digital Love")).toBeInTheDocument();
    expect(within(continueShelf).queryByRole("link", { name: /Offline cached playlist/ })).not.toBeInTheDocument();
    fireEvent.click(within(continueShelf).getByRole("button", { name: "See all" }));
    expect(within(continueShelf).getByRole("link", { name: /Offline cached playlist/ })).toHaveAttribute("href", "/playlist/old-playlist");
    expect(getRecentlyPlayedPlaylists).not.toHaveBeenCalled();
    expect(getPlaylist).not.toHaveBeenCalled();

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
