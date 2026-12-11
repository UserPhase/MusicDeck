import { act, render, screen } from "@testing-library/react";
import useAutoDownloadSync from "./useAutoDownloadSync";
import { autoDownloadPolicies } from "../services/storage/AutoDownloadPolicyManager";
import { offlineDownloadEngine } from "../services/storage/OfflineDownloadEngine";
import {
  ANDROID_APP_RESUMED_EVENT,
  resetNetworkResumeTrackingForTests,
} from "../services/networkResume";

jest.mock("../services/storage/AutoDownloadPolicyManager", () => ({
  AUTO_POLICIES_CHANGED: "musicdeck:auto-policies-changed",
  autoDownloadPolicies: { reconcile: jest.fn() },
}));

jest.mock("../services/storage/OfflineDownloadEngine", () => ({
  AUTO_SYNC_TAG: "musicdeck-auto-downloads",
  networkConnection: () => undefined,
  messageOf: (error: unknown) => (error instanceof Error ? error.message : "Error"),
  offlineDownloadEngine: { kick: jest.fn(), refresh: jest.fn() },
}));

function Harness({ enabled = true }: { enabled?: boolean }) {
  const state = useAutoDownloadSync(enabled);
  return <output>{state.error ?? "ok"}</output>;
}

beforeEach(() => {
  jest.clearAllMocks();
  resetNetworkResumeTrackingForTests();
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});

afterEach(() => {
  resetNetworkResumeTrackingForTests();
  jest.useRealTimers();
});

test("suppresses transient post-resume network errors, still kicks downloads, and recovers cleanly", async () => {
  jest.useFakeTimers();
  (autoDownloadPolicies.reconcile as jest.Mock)
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce(undefined);

  window.dispatchEvent(new Event(ANDROID_APP_RESUMED_EVENT));
  render(<Harness />);

  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  // Manual queue kick still runs and no scary network error is surfaced.
  expect(offlineDownloadEngine.kick).toHaveBeenCalled();
  expect(screen.getByRole("status")).toHaveTextContent("ok");

  await act(async () => {
    jest.advanceTimersByTime(1600);
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(autoDownloadPolicies.reconcile).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("status")).toHaveTextContent("ok");
});
