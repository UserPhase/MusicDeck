# MusicDeck — feature rework integration plan

**Date:** 2026-12-19 · **Status:** planned, not a release or audit certificate

This is the implementation roadmap for the product decisions in section 14 of
[feature-contracts.md](feature-contracts.md). That document remains the source of
truth for protected behavior. Do not treat all 171 contracts as a request to
rewrite their implementation. Only approved changes and evidence-backed defects
are in scope. Work in small, independently testable changes; a failed check does
not authorize weakening a feature, changing a default or deleting data.

## 1. Order of integration

| Phase | Deliverable | Prerequisite | Scope | Initial status |
| --- | --- | --- | --- | --- |
| 0 | Baseline, finish Home/Mix Maker verification, fix measured loading bottlenecks | None | W/D/A, S | Home and Mix Maker code present; platform/latency checks pending |
| 1 | Separate admin playlist maintenance from personal listening | 0 baseline | S + shared UI | Approved, pending |
| 2 | Confirm private history and taste eligibility; keep ratings out of new UI | 0 baseline | S + shared UI | Existing foundations; verify/reuse |
| 3 | Recording-aware recommendation diversity | 2 | S + shared UI | Approved, pending validation/implementation |
| 4 | Phase-aware shuffle, Fewer Repeats and smarter autoplay | 2, 3 | S/W/D/A, queue/remote | Approved direction; tune modes and confirm default migration |
| 5 | Fidelity-first normalization | 0 audio baseline | S/W/D/A, remote/Cast | Existing foundation; measure, fix only verified shortcomings |
| 6 | Optional Auto Adjust Quality | 5 | S/W/D/A, remote/Cast | Approved toggle; policy/default decisions and validation pending |
| 7 | Account-safe physical download reuse | 1 authorization baseline, 5 representation/fidelity baseline | S/W/D/A | Approved, pending; storage migration |
| 8 | Cross-feature release verification and staged rollout | 0–7 applicable gates | All | Pending |

**Execution priority:** begin with phase 0, not a giant redesign. Phases 1 and 2
make the security/data semantics reliable before changing personalization. The
audio workstream (5–6) can be independently developed after its baseline, but
do not mix stream adaptation and DSP changes in the same patch. Phase 7 is a
separate storage migration, not a cache optimization bundled with other work.

## 2. Phase 0 — establish baseline; finish Home and loading

**Contracts:** HOME-01–03, LIST-06, PLAY-03/04, PERF-01–08, UI-01–03,
DESK-02–04, AND-04–07.

- [ ] Record the current revision, existing working-tree changes and baseline
  test outcomes. Run relevant Rust, shared frontend, acceptance and native
  verification; do not silently restore or overwrite work in progress.
- [ ] **Verify rather than rebuild Jump Back In:** `webapp/src/components/JumpBackIn.jsx`,
  `pages/Home.jsx`, `styles/media-sessions.css`, `hooks/useMediaSessions.ts`.
  The compact artwork/name tiles, separate playback actions, progress, header
  See all and fallback already exist. Check eight shortcuts, history overflow,
  collection navigation without playback, exact resume including duplicate
  occurrence and fractional position, normal replay, current pause/resume,
  account change, offline Downloads-first, narrow/mobile layouts, and loading
  errors. Do not add a collection track fetch merely to render the shelf.
- [ ] **Verify rather than rebuild Mix Maker:** `SmartPlaylistBuilder.tsx`,
  `LegacySmartPlaylistBuilder.tsx`, `server-rust/src/playlists/smart/` and
  `routes/smart_playlists.rs`. Exercise guided Similar Songs/Era/Rediscover,
  refinements, exact preview-to-fixed-playlist save, explicit dynamic smart save,
  advanced opt-in, existing advanced edits and account isolation. Preserve old
  rules and data. Test mobile touch/desktop keyboard, not just component mounts.
- [ ] Instrument Home/Discover separately: navigation feedback, first useful
  cached/local shelf, first personalized shelf, full completion, artwork,
  provider requests, SQLite query/ranking and client rendering. Identify the
  measured dominant bottlenecks in `pages/Home.jsx`, `pages/Explore.jsx`,
  `services/storage/homeMetadataCache.ts`, server recommendation/catalog/discovery
  services; inspect request waterfalls and cold/warm cache behavior before edits.
- [ ] Optimize in small before/after patches: bounded queries, indexes, reusable
  account/taste-revision-aware cached results, deduplicated requests and
  progressive independent rendering where evidence supports them. Preserve
  result coverage, sorting, paging, personalization, actual errors and local-only
  policy. Never replace Discover Songs with a generic chart to meet latency.
- [ ] Record p50/p95/p99 and resource costs with empty, small, representative,
  100k and 1m synthetic metadata rows; realistic metadata distributions, editions,
  overlapping sources and multiple account histories. Use a smaller corpus of
  real varied large lossless WAV/FLAC, lossy and malformed fixtures for audio
  throughput. A million synthetic tracks is not a million-file streaming test.

**Exit:** reproduction/evidence for each optimization, comparative measurements,
protected Home/Mix actions passing, and an explicit platform verification record.
Previously reported targeted Home checks (33 tests and TypeScript) are evidence
of component behavior, not physical-device/visual or latency certification.

### Proposed performance budgets (measure and revise, not measured promises)

| Interaction, healthy server/LAN | Proposed p95 |
| --- | ---: |
| UI response/feedback | <100 ms |
| Warm Home/Discover first useful cached content | <500 ms |
| Cold Home/Discover first useful content | <2 s |
| Local search first useful results | <500 ms |
| Local playback startup to audible | about 1 s |

Track full personalized completion separately; set a separate external-provider
budget after measurement. Record machine, app/client, library size, query,
codec/bitrate, network, cache state, sample count, data volume, memory/CPU,
error/partial rate and p99. Include degraded/timeout/503 and restart cases.
Benchmark background CPU/battery/memory while playing and idle without stopping
intentional tray/background services or disabling scheduled work. Repeat useful
baseline cases after every dependent phase, not just at release.

## 3. Phase 1 — admin playlist management and account isolation

**Contracts:** AUTH-04/05, LIST-01/03–05/07–10, ADM-01, HOME-03, UI-04/05.

Current starting points: `server-rust/src/playlists/service.rs` (`list` binds
`user.is_admin()`), `playlists/collaboration/service.rs` (manager calculation),
`playlists/collaboration/organization.rs`, `routes/playlists.rs`,
`routes/playlist_collaboration.rs`, playlist artwork and export paths, `webapp/src/pages/Playlists.jsx`,
`MobilePlaylists.jsx`, `components/playlists/PlaylistFolderTree.tsx`, admin views.

- [ ] First enumerate ordinary listener vs deliberate admin operations and check
  existing grants. Preserve legitimate owner/shared/public access. Establish an
  explicit server-side maintenance authorization boundary (not a client-selected
  `isAdmin` flag and not merely hiding private playlist names in React).
- [ ] Make ordinary list, folder/sidebar, search, detail, history, artwork,
  playback/resume, suggestions, party, exports and ordinary mutations respect
  the listener's actual access. Preserve authorized collaboration, public read
  vs write distinctions, smart playlists, existing folders/pins and revisions.
- [ ] Add dedicated, paged admin playlist management with owner attribution,
  search/filter, visibility, and explicit authorized maintenance actions. Reuse
  existing lawful maintenance capabilities; do not invent a new way to transfer,
  publish, delete music or expose private data. Honor current admin session/role
  and revision checks for both reads and mutations. Separate admin UI/API caches.
- [ ] Test two listeners + listening admin: private/public/read-only/collaborative
  playlists, same names, import, normal list/tree/search/detail/artwork, explicit
  admin maintenance, regular account blocked on admin routes, demotion/revocation
  mid-request, sharing removal, trash/restore/undo/export and account switch.

**Exit:** admin uses the same account to listen/administer without other users'
private playlists appearing in ordinary workflows. No playlist/file deletion or
ownership change by migration. Update [playlist-collaboration.md](playlist-collaboration.md)
and [playlist-organization.md](playlist-organization.md) only to match tested behavior.

## 4. Phase 2 — private listening and taste foundation; rating compatibility

**Contracts:** TASTE-01–03, HIST-01–04, DISC-05/08, QUEUE-04/05, LIST-06, AUTH-04.

Existing foundation: [taste-profile.md](taste-profile.md) describes full history
and taste-eligible SQLite views, immutable/monotonic eligibility and provider
aggregate safeguards. `server-rust/src/profile/taste.rs`, `profile/insights.rs`,
`routes/taste_recommendations.rs`, `recommendations/engine.rs`,
`webapp/src/services/TasteProfileStore.ts`, `utils/listeningTracker.js`,
`hooks/useTasteProfile.ts`, taste settings and recommendation caches.

- [ ] Confirm actual listened minutes, counted songs and ordinary history are
  retained during private listening. Confirm no learning, affinity, discovery
  seeds, listening-count rules, recency suppression or automatic extension use
  that private/excluded activity. Test full history vs taste projection on the
  same inputs. Do not remove ordinary history to fix personalization.
- [ ] Verify delayed/offline reports, mid-track privacy switch, per-playlist or
  recording exclusion, reset cutoff, revision invalidation, retry, reconnect,
  cross-device/account and native activity events. Reuse existing eligibility
  views and scoped signals for every future algorithm, not raw global provider
  play counts. Preserve playback/explicit user preferences.
- [ ] Inventory existing rating controls and callers. Do not add a star UI or
  a star-rating requirement. If existing star UI contradicts the approved clean
  interface, remove only that presentation with a targeted regression; retain
  rating persistence, API/export compatibility and historical data. No schema
  deletion or migration of ratings without a separate approved decision.
- [ ] Keep current opt-in Last.fm/ListenBrainz/scrobbling semantics; document
  what Private Listening does and does not exclude. No external delivery test
  against real accounts. This policy is unresolved, not a reason to block local work.

**Exit:** explicit test evidence of unchanged history and excluded taste influence;
privacy/taste revision becomes a dependency of phases 3–4. Change only confirmed gaps.

## 5. Phase 3 — recording-aware recommendations

**Contracts:** DISC-05–08, CAT-01/06/09, TASTE-01–03, QUEUE-05, PERF-05/07.

Starting points: `server-rust/src/recommendations/{engine,service}.rs`,
`mixes/engine.rs`, `external/`, `catalog/`, recommendation route and client
`utils/trackIdentity.*` / `utils/uniqueTracks.*`. Current recording deduplication
exists; first verify its version semantics and every recommendation entry point.

- [ ] Design a separate *recommendation equivalence* key for confidently the
  same performance across releases, original/remaster, providers and available
  representations; retain conservative ambiguity handling. Use trustworthy
  identifiers/metadata, artist/credits/version/duration corroboration where
  appropriate. Avoid title-only matching or global track-ID changes.
- [ ] Choose one recommended representative, preferably the edition the listener
  uses and that is eligible/playable in context; retain local availability and
  requested quality compatibility. Apply to final ranking/diversity and refill
  within bounded work when a duplicate drops out. Exclude hidden candidates;
  keep meaningful live/acoustic/remix/re-recorded performances distinct.
- [ ] Apply/test across Home/Discover, playlist suggestions, similar-song mixes,
  autoplay/radio and local/external recommendation paths; preserve explicit
  locked/manual mix selections, search, Local Editions, playlist duplicates,
  recording identities, storage and user-selected editions. Do not conflate this
  grouping with byte-equivalence for downloads.
- [ ] Regression fixtures: same recording original/remaster, different artist,
  live/acoustic/remix, same title different song, uncertain metadata, cross-provider
  overlap and different qualities. Test shortage/fallback, privacy, accounts,
  provider failures, deterministic bounded ranking and large catalog latency.

**Exit:** no confidently equivalent duplicate in a generated list; genuinely
distinct versions remain; no catalog identity/favorites/playlist migration. Verify
ranking quality and latency, not merely fewer output tracks.

## 6. Phase 4 — phase-aware shuffle and autoplay

**Contracts:** QUEUE-01–08, DISC-05/08, TASTE-01–03, HIST-01, REMOTE-01–05,
HOME-03, PERF-02/05/07. Start from `webapp/src/utils/shuffle.ts` (current
`standard`/`smart`, two-hour recent window, weighted sampling),
`context/PlayerContext.tsx`, `hooks/useQueueStore.ts`, `services/storage/QueueDatabase.ts`,
`QueueSyncClient.ts`, `server-rust/src/recommendations/service.rs` (autoplay),
`queue/`, `remote/` and native queue/bridge implementations. Read [queue-sessions.md](queue-sessions.md).

### 4A. Signals and algorithm before UI/default changes

- [ ] Create efficient account/playlist-context aggregates from qualified,
  taste-eligible listening, explicit likes and meaningful skips, excluding
  private sessions from all new signals. Validate offline freshness, invalidation,
  bounded history/aggregate storage, and restart/reconnect. Keep a compact signal
  payload rather than shipping full listening history or querying per track.
- [ ] Build/test an opt-in phase-aware scorer: evaluate a roughly 30-day window,
  recent activity weighted with smooth decay (start trials at 7–14-day half-life),
  weaker longer-term familiarity, playlist-specific relevance, controlled randomness
  and penalties for recent recordings/artists, repeated first few positions,
  repeated neighbors and near-identical sequences. 30–50 songs is a scenario,
  not a prescribed favorite-pool size or hard limit. Tune on synthetic and
  representative opt-in/isolated history, not on production private histories.
- [ ] Add Fewer Repeats with separate novelty/recency preferences for long-unheard
  or never-heard eligible songs, preserving relevance and collection boundaries.
  Compare untouched unweighted Random and existing Smart as baselines. Do not
  select the same few "forgotten" tracks every session.
- [ ] Apply eligible grouped recording/artist diversity to queue continuation when
  autoplay is enabled. Vary follow-ups after the same playlist, avoid duplicate
  recordings and already queued tracks; do not implicitly mix recommendations
  into a chosen playlist or start autoplay when disabled.

### 4B. Compatibility and UX

- [ ] Before enabling new defaults, approve mode names/default migration, windows,
  weights and thresholds using 4A results. Proposed modes: Shuffle (adaptive),
  Fewer Repeats, Random (unweighted), with Autoplay independently configurable.
  Preserve existing selections/settings until explicitly approved; map persisted
  modes version-safely, including older clients, rather than silently coercing.
- [ ] Keep all selected tracks/occurrences available, preserve explicit first
  track selection, shuffle start from a varied track, ordered resume, previous
  history, manual edits and Play Next/Add to Queue, no unintended repeats per
  cycle, repeat policy and honest small-collection shortages. Existing queues
  should not be reordered automatically when the algorithm/settings arrive.
- [ ] Persist actual order, mode/seed/context and checkpoints compatibly; check
  local restart, offline, remote/handoff, Android native ownership, Cast and
  older-client handling. The recipient plays the resolved order and must not
  independently reshuffle during transfer. Do not change remote authority.

### 4C. Acceptance

- [ ] Fixed-seed and many-seed simulation: repeated starts of same 30–50-favorite
  playlist across a month, gradual taste shift, time-gap vs position repetition,
  repeated ordered pairs/follow-ups, artist/recording diversity, meaningful
  skips, never-played tracks, 1/5/50/500/20k and large-library candidate sets,
  duplicate occurrences, privacy and two accounts. Record top-5/top-10 frequency,
  repeated-pair rate, favorite preference, discovery/long-unheard exposure,
  coverage and generation time/memory versus original Smart and Random.

**Exit:** measured variety and relevance improvements with protected queue
behavior passing; explicit approval of tuning/defaults before broad enablement.
If optional "Mix in recommendations" is desired later, treat as a separate task.

## 7. Phase 5 — fidelity-first loudness normalization

**Contracts:** AUDIO-01–05/07–10, PLAY-02/04, PERF-03/08, ADM-06, AND-08.

Starting points: `server-rust/src/audio/{loudness,analysis_scan,prepared,ffmpeg}.rs`,
`streaming/`, `routes/audio_playback.rs`, `webapp/src/services/audio/PlaybackEngine.ts`,
`EqualizerEngine.ts`, `AndroidAudioOutput.ts`, player settings/quality inspector,
Android `MusicDeckPlaybackService.kt` and bridges.

- [ ] Measure existing bypass/ReplayGain/analyzed normalization, track vs
  album-aware gain, peaks/headroom, effective applied gain, sample rate, bit depth,
  codec/format, resampling, double normalization and actual loudness spread.
  Compare decoded samples to expected transparent gain (within representation
  tolerance), not claimed bit-perfect normalized audio. Missing gain remains
  safe; no invented clipping or fidelity bug without a measured fixture.
- [ ] Where evidence requires change, prefer transparent gain adjustment and peak
  headroom over compression, clipping or unnecessary transcoding. Album-aware
  album gain/dynamics stay intact; EQ/crossfade/silence/Direct retain existing
  policy and genuine delivered-quality reporting. Never overwrite source files.
  Distinguish shared Web Audio, native Media3, remote target and Cast capabilities.
- [ ] Real fixtures: quiet/loud/clipping-prone tracks, gapless album, high bit
  depth/rate WAV/FLAC and lossy sources, absent/bad gain metadata; bypass, gain,
  seek, transition, pause/resume, background, simultaneous streams plus analysis
  load. Measure peak, loudness variance and fidelity, startup/CPU/resources.

**Exit:** acceptable gain consistency without sacrificed dynamics/fidelity and
no regression of original delivery, transitions or native audio. Exact loudness
target/allowable spread should be evaluated with objective results and listening,
not an unapproved compressor or automatic lossy conversion.

## 8. Phase 6 — explicit Auto Adjust Quality

**Contracts:** AUDIO-07–10, PLAY-02/04, QUEUE-06/08, REMOTE-02–05,
OFF-04, AND-04/06/08, PERF-03. Reuse existing quality selection, `PlaybackEngine.ts`,
`mediaStallRecovery.ts`, `resumableFetch.ts`, `useStreamQualityDetails.ts`,
streaming routes/providers, remote/native ownership and quality inspector.

- [ ] Confirm default and Direct boundary (recommended: off by default, Direct
  hard no-transcode override), allowed representations and sustained-buffer/
  throughput conditions. Design a hysteresis/cooldown policy so one stall or
  unreliable bandwidth sample cannot trigger oscillation. Never exceed a user's
  chosen quality ceiling or adapt an offline file. Distinguish expected original
  lossiness from requested/delivered quality; keep unknown unknown.
- [ ] Add persistent user-controlled toggle through existing settings, separate
  desired quality from actual delivered quality. Implement adaptation at the
  current output owner only, with bounded retries, safe recovery toward preferred
  fidelity and visible explanation. Preserve precise occurrence/position, queue,
  paused/playing state, manual pause/stop, repeat and handoff ownership. Unsupported
  output/representation must remain honest, not force a second player.
- [ ] Tests: healthy network (no downgrade), sustained slowdown, brief stall,
  recovery, off/Direct/cap, source outage vs congestion, reconnect, failed switch,
  user changes quality mid-switch, logout/account change, seek, background and
  native/remote/Cast. Compare stalls/startup and actual delivered fidelity before
  and after, use real media and shaped/isolated network fixtures.

**Exit:** toggle is explicit, never silently downgrades protected paths, accurately
reports actual delivered audio, and maintains playback continuity. Do not enable
automatic adaptation before product approval and platform validation.

## 9. Phase 7 — shared physical offline audio, separate ownership

**Contracts:** AUTH-04/06, OFF-01–10, DESK-01/06/07, AND-03/07/09, AUDIO-10,
PERF-02/04/08. Start from [offline-downloads.md](offline-downloads.md) and current
`offlineDatabase.ts`, `OfflineDownloadEngine.ts`, `OfflineAuditor.ts`,
`AutoDownloadPolicyManager.ts`, `desktopOfflineFiles.ts`, `StorageManager.ts`,
`service-worker.ts`, `Desktop-App/src-tauri/src/offline_storage.rs`, Android
`OfflinePlaybackFiles.kt`, playback bridge and server media/auth routes.

### 7A. Model and proof before migration

- [ ] Design a device/storage-scope blob index with independently authorized
  per-account manifests, metadata, quality, ordered collection membership and
  reference/read leases. Use trustworthy same-server immutable representation
  identity/version and verified checksums/size; same track/title or recommendation
  equivalence is insufficient, and different qualities/editions remain distinct.
  Determine whether a provider exposes sufficient representation/version evidence;
  if it cannot prove a match, download the authorized representation instead.
- [ ] Require each account's own live authorization for new references (no
  inference from possession of bytes). Keep already verified offline playback for
  that account without pretending it holds a live session. Prevent other account
  enumeration, server mixing, known-revoked authorization bypass and old-account
  URL/handle reuse. Define logical-per-account versus physical-device usage.
- [ ] Prototype atomic publication/removal and GC: coalesce authorized concurrent
  jobs, cancel one account without corrupting another's job, validate complete
  bytes, reclaim only with no references/active readers, recover interrupted
  transfer/metadata/GC after crash. Keep native filesystem behavior and originals.

### 7B. Platform implementation and migration

- [ ] W/PWA: compatible IndexedDB schema upgrade, shared verified object/chunk
  storage plus per-account manifests, cross-tab/service-worker leases, short
  transactions, quota and corruption repair. Do not read all bytes for listing.
- [ ] Desktop: native shared storage index within configured MusicDeck-owned
  scope, race-safe file publication, safe path validation and account-authorized
  bridge reads, removal/GC; do not assume files outside the app belong to it.
- [ ] Android: align verified native playback-cache copies and leases with local
  manifest/reference rules, retain background service/lock-screen/reattach,
  prevent stale-account native handles. Verify actual platform storage/persistence
  boundaries; do not claim independent browser profiles or devices share bytes.
- [ ] Migrate existing verified downloads non-destructively: stage and verify new
  references, preserve old schema/files until commit and compatibility checks;
  support restart/retry/idempotence, rollback/read compatibility and explicit
  repair if corrupt/unproven. No mass redownload, no delete-on-logout. Reclaim
  old copies only after proof and applicable migration/rollback safeguards.
- [ ] Implement logical deletion per account, physical deletion only after final
  reference/reader ends. Keep automatic-download policy and UI semantics. Document
  uninstall/clear-data behavior separately per OS/PWA/external folder; don't claim
  an installer can delete all browser data or user-selected files automatically.

### 7C. Mandatory acceptance scenario

- [ ] On one storage scope, A downloads 100 distinct songs, B independently
  downloads 80 with 60 shared exact authorized representations. Expect 100 and
  80 own manifests, 120 physical copies (not 180); 60 avoid a second audio
  transfer where identity proof exists. Measure actual transfer/bytes, including
  verified integrity checks and any required metadata requests.
- [ ] Check differing qualities/epochs/servers, unauthorized account, concurrent
  tabs/jobs, storage quota, corrupted or missing file, validation failure, canceled
  and partial transfer, restart/upgrade, offline seek/playback, account switch,
  sign-out and actual installed-app removal/clear-data. A can delete its logical
  references without breaking B; last-reference cleanup waits for active playback.
  Existing collection order/duplicates, Downloaded badge truth and network cost
  gates remain intact; no degraded quality substituted for a lossless request.

**Exit:** end-to-end authorization, crash recovery, migration and reuse verified
independently on W/PWA, D and A. Native tests are release gates, not inferred from web tests.

## 10. Phase 8 — regression, integration and release gates

For each phase, record: contract IDs, problem/intent and evidence, modified files,
API/schema/settings changes, preserved behavior, before/after measurements where
applicable, and tests by platform. Use **Pass/Fail/Blocked/Not tested/N/A**; an
untested native path does not inherit a browser pass. Compound scenario after
integration: listening admin imports/plays a private playlist, shuffles, changes
privacy, plays in background, reconnects/handoffs, downloads on another account,
and removes one account's references while preserving the other. Also test real
failure/retry and no active-audio interruption during Home refresh.

Run relevant suites per phase and the complete suites before release:

```powershell
cargo test --locked --manifest-path server-rust/Cargo.toml
npm test --prefix webapp -- --watchAll=false --runInBand
node webapp/node_modules/typescript/bin/tsc --noEmit -p webapp/tsconfig.json
npm run build --prefix webapp
npm run test:acceptance:types
npm run test:acceptance
npm run test:touch --prefix webapp
npm test --prefix Desktop-App
npm run validate --prefix Desktop-App
```

Use the [acceptance suite](../tests/acceptance/README.md) with isolated fixtures;
follow Android/Desktop build/device instructions, preserving signed upgrade
compatibility. Verify W/D/A handoff both directions where supported, physical
Android screen lock/Recents/background and native notification, Windows minimize/
close-to-tray/playback and actual Quit, offline and actual gateway reconnect;
Cast hardware where touched. Test a real previous-version database/download/queue
upgrade in an isolated copy. No release on unknown destructive migration risk.

Stage independently: Home/performance and admin boundary, taste/recommendations,
opt-in shuffle, normalization and opt-in adaptation, then offline storage migration.
Keep old/new-compatible reads and explicitly chosen modes until safe rollout.
Rollback feature enablement without discarding history, downloads, playlists,
queue state or user preferences. Update subsystem docs and mark the related
contract verification evidence at the end of each phase; no claim that an approved
direction is shipped until the implementation and relevant regression checks pass.

## 11. Product decisions to confirm at their implementation gates

| Decision | Recommended starting point | Needed before |
| --- | --- | --- |
| Shuffle mode migration | New adaptive mode after experiments; preserve existing random selection and saved old-mode behavior until explicitly approved. Fewer Repeats separate. | 4B default/UI migration |
| Listening phase weights | Approximately 30 days of recent qualified history, 7–14 day decay half-life trials and weaker long-term baseline; tune repetition/diversity with measured simulations. | 4B broad enablement |
| Recommendations inside playlist | Off; independent existing autoplay continues only after eligible queue end. Optional interleaving is not in this scope. | Only if a new interleaving feature is requested |
| Auto Adjust Quality | Off by default; Direct cannot be transcoded; actual quality shown, recovery toward selected ceiling. Tune hysteresis with measured buffering. | 6 adaptive enablement |
| Last.fm/ListenBrainz in Private Listening | Retain current opt-in behavior, no silent external delivery-policy change. | Separate user-approved privacy change |
| Legacy ratings | Remove cluttering presentation only if present/approved; preserve legacy history/API/export. | Any destructive deprecation/migration |
| Performance | Section 2 proposed p95 budgets with real workload baselines; separate external latency budget. | Claiming a measured SLA |

**First task to execute:** phase 0 baseline and the Home/Discover measurement
split. Finish current compact Home/Mix verification before adding new playback
features; open one targeted implementation task at a time based on evidence.
