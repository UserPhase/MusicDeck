import { refreshPlaylistsOnFocus } from "./playlistInvalidation";
import { setDesktopForeground } from "../visualActivity";

test("refreshes on browser focus, tab visibility, and Tauri foreground transitions", () => {
  let visibility: DocumentVisibilityState = "visible";
  const visibilityState = jest.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  const changed = jest.fn();
  const smartChanged = jest.fn();
  window.addEventListener("playlistsChanged", changed);
  window.addEventListener("smartPlaylistsChanged", smartChanged);
  const stop = refreshPlaylistsOnFocus();
  try {
    expect(changed).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("focus"));
    expect(changed).toHaveBeenCalledTimes(1);

    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    expect(changed).toHaveBeenCalledTimes(1);
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(changed).toHaveBeenCalledTimes(2);

    setDesktopForeground(false);
    setDesktopForeground(true);
    window.dispatchEvent(new Event("focus"));
    expect(changed).toHaveBeenCalledTimes(3);
    expect(smartChanged).toHaveBeenCalledTimes(3);

    stop();
    setDesktopForeground(false);
    setDesktopForeground(true);
    expect(changed).toHaveBeenCalledTimes(3);
  } finally {
    stop();
    setDesktopForeground(null);
    visibilityState.mockRestore();
    window.removeEventListener("playlistsChanged", changed);
    window.removeEventListener("smartPlaylistsChanged", smartChanged);
  }
});
