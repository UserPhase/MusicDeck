import { useEffect, useState } from "react";
import { autoDownloadPolicies, AUTO_POLICIES_CHANGED } from "../services/storage/AutoDownloadPolicyManager";
import { AUTO_SYNC_TAG, networkConnection, offlineDownloadEngine, messageOf } from "../services/storage/OfflineDownloadEngine";
import {
  ANDROID_APP_RESUMED_EVENT,
  ANDROID_NETWORK_AVAILABLE_EVENT,
  isInNetworkResumeGrace,
  isTransientNetworkError,
} from "../services/networkResume";

const TRANSIENT_RETRY_DELAYS_MS = [1500, 3000, 6000];
const isBrowserOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;

/** The foreground fallback works everywhere; a registered service worker may also
 * run a bounded reconciliation after this page closes. Browsers decide when. */
export default function useAutoDownloadSync(enabled: boolean): { error: string | null; syncing: boolean } {
  const [state, setState] = useState({ error: null as string | null, syncing: false });
  useEffect(() => {
    if (!enabled) return;
    let disposed = false, running = false, rerun = false;
    let transientFailures = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const clearRetry = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };
    const sync = async () => {
      if (disposed) return;
      if (running) { rerun = true; return; }
      if (isBrowserOffline()) return;
      clearRetry();
      running = true; setState((current) => ({ error: current.error, syncing: true }));
      try {
        // Always wake manual/queued downloads immediately, independent of policy reconciliation.
        offlineDownloadEngine.kick();
        let backgroundError: string | null = null;
        await register().catch((error) => { backgroundError = `Background sync unavailable: ${messageOf(error)} Auto-downloads will sync while MusicDeck is open.`; });
        await autoDownloadPolicies.reconcile();
        offlineDownloadEngine.kick();
        transientFailures = 0;
        if (!disposed) setState({ error: backgroundError, syncing: false });
      } catch (error) {
        offlineDownloadEngine.kick();
        if (disposed) return;
        const transient = isTransientNetworkError(error);
        if (transient && (isBrowserOffline() || isInNetworkResumeGrace() || transientFailures < TRANSIENT_RETRY_DELAYS_MS.length)) {
          const delay = TRANSIENT_RETRY_DELAYS_MS[Math.min(transientFailures, TRANSIENT_RETRY_DELAYS_MS.length - 1)];
          transientFailures += 1;
          setState({ error: null, syncing: false });
          if (!isBrowserOffline() && (typeof document === "undefined" || document.visibilityState === "visible")) {
            retryTimer = setTimeout(() => {
              retryTimer = null;
              void sync();
            }, delay);
          }
        } else {
          setState({ error: messageOf(error), syncing: false });
        }
      }
      finally { running = false; if (rerun) { rerun = false; void sync(); } }
    };
    const trigger = () => { void sync(); };
    const events = [
      "online",
      "focus",
      ANDROID_NETWORK_AVAILABLE_EVENT,
      ANDROID_APP_RESUMED_EVENT,
      "playlistsChanged",
      "likedSongsChanged",
      "favoritesChanged",
      AUTO_POLICIES_CHANGED,
    ];
    for (const event of events) window.addEventListener(event, trigger);
    const visibility = () => { if (document.visibilityState === "visible") trigger(); };
    document.addEventListener("visibilitychange", visibility);
    const connection = networkConnection(); connection?.addEventListener("change", trigger);
    const workerMessage = (event: MessageEvent) => {
      if (event.data?.type === "MUSICDECK_DOWNLOAD_SYNC_COMPLETE") { void offlineDownloadEngine.refresh(); }
    };
    navigator.serviceWorker?.addEventListener("message", workerMessage);
    navigator.serviceWorker?.addEventListener("controllerchange", trigger);
    const register = async () => {
      const registration = await navigator.serviceWorker?.getRegistration();
      const syncManager = (registration as (ServiceWorkerRegistration & { sync?: { register(tag: string): Promise<void> } }) | undefined)?.sync;
      if (syncManager) await syncManager.register(AUTO_SYNC_TAG);
    };
    const interval = setInterval(trigger, 5 * 60_000);
    trigger();
    return () => {
      disposed = true; clearInterval(interval); clearRetry();
      for (const event of events) window.removeEventListener(event, trigger);
      connection?.removeEventListener("change", trigger);
      document.removeEventListener("visibilitychange", visibility);
      navigator.serviceWorker?.removeEventListener("message", workerMessage);
      navigator.serviceWorker?.removeEventListener("controllerchange", trigger);
    };
  }, [enabled]);
  return state;
}
