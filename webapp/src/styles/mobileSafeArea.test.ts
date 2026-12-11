import fs from "node:fs";
import path from "node:path";

const stylesDir = path.resolve(__dirname);

function readStyle(name: string): string {
  return fs.readFileSync(path.join(stylesDir, name), "utf8");
}

test("unifies Android WindowInsets and WebView env() safe-area insets without double-padding", () => {
  const tokens = readStyle("tokens.css");
  for (const edge of ["top", "right", "bottom", "left"]) {
    expect(tokens).toContain(
      `--safe-area-${edge}: max(var(--android-inset-${edge}, 0px), env(safe-area-inset-${edge}, 0px));`
    );
  }

  // Every other stylesheet consumes the unified --safe-area-* tokens instead of raw env().
  const styleFiles = fs.readdirSync(stylesDir).filter((file) => file.endsWith(".css") && file !== "tokens.css");
  for (const file of styleFiles) {
    expect(readStyle(file)).not.toMatch(/env\(\s*safe-area-inset-/);
  }
});

test("clears Android 3-button navigation bar and bottom dock in mobile scroll views, playlists, and sheets", () => {
  const mobile = readStyle("mobile.css");
  expect(mobile).toContain("--mobile-safe-bottom: var(--safe-area-bottom);");
  expect(mobile).toContain("--mobile-nav: calc(58px + var(--mobile-safe-bottom));");
  expect(mobile).toContain("--mobile-dock: calc(var(--mobile-nav) + var(--mobile-player-height) + 8px);");
  expect(mobile).toContain("inset: var(--mobile-header) 0 var(--mobile-dock);");
  expect(mobile).toContain("scroll-padding-bottom: var(--main-scroll-clearance);");
  expect(mobile).toContain(".mobile-playlists { margin-bottom: 28px; padding-bottom: 12px; }");
  expect(mobile).toContain(".mobile-playlist-create-row");

  const layout = readStyle("layout.css");
  expect(layout).toContain("padding: 8px var(--sheet-right) max(12px, var(--safe-area-bottom)) var(--sheet-left);");
  expect(layout).toContain("padding: 8px max(12px, var(--safe-area-right)) max(12px, var(--safe-area-bottom)) max(12px, var(--safe-area-left));");

  const trackActions = readStyle("track-actions.css");
  expect(trackActions).toContain("max(6px, var(--safe-area-bottom))");

  const downloads = readStyle("downloads.css");
  expect(downloads).toContain("calc(140px + var(--safe-area-bottom))");

  const androidConnection = readStyle("android-connection.css");
  expect(androidConnection).toContain("max(24px, var(--safe-area-bottom))");
});

test("hides fixed mobile bottom chrome while soft keyboard or text input is focused without hiding on sliders/checkboxes", () => {
  const mobile = readStyle("mobile.css");
  expect(mobile).toContain('[data-android-ime-open="true"]');
  expect(mobile).toContain(':not([type="range"]):not([type="checkbox"])');
  expect(mobile).toContain(':is(.mobile-nav, .player.mobile-player)');
  expect(mobile).toContain("--mobile-dock: 0px;");
});

test("keeps text action buttons auto-sized on mobile and offsets OfflineStatusBanner below status bar and topbar", () => {
  const mobile = readStyle("mobile.css");
  expect(mobile).toContain("min-width: 44px;");
  expect(mobile).toContain("width: auto;");
  expect(mobile).toContain("padding: 0 14px;");

  const offline = readStyle("offline-storage.css");
  expect(offline).toContain("padding: calc(10px + var(--safe-area-top)) max(20px, var(--safe-area-right)) 10px max(20px, var(--safe-area-left));");
  expect(offline).toContain(":root[data-layout-shell=\"mobile\"]:has(.topbar) .offline-status-banner");
  expect(offline).toContain("top: var(--mobile-header);");
});

test("Android inset CSS properties apply cleanly to documentElement", () => {
  document.documentElement.style.setProperty("--android-inset-bottom", "48px");
  try {
    expect(document.documentElement.style.getPropertyValue("--android-inset-bottom")).toBe("48px");
  } finally {
    document.documentElement.style.removeProperty("--android-inset-bottom");
  }
});
