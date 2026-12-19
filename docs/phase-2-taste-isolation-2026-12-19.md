# Phase 2 - listening history and taste isolation

Date: 2026-12-19. Starting revision: `bc093bafd449e0a12087359966dfee969ee854b8`.
Work is incremental on the existing uncommitted Phase 0/1 changes. No staging,
restore/reset, destructive history migration, rating deletion, real external
account delivery or real data updates were performed.

## Boundary and changes

Contracts: TASTE-01–03, HIST-01–04, DISC-05/08, QUEUE-04/05, LIST-06, AUTH-04.
The ordinary listener history, statistics and recent playlist shelf use full
history; recommendations, affinity, smart activity, recency suppression and
discovery continue to use the taste eligibility views. Frontend ordinary
recently played and Smart Shuffle's eligible recent-play feed are independent,
account-scoped and loaded concurrently; only the eligible cache is keyed by
taste revision. This intentionally adds one parallel recent-history request
per refresh, not one request per playlist or track.

| Confirmed defect | Targeted correction |
| --- | --- |
| Eligibility read before the listening writer lock; several policy writes ignored storage errors | Serialize policy/state checks, compare-and-swap and playback eligibility with the same SQLite writer; return genuine storage errors |
| Retry could supply another playlist/title and omit the original recording key | Preserve the first context and recording identity; stamp new canonical keys and repair identifiable historic metadata when needed |
| Gap between an exclusion and later restore allowed delayed reports to learn | Migration 58 records exclusion periods and uses UTC-aware timestamp comparisons, without deleting raw history |
| Shared playlist exclusion only retracted the owner's active history | Retract matching active sessions and mirrors; invalidate affected listeners' revisions; preserve grant checks |
| Provider play-count fallback could reintroduce a private listen, and an excluded report did not reliably invalidate caches | Disable aggregate fallback and advance revisions transactionally for new eligible activity, retraction, or provider-fallback policy changes; exclude raw private rows from section fingerprints |
| Private listens were hidden in the ordinary playlist-history shelf and player recently played | Read full history in ordinary surfaces subject to live access; keep an independent eligible shuffle feed/cache |
| Random library fallback could extend a private/excluded non-playlist queue | Fence pending autoplay and random refill on policy changes; preserve already queued playback, explicit playlist loop and repeat |
| Same-revision shared playlist grant changes and cross-tab privacy events could be missed | Compare actual policy lists, announce conservative offline privacy, and retain server exclusion in the outbox |

Migration 58 adds indexed recording/playlist exclusion intervals and a full
playlist-history index; it also repairs known legacy private periods and
recording identities where metadata is available. Old, unrecorded closed
exclusion periods cannot be reconstructed; exact-ID matching remains when
metadata is unavailable. Revision changes during Home/Discover/eligible
history computation are retryable, not stale success.

## Test evidence

The Phase 2 Rust fixtures verify a normal counted session (65 seconds), a
mid-session retraction (100 seconds), and a delayed private session (90 seconds).
Full history has 3 counted songs / 255 seconds; taste has 1 counted song /
65 seconds. Reset leaves all 3 history rows intact. Retried private reports
cannot restore influence or churn the revision. The exclusion fixture verifies
canonical alias, changed retry metadata, playlist context, exclusion/restoration
and delayed-report isolation. Tests use memory or disposable SQLite databases.

## Rating and scrobbling inventory

No listener-facing star-rating widget or rating-based recommendation caller was
found. `media_ratings` remains persisted, exported by
`server-rust/src/recovery/data_export.rs`, and referenced by the existing
administrative library-health cleanup workflow. The settings export panel
continues to expose ratings as exported data. No rating UI or API was removed,
no schema was dropped, and the health cleanup behavior was not changed.

Private Listening suppresses taste learning, not an already opted-in Last.fm
or ListenBrainz connection. Local Only, external-sharing permission and
disconnect continue to control external delivery. Whether private sessions
should suppress third-party scrobbles remains an explicit separate policy
decision; no real provider account was used in testing.

## Modified files for Phase 2 only

Rust:
- `server-rust/src/db/migrations.rs`
- `server-rust/src/db/migrations_sql.rs`
- `server-rust/src/playlists/service.rs`
- `server-rust/src/profile/taste.rs`
- `server-rust/src/recommendations/engine.rs`
- `server-rust/src/recommendations/service.rs`
- `server-rust/src/routes/music.rs`
- `server-rust/src/routes/music/tests.rs`
- `server-rust/src/routes/personalized_discovery.rs`
- `server-rust/src/routes/taste_recommendations.rs`
- `server-rust/src/services/listening_activity.rs`
- `server-rust/src/services/recently_played.rs`
- `server-rust/tests/database_migrations_test.rs`

Shared frontend:
- `webapp/src/context/PlayerContext.tsx`
- `webapp/src/context/PlayerContext.test.jsx`
- `webapp/src/services/TasteProfileStore.ts`
- `webapp/src/services/TasteProfileStore.test.ts`
- `webapp/src/services/storage/offlineLibraryCache.ts`
- `webapp/src/utils/listeningTracker.js`
- `webapp/src/utils/shuffle.ts`
- `webapp/src/utils/trackIdentity.ts`
- `tests/acceptance/e2e-user-journeys.test.ts` (Scenario 11 assertions)

Documentation:
- `docs/taste-profile.md`
- `docs/scrobbling.md`
- `docs/phase-2-taste-isolation-2026-12-19.md`

`profile/insights.rs` and `hooks/useTasteProfile.ts` were audited and left
intact; ordinary insights remain full-history, and the hook already delegates
to the corrected store.

## Results and limitations

Initial runs:
- `cargo test --manifest-path server-rust/Cargo.toml --lib --no-run`: initial compile failed on five unresolved names in a misplaced autoplay post-check; corrected placement.
- `cargo test --manifest-path server-rust/Cargo.toml --lib phase2_ -- --nocapture`: 2 passed, 0 failed, 323 filtered (first integration build).
- `$env:CI='true'; npm test --prefix webapp -- --watchAll=false --runInBand TasteProfileStore listeningTracker PrivacySurfaces useTasteProfile`: 27 passed in 3 suites.
- `$env:CI='true'; npm test --prefix webapp -- --watchAll=false --runInBand PlayerContext -t 'private playback|a short recommendation list|recommendation refill falls back|library playback continues|playlist loop replays'`: 7 passed, 143 intentionally filtered.
- `$env:CI='true'; npm test --prefix webapp -- --watchAll=false --runInBand PlayerContext TasteProfileStore listeningTracker PrivacySurfaces offlineLibraryCache TasteProfileView`: 184 passed in 6 suites.
- `$env:CI='true'; npm test --prefix webapp -- --watchAll=false --runInBand PlayerContext TasteProfileStore listeningTracker PrivacySurfaces offlineLibraryCache TasteProfileView Home --silent`: 219 passed in 8 suites (separate history feeds).
- `$env:CI='true'; npm test --prefix webapp -- --watchAll=false --runInBand AndroidAudioOutput outputs PlaybackEngine --silent`: 91 passed in 3 suites (simulated native/output events).
- `node webapp/node_modules/typescript/bin/tsc --noEmit -p webapp/tsconfig.json`: passed, including final separation and recording-key changes.
- `npm run test:acceptance:types`: passed.
- `git diff --check`: passed; pre-existing line-ending warnings.

Final focused frontend: `$env:CI='true'; npm test --prefix webapp -- --watchAll=false --runInBand PlayerContext TasteProfileStore listeningTracker PrivacySurfaces offlineLibraryCache TasteProfileView Home trackIdentity --silent`: 235 passed, 0 failed in 9 suites.

Full Rust and browser validation: React act/fake-timer and one mocked TanStack Query warning were observed in the passing runs; no assertion failures.
Platform-native
Tauri/Android installed-device behavior cannot be certified from simulated
events, React components or browser tests. No real third-party deliveries.

### Full verification and follow-up

- `cargo test --manifest-path server-rust/Cargo.toml --lib --test database_migrations_test`: 322 passed, 1 failed, 2 opt-in FFmpeg ignored (325 library tests). The full run stopped before the migration executable. Both Phase 2 Rust fixtures passed on the rebuilt version. The failure was the ordinary recent-playlist route (HTTP 500 instead of 200), not a privacy/history assertion. Mixing SQLx SQLite numbered and anonymous parameters caused the first anonymous LIMIT parameter to receive the user ID instead of the integer limit. The query now consistently reuses `?1` for the user, `?2` for the cutoff and `?3` for the collage limit; an isolated SQLite query fixture returned only the expected accessible rows.
- Direct test executable `server-rust/target/debug/deps/database_migrations_test-c16183cc92bd0da0.exe`: 9 passed, 0 failed. An earlier targeted direct launch briefly failed due to a Windows file lock while the linker held it; the same targeted migration test then passed.
- `npm run test:acceptance -- --grep 'Scenario 11'`: rebuilt both server binaries, default Edge launch blocked by sandbox Crashpad/COM elevator `80070005` before any assertions (1 blocked).
- With `$env:PLAYWRIGHT_BROWSERS_PATH='C:\Users\samde\AppData\Local\ms-playwright'; $env:PLAYWRIGHT_CHANNEL='chromium'`, direct `node node_modules/@playwright/test/cli.js test --grep 'Phase 0:|Scenario 11:' --reporter=list --output .tmp/phase2-acceptance-2026-12-19`: **2 passed, 1 failed**. Phase 0 Mix Maker and Scenario 11 (including new ordinary-versus-eligible assertions) passed. Phase 0 Home failed because of the same recent-playlist HTTP 500. The corrected Rust route regression and rebuilt browser follow-up both passed.

Final repaired backend:
- `cargo test --manifest-path server-rust/Cargo.toml --lib recently_played_playlists_are_distinct_ordered_and_visible_to_the_listener -- --nocapture`: 1 passed, 0 failed, 324 filtered.
- Full rebuilt library executable `& .\server-rust\target\debug\deps\musicdeck_server-73a45208128f14de.exe`: **323 passed, 0 failed, 2 ignored** (FFmpeg-dependent normalization and silence scan), 50.41 s.
- Migration suite: **9 passed, 0 failed** as above. The later repair changes only playlist-query binding, not migration behavior.

Final repaired browser follow-up (same Chromium environment):
- `npm run test:acceptance -- --grep 'Phase 0: recent shortcuts'`: server and initializer rebuilt; **1 passed, 0 failed** (17.2 s total). Collection navigation and absence of detail-fetch waterfalls verified against the corrected binary.
- `node node_modules/@playwright/test/cli.js test --grep 'Phase 0:|Scenario 11:' --reporter=list --output .tmp/phase2-acceptance-final-2026-12-19`: **3 passed, 0 failed, 0 blocked** (25.4 s total), against the same final rebuilt server. Phase 0 Home 6.3 s; Mix Maker 5.7 s; Scenario 11 11.3 s.

Final verification: 323 Rust library passes / 0 failures / 2 ignored; 9 migration passes / 0 failures; 235 focused frontend passes plus 91 simulated output/engine passes / 0 failures; 3 Chromium browser acceptance passes / 0 failures. Both TypeScript checks and diff whitespace check passed. The two installed-device gates remained outstanding. The legacy retention decision was subsequently approved; see the follow-up below.

### Remaining policy/coverage boundaries

- The legacy POST `/api/recently-played` does not carry playlist or session
  context; it honors server privacy and recording policy. The approved migration
  59 follow-up separates the 100-row taste quota from the ordinary 100-row legacy
  quota. Existing legacy rows evicted before migration 59 cannot be recovered.
  The modern cumulative playback recorder does not use either quota.
- On update, an existing local recent-history cache may be an eligible-only subset until the first successful ordinary-history refresh. The new taste cache has a separate namespace and never trusts that old data as taste input.
- An offline device cannot know about a remote policy change until reconnect;
  server periods, reset cutoffs and immutable exclusions govern delayed reports.
  Earlier closed exclusions that predate migration 58 are not reconstructable.
- Real external scrobble account delivery and installed Tauri/Android/device
  checks remain deliberately unrun. Browser and simulated native event results
  are separate evidence.

### Reproduce locally (PowerShell)

Run from the MusicDeck root; fixtures use isolated databases, not the live server's library.

```powershell
cargo test --manifest-path server-rust/Cargo.toml --lib --test database_migrations_test
$env:CI='true'
npm test --prefix webapp -- --watchAll=false --runInBand PlayerContext TasteProfileStore listeningTracker PrivacySurfaces offlineLibraryCache TasteProfileView Home trackIdentity --silent
$env:PLAYWRIGHT_BROWSERS_PATH="$env:LOCALAPPDATA\ms-playwright"
$env:PLAYWRIGHT_CHANNEL='chromium'
npm run test:acceptance -- --grep 'Phase 0:|Scenario 11:' --headed
```

On Desktop Tauri and Android clients rebuilt from the current source, use an isolated test account
without real Last.fm/ListenBrainz connections. Play one ordinary song past the
configured history threshold. Enable Private Listening mid-track on another
song, continue past the threshold, and finish. Both listens must remain in
ordinary history and measured statistics; only the first should affect
eligible listening counts. With Endless Playback enabled, private playback
must not add automatic tracks, while explicitly queued entries must continue.
Repeat with a recording exclusion and playlist exclusion, then restore each.
Turn privacy on while offline, try to turn it off, reconnect, and confirm the
in-progress session stays excluded; explicitly start a new public session to
resume taste learning. Switch accounts and verify the ordinary and taste
history do not cross accounts. These native-device checks are not claimed as
executed here.

### Approved follow-up: independent legacy taste retention (migration 59)

The ordinary legacy history quota remains 100 rows per account. The separate
bounded derived projection retains at most 100 originally eligible legacy
reports per account, with the original eligibility view and consumers unchanged.
Private/excluded reports no longer evict taste rows. Session retractions (including
late first modern reports), reset cutoffs and account deletion remove their derived
copies. Restoring a recording exclusion can re-enable originally eligible plays,
not reports stamped excluded. Backfill recording identity also covers projected
rows already trimmed from ordinary legacy history. A late first excluded modern
report that retracts a legacy taste row advances the account taste revision.
Migration seeds the existing available rows only; it cannot recover earlier
evictions. No history table/column drops or destructive history/ownership changes are involved.
The ordinary-history retention DELETE is intentionally independent; any future
explicit history-deletion workflow must also purge the derived projection.

Follow-up verification: `cargo test --manifest-path server-rust/Cargo.toml --test database_migrations_test`
**11 passed, 0 failed, 0 ignored**, including two new regression cases (migration
58→59 with raw history intact and the real Rust recorders with more than 100
private reports, retention/revision assertions, late and active session exclusion,
recording exclude/restore, delayed reports, reset and account deletion). A direct
in-memory SQLite smoke check of migration 59 also passed. All fixtures were isolated;
no live server database or external scrobbling accounts were used.

A separate simplified SQLite before/after fixture used the identical legacy
retention DELETE with 100 public reports followed by 106 private reports:

| Schema semantics | Ordinary legacy rows | Private rows in ordinary history | Eligible legacy taste rows |
| --- | ---: | ---: | ---: |
| 58 (shared quota) | 100 | 100 | 0 |
| 59 (separate quota) | 100 | 100 | 100 |

This is a retention-correctness measurement, not a production latency benchmark.

Full backend re-verification: `cargo test --manifest-path server-rust/Cargo.toml --lib`
**323 passed, 0 failed, 2 ignored** (51.68 s test runtime; ignored tests explicitly
require host FFmpeg with `loudnorm` and `silencedetect`). Together with the
migration suite: **334 passed, 0 failed, 2 ignored**. `git diff --check` passed.
No frontend changes were necessary; browser and installed-device checks were not
repeated for this server-only follow-up. Prior Phase 2 platform limitations remain.
