import { useCallback, useEffect, useRef, useState } from "react";
import {
  calculateStorageUsage, clearImageCache, purgeOfflineTracks, purgeStaleWebCache,
  type StorageUsage,
} from "../../services/storage/StorageManager";
import { formatStorageSize } from "../../utils/browserCache";
import { useOnlineStatus } from "../OfflineStatusBanner";
import { isDesktopRuntime } from "../../services/desktop/desktopRuntime";
import {
  chooseDesktopOfflineLocation, desktopOfflineLocation, type DesktopOfflineLocation,
} from "../../services/storage/desktopOfflineFiles";
import SettingsConfirmation from "./SettingsConfirmation";
import "../../styles/offline-storage.css";

export default function OfflineStoragePanel({ embedded = false }: { embedded?: boolean } = {}) {
  const desktop = isDesktopRuntime();
  const Container = embedded ? "div" : "section";
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [location, setLocation] = useState<DesktopOfflineLocation | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmPurge, setConfirmPurge] = useState(false);
  const mounted = useRef(false);
  const operation = useRef(false);
  const inspection = useRef(0);
  const online = useOnlineStatus();
  const cacheAvailable = typeof caches !== "undefined" || Boolean(navigator.serviceWorker?.controller);
  const refresh = useCallback(async () => {
    const request = ++inspection.current;
    const next = await calculateStorageUsage();
    if (mounted.current && request === inspection.current) setUsage(next);
  }, []);
  useEffect(() => {
    mounted.current = true;
    if (desktop) {
      void desktopOfflineLocation().then(next => {
        if (mounted.current) setLocation(next);
      }).catch((failure: unknown) => {
        if (mounted.current) setError(failure instanceof Error ? failure.message : "Could not read the offline storage location.");
      });
    }
    void refresh().catch((failure: unknown) => {
      console.error("Could not inspect browser storage:", failure);
      if (mounted.current) setError(failure instanceof Error ? failure.message : "Could not inspect browser storage.");
    });
    const changed = () => { void refresh().catch((failure: unknown) => {
      console.error("Could not refresh browser storage:", failure);
      if (mounted.current) setError(failure instanceof Error ? failure.message : "Could not refresh browser storage.");
    }); };
    window.addEventListener("musicdeck:offline-download", changed);
    window.addEventListener("musicdeck:offline-purged", changed);
    return () => {
      mounted.current = false;
      window.removeEventListener("musicdeck:offline-download", changed);
      window.removeEventListener("musicdeck:offline-purged", changed);
    };
  }, [desktop, refresh]);

  async function run(label: string, action?: () => Promise<number | void>) {
    if (operation.current) return;
    operation.current = true;
    setBusy(label); setError(""); setNotice("");
    try {
      const removed = action ? await action() : null;
      if (mounted.current && typeof removed === "number") {
        setNotice(`${label} complete. ${removed} ${label === "Purge offline tracks" ? "track records" : "cache buckets"} removed. Preferences and login are unchanged.`);
        setConfirmPurge(false);
      }
      await refresh();
    } catch (failure) {
      console.error(`Browser storage action failed (${label}):`, failure);
      if (mounted.current) setError(failure instanceof Error ? failure.message : "Storage action failed. Please retry.");
    } finally { operation.current = false; if (mounted.current) setBusy(""); }
  }
  const removeDownloads = <>
    <button type="button" className="settings-cache-button" disabled={Boolean(busy)} onClick={() => setConfirmPurge(true)}>
      {desktop ? "Remove all downloads" : "Remove offline tracks"}
    </button>
    {confirmPurge && <SettingsConfirmation titleId="confirm-offline-removal" busy={Boolean(busy)} onCancel={() => setConfirmPurge(false)}>
      <h3 id="confirm-offline-removal">Remove offline tracks?</h3>
      <p>This deletes downloaded audio and clears queued downloads for this account on this device.</p>
      {error && <p role="alert">{error}</p>}
      <div className="settings-confirmation-actions">
        <button type="button" className="settings-storage-refresh" disabled={Boolean(busy)} onClick={() => setConfirmPurge(false)}>Keep downloads</button>
        <button type="button" className="settings-cache-button" disabled={Boolean(busy)} onClick={() => { void run("Purge offline tracks", purgeOfflineTracks); }}>Confirm removal</button>
      </div>
    </SettingsConfirmation>}
  </>;
  const feedback = <>
    {busy && <p role="status" aria-live="polite">{busy}...</p>}
    {notice && <p role="status" aria-live="polite">{notice}</p>}
    {error && !confirmPurge && <p role="alert">{error}</p>}
  </>;

  if (desktop) return <Container className={embedded ? "offline-storage-panel" : "settings-section offline-storage-panel"}
    aria-labelledby={embedded ? undefined : "offline-storage-title"}>
    {embedded ? <h3 className="settings-group-title">Device Storage</h3>
      : <div className="settings-section-heading"><h2 id="offline-storage-title">Storage</h2></div>}
    <div className="desktop-storage-rows">
      <article className="desktop-storage-row">
        <div><h3>Downloads {usage?.offlineBytes != null && <span>{formatStorageSize(usage.offlineBytes)}</span>}</h3>
          <p>{usage?.offlineTracks != null ? `${usage.offlineTracks} tracks stored on this device.` : "Music saved for offline listening on this device."}</p></div>
        <button type="button" className="settings-storage-refresh" disabled={Boolean(busy)} onClick={() => { void run("Refresh"); }}>Refresh storage</button>
      </article>
      <article className="desktop-storage-row">
        <div><h3>Offline storage location</h3>
          <p className="desktop-storage-path">{location?.directory ?? "MusicDeck app storage"}</p>
          <p>New downloads use this location. Earlier downloads stay where they were saved.</p></div>
        {location?.supported && <button type="button" className="settings-storage-refresh" disabled={Boolean(busy)}
          onClick={() => { void run("Change offline location", async () => {
            const next = await chooseDesktopOfflineLocation();
            if (next && mounted.current) {
              setLocation(next);
              if (next.directory !== location?.directory) setNotice("Offline location updated for new downloads.");
            }
          }); }}>Change location</button>}
      </article>
      {cacheAvailable && <article className="desktop-storage-row">
        <div><h3>Cache {usage?.cacheBytes != null && <span>{formatStorageSize(usage.cacheBytes)}</span>}</h3>
          <p>Temporary artwork and catalog data that help MusicDeck load faster.</p></div>
        <button type="button" className="settings-storage-refresh" disabled={Boolean(busy)}
          onClick={() => { void run("Clear cache", async () => (await clearImageCache()) + (await purgeStaleWebCache())); }}>Clear cache</button>
      </article>}
      <article className="desktop-storage-row offline-storage-removal">
        <div><h3>Offline Downloads Removal</h3><p>Remove downloaded audio and queued downloads for this account.</p></div>
        {removeDownloads}
      </article>
    </div>
    {feedback}
  </Container>;

  const percent = usage?.supported && usage.quota && usage.usage !== null
    ? Math.min(100, Math.max(0, usage.usage / usage.quota * 100)) : 0;
  return <Container className={embedded ? "offline-storage-panel" : "settings-section offline-storage-panel"}
    aria-labelledby={embedded ? undefined : "offline-storage-title"}>
    {!embedded && <>
      <div className="settings-section-heading"><h2 id="offline-storage-title">Offline Storage</h2></div>
      <div className="offline-storage-heading"><h3>Browser storage</h3><span className="offline-storage-connection">{online ? "Online" : "Offline"}</span></div>
    </>}
    {embedded && (usage?.supported || usage?.offlineTracks != null) &&
      <h3 className="settings-group-title">{usage?.supported ? "Device Storage & Quota" : "Device Storage"}</h3>}
    {(!embedded || !usage || usage.supported || usage.offlineTracks !== null) &&
    <div className="settings-storage-card">
      <div className="settings-storage-card-header">
        {usage?.supported && <p>Browser-reported usage and quota, including IndexedDB and web caches.</p>}
        <button type="button" className="settings-storage-refresh" disabled={Boolean(busy)} onClick={() => { void run("Refresh"); }}>Refresh storage</button></div>
      {usage?.supported ? <><div className="settings-storage-amount"><strong>{formatStorageSize(usage.usage)}</strong>
        <span>used of {formatStorageSize(usage.quota)} total quota</span></div>
        <div className="settings-storage-meter" role="progressbar" aria-label="Local browser storage usage"
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)}
          aria-valuetext={`${formatStorageSize(usage.usage)} used of ${formatStorageSize(usage.quota)} total quota`}>
          <span style={{ width: `${percent}%` }} /></div></>
        : (!usage || !embedded) && <p>{usage ? "Storage usage estimates are unavailable in this browser." : "Inspecting browser storage..."}</p>}
      <p className="offline-storage-detail">{usage?.offlineTracks == null ? "Offline track inventory unavailable."
        : `${usage.offlineTracks} stored tracks · ${formatStorageSize(usage.offlineBytes)} of downloaded audio.`}</p>
    </div>}
    {cacheAvailable && <>
    <h3 className="settings-group-title">Routine Cache Maintenance</h3>
    <div className="offline-storage-actions">
      <article><h4>Cover art</h4><p>Remove cached covers and portraits. They load again on demand.</p>
        <button type="button" className="settings-storage-refresh" disabled={Boolean(busy)}
          onClick={() => { void run("Clear Cover Art Cache", clearImageCache); }}>Clear Cover Art Cache</button></article>
      <article><h4>Stale web assets</h4><p>Remove cached catalog metadata and old app cache versions.</p>
        <button type="button" className="settings-storage-refresh" disabled={Boolean(busy)}
          onClick={() => { void run("Purge Stale Web Cache", purgeStaleWebCache); }}>Purge Stale Web Cache</button></article>
    </div>
    </>}
    <div className="offline-storage-removal">
      <h3 className="settings-group-title">Offline Downloads Removal</h3>
      <p>Remove downloaded audio and queued downloads for this account. Active auto-download rules can download music again.</p>
      {removeDownloads}
    </div>
    {feedback}
  </Container>;
}
