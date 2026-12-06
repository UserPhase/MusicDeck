import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import OfflineStoragePanel from "./OfflineStoragePanel";
import { calculateStorageUsage, clearImageCache, purgeOfflineTracks, purgeStaleWebCache } from "../../services/storage/StorageManager";
import * as desktopRuntime from "../../services/desktop/desktopRuntime";
import * as desktopFiles from "../../services/storage/desktopOfflineFiles";

jest.mock("../../services/storage/StorageManager", () => ({
  calculateStorageUsage: jest.fn(), clearImageCache: jest.fn(), purgeOfflineTracks: jest.fn(), purgeStaleWebCache: jest.fn(),
}));
const inspect = jest.mocked(calculateStorageUsage);
const clear = jest.mocked(clearImageCache);
const purge = jest.mocked(purgeOfflineTracks);
const stale = jest.mocked(purgeStaleWebCache);
beforeEach(() => {
  jest.clearAllMocks();
  Object.defineProperty(window, "caches", { configurable: true, value: {} });
  inspect.mockResolvedValue({ supported: true, usage: 32 * 1024 ** 3, quota: 64 * 1024 ** 3, offlineTracks: 12, offlineBytes: 1024 ** 3 });
  clear.mockResolvedValue(1); purge.mockResolvedValue(12); stale.mockResolvedValue(2);
});
afterEach(() => jest.restoreAllMocks());

test("shows real quota values and distinguishes track inventory from total origin usage", async () => {
  render(<OfflineStoragePanel />);
  expect(await screen.findByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuetext", "32.0 GB used of 64.0 GB total quota");
  expect(screen.getByText(/12 stored tracks/)).toHaveTextContent("1.0 GB");
});
test("clears only artwork and refreshes its estimate immediately", async () => {
  render(<OfflineStoragePanel />);
  await screen.findByRole("progressbar");
  fireEvent.click(screen.getByRole("button", { name: "Clear Cover Art Cache" }));
  await waitFor(() => expect(inspect).toHaveBeenCalledTimes(2));
  expect(clear).toHaveBeenCalledTimes(1);
  expect(purge).not.toHaveBeenCalled();
  expect(stale).not.toHaveBeenCalled();
  expect(screen.getByRole("status")).toHaveTextContent("1 cache buckets removed");
});
test("keeps audio and current shell intact when purging stale cache", async () => {
  render(<OfflineStoragePanel />);
  await screen.findByRole("progressbar");
  fireEvent.click(screen.getByRole("button", { name: "Purge Stale Web Cache" }));
  await waitFor(() => expect(stale).toHaveBeenCalledTimes(1));
  expect(purge).not.toHaveBeenCalled();
  expect(await screen.findByText(/Purge Stale Web Cache complete/)).toBeInTheDocument();
});
test("requires explicit confirmation before deleting audio", async () => {
  render(<OfflineStoragePanel />);
  await screen.findByRole("progressbar");
  fireEvent.click(screen.getByRole("button", { name: "Remove offline tracks" }));
  expect(screen.getByRole("dialog", { name: "Remove offline tracks?" })).toBeVisible();
  expect(purge).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Keep downloads" }));
  expect(purge).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Remove offline tracks" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm removal" }));
  await waitFor(() => expect(purge).toHaveBeenCalledTimes(1));
  expect(await screen.findByText(/12 track records removed/)).toBeInTheDocument();
});
test("omits cache actions and unsupported quota in embedded settings", async () => {
  Object.defineProperty(window, "caches", { configurable: true, value: undefined });
  inspect.mockResolvedValue({ supported: false, usage: null, quota: null, offlineTracks: 12, offlineBytes: 1024 });
  render(<OfflineStoragePanel embedded />);
  expect(await screen.findByText(/12 stored tracks/)).toBeVisible();
  expect(screen.queryByRole("heading", { name: "Routine Cache Maintenance" })).not.toBeInTheDocument();
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
});
test("disables duplicate actions and shows cleanup errors explicitly", async () => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  let reject: (error: Error) => void = () => {};
  clear.mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
  render(<OfflineStoragePanel />);
  await screen.findByRole("progressbar");
  fireEvent.click(screen.getByRole("button", { name: "Clear Cover Art Cache" }));
  expect(screen.getByRole("button", { name: "Purge Stale Web Cache" })).toBeDisabled();
  await act(async () => { reject(new Error("Quota cache access denied")); });
  expect(screen.getByRole("alert")).toHaveTextContent("Quota cache access denied");
  expect(screen.queryByText(/complete\./)).not.toBeInTheDocument();
});
test("does not invent a zero-sized quota when estimates are unsupported", async () => {
  inspect.mockResolvedValue({ supported: false, usage: null, quota: null, offlineTracks: null, offlineBytes: null });
  render(<OfflineStoragePanel />);
  expect(await screen.findByText("Storage usage estimates are unavailable in this browser.")).toBeInTheDocument();
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
});

test("shows the selected desktop storage folder and updates it with the native folder picker", async () => {
  jest.spyOn(desktopRuntime, "isDesktopRuntime").mockReturnValue(true);
  jest.spyOn(desktopFiles, "desktopOfflineLocation").mockResolvedValue({ supported: true, directory: null });
  const choose = jest.spyOn(desktopFiles, "chooseDesktopOfflineLocation").mockResolvedValue({
    supported: true, directory: "D:\\MusicDeck Offline",
  });
  render(<OfflineStoragePanel />);
  expect(screen.getByRole("heading", { name: "Storage" })).toBeVisible();
  expect(await screen.findByText("1.0 GB")).toBeInTheDocument();
  expect(screen.getByText("MusicDeck app storage")).toBeVisible();
  const change = screen.getByRole("button", { name: "Change location" });
  await waitFor(() => expect(change).toBeEnabled());
  fireEvent.click(change);
  expect(await screen.findByText("D:\\MusicDeck Offline")).toBeVisible();
  expect(choose).toHaveBeenCalledTimes(1);
  expect(purge).not.toHaveBeenCalled();
});
