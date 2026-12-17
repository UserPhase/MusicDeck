import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import TrackRow from "../components/TrackRow";
import TrackPlaylistPicker from "../components/TrackPlaylistPicker";
import { PlayerItemStateProvider, useTrackFavorite, useTrackPlayer } from "../context/PlayerItemState";
import { offlineDownloadEngine } from "../services/storage/OfflineDownloadEngine";
import { offlineAuditor } from "../services/storage/OfflineAuditor";
import { PlaybackEngine } from "../services/audio/PlaybackEngine";
import { AndroidAudioOutput } from "../services/audio/AndroidAudioOutput";
import { TrackEquivalenceIndex } from "./trackIdentity";

jest.mock("../api/playlists", () => ({
  getPlaylists: jest.fn(),
  getPinnedPlaylists: jest.fn(),
  getRecentlyPlayedPlaylists: jest.fn(),
  getPlaylist: jest.fn(),
}));

const {
  getPlaylists,
  getPinnedPlaylists,
  getRecentlyPlayedPlaylists,
  getPlaylist,
} = require("../api/playlists");

const SINGLE_TRACK = {
  id: "single-1",
  title: "Midnight City",
  artist: "M83",
  album: "Midnight City - Single",
  albumId: "alb-single",
  duration: 243,
  isDownloaded: true,
  availability: { libraryAvailable: true },
  source: { kind: "library" },
};

const ALBUM_TRACK = {
  id: "album-1",
  title: "Midnight City",
  artist: "M83",
  album: "Hurry Up, We're Dreaming",
  albumId: "alb-full",
  duration: 244,
  isDownloaded: true,
  availability: { libraryAvailable: true },
  source: { kind: "library" },
};

const REMIX_TRACK = {
  id: "remix-1",
  title: "Midnight City (Remix)",
  artist: "M83",
  album: "Midnight City Remixes",
  albumId: "alb-remix",
  duration: 244,
  isDownloaded: true,
  availability: { libraryAvailable: true },
  source: { kind: "library" },
};

afterEach(() => {
  jest.restoreAllMocks();
  offlineAuditor.reset();
});

describe("Canonical song equivalence across offline downloads, likes, playlists, and playback", () => {
  test("TrackRow recognizes an equivalent downloaded Single on the Album track, keeps it active offline, and greys out Remix", async () => {
    const manifest = {
      key: JSON.stringify(["alice", "single-1"]),
      owner: "alice",
      track_id: "single-1",
      track: SINGLE_TRACK,
      file_size: 128,
      bitrate: 320,
      quality: "320kbps",
      downloaded_at: "2026-01-01T00:00:00.000Z",
      checksum: "abc123",
      content_type: "audio/mpeg",
      status: "verified",
    };
    jest.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    jest.spyOn(offlineDownloadEngine, "getOwner").mockReturnValue("alice");
    jest.spyOn(offlineDownloadEngine, "getSnapshot").mockReturnValue({
      tracks: [manifest],
      jobs: [],
      collections: [],
      error: null,
    });
    jest.spyOn(offlineAuditor, "getSnapshot").mockReturnValue({
      status: "verified",
      checkedAt: Date.now() + 10_000,
    });
    jest.spyOn(offlineAuditor, "audit").mockResolvedValue({
      status: "verified",
      checkedAt: Date.now() + 10_000,
    });

    const onPlay = jest.fn();
    render(
      <MemoryRouter>
        <TrackRow song={ALBUM_TRACK} index={0} onPlay={onPlay} />
        <TrackRow song={REMIX_TRACK} index={1} onPlay={onPlay} />
      </MemoryRouter>,
    );

    const rows = screen.getAllByRole("row");
    expect(rows[0]).not.toHaveClass("track-offline-unavailable");
    expect(within(rows[0]).getByRole("img", { name: "Downloaded" })).toBeInTheDocument();

    expect(rows[1]).toHaveClass("track-offline-unavailable");
    expect(within(rows[1]).queryByRole("img", { name: "Downloaded" })).not.toBeInTheDocument();

    fireEvent.click(rows[0]);
    expect(onPlay).toHaveBeenCalledWith(ALBUM_TRACK, 0);

    fireEvent.click(rows[1]);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  test("PlaybackEngine and AndroidAudioOutput resolve local offline audio from an equivalent Single when playing the Album track", async () => {
    const manifest = {
      key: JSON.stringify(["alice", "single-1"]),
      owner: "alice",
      track_id: "single-1",
      track: SINGLE_TRACK,
      file_size: 16,
      bitrate: 320,
      quality: "320kbps",
      downloaded_at: "2026-01-01T00:00:00.000Z",
      checksum: "deadbeef",
      content_type: "audio/mpeg",
      status: "verified",
    };

    jest.spyOn(offlineDownloadEngine, "getOwner").mockReturnValue("alice");
    jest.spyOn(offlineDownloadEngine, "getSnapshot").mockReturnValue({
      tracks: [manifest],
      jobs: [],
      collections: [],
      error: null,
    });
    jest.spyOn(offlineDownloadEngine, "resolveVerifiedManifest").mockImplementation((trackOrId) => {
      const idx = new TrackEquivalenceIndex();
      idx.add(SINGLE_TRACK, manifest);
      return idx.find(trackOrId) ?? null;
    });
    jest.spyOn(offlineDownloadEngine, "resolveOfflineTrackId").mockImplementation((trackOrId) => {
      const idx = new TrackEquivalenceIndex();
      idx.add(SINGLE_TRACK, manifest);
      return idx.find(trackOrId)?.track_id ?? null;
    });

    const localUrlSpy = jest.spyOn(offlineDownloadEngine, "localPlaybackUrl").mockResolvedValue("blob:local-single-1");
    const host = document.createElement("div");
    const engine = new PlaybackEngine({ host });
    const playableAlbumTrack = {
      key: "occ-album-1",
      src: "/api/tracks/album-1/stream",
      offlineTrackId: "album-1",
      nativeMetadata: {
        title: ALBUM_TRACK.title,
        artist: ALBUM_TRACK.artist,
        album: ALBUM_TRACK.album,
        track: ALBUM_TRACK,
      },
    };

    await engine.load(playableAlbumTrack, { autoplay: false });
    expect(localUrlSpy).toHaveBeenCalledWith("single-1");
    engine.destroy();

    // Android native staging resolves the equivalent single-1 download when preparing album-1
    const blob = new Blob([new Uint8Array(16)], { type: "audio/mpeg" });
    const manifestSpy = jest.spyOn(offlineDownloadEngine, "readVerifiedManifest").mockResolvedValue(manifest);
    const readSpy = jest.spyOn(offlineDownloadEngine, "readVerifiedTrack").mockResolvedValue({
      ...manifest,
      blob,
      trackId: "single-1",
      size: 16,
    });
    const mediaPort = { onmessage: null, postMessage: jest.fn() };
    const offlinePort = {
      onmessage: null,
      postMessage: jest.fn((raw) => {
        const msg = JSON.parse(raw);
        offlinePort.onmessage?.({ data: JSON.stringify({ id: msg.id, ready: msg.action !== "probe" }) });
      }),
    };
    const android = new AndroidAudioOutput(mediaPort, offlinePort);
    android.bindOwner("alice");
    const staged = await android.prepareDownload(playableAlbumTrack, () => true);
    expect(staged).toBe(true);
    expect(manifestSpy).toHaveBeenCalledWith("single-1");
    expect(readSpy).toHaveBeenCalledWith("single-1");
    expect(android.canPlay(playableAlbumTrack)).toBe(true);
    android.destroy();
  });

  test("PlayerItemState recognizes equivalent liked tracks and equivalent active Now Playing tracks", () => {
    const likedIndex = new TrackEquivalenceIndex();
    likedIndex.add(SINGLE_TRACK, SINGLE_TRACK.id);

    function Probe({ track }) {
      const fav = useTrackFavorite(track.id, track);
      const playback = useTrackPlayer(track.id, undefined, track);
      return (
        <div>
          <span data-testid={`liked-${track.id}`}>{String(fav.isLiked)}</span>
          <span data-testid={`playing-${track.id}`}>{String(playback.isCurrentTrack && playback.isPlaying)}</span>
        </div>
      );
    }

    render(
      <PlayerItemStateProvider
        value={{
          currentSong: SINGLE_TRACK,
          isPlaying: true,
          likedSongIds: new Set([SINGLE_TRACK.id]),
          likedTrackIndex: likedIndex,
        }}
      >
        <Probe track={ALBUM_TRACK} />
        <Probe track={REMIX_TRACK} />
      </PlayerItemStateProvider>,
    );

    expect(screen.getByTestId("liked-album-1")).toHaveTextContent("true");
    expect(screen.getByTestId("playing-album-1")).toHaveTextContent("true");
    expect(screen.getByTestId("liked-remix-1")).toHaveTextContent("false");
    expect(screen.getByTestId("playing-remix-1")).toHaveTextContent("false");
  });

  test("TrackPlaylistPicker recognizes canonical playlist membership for Album track when Single is in playlist", async () => {
    const playlist = { id: "pl-1", name: "Roadtrip", songCount: 1, permissions: { canEditTracks: true } };
    getPlaylists.mockResolvedValue([playlist]);
    getPinnedPlaylists.mockResolvedValue([]);
    getRecentlyPlayedPlaylists.mockResolvedValue([]);
    getPlaylist.mockResolvedValue({
      id: "pl-1",
      entry: [{ ...SINGLE_TRACK, playlistItemId: "mdpli_1" }],
      itemIds: ["mdpli_1"],
    });

    const onSelect = jest.fn().mockResolvedValue(true);
    const { rerender } = render(
      <TrackPlaylistPicker
        view="quick"
        onView={jest.fn()}
        trackId={ALBUM_TRACK.id}
        track={ALBUM_TRACK}
        batch={false}
        busy={false}
        owner="alice"
        onSelect={onSelect}
        onCreate={jest.fn()}
      />,
    );

    const row = await screen.findByRole("button", { name: /Roadtrip/i });
    await waitFor(() => expect(row).toHaveAttribute("aria-pressed", "true"));

    // Remix should NOT be flagged as already in the playlist
    rerender(
      <TrackPlaylistPicker
        key="remix"
        view="quick"
        onView={jest.fn()}
        trackId={REMIX_TRACK.id}
        track={REMIX_TRACK}
        batch={false}
        busy={false}
        owner="alice"
        onSelect={onSelect}
        onCreate={jest.fn()}
      />,
    );
    const remixRow = await screen.findByRole("button", { name: /Roadtrip/i });
    await waitFor(() => expect(remixRow).toHaveAttribute("aria-pressed", "false"));
  });
});
