# Phase 0 — Home / Discover baseline and integration verification

**Status:** partial execution; not a release certificate. The isolated SQL and
component measurements below are reproducible, but the complete browser, Rust,
and installed-device gates must pass before Phase 0 is marked complete.

## Starting revision and preservation boundary

- `main`, `bc093bafd449e0a12087359966dfee969ee854b8`.
- Initial changes (not restored, staged, or replaced): `docs/product.md`,
  `webapp/src/components/JumpBackIn.jsx`, `webapp/src/pages/Home.jsx`,
  `webapp/src/pages/Home.test.jsx`, `webapp/src/styles/media-sessions.css`;
  untracked `docs/feature-rework-integration-plan.md`.
- During this run `webapp/src/pages/Playlist.jsx`, `Playlist.test.jsx`,
  `docs/SELF_HOSTING.md`, `package.json`, and new `scripts/wait-for-dev-backend.cjs`
  and `scripts/wait-for-dev-backend.test.cjs` appeared modified independently.
  They were not changed by Phase 0. The final full frontend suite includes the
  independently edited playlist tests in the live working tree.
- Scope: HOME-01–03, LIST-06, PLAY-03/04, PERF-01–08, UI-01–03, DESK-02–04,
  AND-04–07; dependencies AUTH-04, CAT-03/11, DISC-01/02/05, TASTE-03, SYS-01.
  Shared UI is used by W/D/A; the SQLite migration runs on S. No native bridge,
  audio pipeline, collection ordering, playlist rules, authorization, privacy
  defaults, or user data were changed. No deployment was performed.

## Evidence and targeted changes

1. **Home history coverage.** `PlaylistService::list_recently_played` returns up
   to 50 authorized recent playlist summaries, but `homeMetadataCache` applied
   the 12-item ordinary shelf cap to history too. Two isolated cache regressions
   initially failed. Cache now preserves the existing 50-result history window;
   the visible eight-shortcut limit, ordinary 12-item cache cap, and overflow
   control are unchanged. Historical items already truncated cannot be restored
   while offline; a successful online history refresh repopulates them. No extra
   collection-track request is made just for shelf rendering.
2. **Taste-aware caches.** The server already keys personalized Discover by user
   and taste revision, and fingerprints Home recommendation sections using
   taste, favorites and listening state. The client previously keyed its query
   caches by account/server only. Home/Explore now include the known account's
   taste revision from the existing store, reissue personalization when it
   changes, and do not relabel an earlier persisted personalized shelf as fresh.
   Local catalog shelves remain independent. Unknown/offline taste state can
   still display previously saved local metadata; it is not proof of freshness.
   The Explore personalized request is separate from the chart effect. Degraded
   personalized results remain visible but are eligible for revalidation on the
   next visit. The Home recommendation query likewise does not treat degraded
   results as fresh. No generic charts are substituted for personalized songs.
3. **Request reuse.** Home and the local-mode Explore album shelf both ask for
   seven recent albums. They now reuse the exact same scoped catalog query key,
   including its existing 30-second freshness window, instead of issuing one
   request each. On a warm Home → local Explore navigation the album endpoint
   count is 2 → 1 across the two views (structural/component evidence; not a
   measured HTTP waterfall). Existing Explore chart requests already coalesce to
   one HTTP request; preserve that design. A taste revision should fetch the
   personalized feed again but not fetch unchanged charts/catalog simply to
   revalidate the personalized shelf.
4. **SQLite.** Add only migration 57, `recent-playlist-history-index`, a partial
   covering index for the existing counted, taste-eligible, playlist-origin
   history query. The original query, view, ordering/tie-breaker, 50-result cap,
   and authorization checks are unchanged. The index deliberately includes the
   track/recording fields needed by the exclusion check. Migration verification
   compares the eligible ordered results before/after an upgrade and checks
   idempotency. Provider reads, recommendations ranking, and track catalog
   projection are separate workloads, not shown to be accelerated by this index.

## Comparative benchmark: actual recent-playlist SQL

Command: `python scripts/benchmark-home-history.py --samples 100`.
Windows 11 build 26200, AMD64 Family 23 Model 113, 12 logical CPUs, Python
SQLite 3.50.4; fixture database in a unique temp
directory. Exact SQL extracted from `PlaylistService::list_recently_played`,
minimal schema with corresponding eligible-history view and existing indexes,
four accounts and mixed histories (counted/private/playlist origins, repeat
recordings, exclusion, reset cutoff). SQLite connections reopened between
conditions; OS cache not purged. 100 query executions per condition, per size;
result rows and order asserted equal. No external provider, API, React rendering,
or actual device playback in this metric. Other build/test jobs ran concurrently,
so especially the pre-index p95/p99 tails are noisy. CPU is the Python process
CPU for 100 SQL executions, not a server-wide CPU or battery measure.

| History rows | Before p50 / p95 / p99 ms | After p50 / p95 / p99 ms | First query before → after ms | CPU ms per 100 before → after | Extra DB bytes |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 0.363 / 0.524 / 0.661 | 0.361 / 0.482 / 0.555 | 1.270 → 1.247 | 46.875 → 31.250 | 4,096 |
| 100 | 0.390 / 0.559 / 0.779 | 0.408 / 0.614 / 0.811 | 1.830 → 1.191 | 31.250 → 31.250 | 4,096 |
| 10,000 | 1.514 / 2.114 / 2.175 | 0.856 / 1.009 / 1.115 | 3.182 → 1.782 | 156.250 → 93.750 | 77,824 |
| 100,000 | 111.373 / 119.265 / 126.003 | 3.522 / 4.844 / 5.190 | 113.237 → 4.780 | 11,109.375 → 375.000 | 765,952 |
| 1,000,000 | 1,567.306 / 4,423.364 / 6,026.597 | 38.501 / 42.652 / 46.745 | 1,828.256 → 54.284 | 164,031.250 → 3,765.625 | 7,639,040 |

Index selected for nonempty fixtures; query still groups/sorts the same results,
never narrows the eligible window. At the smallest fixture, the tiny regression
is within shared-host noise; at large histories the cost drops substantially.
At 1M the index+ANALYZE experiment took 6,693 ms; the new migration only creates
the index. Expect one-time migration disk/write cost and additional index
maintenance for qualifying listening events; measure on a production-like copy
before release. The first benchmark did not capture per-condition RSS or concurrent
write cost. Query results were 0, 3, 50, 50, 50 rows respectively, identical across
conditions. This is a history-scale benchmark, not a 1M-track catalog result.

A separate corroborating 20-sample run (`--samples 20`) added process working
set measurements. The two benchmark runs are deliberately not pooled; the shared
host load varied. p99 in this run is the maximum sample. Ordered results still
matched at all sizes.

| History rows | Before p50 / p95 / p99 ms | After p50 / p95 / p99 ms | CPU ms / 20 before → after | Current working set MB before → after |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 0.407 / 0.532 / 0.585 | 0.435 / 0.529 / 0.585 | 0 → 15.625 | 25.11 → 25.29 |
| 100 | 0.399 / 0.469 / 0.484 | 0.428 / 0.621 / 0.870 | 0 → 15.625 | 25.37 → 25.46 |
| 10,000 | 1.853 / 2.583 / 2.616 | 0.991 / 1.364 / 1.377 | 46.875 → 31.250 | 25.99 → 25.59 |
| 100,000 | 161.419 / 286.305 / 326.844 | 3.935 / 4.361 / 4.576 | 3,218.750 → 78.125 | 27.86 → 25.99 |
| 1,000,000 | 2,184.746 / 3,108.722 / 3,116.990 | 42.702 / 47.061 / 47.227 | 39,609.375 → 796.875 | 27.62 → 28.47 |

At 1M the current sampled working set grew by about 0.85 MB on the second run;
this is not peak RSS or a measure of Rust/Chromium/application memory. The
reopened first query was 1,583.407 → 49.388 ms. Index size was again 7,639,040
bytes; index plus ANALYZE took 1,734.719 ms in this lower-load run.

## Supplemental track-metadata and real-audio fixtures (baseline only)

Command: `python scripts/benchmark-phase0-fixtures.py --samples 20`. The actual
advanced era-rule SQL predicate (`COALESCE(original_year,year)`), count and
title/ID-ordered page of 50 in an isolated smart catalog projection with the
existing era/title indexes. Distinct track IDs, repeated titles/artists,
multiple albums and varied original-release year/genre metadata. No provider
enumeration, guided ranking, payload hydration or app HTTP path. No catalog
ranking change is claimed; the 1M row measurement identifies a follow-up
opportunity rather than justifying a narrower result set. Twenty samples; p99
is the sample maximum, not a statistically strong tail estimate.

| Track metadata rows | Matches / page | First ms | p50 / p95 / p99 ms | CPU ms / 20 | Parent RSS MB (decimal) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 0 / 0 | 1.311 | 0.707 / 0.869 / 0.888 | 15.625 | 25.9 |
| 100 | 11 / 11 | 0.966 | 0.533 / 0.660 / 0.696 | 0 | 26.1 |
| 10,000 | 1,318 / 50 | 3.395 | 2.467 / 3.629 / 3.692 | 31.250 | 26.8 |
| 100,000 | 13,160 / 50 | 136.530 | 119.868 / 142.598 / 168.777 | 2,343.750 | 28.4 |
| 1,000,000 | 131,578 / 50 | 2,129.724 | 1,324.853 / 1,633.583 / 2,096.348 | 25,750 | 28.8 |

Audio smoke corpus generated solely for this test: 30s 16-bit/44.1k stereo WAV,
60s 24-bit/96k stereo WAV and its FLAC encoding, 320 kbps MP3, invalid FLAC.
20 local FFmpeg process/decode samples (includes process startup); valid files
decoded successfully and malformed file failed every time. SHA-256 of decoded
24-bit PCM from the large WAV and corresponding FLAC matched exactly. No audio
settings or pipeline changed. This does **not** establish HTTP ranges,
startup-to-audible, constrained network recovery, native codec support, or DSP
fidelity for MusicDeck; parent RSS/CPU exclude the FFmpeg subprocess.

| Fixture | Bytes | p50 / p95 / p99 ms | Expected |
| --- | ---: | ---: | --- |
| Standard WAV | 5,292,078 | 109.548 / 125.989 / 128.008 | Decode |
| High-res WAV | 34,560,102 | 116.424 / 128.431 / 130.859 | Decode |
| High-res FLAC | 6,363,164 | 124.709 / 142.276 / 158.240 | Decode |
| MP3 | 1,202,721 | 123.694 / 162.576 / 174.802 | Decode |
| Malformed FLAC | 21 | 92.982 / 162.746 / 185.608 | Reject |

## Verification boundaries and test results

- **Jump Back In:** initial targeted component/service tests passed: existing
  eight-card ordering, cached overflow/navigation, explicit replay/duplicate
  occurrence and fractional resume, paused-current resume, remote exact-resume
  limitation, stale-account action abort, offline Downloads-first, mobile layout
  branches, and zero collection reads before action. These are mocked React
  component/service tests, not actual narrow-browser CSS, native touch, or
  background playback certification. Added cache coverage and error/retry checks.
- **Mix Maker:** initial guided/legacy component tests passed for Similar Songs,
  Era, Rediscover refinements, selected preview token/static save, keep-updated
  smart save, advanced opt-in, nested editing, legacy field preservation, stale
  replies, invalid input and retry. Server ownership/token paths were inspected;
  browser touch/keyboard and actual server/account-isolation verification still
  require a running fixture. A new 390px browser journey attempts actual touch,
  keyboard activation, shelf navigation and fixed mix save and attaches request
  status/timing when the fixture starts.
- **Baseline:** focused frontend five suites, 55 passed / 0 failed. Full frontend
  run reported 172/173 suites, 1,517 passed / 2 failed of 1,519 tests: it picked
  up the two newly added cache regression tests during execution, so it is not
  a pristine revision-only baseline. The failure-only reproduction separately
  reported 2 existing passed / 2 new failed. All original assertions remained.
- **Rust baseline:** `cargo test --locked --manifest-path server-rust/Cargo.toml`
  completed: 335 passed, 0 failed, 2 ignored (318 library, 1 server binary,
  7 migration, 5 recommendation, 4 startup integration; other targets/doc-tests
  had no tests). The baseline migration binary ran seven tests, without the new
  migration regression. This validates the starting server behavior rather than
  proving the new compiled migration.
- **Intermediate post-change:** 7 targeted frontend suites, 84 passed / 0
  failed. Webapp and acceptance TypeScript checks passed. Desktop configuration
  test 1 passed, validator passed.
- **Final targeted frontend:** 8 suites, 87 passed / 0 failed. This includes the
  final Home error/retry, degraded personalized revalidation, shared local album
  cache, taste revision owner/feedback hook, and cache history-window checks.
  Webapp and acceptance TypeScript checks also passed after the final changes.
- **Final full frontend:** 174 suites, 1,527 passed / 0 failed, 0 snapshots.
  This is the live working tree, including other independently edited tests.
- **Post-change Rust migration suite:** 8 passed / 0 failed, including migration
  57 upgrade, identical ordered eligibility results, and idempotent rerun. The
  first isolated new-test attempt failed on an accidental `+` in the fixture
  SQL string; fixed the fixture and reran all eight migration tests successfully.
  Server debug binaries with the new migration built successfully. The full
  Rust suite was run before the production migration edit, not again in full.
- **Browser:** direct `node node_modules/@playwright/test/cli.js test --grep
  'Phase 0:' --reporter=list` using existing debug binaries reported one failed
  fixture setup: isolated Rust server did not start in its allotted time. No
  UI assertions ran. Initial `npm run test:touch --prefix webapp` failed cleanup due to
  an Edge profile file held open. The retry succeeded at 390px: normal tap,
  500ms/extended hold, batch selection, play-next, bounded menu, scroll gesture,
  artist action and exact scroll restoration all passed. This is the existing
  track-interaction harness, **not** a specific Mix Maker or Jump Back In
  browser touch check and not an installed Android lifecycle test. Treat the
  blocked journeys as
  blocked browser verification, not proven production feature defects.
  The rebuilt `npm run test:acceptance` suite attempted seven existing journeys
  (3, 4, 6, 8, 10, 11, 14); all seven were blocked at browser launch, six with
  Edge closing its target (Crashpad / COM elevator access denied, `80070005`),
  one with lifecycle browser exit 0. The new Phase 0 journey retry with TEMP/TMP
  set to the workspace still failed at the same Edge launch step. Thus 0 of 8
  distinct browser journeys verified, 8 blocked (9 unsuccessful attempts).
  Browser traces/error contexts are local test artifacts. There is no bundled
  Playwright Chromium available in the isolated environment.
- **Native:** desktop config checks do not prove installed Tauri lifecycle;
  Android physical device and installed app checks not performed. Audio
  session, background, output routes, lock/sleep, Handoff and Downloads recovery
  on D/A remain unverified. No native rebuild or installation was requested or
  performed. Android Gradle unit-test command (`:app:testArm64DebugUnitTest
  --offline`) made no observable progress and was stopped; no Android JVM test
  result was obtained and no connected device was verified.

## Exact Phase 0 changes and commands

Production:
- `server-rust/src/db/migrations.rs`
- `server-rust/src/db/migrations_sql.rs`
- `webapp/src/hooks/useShelfTasteRevision.ts`
- `webapp/src/pages/Home.jsx` (only targeted additions to work in progress)
- `webapp/src/pages/Explore.jsx`
- `webapp/src/services/storage/homeMetadataCache.ts`

Verification / documentation:
- `server-rust/tests/database_migrations_test.rs`
- `tests/acceptance/e2e-user-journeys.test.ts`
- `webapp/src/components/PrivacySurfaces.test.jsx`
- `webapp/src/pages/ExternalCatalog.test.jsx`
- `webapp/src/pages/Home.test.jsx` (additive regressions to existing edits)
- `webapp/src/services/storage/homeMetadataCache.test.ts`
- `webapp/src/hooks/useShelfTasteRevision.test.tsx`
- `scripts/benchmark-home-history.py`
- `scripts/benchmark-phase0-fixtures.py`
- `docs/phase-0-baseline-2026-12-19.md`

Commands (PowerShell from the musicdeck repository root; frontend tests set
`CI=true`):

```powershell
git status --short; git rev-parse HEAD; git diff --stat; git diff --check
cargo test --locked --manifest-path server-rust/Cargo.toml
npm test --prefix webapp -- --watchAll=false --runInBand
npm test --prefix webapp -- --watchAll=false --runInBand --silent --runTestsByPath src/pages/Home.test.jsx src/components/SmartPlaylistBuilder.test.jsx src/components/LegacySmartPlaylistBuilder.test.jsx src/services/mediaSessions.test.ts src/services/storage/homeMetadataCache.test.ts
npm test --prefix webapp -- --watchAll=false --runInBand --silent --runTestsByPath src/services/storage/homeMetadataCache.test.ts
npm test --prefix webapp -- --watchAll=false --runInBand --silent --runTestsByPath src/pages/Home.test.jsx src/pages/ExternalCatalog.test.jsx src/components/PrivacySurfaces.test.jsx src/components/SmartPlaylistBuilder.test.jsx src/components/LegacySmartPlaylistBuilder.test.jsx src/services/mediaSessions.test.ts src/services/storage/homeMetadataCache.test.ts src/hooks/useShelfTasteRevision.test.tsx
node webapp/node_modules/typescript/bin/tsc -p webapp/tsconfig.json --noEmit
npm run test:acceptance:types
npm run test:acceptance -- --grep 'Scenario (3|4|6|8|10|11|14)'
node node_modules/@playwright/test/cli.js test --grep 'Phase 0:' --reporter=list
npm run test:touch --prefix webapp
npm test --prefix Desktop-App
npm run validate --prefix Desktop-App
& '.\Android App\src-tauri\gen\android\gradlew.bat' -p 'Android App/src-tauri/gen/android' ':app:testArm64DebugUnitTest' --offline
cargo test --locked --manifest-path server-rust/Cargo.toml --test database_migrations_test recent_playlist_history_index_upgrades_without_changing_eligible_history
cargo test --locked --manifest-path server-rust/Cargo.toml --test database_migrations_test
npm test --prefix webapp -- --watchAll=false --runInBand --silent
python scripts/benchmark-home-history.py --samples 100
python scripts/benchmark-home-history.py --samples 20
python scripts/benchmark-phase0-fixtures.py --samples 20
$env:TEMP='D:\musicdeck\MusicDeck\.tmp'; $env:TMP=$env:TEMP; node node_modules/@playwright/test/cli.js test --grep 'Phase 0:' --reporter=list --output '.tmp/phase0-browser-retry'
```

## Remaining exit gates

- Obtain successful browser fixture startup and browser matrix for 503/degraded/
  restart, offline, keyboard and touch. Run actual installed desktop
  and Android device acceptance; keep network and user data isolated.
- Collect end-to-end cold/warm navigation/first useful local/first personalized/
  full completion, artwork, request counts and provider/SQLite/ranking/React
  timings on controlled host for empty, small, representative, 100k and 1M
  tracks with overlapping providers, editions and multiple histories. Repeat
  with real HTTP range streams over the codec corpus, 503/restart and network
  faults, resource costs including total RSS/CPU/bandwidth, physical battery,
  and startup-to-audible. Do not equate SQL or FFmpeg decode timings with these
  budgets. No broad performance certification or next-phase signoff yet.

## Follow-up: local Phase 0 acceptance failures

The previously blocked Chromium run is now executable with the locally installed
Playwright Chromium. The developer's failing trace recorded a GET to
`/api/playlists/<fixture-id>?limit=250` returning HTTP 400 before Home navigation.
This was `useOfflineLibraryWarmup`, not Jump Back In; the Rust detail route
accepts windows of at most 200, and subsequent windows require both revisions.
Warmup now preserves its 250-track offline cache budget using at most two
revision-bound requests (200 + up to 50). Incomplete cached tracklists with a
matching total are repaired, and a changed revision or account never commits
mixed pages. The shelf's no-detail-fetch requirement remains unchanged.

The mobile Playlists screen intentionally has two `New playlist` buttons. The
acceptance journey scopes its tap to the `Library playlists` list rather than
arbitrarily selecting the first match. Home and Mix Maker now have separate
journeys. The Home journey waits for real offline metadata warmup, records
request starts as well as responses, and asserts zero fixture collection-detail
requests before explicitly navigating to a collection. These are **warm-cache
samples**, not new cold-start baselines.

| Browser run | First shelf | Collection detail requests before navigation | Collection detail requests including navigation | API responses through navigation | HTTP >= 400 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chromium headless | 520 ms | 0 | 1 | 35 | 0 |
| Chromium headed | 543 ms | 0 | 1 | 35 | 0 |

Both Home journeys passed. The separate Mix Maker journey progressed past the
ambiguous locator, selected Similar Songs with the keyboard, and failed on a
real backend response: `/api/v1/smart-playlists/seeds?q=Shared+Song` returns
HTTP 200 and an empty array even though `/api/tracks` contains that song. The
Rust `SmartPlaylistEvaluator::find_seeds` reads `smart_playlist_tracks`, and
`replace_catalog` has a test caller but no production caller in the inspected
revision. The documented startup/periodic/scan projection refresh is therefore
a separate outstanding backend integration defect. No artificial index data
was injected to make the acceptance test green. Preview-to-fixed save remains
unverified in this fresh-server browser journey. Native checks remain unchanged.

Follow-up files: `webapp/src/hooks/useOfflineLibraryWarmup.ts`,
`webapp/src/hooks/useOfflineLibraryWarmup.test.tsx`,
`tests/acceptance/e2e-user-journeys.test.ts`, and this report.

```powershell
$env:CI='true'
npm --prefix webapp test -- --watchAll=false --runInBand --runTestsByPath src/hooks/useOfflineLibraryWarmup.test.tsx src/pages/Home.test.jsx src/services/storage/offlineLibraryCache.test.ts
npm run test:acceptance:types
node webapp/node_modules/typescript/bin/tsc -p webapp/tsconfig.json --noEmit
$env:PLAYWRIGHT_BROWSERS_PATH='C:\Users\samde\AppData\Local\ms-playwright'
$env:PLAYWRIGHT_CHANNEL='chromium'
node node_modules/@playwright/test/cli.js test --grep 'Phase 0:' --reporter=list --output .tmp/phase0-local-fix-final --trace on
node node_modules/@playwright/test/cli.js test --grep 'Phase 0: recent shortcuts' --headed --reporter=list --output .tmp/phase0-local-headed-fix --trace on
```

Follow-up results: 34/34 focused frontend tests passed (existing React `act`
warnings remain); both TypeScript checks passed. Headless acceptance: 1 passed,
1 failed (real Mix Maker catalog issue). Headed Home acceptance: 1 passed.
The direct Playwright invocations reused the locally built Rust binaries;
no Rust production code was changed by this follow-up.

## Follow-up: restored smart-playlist catalog refresh

The outstanding Mix Maker defect above is resolved by wiring the existing
`SmartPlaylistEvaluator` projection into the Rust server lifecycle. Startup and
five-minute refreshes run in a cancellable background worker. Catalog invalidation
wakes the worker; coordinated library scans refresh the same shared catalog
window and serialize projection publication. A failed provider refresh retains
the previous index and marks it degraded; partial snapshots retain missing
sources, and a complete successful snapshot removes obsolete metadata only.
Projection writes use one atomic SQLite transaction with bounded 100-track
batches (at most 900 track-column binds per statement) and 400 genre bindings
pairs per insert. Evaluations use a consistent read transaction. No provider
request or projection rewrite is added to the seed-search handler. The picker
displays indexing/degraded status and can retry the same query.

Verification uses the production index rather than inserting fake smart-catalog
rows. The Phase 0 browser test now verifies the seed ID, preview selection token,
saved fixed playlist count, and ordered preview prefix. The legacy fixture starts
with the provider unavailable: the actual server-startup migration is inspected
before recovery and a scan replace the 1,000 legacy projection rows. The dual
provider test preserves all 160 source IDs in the smart projection while the
public library grid still shows 159 deduplicated recordings; it validates
degradation, retained source metadata and recovery. The advanced similar-mix
fixture now uses the real production projection.

| Check | Result |
| --- | --- |
| Rust server/init_db build | Passed (4m 21s) |
| Rust library tests | 319 passed, 0 failed, 2 pre-existing FFmpeg tests ignored |
| Frontend Home, warmup, guided and legacy Mix Maker | 52/52 passed |
| Final guided/legacy retry-markup regression | 19/19 passed |
| Frontend and acceptance TypeScript | Both passed |
| Phase 0 Home, headless | Passed (537 ms first shelf; 0 detail reads before navigation, 1 after navigation; 35 API responses, 0 HTTP errors) |
| Phase 0 Mix Maker | Passed headed and headless; fixed save checked against preview |
| Scenario 2 legacy migration and recovery | Passed, including actual startup migration with provider initially offline |
| Scenario 4 secondary provider failure/recovery | Passed on corrected 160-row projection expectation; 159-row library-grid assertion retained |
| Scenario 10 advanced similar-song mix | Passed with production projection |

The initial combined run had four passes and one failure due to an incorrect
159-row projection expectation (the deduplicated grid count); the corrected
degradation journey passed. This is not a new cold startup or large-library
performance certification. Native desktop/Android, long-running periodic refresh,
and the 100k/1M-row index-write contention measurements remain unverified.

Additional modified files: `server-rust/src/lib.rs`, `server-rust/src/main.rs`,
`server-rust/src/catalog/snapshot.rs`, `server-rust/src/playlists/smart/evaluator.rs`,
`server-rust/src/playlists/smart/mod.rs`, `server-rust/src/routes/smart_playlists.rs`,
`server-rust/src/tasks/scheduler.rs`, `webapp/src/components/SmartPlaylistSongPicker.tsx`,
`webapp/src/components/SmartPlaylistBuilder.test.jsx`,
`tests/acceptance/e2e-user-journeys.test.ts`, `docs/architecture.md`, and this report.

```powershell
cargo build --locked --manifest-path server-rust/Cargo.toml --bin musicdeck-server --bin init_db
cargo test --locked --manifest-path server-rust/Cargo.toml --lib playlists::smart
cargo test --locked --manifest-path server-rust/Cargo.toml --lib library_index_task_fails_when_all_enabled_providers_return_503
cargo test --locked --manifest-path server-rust/Cargo.toml --lib
cargo test --locked --manifest-path server-rust/Cargo.toml --lib -- --ignored --list
$env:CI='true'
npm --prefix webapp test -- --watchAll=false --runInBand --silent --runTestsByPath src/components/SmartPlaylistBuilder.test.jsx src/components/LegacySmartPlaylistBuilder.test.jsx src/hooks/useOfflineLibraryWarmup.test.tsx src/pages/Home.test.jsx
npm --prefix webapp test -- --watchAll=false --runInBand --silent --runTestsByPath src/components/SmartPlaylistBuilder.test.jsx src/components/LegacySmartPlaylistBuilder.test.jsx
npm run test:acceptance:types
node webapp/node_modules/typescript/bin/tsc -p webapp/tsconfig.json --noEmit
$env:PLAYWRIGHT_BROWSERS_PATH='C:\Users\samde\AppData\Local\ms-playwright'
$env:PLAYWRIGHT_CHANNEL='chromium'
node node_modules/@playwright/test/cli.js test --grep 'Phase 0:|Scenario (2|4|10):' --reporter=list --output .tmp/phase0-smart-catalog-integration --trace on
node node_modules/@playwright/test/cli.js test --grep 'Phase 0: Mix Maker' --headed --reporter=list --output .tmp/phase0-smart-catalog-headed --trace on
node node_modules/@playwright/test/cli.js test --grep 'Scenario 4:' --reporter=list --output .tmp/phase0-smart-catalog-degraded-retry --trace on
node node_modules/@playwright/test/cli.js test --grep 'Scenario 2:' --reporter=list --output .tmp/phase0-smart-catalog-legacy-retry --trace on
```
