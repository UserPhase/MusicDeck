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

    const shortcuts = '<div class="jump-back-in-grid">' + times(8, i =>
      '<article class="jump-back-in-item' + (i === 0 ? ' is-current' : '') + '">' +
      '<div class="jump-back-in-card"><a class="jump-back-in-link" href="#collection">' +
      '<span class="jump-back-in-art"></span><span class="jump-back-in-name">' + longTitle + '</span></a>' +
      '<div class="jump-back-in-actions"><button class="jump-back-in-play" aria-label="Play">Play</button>' +
      (i < 2 ? '<button class="jump-back-in-options" aria-label="More options">...</button>' : '') + '</div></div></article>') + '</div>';

    return section("home-section home-continue", '<div class="home-section-header"><h2>Jump Back In</h2><button class="see-all jump-back-in-see-all">See all</button></div>' + shortcuts) +
      section("home-section", '<div class="home-section-header"><h2>Recently Added Albums</h2><a class="see-all" href="#albums">See all</a></div>' + albums) +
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
          const quickGrid = doc.querySelector(".jump-back-in-grid");
          const quickTiles = [...quickGrid.children];
          const quickWidth = rect(quickGrid.closest(".home-continue")).width;
          const quickColumns = quickWidth >= 880 ? 4 : quickWidth <= 310 ? 1 : 2;
          check(quickTiles.filter(tile => Math.abs(rect(tile).top - rect(quickTiles[0]).top) < 1).length === quickColumns,
            "Jump Back In should use " + quickColumns + " columns at " + quickWidth + "px");
          const borderless = tile => {
            const style = frame.contentWindow.getComputedStyle(tile.querySelector(".jump-back-in-card"));
            return ["Top", "Right", "Bottom", "Left"].every(side => style["border" + side + "Width"] === "0px");
          };
          check(quickTiles.every(tile => borderless(tile) && rect(tile).right <= rect(quickGrid).right + 1),
            "Jump Back In tiles should fit the grid without borders, including the current tile");
          const quickCard = frame.contentWindow.getComputedStyle(quickTiles[0].querySelector(".jump-back-in-card"));
          check(quickCard.borderRadius === "6px" && quickCard.backgroundColor === "rgba(255, 255, 255, 0.07)",
            "Jump Back In should use a subtle translucent surface");
          const [quickSeeAll, albumSeeAll] = [...doc.querySelectorAll(".home-section-header .see-all")].map(link => frame.contentWindow.getComputedStyle(link));
          check(["color", "fontSize", "fontWeight", "lineHeight", "textDecorationLine"].every(prop => quickSeeAll[prop] === albumSeeAll[prop]),
            "Link and button versions of See all should look consistent");
          const quickLink = quickTiles[0].querySelector("a");
          quickLink.focus();
          check(doc.activeElement === quickLink && borderless(quickTiles[0]),
            "Jump Back In keyboard focus should not add a card border");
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
          if (mobile) {
            const content = doc.querySelector(".main-content");
            content.className = "main-content";
            content.innerHTML = '<div class="search-page"><div class="page-hero-gradient">' +
              '<header class="light-hero search-page-hero"><div class="light-hero-copy"><h1>Search results</h1></div>' +
              '<div class="light-hero-actions"><form class="search-page-form"><div class="search-input-field">' +
              '<input type="search" aria-label="Search your music" value="one harry"><button type="button" class="search-clear">x</button></div>' +
              '<button type="submit">Search</button></form><div class="search-categories">' +
              ['All', 'Songs', 'Albums', 'Artists', 'Playlists'].map(label => '<button>' + label + '</button>').join('') +
              '</div></div></header></div></div>';
            const hero = content.querySelector(".search-page-hero");
            const heroStyle = frame.contentWindow.getComputedStyle(hero);
            check(heroStyle.overflowX === "visible" && heroStyle.overflowY === "visible",
              "Mobile Search hero must not clip focus rings");
            for (const control of content.querySelectorAll(".search-page-form input, .search-page-form button, .search-categories button")) {
              control.focus();
              const style = frame.contentWindow.getComputedStyle(control);
              const outset = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
              const bounds = rect(control);
              check(doc.activeElement === control && style.outlineStyle !== "none" && outset > 0,
                "Mobile Search controls should retain a visible focus ring");
              check(bounds.left - outset >= rect(pane).left && bounds.right + outset <= rect(pane).right,
                "Mobile Search focus ring escaped the page gutter");
            }
          }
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
  "topbar", "layout-presets", "hero", "glassmorphic", "tactile", "theme", "mobile", "new-releases", "media-sessions",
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
