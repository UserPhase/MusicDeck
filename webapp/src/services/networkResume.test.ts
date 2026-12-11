import { request } from "../api/musicdeck";
import {
  ANDROID_APP_RESUMED_EVENT,
  ANDROID_NETWORK_AVAILABLE_EVENT,
  isInNetworkResumeGrace,
  resetNetworkResumeTrackingForTests,
} from "./networkResume";

beforeEach(() => {
  resetNetworkResumeTrackingForTests();
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  global.fetch = jest.fn();
});

afterEach(() => {
  resetNetworkResumeTrackingForTests();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test("activates resume grace after background-to-foreground transitions and Android resume events", () => {
  expect(isInNetworkResumeGrace()).toBe(false);

  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
  expect(isInNetworkResumeGrace()).toBe(false);

  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  document.dispatchEvent(new Event("visibilitychange"));
  expect(isInNetworkResumeGrace()).toBe(true);

  resetNetworkResumeTrackingForTests();
  expect(isInNetworkResumeGrace()).toBe(false);

  window.dispatchEvent(new Event(ANDROID_APP_RESUMED_EVENT));
  expect(isInNetworkResumeGrace()).toBe(true);
});

async function flushMicrotasks() {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
}

test("retries transient GET transport failures transparently during the post-resume grace window", async () => {
  jest.useFakeTimers();
  (global.fetch as jest.Mock)
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ status: "ok" }),
    });

  window.dispatchEvent(new Event(ANDROID_APP_RESUMED_EVENT));
  const pending = request("/api/v1/test");
  await flushMicrotasks();
  expect(global.fetch).toHaveBeenCalledTimes(1);

  jest.advanceTimersByTime(400);
  await expect(pending).resolves.toEqual({ status: "ok" });
  expect(global.fetch).toHaveBeenCalledTimes(2);
});

test("wakes a pending post-resume retry early when Android reports network availability", async () => {
  jest.useFakeTimers();
  (global.fetch as jest.Mock)
    .mockRejectedValueOnce(new TypeError("network error"))
    .mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ recovered: true }),
    });

  window.dispatchEvent(new Event(ANDROID_APP_RESUMED_EVENT));
  const pending = request("/api/v1/test");
  await flushMicrotasks();
  expect(global.fetch).toHaveBeenCalledTimes(1);

  window.dispatchEvent(new Event(ANDROID_NETWORK_AVAILABLE_EVENT));
  await expect(pending).resolves.toEqual({ recovered: true });
  expect(global.fetch).toHaveBeenCalledTimes(2);
});

test("never auto-retries non-idempotent POST requests or requests outside resume grace", async () => {
  (global.fetch as jest.Mock).mockRejectedValue(new TypeError("Failed to fetch"));

  await expect(request("/api/v1/test")).rejects.toThrow("Failed to fetch");
  expect(global.fetch).toHaveBeenCalledTimes(1);

  window.dispatchEvent(new Event(ANDROID_APP_RESUMED_EVENT));
  await expect(request("/api/v1/test", { method: "POST", body: "{}" })).rejects.toThrow("Failed to fetch");
  expect(global.fetch).toHaveBeenCalledTimes(2);
});
