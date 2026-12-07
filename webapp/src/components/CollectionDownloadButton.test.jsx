import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import CollectionDownloadButton from "./CollectionDownloadButton";
import { offlineDownloadEngine } from "../services/storage/OfflineDownloadEngine";

const mockDownloadToDevice = jest.fn();

jest.mock("../utils/downloadManager", () => ({
  downloadToDevice: (...args) => mockDownloadToDevice(...args),
}));

beforeEach(() => {
  mockDownloadToDevice.mockReset();
  mockDownloadToDevice.mockResolvedValue({});
});

test("downloads every server-available track at the selected quality", async () => {
  render(
    <CollectionDownloadButton
      tracks={[
        { id: "one", isDownloaded: true },
        { id: "two", availability: { libraryAvailable: true } },
        { id: "external", isDownloaded: false },
      ]}
      quality="lossless"
      label="playlist"
    />
  );

  fireEvent.click(screen.getByRole("button", { name: "Download playlist to this device" }));

  await waitFor(() => expect(mockDownloadToDevice).toHaveBeenNthCalledWith(1, "one", "lossless", { id: "one", isDownloaded: true }));
  await waitFor(() => expect(mockDownloadToDevice).toHaveBeenNthCalledWith(2, "two", "lossless", { id: "two", availability: { libraryAvailable: true } }));
  expect(await screen.findByRole("button", { name: "Download remaining tracks in playlist" })).toBeInTheDocument();
});

test("tracks queue and progress, retries missing tracks, and confirms removal", async () => {
  const tracks = ["one", "two"].map((id) => ({ id, isDownloaded: true }));
  const subscribers = new Set();
  let state = { tracks: [], jobs: [], collections: [], error: null };
  const unsubscribe = jest.spyOn(offlineDownloadEngine, "subscribe").mockImplementation((listener) => {
    subscribers.add(listener);
    return () => subscribers.delete(listener);
  });
  const snapshot = jest.spyOn(offlineDownloadEngine, "getSnapshot").mockImplementation(() => state);
  const owner = jest.spyOn(offlineDownloadEngine, "getOwner").mockReturnValue("owner");
  const remove = jest.spyOn(offlineDownloadEngine, "purgeDownloadedTracks").mockImplementation(async () => publish([], []));
  const enqueue = jest.spyOn(offlineDownloadEngine, "enqueueCollection").mockResolvedValue(undefined);
  const saved = (track) => ({ track_id: track.id, track, status: "verified" });
  function publish(manifest, jobs) {
    state = { ...state, tracks: manifest, jobs };
    subscribers.forEach((listener) => listener());
  }
  try {
    render(<CollectionDownloadButton tracks={tracks} label="playlist" collectionId="test" />);
    const button = screen.getByTitle("Download");
    act(() => publish([saved(tracks[0])], []));
    expect(button).toHaveAttribute("title", "Partially downloaded — download remaining");
    fireEvent.click(button);
    await waitFor(() => expect(enqueue).toHaveBeenCalledWith(
      { kind: "playlist", id: "test", name: "playlist", trackIds: ["one", "two"] }, [tracks[1]], "320kbps",
    ));
    expect(mockDownloadToDevice).not.toHaveBeenCalled();
    act(() => publish([saved(tracks[0])], [{ track: tracks[1], state: "queued" }]));
    expect(button).toHaveAttribute("title", "Queued for download");
    expect(button).toBeDisabled();
    act(() => publish([saved(tracks[0])], [{ track: tracks[1], state: "downloading", received: 50, total: 100 }]));
    expect(button).toHaveAttribute("title", "Downloading...");
    expect(button).toHaveAccessibleName("Downloading playlist: 1 of 2");
    act(() => publish(tracks.map(saved), []));
    expect(button).toHaveAttribute("title", "Downloaded");
    fireEvent.click(button);
    const dialog = screen.getByRole("dialog", { name: "Remove offline copies?" });
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    fireEvent.click(button);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove offline copies" }));
    await waitFor(() => expect(button).toHaveAttribute("title", "Download"));
    expect(remove).toHaveBeenCalledWith(["one", "two"]);
  } finally {
    [unsubscribe, snapshot, owner, remove, enqueue].forEach((spy) => spy.mockRestore());
  }
});
