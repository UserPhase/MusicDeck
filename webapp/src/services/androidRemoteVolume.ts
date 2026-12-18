export const ANDROID_REMOTE_VOLUME_EVENT = "musicdeck:android-remote-volume";
export const REMOTE_VOLUME_HUD_EVENT = "musicdeck:remote-volume-hud";

export interface AndroidRemoteVolumeSyncPayload {
  active: boolean;
  volume: number;
  deviceName?: string | null;
}

export interface AndroidRemoteVolumeEventDetail {
  volume: number;
  direction: 1 | -1;
}

export interface RemoteVolumeHudEventDetail {
  volume: number;
  deviceName: string;
}

interface AndroidWebMessageBridge {
  postMessage?: (message: string) => void;
}

function clampUnitVolume(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, Math.round(value * 100) / 100));
}

function remoteVolumeBridge(): AndroidWebMessageBridge | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as { musicdeckAndroidRemoteVolume?: AndroidWebMessageBridge })
    .musicdeckAndroidRemoteVolume;
  return candidate && typeof candidate.postMessage === "function" ? candidate : null;
}

export function syncAndroidRemoteVolumeState(payload: AndroidRemoteVolumeSyncPayload): void {
  const bridge = remoteVolumeBridge();
  if (!bridge?.postMessage) return;
  try {
    bridge.postMessage(JSON.stringify({
      active: Boolean(payload.active),
      volume: clampUnitVolume(payload.volume),
      deviceName: payload.deviceName ? String(payload.deviceName).slice(0, 120) : null,
    }));
  } catch {
    // Ignore transient Android WebView teardown errors.
  }
}

export function subscribeAndroidRemoteVolume(
  handler: (detail: AndroidRemoteVolumeEventDetail) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    const raw = (event as CustomEvent<{ volume?: unknown; direction?: unknown }>).detail;
    const rawVolume = Number(raw?.volume);
    if (!Number.isFinite(rawVolume)) return;
    const direction: 1 | -1 = Number(raw?.direction) < 0 ? -1 : 1;
    handler({ volume: clampUnitVolume(rawVolume), direction });
  };
  window.addEventListener(ANDROID_REMOTE_VOLUME_EVENT, listener);
  return () => window.removeEventListener(ANDROID_REMOTE_VOLUME_EVENT, listener);
}

export function notifyRemoteVolumeHud(detail: RemoteVolumeHudEventDetail): void {
  if (typeof window === "undefined") return;
  const volume = clampUnitVolume(detail.volume);
  const deviceName = String(detail.deviceName || "Remote device").trim() || "Remote device";
  try {
    window.dispatchEvent(new CustomEvent<RemoteVolumeHudEventDetail>(REMOTE_VOLUME_HUD_EVENT, {
      detail: { volume, deviceName },
    }));
  } catch {
    // Ignore environments without CustomEvent support.
  }
}

export function subscribeRemoteVolumeHud(
  handler: (detail: RemoteVolumeHudEventDetail) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    const raw = (event as CustomEvent<{ volume?: unknown; deviceName?: unknown }>).detail;
    const rawVolume = Number(raw?.volume);
    if (!Number.isFinite(rawVolume)) return;
    const deviceName = typeof raw?.deviceName === "string" && raw.deviceName.trim()
      ? raw.deviceName.trim()
      : "Remote device";
    handler({ volume: clampUnitVolume(rawVolume), deviceName });
  };
  window.addEventListener(REMOTE_VOLUME_HUD_EVENT, listener);
  return () => window.removeEventListener(REMOTE_VOLUME_HUD_EVENT, listener);
}
