import { render } from "@testing-library/react";
import DesktopPlaybackBridge from "./DesktopPlaybackBridge";
import { usePlayer } from "../../context/PlayerContext";
import {
  subscribeDesktopRuntimeEvents,
  syncDesktopPlaybackState,
} from "../../services/desktop/desktopRuntime";

jest.mock("../../context/PlayerContext", () => ({ usePlayer: jest.fn() }));
jest.mock("../../services/desktop/desktopRuntime", () => ({
  subscribeDesktopRuntimeEvents: jest.fn(),
  syncDesktopPlaybackState: jest.fn(),
}));

test("native toolbar actions use the player and its playback state sets the play or pause icon", () => {
  const player = {
    currentSong: { title: "Track", artist: "Artist" },
    isPlaying: false,
    previousSong: jest.fn(),
    togglePlay: jest.fn(),
    nextSong: jest.fn(),
  };
  const unsubscribe = jest.fn();
  usePlayer.mockReturnValue(player);
  subscribeDesktopRuntimeEvents.mockReturnValue(unsubscribe);
  const view = render(<DesktopPlaybackBridge />);

  const { onMediaControl } = subscribeDesktopRuntimeEvents.mock.calls[0][0];
  for (const action of ["previous", "toggle-play", "next"]) onMediaControl(action);
  expect(player.previousSong).toHaveBeenCalledTimes(1);
  expect(player.togglePlay).toHaveBeenCalledTimes(1);
  expect(player.nextSong).toHaveBeenCalledTimes(1);
  expect(syncDesktopPlaybackState).toHaveBeenLastCalledWith({
    title: "Track", artist: "Artist", isPlaying: false,
  });

  usePlayer.mockReturnValue({ ...player, isPlaying: true });
  view.rerender(<DesktopPlaybackBridge />);
  expect(syncDesktopPlaybackState).toHaveBeenLastCalledWith({
    title: "Track", artist: "Artist", isPlaying: true,
  });
  view.unmount();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});
