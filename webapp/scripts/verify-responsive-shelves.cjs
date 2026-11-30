const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// A real browser is needed for grid sizing, container queries and scrolling.
function verifyInBrowser(css) {
  const longTitle = "MidnightSignals".repeat(9);
  const times = (count, render) => Array.from({ length: count }, (_, index) => render(index)).join("");
  const section = (className, content, title = "") =>
    '<section class="' + className + '">' + (title ? '<h2>' + title + '</h2>' : '') + content + '</section>';
  const shelf = (className, count, render) =>
    '<div data-shelf class="' + className + '">' + times(count, render) + '</div>';
  const rows = (mobile) => {
    const play = '<button class="' + (mobile ? "explore-album-play-inline" : "explore-album-play") + '" aria-label="Play album">▶</button>';
    const albums = shelf("explore-album-row", 7, () =>
      '<article class="explore-album' + (mobile ? ' explore-album--inline-play' : '') + '">' +
      '<div class="explore-album-image"><a href="#album"><span class="explore-artwork"></span></a>' + (mobile ? '' : play) + '</div>' +
      '<div class="explore-album-caption"><a class="explore-card-name" href="#album">' + longTitle + '</a>' +
      '<span class="explore-card-subtitle">' + longTitle + '</span>' + (mobile ? play : '') + '</div></article>');
    const artists = shelf("explore-artist-row", 7, () =>
      '<a href="#artist" class="explore-artist"><span class="artist-avatar explore-artist-image"></span>' +
      '<span class="explore-card-name">' + longTitle + '</span></a>');
    const albumsLoading = shelf("explore-album-row home-skeleton-grid home-skeleton-grid--albums", 7, () => '<span class="home-skeleton"></span>');
    const artistsLoading = shelf("explore-skeletons explore-skeletons--circles", 7, () => '<span class="explore-skeleton"></span>');
    const releases = shelf("release-grid", 6, () =>
      '<article class="release-card"><a href="#release" class="release-cover"></a><div class="release-card-body">' +
      '<h3>New album</h3><a href="#artist" class="release-artist">' + longTitle + '</a>' +
      '<div class="release-actions"><button>Preview tracks</button><button>Save to wishlist</button></div></div></article>');

    return section("home-section", albums, "Recently Added Albums") +
      section("home-section", albumsLoading) +
      section("home-section", artists, "Discover Artists") +
      section("home-section new-releases--shelf", releases, "New Releases from Artists You Follow") +
      section("home-section home-discovery-split",
        '<div class="home-track-panel">Recently Added Songs</div><div class="home-track-panel">Discover Tracks</div>') +
      '<div class="explore-page">' + section("explore-section", albums, "Popular Albums") +
      section("explore-section", artistsLoading) + '</div>' +
      '<div class="album-grid">' + times(7, () => '<article class="album"><div class="album-title">' + longTitle + '</div></article>') + '</div>';
  };

  function check(condition, message) {
    if (!condition) throw new Error(message);
  }

  function verify({ width, panel, mobile, narrow }) {
    return new Promise((resolve, reject) => {
      const frame = document.createElement("iframe");
      frame.style.cssText = 'display:block;border:0;width:' + width + 'px;height:850px;';
      frame.onload = () => {
        try {
          const doc = frame.contentDocument;
          const pane = doc.querySelector("main");
          const shelves = [...doc.querySelectorAll("[data-shelf]")];
          const rect = (el) => el.getBoundingClientRect();
          check(doc.documentElement.clientWidth === width, "Unexpected viewport width");
          check(pane.scrollWidth === pane.clientWidth, "Main pane has horizontal overflow");
          for (const row of shelves) {
            const cards = [...row.children];
            const [first] = cards;
            const last = cards.at(-1);
            const name = row.className;
            check(cards.every(card => Math.abs(rect(card).top - rect(first).top) <= 1), name + " wrapped");
            check(rect(first).left >= rect(row).left - 1, name + " clipped the first card");
            if (row.scrollWidth > row.clientWidth) {
              row.scrollLeft = row.scrollWidth;
              check(row.scrollLeft > 0 && rect(last).right <= rect(row).right + 1, name + " could not scroll to the last card");
              row.scrollLeft = 0;
            } else {
              check(!narrow || !row.matches(".explore-album-row,.release-grid"),
                name + " should scroll in the narrow pane");
            }
          }
          const albums = shelves[0];
          check((albums.scrollWidth > albums.clientWidth) === narrow, "Unexpected album shelf scroll range (" + albums.clientWidth + " vs " + albums.scrollWidth + ")");
          check(Math.abs(rect(albums.querySelector('.explore-artwork')).width - rect(shelves[1].firstElementChild).width) <= 5,
            "Loading card widths do not match loaded cards");
          const caption = albums.querySelector(".explore-card-name");
          check(frame.contentWindow.getComputedStyle(caption).textOverflow === "ellipsis" && caption.scrollWidth > caption.clientWidth,
            "Long album titles should truncate");
          const play = albums.lastElementChild.querySelector("button");
          play.focus();
          const button = rect(play);
          check(doc.activeElement === play && button.left >= rect(albums).left && button.right <= rect(albums).right,
            "Keyboard focus should reveal the last play button");
          if (mobile) check(button.width >= 44 && button.height >= 44, "Mobile play target is too small");
          for (const control of doc.querySelectorAll(".release-actions button")) {
            const bounds = rect(control);
            const card = rect(control.closest(".release-card"));
            check(bounds.width > 0 && bounds.left >= card.left && bounds.right <= card.right, "Release action overflowed its card");
          }
          const tiles = [...doc.querySelector(".album-grid").children];
          check(rect(tiles.at(-1)).top > rect(tiles[0]).top && tiles.every(card => rect(card).right <= rect(pane).right),
            "Library album grid should wrap inside the pane");
          const panels = [...doc.querySelector(".home-discovery-split").children];
          check((rect(panels[1]).top > rect(panels[0]).top) === (rect(panels[0].parentElement).width <= 640),
            "Track panels should respond to the available pane width");
          check(pane.scrollLeft === 0 && doc.documentElement.scrollWidth === width, "Scrolling a shelf moved the page horizontally");
          resolve(width + "px" + (panel ? " " + panel : ""));
        } catch (error) {
          reject(new Error(width + "px " + (panel || "") + " " + error.message));
        } finally {
          frame.remove();
        }
      };
      const shell = mobile ? "mobile" : "spotify";
      frame.srcdoc = '<!doctype html><html data-layout-shell="' + shell + '"' +
        (width < 1080 && !mobile ? ' data-library-drawer' : '') +
        (panel === "overlay" ? ' data-playback-overlay' : '') + '><meta charset="utf-8"><style>' + css + '</style>' +
        '<div id="root"><main class="main' + (panel ? ' sidebar-open' : '') + '"><div class="main-shell">' +
        '<div class="main-content main-content--home"><div class="home-page home-hero-gradient">' + rows(mobile) +
        '</div></div></div></main>' + (panel ? '<aside class="right-sidebar"></aside>' : '') + '</div>';
      document.body.append(frame);
    });
  }

  const cases = [
    { width: 1800, panel: "docked", narrow: false },
    { width: 1520, narrow: false },
    { width: 1520, panel: "docked", narrow: true },
    { width: 1360, panel: "docked", narrow: true },
    { width: 1024, panel: "overlay", narrow: true },
    { width: 767, mobile: true, narrow: true },
    { width: 390, mobile: true, narrow: true },
    { width: 320, mobile: true, narrow: true },
  ];
  const result = document.getElementById("result");
  Promise.all(cases.map(verify)).then(
    (passed) => { result.textContent = "PASS " + passed.join(", "); },
    (error) => { result.textContent = "FAIL " + error.message; },
  );
}

const browser = process.env.CHROME_PATH || [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium-browser",
].find(existsSync);
assert(browser, "Set CHROME_PATH to a Chromium browser executable");
const styles = [
  "tokens", "layout", "catalog", "artist-avatar", "explore", "detail-pages", "player", "tracks",
  "topbar", "layout-presets", "hero", "glassmorphic", "tactile", "theme", "mobile", "new-releases",
];
const buildDir = path.join(__dirname, "../build");
const cssPaths = process.argv.includes("--build")
  ? JSON.parse(readFileSync(path.join(buildDir, "asset-manifest.json"), "utf8")).entrypoints
    .filter(asset => asset.endsWith(".css")).map(asset => path.join(buildDir, asset))
  : styles.map(name => path.join(__dirname, "../src/styles", name + ".css"));
const css = cssPaths.map(file => readFileSync(file, "utf8")).join("\n");
const tempRoot = realpathSync(tmpdir());
const fixture = mkdtempSync(path.join(tempRoot, "musicdeck-shelves-"));
try {
  const page = path.join(fixture, "shelves.html");
  const script = "(" + verifyInBrowser + ")(" + JSON.stringify(css).replace(/</g, "\\u003c") + ");";
  writeFileSync(page, '<!doctype html><meta charset="utf-8"><output id="result">Waiting</output><script>' + script + '</script>');
  const run = spawnSync(browser, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--disable-extensions", "--virtual-time-budget=5000", "--user-data-dir=" + path.join(fixture, "profile"),
    "--dump-dom", pathToFileURL(page).href,
  ], { encoding: "utf8", windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stderr);
  const result = run.stdout.match(/<output id="result">([^<]+)<\/output>/)?.[1];
  assert(result?.startsWith("PASS "), result || "Browser verification returned no result");
  console.log(result);
} finally {
  assert.equal(path.dirname(realpathSync(fixture)), tempRoot);
  rmSync(fixture, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
