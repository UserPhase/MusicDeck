export const ANDROID_APP_RESUMED_EVENT = "musicdeck:android-app-resumed";
export const ANDROID_NETWORK_AVAILABLE_EVENT = "musicdeck:android-network-available";
export const RESUME_GRACE_WINDOW_MS = 6_000;

let trackingInstalled = false;
let wasBackgrounded = false;
let resumeGraceUntil = 0;

function nowMs(): number {
  return Date.now();
}

export function markNetworkResumeGrace(durationMs = RESUME_GRACE_WINDOW_MS): void {
  const target = nowMs() + Math.max(0, durationMs);
  if (target > resumeGraceUntil) {
    resumeGraceUntil = target;
  }
}

export function isInNetworkResumeGrace(now = nowMs()): boolean {
  return now < resumeGraceUntil;
}

export function isTransientNetworkError(error: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  if (!error) return false;
  if (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError") {
    return false;
  }
  if (error instanceof Error && error.name === "AbortError") return false;
  if (error instanceof TypeError) return true;
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = Number((error as { status?: unknown }).status);
    if ([408, 425, 429, 500, 502, 503, 504].includes(status)) return true;
  }
  if (error instanceof Error) {
    return /^(?:Failed to fetch|network error|Load failed|NetworkError\b|The network connection was lost)/i.test(
      error.message.trim()
    );
  }
  return false;
}

export function isFetchTransportError(error: unknown): boolean {
  if (!error) return false;
  if (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError") {
    return false;
  }
  if (error instanceof Error && error.name === "AbortError") return false;
  return error instanceof TypeError;
}

export function waitForResumeRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onNetworkReady);
        window.removeEventListener(ANDROID_NETWORK_AVAILABLE_EVENT, onNetworkReady);
      }
      if (error !== undefined) reject(error);
      else resolve();
    };
    const onAbort = () => finish(new DOMException("The operation was aborted.", "AbortError"));
    const onNetworkReady = () => finish();
    const timer = setTimeout(() => finish(), Math.max(0, delayMs));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (typeof window !== "undefined") {
      window.addEventListener("online", onNetworkReady, { once: true });
      window.addEventListener(ANDROID_NETWORK_AVAILABLE_EVENT, onNetworkReady, { once: true });
    }
  });
}

export function installNetworkResumeTracking(): void {
  if (trackingInstalled || typeof window === "undefined") return;
  trackingInstalled = true;

  const onVisibilityChange = () => {
    if (typeof document === "undefined") return;
    if (document.visibilityState === "hidden") {
      wasBackgrounded = true;
    } else if (document.visibilityState === "visible" && wasBackgrounded) {
      wasBackgrounded = false;
      markNetworkResumeGrace();
    }
  };
  const onPageHide = () => {
    wasBackgrounded = true;
  };
  const onPageShow = () => {
    if (wasBackgrounded) {
      wasBackgrounded = false;
      markNetworkResumeGrace();
    }
  };
  const onAndroidResume = () => {
    wasBackgrounded = false;
    markNetworkResumeGrace();
  };
  const onNetworkAvailable = () => {
    markNetworkResumeGrace();
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener(ANDROID_APP_RESUMED_EVENT, onAndroidResume);
  window.addEventListener(ANDROID_NETWORK_AVAILABLE_EVENT, onNetworkAvailable);
  window.addEventListener("online", onNetworkAvailable);
}

/** Test-only helper to reset resume grace state between tests. */
export function resetNetworkResumeTrackingForTests(): void {
  wasBackgrounded = false;
  resumeGraceUntil = 0;
}

installNetworkResumeTracking();
