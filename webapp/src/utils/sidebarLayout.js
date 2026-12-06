export const SIDEBAR_LAYOUT_KEY = "musicdeck.sidebarLayout";
export const SIDEBAR_GAP = 8;
export const LIBRARY_RAIL_WIDTH = 64;
export const LIBRARY_WIDTH = { min: 192, max: 420 };
export const PLAYBACK_WIDTH = { min: 216, max: 420 };

const CENTER_MIN_WIDTH = 544;
const COMPACT_CENTER_MIN_WIDTH = 420;
const COMPACT_PLAYBACK_MAX_WIDTH = 280;
const DEFAULT_PLAYBACK_WIDTH = 272;
const EXPANDED_CENTER_WIDTH = 600;
const DEFAULTS = { libraryWidth: undefined, playbackWidth: undefined, libraryMode: "auto" };

export function clampSidebarWidth(value, { min, max }) {
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function readSidebarLayout() {
  try {
    const saved = JSON.parse(localStorage.getItem(SIDEBAR_LAYOUT_KEY));
    if (!saved) return DEFAULTS;
    const { libraryWidth, playbackWidth, libraryMode } = saved;
    return {
      libraryWidth: Number.isFinite(libraryWidth) ? clampSidebarWidth(libraryWidth, LIBRARY_WIDTH) : undefined,
      playbackWidth: Number.isFinite(playbackWidth) ? clampSidebarWidth(playbackWidth, PLAYBACK_WIDTH) : undefined,
      libraryMode: libraryMode === "compact" || libraryMode === "expanded" ? libraryMode : "auto",
    };
  } catch {
    return DEFAULTS;
  }
}

export function saveSidebarLayout(layout) {
  try { localStorage.setItem(SIDEBAR_LAYOUT_KEY, JSON.stringify(layout)); }
  catch { /* The current session can still use the chosen layout. */ }
}

export function getSidebarLayout(viewportWidth, preferences, playbackOpen, libraryOpen = true, railWidth = LIBRARY_RAIL_WIDTH) {
  const gaps = 2 + Number(libraryOpen) + Number(playbackOpen);
  const availableWidth = viewportWidth - SIDEBAR_GAP * gaps;
  const playbackMin = playbackOpen ? PLAYBACK_WIDTH.min : 0;
  const reservedWidth = libraryOpen && playbackOpen ? railWidth + COMPACT_PLAYBACK_MAX_WIDTH : playbackMin;
  const centerMinWidth = clampSidebarWidth(
    availableWidth - reservedWidth,
    { min: COMPACT_CENTER_MIN_WIDTH, max: CENTER_MIN_WIDTH },
  );
  const sidebarRoom = availableWidth - centerMinWidth;
  const canExpand = libraryOpen && sidebarRoom >= LIBRARY_WIDTH.min + playbackMin;
  const autoCompact = playbackOpen && viewportWidth < LIBRARY_WIDTH.min + playbackMin + EXPANDED_CENTER_WIDTH + SIDEBAR_GAP * gaps;
  const compact = libraryOpen && (!canExpand || preferences.libraryMode === "compact" || (preferences.libraryMode === "auto" && autoCompact));

  const expandedWidth = clampSidebarWidth(
    preferences.libraryWidth ?? Math.min(viewportWidth * .195, 280),
    { min: LIBRARY_WIDTH.min, max: Math.min(LIBRARY_WIDTH.max, sidebarRoom - playbackMin) },
  );
  const libraryWidth = libraryOpen ? (compact ? railWidth : expandedWidth) : 0;
  const playbackMax = clampSidebarWidth(sidebarRoom - libraryWidth, PLAYBACK_WIDTH);
  const playbackWidth = playbackOpen ? clampSidebarWidth(
    preferences.playbackWidth ?? Math.min(Math.max(viewportWidth * .21, DEFAULT_PLAYBACK_WIDTH), 300),
    { min: PLAYBACK_WIDTH.min, max: playbackMax },
  ) : 0;

  return {
    compact, canExpand, centerMinWidth, libraryWidth, playbackWidth, playbackMax,
    libraryMax: Math.min(LIBRARY_WIDTH.max, sidebarRoom - playbackWidth),
  };
}
