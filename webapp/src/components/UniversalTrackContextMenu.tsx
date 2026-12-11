import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, PointerEvent, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { useServerDeletion } from "../context/ServerDeletionContext";
import { isLibraryActionTrack, useTrackActions, type TrackActionName, type PlaylistRemoval } from "../hooks/useTrackActions";
import { downloadQualityLabel } from "../utils/deviceAudio";
import { toArtistRouteIdFromApiId, toTrackAlbumRouteId } from "../utils/idResolver";
import TrackTasteOption from "./settings/TrackTasteOption";
import TrackMenuItem, { TrackMenuIcon, type TrackMenuIconName } from "./ui/TrackMenuItem";
import RecommendationMenuItems from "./RecommendationMenuItems";
import MobileTrackActionSheet from "./MobileTrackActionSheet";
import TrackPlaylistPicker, { type PlaylistPickerView } from "./TrackPlaylistPicker";
import { notifyTrackAction } from "./TrackActionFeedback";
import { useIsOfflineMode } from "./OfflineStatusBanner";
import { useMobileLayout } from "./Layout/MobileNavigation";
import type { Track } from "./TrackRow";
import "../styles/track-actions.css";

export interface UniversalTrackContextMenuProps {
  song: Track; targets?: readonly Track[]; targetCount?: number; resolveTargets?(): Promise<Track[]>;
  triggerRef?: RefObject<HTMLElement | null>; anchorPoint?: { x: number; y: number } | null;
  onRequestClose?(): void; onDoneSelecting?(): void; actionsDisabled?: boolean; children?: ReactNode;
  onActionError?(message: string): void;
  downloadQuality?: string; isServerSynced?: boolean; offlineStatus?: string; offlineError?: string | null;
  onOfflineDownload?(event: MouseEvent<HTMLButtonElement>): void | Promise<void>;
  onSpotdlDownload?(song: Track): void | Promise<void>;
  onAddToQueue?(song: Track): void | Promise<void>;
}

const EDIT_ACTIONS: Partial<Record<TrackActionName, string>> = {
  playNext: "Up next.", addToQueue: "Added to queue.", startRadio: "Radio started.",
  hideFromRecommendations: "Hidden from recommendations.", saveForLater: "Saved for later.",
  downloadSelected: "Download requested.", toggleFavorite: "Updated Liked Songs.",
};
const PLAYLIST_TRIGGER = "[data-open-playlist-picker]";
const HOVER_OPEN_MS = 90;
const HOVER_CLOSE_MS = 240;

export default function UniversalTrackContextMenu({ song, targets, targetCount, resolveTargets, triggerRef, anchorPoint,
  onRequestClose, onDoneSelecting, actionsDisabled = false, children, downloadQuality = "320kbps", offlineStatus, offlineError,
  onOfflineDownload, onAddToQueue, onSpotdlDownload, onActionError }: UniversalTrackContextMenuProps) {
  const actions = useTrackActions(targets || song);
  const owner = useAuth()?.session?.id ?? null;
  const mobile = useMobileLayout();
  const menuId = useId();
  const count = targetCount ?? targets?.length ?? 1;
  const batch = count > 1;
  const deletion = useServerDeletion();
  const menu = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const overlays = useRef<HTMLDivElement>(null);
  const flyout = useRef<HTMLDivElement>(null);
  const pickerBody = useRef<HTMLDivElement>(null);
  const close = useRef(onRequestClose); close.current = onRequestClose;
  const report = useRef(onActionError); report.current = onActionError;
  const lastFailure = useRef("");
  const active = useRef(true);
  const operation = useRef(false);
  const openTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const keepPickerOpen = useRef(false);
  const restorePickerFocus = useRef(false);
  const [picker, setPicker] = useState<PlaylistPickerView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useLayoutEffect(() => {
    if (mobile) return;
    const update = () => {
      const rect = triggerRef?.current?.getBoundingClientRect();
      const panel = menu.current;
      if ((!rect && !anchorPoint) || !panel) return;
      const viewport = window.visualViewport;
      const width = viewport?.width ?? window.innerWidth;
      const height = viewport?.height ?? window.innerHeight;
      const ox = viewport?.offsetLeft ?? 0;
      const oy = viewport?.offsetTop ?? 0;
      const inset = 8;
      const maxWidth = Math.max(0, width - inset * 2);
      const maxHeight = Math.max(0, height - inset * 2);
      panel.style.maxWidth = `${maxWidth}px`;
      panel.style.maxHeight = `${maxHeight}px`;
      const menuWidth = Math.min(panel.offsetWidth || 282, maxWidth);
      const menuHeight = Math.min(panel.offsetHeight, maxHeight);
      const below = anchorPoint?.y ?? (rect!.bottom + 4);
      const above = (anchorPoint?.y ?? rect!.top - 4) - menuHeight;
      const preferredTop = below + menuHeight > oy + height - inset && above >= oy + inset ? above : below;
      const top = Math.max(oy + inset, Math.min(preferredTop, oy + height - menuHeight - inset));
      panel.style.left = `${Math.max(ox + inset, Math.min(anchorPoint?.x ?? (rect!.right - menuWidth), ox + width - menuWidth - inset))}px`;
      panel.style.top = `${top}px`;
      // Keep the previous position bounded while the picker loads new rows.
      panel.style.maxHeight = `${Math.max(0, oy + height - top - inset)}px`;
      panel.style.visibility = "visible";

      const sidePanel = flyout.current;
      const anchor = body.current?.querySelector(PLAYLIST_TRIGGER);
      if (!sidePanel || !anchor) return;
      const gap = 4;
      const bounds = panel.getBoundingClientRect();
      const rightRoom = Math.max(0, ox + width - inset - bounds.right - gap);
      const leftRoom = Math.max(0, bounds.left - gap - ox - inset);
      const openRight = rightRoom >= menuWidth || rightRoom >= leftRoom;
      const sideWidth = Math.min(menuWidth, openRight ? rightRoom : leftRoom);
      sidePanel.style.maxWidth = `${sideWidth}px`;
      sidePanel.style.maxHeight = `${maxHeight}px`;
      const sideHeight = Math.min(sidePanel.offsetHeight, maxHeight);
      const anchorTop = Math.max(bounds.top, Math.min(anchor.getBoundingClientRect().top, bounds.bottom));
      const sideTop = Math.max(oy + inset, Math.min(anchorTop, oy + height - sideHeight - inset));
      sidePanel.style.left = `${openRight ? bounds.right + gap : bounds.left - gap - sideWidth}px`;
      sidePanel.style.top = `${sideTop}px`;
      sidePanel.style.maxHeight = `${Math.max(0, oy + height - sideTop - inset)}px`;
      sidePanel.style.visibility = "visible";
    };
    const scroll = (event: Event) => {
      if (!(event.target instanceof Node && flyout.current?.contains(event.target))) update();
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    if (menu.current) observer?.observe(menu.current);
    if (flyout.current) observer?.observe(flyout.current);
    const contentObserver = new MutationObserver(update);
    if (body.current) contentObserver.observe(body.current, { childList: true, subtree: true, characterData: true });
    if (pickerBody.current) contentObserver.observe(pickerBody.current, { childList: true, subtree: true, characterData: true });
    window.addEventListener("resize", update);
    window.addEventListener("scroll", scroll, true);
    window.visualViewport?.addEventListener("resize", update);
    window.visualViewport?.addEventListener("scroll", update);
    return () => {
      observer?.disconnect();
      contentObserver.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", scroll, true);
      window.visualViewport?.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("scroll", update);
    };
  }, [triggerRef, anchorPoint, mobile, picker]);

  useEffect(() => {
    active.current = true;
    if (!mobile) body.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
    const outside = (event: Event) => {
      if (event.target instanceof Node && !overlays.current?.contains(event.target) && !triggerRef?.current?.contains(event.target)) close.current?.();
    };
    const navigate = () => close.current?.();
    const anotherMenu = (event: Event) => { if ((event as CustomEvent).detail !== menuId) close.current?.(); };
    window.dispatchEvent(new CustomEvent("musicdeck:track-menu-open", { detail: menuId }));
    window.addEventListener("musicdeck:track-menu-open", anotherMenu);
    if (!mobile) document.addEventListener("pointerdown", outside, true);
    window.addEventListener("musicdeck:navigation", navigate);
    return () => {
      active.current = false;
      clearTimeout(openTimer.current);
      clearTimeout(closeTimer.current);
      if (lastFailure.current) report.current?.(lastFailure.current);
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("musicdeck:navigation", navigate);
      window.removeEventListener("musicdeck:track-menu-open", anotherMenu);
    };
  }, [triggerRef, menuId, mobile]);

  useLayoutEffect(() => {
    if (picker === "quick" && (mobile || keepPickerOpen.current)) {
      pickerBody.current?.parentElement?.querySelector<HTMLElement>("[data-track-picker-back]")?.focus({ preventScroll: true });
    }
    if (!picker && restorePickerFocus.current) {
      restorePickerFocus.current = false;
      body.current?.querySelector<HTMLElement>(PLAYLIST_TRIGGER)?.focus({ preventScroll: true });
    }
    if (pickerBody.current) pickerBody.current.scrollTop = 0;
  }, [mobile, picker]);

  function dismiss() {
    close.current?.();
    triggerRef?.current?.focus({ preventScroll: true });
  }

  function leavePicker() {
    if (operation.current) return;
    clearTimeout(openTimer.current);
    clearTimeout(closeTimer.current);
    setError("");
    lastFailure.current = "";
    if (picker === "quick") {
      keepPickerOpen.current = false;
      restorePickerFocus.current = true;
    }
    setPicker(picker === "quick" ? null : "quick");
  }

  function openPicker() {
    clearTimeout(openTimer.current);
    clearTimeout(closeTimer.current);
    keepPickerOpen.current = true;
    if (picker === "quick") {
      pickerBody.current?.parentElement?.querySelector<HTMLElement>("[data-track-picker-back]")?.focus({ preventScroll: true });
    } else {
      setPicker(current => current ?? "quick");
    }
  }

  function hoverPlaylist(event: PointerEvent<HTMLButtonElement>) {
    if (mobile || event.pointerType !== "mouse" || event.currentTarget.disabled) return;
    clearTimeout(closeTimer.current);
    clearTimeout(openTimer.current);
    if (!picker) openTimer.current = setTimeout(() => setPicker(current => current ?? "quick"), HOVER_OPEN_MS);
  }

  function leaveHover(event: PointerEvent<HTMLElement>) {
    if (mobile || event.pointerType !== "mouse") return;
    clearTimeout(openTimer.current);
    clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => {
      if (keepPickerOpen.current || operation.current || flyout.current?.contains(document.activeElement)) return;
      setPicker(null);
    }, HOVER_CLOSE_MS);
  }

  function keyDown(event: KeyboardEvent) {
    const target = event.target instanceof Element ? event.target : null;
    if (event.key === "Escape" || (event.key === "ArrowLeft" && picker && !target?.closest("input"))) {
      event.preventDefault();
      event.stopPropagation();
      if (picker) leavePicker();
      else dismiss();
      return;
    }
    if (event.key === "Tab" && !picker) { dismiss(); return; }
    if (event.key === "ArrowRight" && target?.closest(`${PLAYLIST_TRIGGER}:not(:disabled)`)) {
      event.preventDefault();
      openPicker();
      return;
    }
    if (target?.closest("input,select,textarea")) return;
    const panel = target?.closest("[data-track-selection-menu]");
    if (!panel) return;
    const entries = Array.from(panel.querySelectorAll<HTMLElement>('[data-track-menu-item], [role="menuitem"], [role="menuitemcheckbox"]'))
      .filter(item => !item.matches(':disabled, [aria-disabled="true"]'));
    if (!entries.length || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const index = entries.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "Home" || (event.key === "ArrowDown" && index < 0) ? 0
      : event.key === "End" || (event.key === "ArrowUp" && index < 0) ? entries.length - 1
      : (index + (event.key === "ArrowDown" ? 1 : -1) + entries.length) % entries.length;
    entries[next].focus();
  }

  function complete(message: string) {
    notifyTrackAction(message);
    if (active.current) dismiss();
  }

  async function run(name: TrackActionName, event?: MouseEvent<HTMLButtonElement>,
    destination?: string | { name: string } | PlaylistRemoval, successMessage?: string) {
    if (operation.current || actionsDisabled) return false;
    operation.current = true;
    lastFailure.current = "";
    setBusy(true);
    setError("");
    report.current?.("");
    try {
      const selected = resolveTargets ? await resolveTargets() : targets || [song];
      if (!active.current) return false;
      // Standalone downloads still use their source-specific callbacks.
      if (!batch && !resolveTargets && name === "downloadSelected" && onOfflineDownload && actions.allLibrary && event) await onOfflineDownload(event);
      else if (!batch && !resolveTargets && name === "addToQueue" && onAddToQueue) await onAddToQueue(song);
      else if (!batch && !resolveTargets && name === "downloadSelected" && onSpotdlDownload && !actions.allLibrary) await onSpotdlDownload(song);
      else {
        const result = await actions.execute(name, selected, destination);
        if (result.queued || result.imported) successMessage = [
          result.queued ? `${result.queued} device downloads queued.` : "",
          result.imported ? `${result.imported} server imports queued.` : "",
        ].filter(Boolean).join(" ");
      }
      complete(successMessage || EDIT_ACTIONS[name] || "Playlist updated.");
      return true;
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "The action failed. Please retry.";
      lastFailure.current = message;
      if (active.current) setError(message);
      else report.current?.(message);
      return false;
    } finally {
      operation.current = false;
      if (active.current) setBusy(false);
    }
  }

  const offlineMode = useIsOfflineMode();
  const disabled = actionsDisabled || busy || Boolean(actions.busy);
  const unresolved = Boolean(resolveTargets) && (!targets?.length || count > targets.length);
  const mayBeLibrary = unresolved && actions.tracks.every(isLibraryActionTrack);
  const libraryOnly = actions.allLibrary || mayBeLibrary;
  const downloadBlockedOffline = offlineMode && !(!batch && ["downloaded", "downloading", "queued"].includes(offlineStatus || ""));
  const downloadLabel = downloadBlockedOffline ? "Offline — connect to download"
    : batch || unresolved ? "Download Selected" : offlineStatus === "queued" ? "Queued for Download"
    : offlineStatus === "downloading" ? "Downloading to Device"
    : actions.allLibrary ? offlineStatus === "needs-redownload" ? "Re-download to Device" : offlineStatus === "downloaded" ? "Downloaded to Device"
      : "Download to Device" : "Download via spotDL";
  const actionRole = mobile ? undefined : "menuitem";
  const actionLabel = batch ? `Actions for ${count} selected tracks` : `Actions for ${song.title || "track"}`;
  const pickerLabel = picker === "new" ? "New playlist" : picker === "all" ? "Choose playlist" : "Add to playlist";
  const artist = !batch && mobile && toArtistRouteIdFromApiId(song.artistCredits?.find(({ id }) => id)?.id || song.artistId || song.metadata?.artistId);
  const album = !batch && mobile && toTrackAlbumRouteId(song);
  const doneSelecting = onDoneSelecting && <TrackMenuItem role={actionRole} label="Done selecting" icon="check" data-done-selecting=""
    disabled={disabled} onClick={() => { onDoneSelecting(); dismiss(); }} />;

  function item(name: TrackActionName, label: string, icon: TrackMenuIconName, hint: string, unavailable = false) {
    return <TrackMenuItem role={actionRole} label={label} icon={icon} hint={hint} disabled={disabled || unavailable}
      onClick={(event) => { void run(name, event); }} />;
  }

  const divider = <div className="track-context-menu-divider" role={actionRole ? "separator" : undefined} aria-hidden="true" />;
  const pickerContent = picker && <>
    <header className="track-menu-header">
      <button type="button" className="track-menu-header-button" aria-label="Back" data-track-picker-back=""
        disabled={busy} onClick={leavePicker}><TrackMenuIcon name="back" /></button>
      <div><strong>{pickerLabel}</strong></div>
      {busy && <span className="track-menu-progress" role="status">Saving…</span>}
      {mobile && <button type="button" className="track-menu-header-button" aria-label="Close track actions"
        onClick={dismiss}><TrackMenuIcon name="close" /></button>}
    </header>
    <div ref={pickerBody} className="track-menu-body">
      <TrackPlaylistPicker key={`${owner}:${String(song.id)}`} view={picker} onView={view => {
        keepPickerOpen.current = true;
        setPicker(view);
      }} trackId={String(song.id)} track={song} batch={batch || unresolved} busy={disabled} owner={owner}
        onSelect={(playlist, removal) => run(removal ? "removeFromPlaylist" : "addToPlaylist", undefined, removal ?? String(playlist.id),
          `${removal ? "Removed from" : "Added to"} ${playlist.name || "playlist"}.`)}
        onCreate={(name) => { void run("createPlaylistAndAdd", undefined, { name }, `Added to ${name}.`); }} />
      {error && <p role="alert" className="track-context-menu-error">{error}</p>}
    </div>
  </>;

  const actionsContent = <>
    {(mobile || batch) && <header className="track-menu-header">
      <div>
        <strong>{batch ? `${count} selected tracks` : "Track actions"}</strong>
        {mobile && !batch && <p title={song.title}>{song.title}</p>}
      </div>
      {busy && !picker && <span className="track-menu-progress" role="status">Saving…</span>}
      {mobile && <button type="button" className="track-menu-header-button" aria-label="Close track actions"
        onClick={dismiss}><TrackMenuIcon name="close" /></button>}
    </header>}
    <div ref={body} className="track-menu-body">
      {item("playNext", "Play next", "next", "Play after the current track")}
      {item("addToQueue", "Add to queue", "queue", "Play after your current queue")}
      {libraryOnly && <TrackMenuItem role={actionRole} label="Add to playlist" icon="playlist" trailing="chevron"
        data-open-playlist-picker="" aria-haspopup="dialog" aria-expanded={Boolean(picker)}
        aria-controls={!mobile && picker ? `${menuId}-playlist-picker` : undefined}
        disabled={disabled || !owner} onClick={openPicker} onPointerEnter={hoverPlaylist} onPointerLeave={leaveHover} />}
      {mobile && doneSelecting}
      {divider}
      {libraryOnly && <TrackMenuItem role={mobile ? undefined : batch || unresolved ? "menuitem" : "menuitemcheckbox"}
        aria-checked={mobile || batch || unresolved ? undefined : actions.allFavorite}
        aria-pressed={mobile && !batch && !unresolved ? actions.allFavorite : undefined}
        label={batch || unresolved ? "Toggle favorites" : actions.allFavorite ? "Remove from Liked Songs" : "Save to Liked Songs"}
        icon="heart" trailing={actions.allFavorite && !batch ? "check" : undefined} disabled={disabled}
        onClick={() => { void run("toggleFavorite"); }} />}
      {item("saveForLater", "Save for Later", "bookmark", "Library tracks go to Saved for Later; discoveries stay in Saved")}
      {item("downloadSelected", downloadLabel, "download", offlineError || (downloadBlockedOffline ? "Connect to your server to download music" : offlineStatus === "needs-redownload" ? "Offline copy is missing or damaged"
        : actions.allLibrary ? downloadQualityLabel(downloadQuality) : "Import this track to your server"),
        downloadBlockedOffline || (!actions.canDownload && !mayBeLibrary) || (!batch && ["downloaded", "downloading", "queued"].includes(offlineStatus || "")))}
      {!batch && actions.allLibrary && item("startRadio", "Start radio", "radio", "Start playing a station based on this track")}
      {artist && <Link className="playlist-menu-item track-context-menu-item" onClick={dismiss} to={`/artist/${encodeURIComponent(artist)}`}>
        <TrackMenuIcon name="artist" /><span className="track-context-menu-label">Go to artist</span></Link>}
      {album && <Link className="playlist-menu-item track-context-menu-item" onClick={dismiss} to={`/album/${encodeURIComponent(album)}`}>
        <TrackMenuIcon name="album" /><span className="track-context-menu-label">Go to album</span></Link>}
      {divider}
      {item("hideFromRecommendations", "Hide from recommendations", "hide", "Stop suggesting this track")}
      {!batch && <RecommendationMenuItems song={song} onComplete={complete} excludeHide disabled={disabled}
        allowRadio={actions.allLibrary} menu={!mobile} />}
      {!batch && !unresolved && <TrackTasteOption tracks={[song]} disabled={disabled} menu={!mobile} onComplete={complete} />}
      {(children || (!mobile && doneSelecting) || (!batch && deletion?.canDelete && actions.allLibrary)) && divider}
      {children}
      {!batch && deletion?.canDelete && actions.allLibrary && <TrackMenuItem role={actionRole} label="Delete from Server"
        className="server-delete-menu-item" icon="delete" disabled={disabled} onClick={() => { deletion.openTrack(song); close.current?.(); }} />}
      {!mobile && doneSelecting}
      {busy && !mobile && !picker && !batch && <span className="sr-only" role="status">Updating…</span>}
      {!picker && (error || actions.error) && <p role="alert" className="track-context-menu-error">{error || actions.error}</p>}
    </div>
  </>;

  if (mobile) return <MobileTrackActionSheet label={picker ? pickerLabel : actionLabel} triggerRef={triggerRef}
    onClose={dismiss} onCancel={picker ? leavePicker : dismiss}>{picker ? pickerContent : actionsContent}</MobileTrackActionSheet>;

  const panelClass = "glass-dropdown playlist-menu track-context-menu track-context-menu-portal universal-track-context-menu";
  return createPortal(<div ref={overlays} className="track-menu-overlays" onKeyDown={keyDown}
    onBlur={(event) => {
      if (picker && event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)
        && !triggerRef?.current?.contains(event.relatedTarget)) close.current?.();
    }}
    onClick={(event) => event.stopPropagation()} onMouseDown={(event) => event.stopPropagation()}
    onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}>
    <div ref={menu} role="menu" aria-label={actionLabel} className={panelClass}
      data-track-selection-menu="" aria-busy={(busy && !picker) || undefined}>{actionsContent}</div>
    {picker && <div ref={flyout} id={`${menuId}-playlist-picker`} role="dialog" aria-label={pickerLabel}
      className={`${panelClass} track-playlist-flyout`} data-track-selection-menu="" aria-busy={busy || undefined}
      onPointerEnter={() => clearTimeout(closeTimer.current)} onPointerLeave={leaveHover}>{pickerContent}</div>}
  </div>, document.body);
}
