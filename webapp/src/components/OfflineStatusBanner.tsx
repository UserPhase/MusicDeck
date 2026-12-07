import { useSyncExternalStore } from "react";
import { useAuth } from "../context/AuthContext";
import { ANDROID_CONNECTION_URL, isAndroidTauriRuntime } from "../services/desktop/desktopRuntime";
import "../styles/offline-storage.css";

function subscribe(listener: () => void): () => void {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => { window.removeEventListener("online", listener); window.removeEventListener("offline", listener); };
}
export function useOnlineStatus(): boolean {
  return useSyncExternalStore(subscribe, () => navigator.onLine !== false, () => true);
}
export default function OfflineStatusBanner() {
  const online = useOnlineStatus();
  const auth = useAuth();
  const reconnecting = auth?.isReconnecting;
  if (isAndroidTauriRuntime()) {
    if (online && !reconnecting) return null;
    return <aside className="offline-status-banner" role="status" aria-live="polite">
      <span className="offline-status-dot" aria-hidden="true" />
      <strong>{auth?.gatewayAccessBlocked ? "Gateway access blocked." : "Offline · Reconnecting…"}</strong>
      <span>Saved music is available in <a href="/downloads">Downloads</a>.</span>
      <a href={ANDROID_CONNECTION_URL}>Change server</a>
    </aside>;
  }
  if (online) return null;
  return <aside className="offline-status-banner" role="status" aria-live="polite">
    <span className="offline-status-dot" aria-hidden="true" />
    <strong>Offline / Web mode</strong>
    <span>Play verified saved music in <a href="/downloads">Downloads</a>. Browsing and sign-in require your server.
      Browser storage limits still apply; clearing site data removes downloads.</span>
  </aside>;
}
