import { renderHook } from "@testing-library/react";
import { useBrowserMediaSession } from "./useBrowserMediaSession";

const navigatorDescriptor = Object.getOwnPropertyDescriptor(navigator, "mediaSession");
const metadataDescriptor = Object.getOwnPropertyDescriptor(globalThis, "MediaMetadata");

afterEach(() => {
  if (navigatorDescriptor) Object.defineProperty(navigator, "mediaSession", navigatorDescriptor);
  else Reflect.deleteProperty(navigator, "mediaSession");
  if (metadataDescriptor) Object.defineProperty(globalThis, "MediaMetadata", metadataDescriptor);
  else Reflect.deleteProperty(globalThis, "MediaMetadata");
});

test("keeps metadata and playback state when the current stream gains or loses seek support", () => {
  const session = {
    metadata: null,
    playbackState: "none",
    setActionHandler: jest.fn(),
    setPositionState: jest.fn(),
  };
  Object.defineProperty(navigator, "mediaSession", { configurable: true, value: session });
  Object.defineProperty(globalThis, "MediaMetadata", {
    configurable: true,
    value: class {
      constructor(data: MediaMetadataInit) { Object.assign(this, data); }
    },
  });
  const player = {
    currentSong: { id: "track", title: "Now playing" },
    currentTime: 1,
    duration: 90,
    isPlaying: true,
    isRemotePlayback: false,
    isCasting: false,
    togglePlay: jest.fn(),
    previousSong: jest.fn(),
    nextSong: jest.fn(),
    seek: jest.fn(),
  };
  const { rerender, unmount } = renderHook(({ isSeekable }) => useBrowserMediaSession({ ...player, isSeekable }), {
    initialProps: { isSeekable: false },
  });

  expect(session.metadata).toMatchObject({ title: "Now playing" });
  expect(session.setActionHandler).not.toHaveBeenCalledWith("seekto", expect.any(Function));

  rerender({ isSeekable: true });
  expect(session.setActionHandler).toHaveBeenCalledWith("seekto", expect.any(Function));
  expect(session.metadata).toMatchObject({ title: "Now playing" });
  expect(session.playbackState).toBe("playing");

  rerender({ isSeekable: false });
  expect(session.setActionHandler).toHaveBeenCalledWith("seekto", null);
  expect(session.metadata).toMatchObject({ title: "Now playing" });
  expect(session.playbackState).toBe("playing");

  unmount();
  expect(session.metadata).toBeNull();
  expect(session.playbackState).toBe("none");
});
