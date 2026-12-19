# Phase 1 — playlist authorization and account isolation

Date: 2026-12-19. Starting revision: `bc093bafd449e0a12087359966dfee969ee854b8`.
This work was applied on top of the existing uncommitted Phase 0 work; no
staging, reset, restore, ownership migration, playlist deletion, or real listener
data changes were performed. Tests use disposable databases and mock providers.

## Boundary audit and changes

| Operation | Ordinary listener (including a listening admin) | Explicit administrator operation |
| --- | --- | --- |
| List, folder/sidebar, search, detail, history, artwork, recommendations, resume | Own, named grant in the applicable sharing mode, or server-public; Trash excluded | Separate metadata management page; no injection into listener views |
| Read-only/public access | Read/play only; not track edits or owner management | Admin status does not elevate an ordinary request |
| Collaborative track edits and party requests | Owner or current collaborator; host remains owner/session/device scoped | No implicit party or playback override |
| Metadata, artwork, sharing, links, Trash, restore, undo | Owner management and existing collaborator track-command permissions; revisions and ownership checked | Dedicated details, recoverable Trash, restore; no sharing/ownership changes or permanent-delete control |
| Export | Export subject's actual accessible playlists; no private admin blanket access | Existing explicitly selected admin export target, with current session/role recheck |

Two new API endpoints:
- `GET /api/v1/admin/playlists?actorId=<current-user>&limit=50&offset=0`
  (optional `search`, `visibility`, `trash`); bounded 1–100 rows + one to
  calculate the next offset; deterministic name/ID ordering and owner attribution.
- `POST /api/v1/admin/playlists/:playlist_id/maintenance`: expected `actorId`,
  `editRevision`, `sharingRevision`, and explicit `action` of
  `details`, `trash`, or `restore`. Current session/role and revisions are
  checked in the SQLite writer transaction. The existing metadata revision
  trigger is used, and the final revision is read before commit.

The new UI is at `/admin/playlists`. Admin responses are non-cacheable; the page
does not write to ordinary playlists, Home, folder, offline, or undo stores.
Account/role changes abort pending admin reads and listener queue operations.
The pre-isolation offline playlist metadata is discarded once because it may
contain data obtained under the old admin blanket override; it refreshes from
the server after reconnect. Existing audio downloads, their local account
manifests, liked-track cache, and non-playlist Home shelves are not cleared.
Confirmed online 401/403/404 removes stale playlist metadata rather than
displaying it as an offline fallback.

No migration or new role/grant was added. The deliberate maintenance actions
implemented here are metadata details, Trash and restore. They do not provide
cross-account track editing, cover management, sharing edits, party hosting, or
an admin undo journal; those are not exposed as new administration capabilities.
Ordinary owner/collaborator commands, including undo/redo, continue as before.
The existing old owner-only legacy DELETE transport still has its pre-existing
hard-delete semantics; modern application deletion uses the recoverable command
path. No hard-delete action was added to administration.

## Verification

- Initial `cargo check --manifest-path server-rust/Cargo.toml --lib --offline`: passed.
- Initial focused Rust matrix: 0 passed / 1 failed. Restore returned 409 because
  the new update explicitly incremented revision and the existing SQLite
  metadata trigger incremented it again. Corrected the implementation to use
  the trigger and read its final value; this was a real implementation failure,
  not a skipped assertion.
- Final `cargo test --manifest-path server-rust/Cargo.toml --lib --offline`:
  **321 passed, 0 failed, 2 ignored** (host-FFmpeg opt-in tests).
  The new HTTP matrix exercised two listeners and a listening admin, all four
  sharing modes plus orphan-private/public, identical names, list/tree/search/
  detail/artwork denial, suggestions, scoped export, grant removal, ordinary
  owner trash and undo, admin paging/trash/restore, stale revision, and
  demotion. A separate service/handler test held an extracted admin
  authorization snapshot across demotion and session deletion and verified
  both reading and writing were rejected without changing the owner record.
- Final combined frontend:
  `CI=true npm --prefix webapp test -- --watchAll=false --runInBand AdminPlaylists.test.jsx offlineLibraryCache.test.ts homeMetadataCache.test.ts Playlist.test.jsx Home.test.jsx PrivacySurfaces.test.jsx Playlists.test.jsx PlaylistFolderTree.test.tsx`:
  **103 passed, 0 failed**, nine suites (the filter also matched SmartPlaylists).
  Includes separate admin endpoint/revisions, delayed admin responses after
  switching account or demotion, desktop/mobile listener switching, canceled
  mobile queue requests, old cache version eviction, confirmed access denial,
  existing folder interactions, Home, privacy and smart playlist regressions.
  Existing React act/react-query console warnings were emitted, not failures.
- Additional final frontend `CI=true npm --prefix webapp test -- --watchAll=false --runInBand AdminShell.test.jsx App.test.js`:
  **23 passed, 0 failed**, two suites. Combined distinct final frontend tests:
  126 passed, 0 failed across eleven suites. Existing mocked query and error
  boundary console diagnostics appeared, but no test failed.
- `npm run test:acceptance:types`: passed, including new Phase 1 browser journey.
- `npm --prefix webapp run build`: final production build passed.
- `cargo build --locked --offline --manifest-path server-rust/Cargo.toml --bin musicdeck-server --bin init_db`: passed.
- Chromium browser runtime, using the freshly built server/initializer and the
  source-built acceptance browser:
  `node node_modules/@playwright/test/cli.js test --grep 'Phase 0:|Phase 1:|Scenario 13:' --reporter=list --output .tmp/phase1-acceptance-2026-12-19`
  with `PLAYWRIGHT_CHANNEL=chromium` and the installed Playwright browser path.
  **4 passed, 0 failed, 0 blocked (42.3 s total)**:
  - Phase 0 recent shortcuts navigate without playback: 9.9 s.
  - Phase 0 Mix Maker touch and keyboard: 6.0 s.
  - Scenario 13 household collaboration and party requests: 14.7 s.
  - Phase 1 listening admin and explicit playlist maintenance: 8.1 s.
    Uses separate authenticated contexts for two listeners, duplicate names,
    ordinary private-detail denial, listener denial on the admin API, admin
    search/owner attribution, details edit, recoverable Trash/restore, narrow
    390px layout, no-store response, and final return to the isolated library.
- The full Rust suite includes existing acquisition/import and playback tests.
  A live external-provider import under a separate listener and installed-device
  playback/download testing were not performed; browser fixture ownership and
  server grant behavior are verified independently of real external imports.
- Installed Tauri and Android devices: not tested; unit/component and browser
  checks are not equivalent to native/device verification.

Final gate summary: 321 Rust passes / 0 failures / 2 opt-in FFmpeg ignored;
126 targeted frontend passes / 0 failures; 4 browser acceptance passes /
0 failures. Production frontend build, Rust binary build, acceptance typecheck
and diff whitespace check passed. Native Desktop Tauri and Android are two
unverified platform gates, not failing browser tests.

## Exact files modified during Phase 1

Rust:
- `server-rust/src/media/mod.rs`
- `server-rust/src/playlists/collaboration/organization.rs`
- `server-rust/src/playlists/collaboration/service.rs`
- `server-rust/src/playlists/service.rs`
- `server-rust/src/recovery/data_export.rs`
- `server-rust/src/registry/search_providers.rs`
- `server-rust/src/routes/admin_playlists.rs` (new)
- `server-rust/src/routes/mod.rs`
- `server-rust/src/routes/music.rs`
- `server-rust/src/routes/music/tests.rs`
- `server-rust/src/routes/playlist_collaboration.rs`
- `server-rust/src/routes/playlists.rs`
- `server-rust/src/routes/recovery_export.rs`
- `server-rust/src/routes/taste_recommendations.rs`

Shared frontend:
- `webapp/src/App.js`
- `webapp/src/components/admin/AdminSidebar.jsx`
- `webapp/src/components/playlists/PlaylistFolderTree.tsx`
- `webapp/src/pages/admin/AdminPlaylists.jsx` (new)
- `webapp/src/pages/admin/AdminPlaylists.test.jsx` (new)
- `webapp/src/pages/MobilePlaylists.jsx`
- `webapp/src/pages/Playlist.jsx` (preserved Phase 0 changes)
- `webapp/src/pages/Playlist.test.jsx` (preserved Phase 0 changes)
- `webapp/src/pages/Playlists.jsx`
- `webapp/src/pages/Playlists.test.jsx`
- `webapp/src/services/storage/homeMetadataCache.ts` (preserved Phase 0 changes)
- `webapp/src/services/storage/homeMetadataCache.test.ts`
- `webapp/src/services/storage/offlineLibraryCache.ts`
- `webapp/src/services/storage/offlineLibraryCache.test.ts`
- `webapp/src/styles/admin.css`

Acceptance and documentation:
- `tests/acceptance/e2e-user-journeys.test.ts` (append Phase 1 test; existing tests preserved)
- `docs/playlist-collaboration.md`
- `docs/playlist-organization.md`
- `docs/phase-1-playlist-isolation-2026-12-19.md` (this report)
