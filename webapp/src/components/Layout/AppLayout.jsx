import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useLocation } from "react-router-dom";

import { usePlayer } from "../../context/PlayerContext";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useRouteScrollRestoration } from "../../hooks/useViewStateStore";
import {
  DEFAULT_LAYOUT_PRESET,
  MOBILE_LAYOUT_QUERY,
  MOBILE_LAYOUT_SHELL,
  YOUTUBE_MUSIC_COMPACT_QUERY,
  getLayoutPresetConfig,
} from "../../utils/layoutPreset";
import {
  LIBRARY_WIDTH, PLAYBACK_WIDTH, SIDEBAR_GAP,
  getSidebarLayout, readSidebarLayout, saveSidebarLayout,
} from "../../utils/sidebarLayout";

import Topbar from "../Topbar";
import Sidebar from "../Sidebar";
import Player from "../Player";
import QueueSidebar from "../QueueSidebar";
import NowPlayingSidebar from "../NowPlayingSidebar";
import AppleHeaderPlayer from "./HeaderPlayers/AppleHeaderPlayer";
import TopNavHeader, { NAV_DRAWER_ID, NavDrawerToggle } from "./Headers/TopNavHeader";
import DrawerPlayerBar from "./PlayerBars/DrawerPlayerBar";
import WidgetSidebar from "./WidgetSidebar";
import MobileNavBar from "./MobileNavBar";
import { MobileNavigationProvider } from "./MobileNavigation";
import SidebarResizeHandle from "./SidebarResizeHandle";
import { useMobilePlaybackOverlays } from "./useMobilePlaybackOverlays";
import { useBackOverlay } from "../../services/backOverlayStack";

const NOW_PLAYING_ID = "now-playing-sidebar";
const QUEUE_ID = "playback-queue-sidebar";
const YOUTUBE_MUSIC_RAIL_WIDTH = 72;

function observeViewportWidth(onResize) {
  window.addEventListener("resize", onResize);
  return () => window.removeEventListener("resize", onResize);
}

function getViewportWidth() {
  return document.documentElement.clientWidth || window.innerWidth;
}

function getContentClassName(pathname) {
  const isDetailPage = pathname === "/liked" || /^\/(?:album|artist|playlist)\/[^/]+/.test(pathname);
  const isWideContentPage = isDetailPage
    || ["/", "/search", "/explore", "/saved-discoveries", "/downloads", "/listening-activity", "/new-releases"].includes(pathname)
    || /^\/smart-playlist\/[^/]+/.test(pathname)
    || /^\/library(?:\/(?:tracks|playlists|smart-playlists|albums|artists|health))?\/?$/.test(pathname);
  return [
    "main-content",
    isDetailPage && "main-content--detail",
    pathname === "/" && "main-content--home",
    isWideContentPage && "main-content--wide",
    ["/explore", "/search", "/saved-discoveries"].includes(pathname) && "main-content--full-bleed-hero",
  ].filter(Boolean).join(" ");
}


/**
 * Layout shell engine. Composes header, navigation, player and side panels
 * for the selected preset archetype, including its compact breakpoint.
 * Every slot is keyed so switching presets swaps only the shell
 * chrome: <main>, the routed page and the library sidebar keep their
 * identity, and all audio/queue state lives in PlayerProvider above this.
 */
function AppLayout({ preset = DEFAULT_LAYOUT_PRESET, children }) {
  const location = useLocation();
  const mainRef = useRef(null);
  const nowPlayingButtonRef = useRef(null);
  const nowPlayingCloseRef = useRef(null);
  const queueCloseRef = useRef(null);
  const desktopQueueButtonRef = useRef(null);
  const queueButtonRef = useRef(null);
  const lyricsButtonRef = useRef(null);
  const previousPanelRef = useRef(null);
  const navToggleRef = useRef(null);
  const libraryDrawerRef = useRef(null);
  useRouteScrollRestoration(mainRef);
  const {
    currentSong,
    activeSidebar,
    setActiveSidebar,
    autoOpenSidebar,
  } = usePlayer();
  const { value: layout, shell: config } = getLayoutPresetConfig(preset);
  const viewportWidth = useSyncExternalStore(observeViewportWidth, getViewportWidth);
  const isYouTubeMusic = layout === "ytmusic";
  const isMobile = useMediaQuery(isYouTubeMusic ? YOUTUBE_MUSIC_COMPACT_QUERY : MOBILE_LAYOUT_QUERY);
  const shell = isMobile ? MOBILE_LAYOUT_SHELL : layout;
  const narrowYouTubeMusic = isYouTubeMusic && viewportWidth <= 1024;
  const youtubeDrawer = isYouTubeMusic && isMobile;
  const isApple = layout === "apple";
  const isSoundcloud = layout === "soundcloud";
  const narrowSoundcloud = isSoundcloud && viewportWidth <= 960;
  const soundcloudTabs = isSoundcloud && viewportWidth < 600;
  const desktopPlaybackOverlay = narrowSoundcloud || narrowYouTubeMusic;
  const overlayPlayback = isMobile || desktopPlaybackOverlay;
  const appleDrawer = isApple && viewportWidth < 900;
  const compactAppleHeader = isApple && viewportWidth < 820;
  const appleMiniPlayer = isApple && viewportWidth < 600;
  const headerPlayer = isApple && !appleMiniPlayer;
  const hasLibrarySidebar = !isMobile && config.navigation === "sidebar" && !appleDrawer;
  const hasLibraryDrawer = appleDrawer || youtubeDrawer;
  const wasOverlayPlayback = useRef(overlayPlayback);
  const enteringOverlayPlayback = overlayPlayback && !wasOverlayPlayback.current;
  const visibleSidebar = enteringOverlayPlayback ? "none" : activeSidebar;
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [youtubeExpanded, setYouTubeExpanded] = useState(true);
  const youtubeRail = isYouTubeMusic && !youtubeDrawer && (narrowYouTubeMusic || !youtubeExpanded);
  const dockedLibraryOpen = hasLibrarySidebar || (isYouTubeMusic && !youtubeDrawer);
  const libraryDrawerOpen = hasLibraryDrawer && libraryOpen;
  const previousTrackIdRef = useRef(null);
  const { panel: mobilePanel, hasNowPlaying, open: openMobilePanel, close: closeMobilePanel } =
    useMobilePlaybackOverlays(overlayPlayback);
  const isPanelOpen = isMobile ? Boolean(mobilePanel) : !overlayPlayback && visibleSidebar !== "none";
  const [sidebarPreferences, setSidebarPreferences] = useState(readSidebarLayout);
  const [sidebarDrag, setSidebarDrag] = useState(null);
  const displayedPreferences = sidebarDrag ? {
    ...sidebarPreferences,
    libraryWidth: sidebarDrag.side === "library" ? sidebarDrag.width : sidebarDrag.otherWidth,
    playbackWidth: sidebarDrag.side === "playback" ? sidebarDrag.width : sidebarDrag.otherWidth,
  } : sidebarPreferences;
  const panePreferences = isYouTubeMusic
    ? { ...displayedPreferences, libraryMode: youtubeRail ? "compact" : "expanded" }
    : displayedPreferences;
  const paneLayout = isMobile ? null : getSidebarLayout(viewportWidth, panePreferences, isPanelOpen, dockedLibraryOpen,
    isYouTubeMusic ? YOUTUBE_MUSIC_RAIL_WIDTH : undefined);
  useEffect(() => { saveSidebarLayout(sidebarPreferences); }, [sidebarPreferences]);

  function commitSidebarWidth(side, width) {
    setSidebarPreferences(previous => ({ ...previous, [`${side}Width`]: width }));
  }

  function toggleLibraryRail() {
    if (!paneLayout?.canExpand) return;
    const libraryMode = paneLayout.compact ? "expanded" : "compact";
    setSidebarPreferences(previous => ({ ...previous, libraryMode }));
  }

  const mobileNowPlayingOpen = mobilePanel === "now-playing" || mobilePanel === "lyrics";
  const mobileQueueOpen = mobilePanel === "queue";
  const closePanel = useCallback(() => setActiveSidebar("none"), [setActiveSidebar]);

  useLayoutEffect(() => {
    wasOverlayPlayback.current = overlayPlayback;
    if (enteringOverlayPlayback && activeSidebar !== "none") setActiveSidebar("none");
  }, [activeSidebar, enteringOverlayPlayback, overlayPlayback, setActiveSidebar]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.layoutShell = shell;
    return () => {
      delete root.dataset.layoutShell;
    };
  }, [shell]);

  const pageUrl = location.pathname + location.search + location.hash;
  useEffect(() => {
    const previous = previousPanelRef.current;
    previousPanelRef.current = { panel: mobilePanel, pageUrl };
    const returning = previous?.pageUrl === pageUrl ? previous.panel : undefined;
    let target;
    if (mobilePanel === "now-playing") {
      if (returning === "queue") target = queueButtonRef.current;
      if (returning === "lyrics") target = lyricsButtonRef.current;
      target ??= nowPlayingCloseRef.current;
    } else if (mobilePanel === "queue") {
      target = queueCloseRef.current;
    } else if (!mobilePanel && returning) {
      target = (returning === "queue" && !isMobile ? desktopQueueButtonRef.current : null) ?? nowPlayingButtonRef.current;
    }
    target?.focus({ preventScroll: true });
  }, [isMobile, mobilePanel, pageUrl]);

  useEffect(() => {
    setLibraryOpen(false);
  }, [location.pathname, hasLibraryDrawer, shell]);

  const dismissLibrary = useCallback(() => {
    setLibraryOpen(false);
    navToggleRef.current?.focus({ preventScroll: true });
  }, []);
  useBackOverlay(libraryDrawerOpen, dismissLibrary);

  useLayoutEffect(() => {
    if (libraryDrawerOpen) libraryDrawerRef.current?.focus({ preventScroll: true });
  }, [libraryDrawerOpen]);

  useEffect(() => {
    // The command palette uses the same sidebar action in the docked and overlay shells.
    if (!overlayPlayback || visibleSidebar === "none") return;
    openMobilePanel(visibleSidebar);
    setActiveSidebar("none");
  }, [overlayPlayback, openMobilePanel, setActiveSidebar, visibleSidebar]);

  useEffect(() => {
    const canDismissLibrary = libraryDrawerOpen;
    if (!canDismissLibrary && (!mobilePanel || mobilePanel === "lyrics")) return undefined;
    const closeOnEscape = (event) => {
      if (event.defaultPrevented || event.key !== "Escape") return;
      if (event.target instanceof Element && event.target.closest('[role="dialog"][aria-modal="true"]') &&
        canDismissLibrary) return;
      if (canDismissLibrary) dismissLibrary();
      else closeMobilePanel();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [closeMobilePanel, dismissLibrary, libraryDrawerOpen, mobilePanel]);

  // Auto-open Now Playing only in the sidebar presets while playback is docked.
  useEffect(() => {
    const nextTrackId = currentSong?.id == null ? null : String(currentSong.id);
    const isNewTrack = Boolean(nextTrackId) && nextTrackId !== previousTrackIdRef.current;
    if (isNewTrack && autoOpenSidebar && hasLibrarySidebar && activeSidebar !== "now-playing") {
      setActiveSidebar("now-playing");
    }
    previousTrackIdRef.current = nextTrackId;
  }, [currentSong?.id, autoOpenSidebar, hasLibrarySidebar, activeSidebar, setActiveSidebar]);

  const toggleQueue = useCallback(
    () => {
      if (overlayPlayback) {
        if (mobileQueueOpen) closeMobilePanel();
        else openMobilePanel("queue");
      } else {
        setActiveSidebar((current) => current === "queue" ? "none" : "queue");
      }
    },
    [closeMobilePanel, mobileQueueOpen, openMobilePanel, overlayPlayback, setActiveSidebar],
  );
  const youtubeDockToggle = isYouTubeMusic && !narrowYouTubeMusic;
  const leading = (hasLibraryDrawer || youtubeDockToggle) && <NavDrawerToggle buttonRef={navToggleRef} library={appleDrawer}
    drawer={youtubeDockToggle
      ? { isOpen: youtubeExpanded, onToggle: () => setYouTubeExpanded(expanded => !expanded) }
      : { isOpen: libraryDrawerOpen, onToggle: () => libraryDrawerOpen ? dismissLibrary() : setLibraryOpen(true) }} />;

  let header;
  if (isApple) header = <Topbar key="header-player" mobile={isMobile} leading={leading} compactTransport={compactAppleHeader}
    playerSlot={headerPlayer && <AppleHeaderPlayer condensed={appleDrawer} compact={compactAppleHeader}
      onOpenPanel={isMobile ? openMobilePanel : undefined} optionsButtonRef={isMobile ? nowPlayingButtonRef : undefined} />} />;
  else if (isSoundcloud) header = <Topbar key="header-soundcloud" soundcloud mobile={isMobile}
    compactSoundcloud={narrowSoundcloud} soundcloudTabs={soundcloudTabs} />;
  else if (isYouTubeMusic) header = <Topbar key="header-youtube-music" youtubeMusic mobile={isMobile} leading={leading}
    collapseSearch={viewportWidth < 820} />;
  else if (isMobile) header = <Topbar key="header-mobile" mobile />;
  else if (config.header === "topnav") header = <TopNavHeader key="header-topnav" leading={leading} />;
  else header = <Topbar key="header-standard" />;

  let player = null;
  if (isMobile && !headerPlayer) {
    player = <Player key="player-bar" mobile mini={appleMiniPlayer} soundcloud={isSoundcloud} hideDevice={youtubeDrawer}
      inert={youtubeDrawer && libraryDrawerOpen}
      hidden={mobileNowPlayingOpen} nowPlayingButtonRef={nowPlayingButtonRef}
      onOpenNowPlaying={() => openMobilePanel("now-playing")} />;
  } else if (config.player === "bar") {
    player = <Player key="player-bar" isQueueSidebarOpen={overlayPlayback ? mobileQueueOpen : visibleSidebar === "queue"}
      queueToggleRef={narrowSoundcloud ? desktopQueueButtonRef : undefined} onToggleQueueSidebar={toggleQueue} />;
  } else if (config.player === "drawer") {
    player = <DrawerPlayerBar key="player-drawer" queueButtonRef={desktopQueueButtonRef} expandButtonRef={nowPlayingButtonRef}
      queueOpen={overlayPlayback ? mobileQueueOpen : visibleSidebar === "queue"} onToggleQueue={toggleQueue}
      expanded={overlayPlayback ? mobileNowPlayingOpen : visibleSidebar === "now-playing"}
      expandDisabled={overlayPlayback && mobileQueueOpen}
      onToggleExpand={() => {
        if (overlayPlayback) {
          if (mobileNowPlayingOpen) closeMobilePanel();
          else openMobilePanel("now-playing");
        } else {
          setActiveSidebar(visibleSidebar === "now-playing" ? "none" : "now-playing");
        }
      }} />;
  }

  const showWidgets = !overlayPlayback && config.aside === "widgets";
  const showPanelToggle = shell === "spotify" && visibleSidebar === "none";

  return (
    <MobileNavigationProvider mobile={isMobile}>
      <div className={paneLayout ? "app-layout--docked" : undefined} data-apple-layout={isApple || undefined}
        data-youtube-music={isYouTubeMusic || undefined}
        data-playback-overlay={(!isMobile && desktopPlaybackOverlay) || undefined}
        data-soundcloud-layout={isSoundcloud || undefined} data-panel-open={isPanelOpen || undefined}
        data-library-open={dockedLibraryOpen || undefined}
        data-library-rail={(!isYouTubeMusic && paneLayout?.compact) || undefined} data-sidebar-dragging={sidebarDrag?.side}
        style={paneLayout ? {
          "--dock-gap": `${SIDEBAR_GAP}px`,
          "--dock-center-min": `${paneLayout.centerMinWidth}px`,
          "--dock-library-width": `${paneLayout.libraryWidth}px`,
          "--dock-playback-width": `${paneLayout.playbackWidth}px`,
          "--dock-playback-min": `${PLAYBACK_WIDTH.min}px`,
        } : undefined}>
        <div className="app-layout-body" inert={(isMobile && mobileNowPlayingOpen) || undefined}>
          {header}
          {libraryDrawerOpen && <div className="library-drawer-scrim" aria-hidden="true" onClick={dismissLibrary} />}
          <Sidebar key="sidebar" id={NAV_DRAWER_ID} hidden={!dockedLibraryOpen && !libraryDrawerOpen}
            youtubeMusic={isYouTubeMusic} youtubeRail={isYouTubeMusic && paneLayout?.compact}
            drawerRef={libraryDrawerRef} onDismiss={libraryDrawerOpen ? dismissLibrary : undefined}
            paneLayout={dockedLibraryOpen ? paneLayout : null} onToggleRail={toggleLibraryRail} />
          {dockedLibraryOpen && !paneLayout.compact && paneLayout.libraryMax > LIBRARY_WIDTH.min && (
            <SidebarResizeHandle key="library-resize" side="library" label="Resize Library" controls={NAV_DRAWER_ID}
              width={paneLayout.libraryWidth} otherWidth={paneLayout.playbackWidth} min={LIBRARY_WIDTH.min} max={paneLayout.libraryMax}
              onPreview={setSidebarDrag} onCommit={commitSidebarWidth} />
          )}
          <main ref={mainRef} key="main" className={`main${isPanelOpen ? " sidebar-open" : ""}`}
            inert={mobileQueueOpen || (desktopPlaybackOverlay && mobileNowPlayingOpen) || libraryDrawerOpen || undefined}>
            {showPanelToggle && (
              <button
                className="main-now-playing-toggle"
                type="button"
                onClick={() => setActiveSidebar("now-playing")}
                aria-label="Open Now Playing sidebar"
              >
                <span aria-hidden="true">♫</span>
                Now Playing
              </button>
            )}
            <div className={`main-shell${showWidgets ? " main-shell--widgets" : ""}`}>
              <div className={getContentClassName(location.pathname)}>
                {children}
              </div>
              {showWidgets && <WidgetSidebar />}
            </div>
          </main>
          {(mobileQueueOpen || (desktopPlaybackOverlay && !isMobile && mobileNowPlayingOpen)) &&
            <div className="mobile-queue-scrim" aria-hidden="true" onClick={closeMobilePanel} />}
          <QueueSidebar
            key="queue-panel"
            id={QUEUE_ID}
            isOpen={overlayPlayback ? mobileQueueOpen : visibleSidebar === "queue"}
            onClose={overlayPlayback ? closeMobilePanel : closePanel}
            closeButtonRef={queueCloseRef}
          />
          {player}
          {isMobile && !isYouTubeMusic && (!isSoundcloud || soundcloudTabs) &&
            <MobileNavBar key="mobile-nav" soundcloud={isSoundcloud} />}
        </div>
        <NowPlayingSidebar
          key="now-playing-panel"
          id={NOW_PLAYING_ID}
          isOpen={overlayPlayback ? hasNowPlaying : visibleSidebar === "now-playing"}
          covered={mobileQueueOpen}
          onClose={overlayPlayback ? closeMobilePanel : closePanel}
          onOpenQueue={overlayPlayback ? () => openMobilePanel("queue") : () => setActiveSidebar("queue")}
          queueButtonRef={queueButtonRef}
          fullScreenLyrics={isMobile ? mobilePanel === "lyrics" : undefined}
          onOpenLyrics={isMobile ? () => openMobilePanel("lyrics") : undefined}
          lyricsButtonRef={lyricsButtonRef}
          mobile={isMobile}
          showMobileVolume={isSoundcloud || isYouTubeMusic}
          showPlaybackTools={appleDrawer || isYouTubeMusic}
          closeButtonRef={nowPlayingCloseRef}
        />
        {paneLayout && isPanelOpen && paneLayout.playbackMax > PLAYBACK_WIDTH.min && (
          <SidebarResizeHandle key="playback-resize" side="playback"
            label={activeSidebar === "queue" ? "Resize queue" : "Resize Now Playing"}
            controls={activeSidebar === "queue" ? QUEUE_ID : NOW_PLAYING_ID}
            width={paneLayout.playbackWidth} otherWidth={paneLayout.libraryWidth} min={PLAYBACK_WIDTH.min} max={paneLayout.playbackMax}
            onPreview={setSidebarDrag} onCommit={commitSidebarWidth} />
        )}
      </div>
    </MobileNavigationProvider>
  );
}

export default AppLayout;
