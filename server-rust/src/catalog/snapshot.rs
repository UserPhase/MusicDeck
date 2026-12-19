//! Shared, immutable catalog windows for the paged library endpoints.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, RwLock as StdRwLock, Weak};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use serde::Deserialize;
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};
use tokio::sync::{Mutex, Notify};

use super::{Available, CatalogListResult, CatalogService};
use super::track_dedup::TrackDedup;
use crate::db::DbPool;
use crate::playlists::smart::{SmartPlaylistError, SmartPlaylistEvaluator};
use crate::providers::{Album, Artist, ProviderError, Track};

const WINDOW_TTL: Duration = Duration::from_secs(300);
const DEGRADED_WINDOW_TTL: Duration = Duration::from_secs(10);
const STALE_WHILE_REVALIDATE_TTL: Duration = Duration::from_secs(600);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum LibraryTrackSort {
    #[default]
    Custom,
    TitleAsc,
    TitleDesc,
    AlbumAsc,
    AlbumDesc,
    DurationAsc,
    DurationDesc,
}

pub(crate) fn library_search_text(value: &str) -> String {
    value.nfkd().filter(|character| !is_combining_mark(*character)).flat_map(char::to_lowercase).collect()
}

#[derive(Debug)]
pub(crate) struct CatalogSnapshot<T> {
    pub items: Arc<Vec<Available<T>>>,
    pub revision: String,
    pub degraded: bool,
    fresh_until: Instant,
    stale_until: Instant,
    track_grid: Arc<OnceLock<(Vec<usize>, String)>>,
    track_search: Arc<OnceLock<Vec<String>>>,
    recording_matcher: Arc<OnceLock<crate::catalog::merge::TrackRecordingMatcher>>,
}

impl<T> CatalogSnapshot<T> {
    fn new(mut result: CatalogListResult<T>, id: impl Fn(&T) -> &str) -> Self {
        let mut seen = HashSet::new();
        result
            .items
            .retain(|entry| seen.insert(id(&entry.item).to_owned()));
        let revision = catalog_revision(
            result.items.iter().map(|entry| id(&entry.item)),
            result.degraded,
        );
        let now = Instant::now();
        let fresh_ttl = if result.degraded {
            DEGRADED_WINDOW_TTL
        } else {
            WINDOW_TTL
        };
        let stale_ttl = if result.degraded {
            DEGRADED_WINDOW_TTL
        } else {
            WINDOW_TTL + STALE_WHILE_REVALIDATE_TTL
        };
        Self {
            items: Arc::new(result.items),
            revision,
            degraded: result.degraded,
            fresh_until: now + fresh_ttl,
            stale_until: now + stale_ttl,
            track_grid: Arc::new(OnceLock::new()),
            track_search: Arc::new(OnceLock::new()),
            recording_matcher: Arc::new(OnceLock::new()),
        }
    }

    fn as_degraded(&self, now: Instant) -> Arc<Self> {
        Arc::new(Self {
            items: Arc::clone(&self.items),
            revision: self.revision.clone(),
            degraded: true,
            fresh_until: now + DEGRADED_WINDOW_TTL,
            stale_until: now + DEGRADED_WINDOW_TTL,
            track_grid: Arc::clone(&self.track_grid),
            track_search: Arc::clone(&self.track_search),
            recording_matcher: Arc::clone(&self.recording_matcher),
        })
    }
}

impl CatalogSnapshot<Track> {
    pub(crate) fn recording_matcher(&self) -> &crate::catalog::merge::TrackRecordingMatcher {
        self.recording_matcher.get_or_init(|| {
            crate::catalog::merge::TrackRecordingMatcher::new(
                self.items.iter().map(|track| &track.item),
            )
        })
    }
    pub(crate) fn track_search(&self) -> &[String] {
        self.track_search.get_or_init(|| self.items.iter().map(|track| {
            let item = &track.item;
            library_search_text(&format!("{} {} {} {}", item.title, item.artist_name, item.album_name,
                item.genres.as_deref().unwrap_or_default().join(" ")))
        }).collect())
    }

    pub(crate) fn unique_tracks(&self) -> (impl ExactSizeIterator<Item = &Available<Track>>, &str) {
        let (indices, revision) = self.track_grid.get_or_init(|| {
            let mut seen = TrackDedup::default();
            let indices: Vec<_> = self.items.iter().enumerate()
                .filter_map(|(index, track)| seen.insert_track(&track.item).then_some(index))
                .collect();
            let revision = catalog_revision(indices.iter().map(|&index| self.items[index].item.id.as_str()), self.degraded);
            (indices, revision)
        });
        (indices.iter().map(|&index| &self.items[index]), revision)
    }
}

// Hash the entire ordered window before slicing it. Identical refreshes retain the same revision.
pub(crate) fn catalog_revision<'a>(
    ids: impl IntoIterator<Item = &'a str>,
    degraded: bool,
) -> String {
    let mut hash = Sha256::new();
    hash.update([u8::from(degraded)]);
    for id in ids {
        hash.update(id.len().to_be_bytes());
        hash.update(id.as_bytes());
    }
    format!("{:x}", hash.finalize())
}

#[derive(Debug)]
struct SnapshotSlot<T> {
    cache: StdRwLock<Option<Arc<CatalogSnapshot<T>>>>,
    retry_after: StdRwLock<Option<Instant>>,
    refresh_lock: Mutex<()>,
    generation: AtomicU64,
    refreshing: AtomicBool,
}

impl<T> Default for SnapshotSlot<T> {
    fn default() -> Self {
        Self {
            cache: StdRwLock::new(None),
            retry_after: StdRwLock::new(None),
            refresh_lock: Mutex::new(()),
            generation: AtomicU64::new(0),
            refreshing: AtomicBool::new(false),
        }
    }
}

struct RefreshGuard<'a>(&'a AtomicBool);

impl Drop for RefreshGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

impl<T: Send + Sync + 'static> SnapshotSlot<T> {
    fn cached(&self) -> Option<Arc<CatalogSnapshot<T>>> {
        self.cache.read().ok()?.clone()
    }

    fn in_failure_backoff(&self, now: Instant) -> bool {
        self.retry_after
            .read()
            .ok()
            .and_then(|g| *g)
            .is_some_and(|until| now < until)
    }

    fn set_failure_backoff(&self, until: Option<Instant>) {
        if let Ok(mut guard) = self.retry_after.write() {
            *guard = until;
        }
    }

    async fn invalidate(&self) {
        self.generation.fetch_add(1, Ordering::AcqRel);
        if let Ok(mut guard) = self.cache.write() {
            *guard = None;
        }
        self.set_failure_backoff(None);
    }

    async fn get_or_load<F, Fut>(
        slot: &Arc<Self>,
        fetch: F,
        wait_for_fresh: bool,
    ) -> Result<Arc<CatalogSnapshot<T>>, ProviderError>
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = Result<CatalogSnapshot<T>, ProviderError>> + Send,
    {
        let now = Instant::now();
        if let Some(current) = slot.cached() {
            if now < current.fresh_until {
                return Ok(current);
            }
            if !wait_for_fresh && !current.degraded && now < current.stale_until {
                if !slot.in_failure_backoff(now)
                    && slot
                        .refreshing
                        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                        .is_ok()
                {
                    let bg_slot = Arc::clone(slot);
                    let expected_gen = bg_slot.generation.load(Ordering::Acquire);
                    let prev_non_empty = !current.items.is_empty();
                    tokio::spawn(async move {
                        let _guard = RefreshGuard(&bg_slot.refreshing);
                        // A background indexer may have obtained the fresh window
                        // while this task was waiting to be scheduled.
                        let _refresh_mutex = bg_slot.refresh_lock.lock().await;
                        if bg_slot.generation.load(Ordering::Acquire) != expected_gen
                            || bg_slot.cached().is_some_and(|snapshot| Instant::now() < snapshot.fresh_until)
                            || bg_slot.in_failure_backoff(Instant::now())
                        {
                            return;
                        }
                        match fetch().await {
                            Ok(fresh) => {
                                if fresh.degraded && fresh.items.is_empty() && prev_non_empty {
                                    bg_slot.set_failure_backoff(Some(
                                        Instant::now() + DEGRADED_WINDOW_TTL,
                                    ));
                                    return;
                                }
                                if let Ok(mut guard) = bg_slot.cache.write() {
                                    if bg_slot.generation.load(Ordering::Acquire) == expected_gen {
                                        *guard = Some(Arc::new(fresh));
                                        bg_slot.set_failure_backoff(None);
                                    }
                                }
                            }
                            Err(_) => {
                                bg_slot.set_failure_backoff(Some(
                                    Instant::now() + DEGRADED_WINDOW_TTL,
                                ));
                            }
                        }
                    });
                }
                return Ok(current);
            }

            // Past stale_until (or degraded cache): serve stale-if-error immediately if
            // another refresh is already in flight or we are in failure backoff, avoiding
            // stalling concurrent household listeners behind upstream fetches.
            if wait_for_fresh && slot.in_failure_backoff(now) {
                return Err(ProviderError::Upstream { provider: "Catalog", message: "Catalog refresh is backing off after a provider failure".into() });
            }
            if (!wait_for_fresh && slot.refreshing.load(Ordering::Acquire)) || slot.in_failure_backoff(now) {
                return Ok(current.as_degraded(now));
            }
        }

        let _refresh_mutex = slot.refresh_lock.lock().await;
        let now = Instant::now();
        let existing = slot.cached();
        if let Some(ref current) = existing {
            if now < current.fresh_until {
                return Ok(Arc::clone(current));
            }
            if slot.in_failure_backoff(now) {
                if wait_for_fresh {
                    return Err(ProviderError::Upstream { provider: "Catalog", message: "Catalog refresh is backing off after a provider failure".into() });
                }
                return Ok(current.as_degraded(now));
            }
        }

        let expected_gen = slot.generation.load(Ordering::Acquire);
        slot.refreshing.store(true, Ordering::Release);
        let _refresh_flag = RefreshGuard(&slot.refreshing);
        match fetch().await {
            Ok(fresh) => {
                let prev_non_empty = existing.as_ref().is_some_and(|c| !c.items.is_empty());
                if fresh.degraded && fresh.items.is_empty() && prev_non_empty {
                    slot.set_failure_backoff(Some(Instant::now() + DEGRADED_WINDOW_TTL));
                    return Ok(existing.unwrap().as_degraded(Instant::now()));
                }
                let next = Arc::new(fresh);
                if let Ok(mut guard) = slot.cache.write() {
                    if slot.generation.load(Ordering::Acquire) == expected_gen {
                        *guard = Some(Arc::clone(&next));
                        slot.set_failure_backoff(None);
                    }
                }
                Ok(next)
            }
            Err(err) => {
                slot.set_failure_backoff(Some(Instant::now() + DEGRADED_WINDOW_TTL));
                if !wait_for_fresh && let Some(stale) = existing {
                    return Ok(stale.as_degraded(Instant::now()));
                }
                Err(err)
            }
        }
    }
}

#[derive(Debug, Default)]
pub(crate) struct CatalogSnapshots {
    tracks: Arc<SnapshotSlot<Track>>,
    albums: Arc<SnapshotSlot<Album>>,
    artists: Arc<SnapshotSlot<Artist>>,
    smart_projection: Mutex<Option<Weak<CatalogSnapshot<Track>>>>,
    invalidated: Notify,
}

impl CatalogSnapshots {
    /// The last completed library window, available while playback continues.
    pub fn cached_tracks(&self) -> Option<Arc<CatalogSnapshot<Track>>> {
        self.tracks.cached()
    }

    pub async fn tracks(&self, catalog: &CatalogService) -> Arc<CatalogSnapshot<Track>> {
        self.load_tracks(catalog, false).await.unwrap_or_else(|_| Arc::new(CatalogSnapshot::new(
            CatalogListResult { items: Vec::new(), degraded: true },
            |track| &track.id,
        )))
    }

    async fn load_tracks(&self, catalog: &CatalogService, wait_for_fresh: bool) -> Result<Arc<CatalogSnapshot<Track>>, ProviderError> {
        let catalog = catalog.clone();
        SnapshotSlot::get_or_load(&self.tracks, move || {
            let catalog = catalog.clone();
            async move {
                let Some(result) = catalog.tracks_for_indexing().await else {
                    return Err(ProviderError::Upstream {
                        provider: "Catalog",
                        message: "Could not index library tracks because every enabled media server failed to list them.".into(),
                    });
                };
                Ok(CatalogSnapshot::new(result, |track| &track.id))
            }
        }, wait_for_fresh).await
    }

    /// Refresh the persisted smart-playlist projection from the same track window
    /// used by the library. Only the background worker and coordinated scans call
    /// this; normal reads never write the smart-playlist projection.
    pub(crate) async fn refresh_smart_projection(
        &self, db: &DbPool, catalog: &CatalogService, force: bool,
    ) -> Result<(usize, bool), SmartPlaylistError> {
        let mut projected = self.smart_projection.lock().await;
        if force {
            self.tracks.invalidate().await;
        }
        let generation = self.tracks.generation.load(Ordering::Acquire);
        let evaluator = SmartPlaylistEvaluator::new(db.clone());
        let snapshot = match self.load_tracks(catalog, true).await {
            Ok(snapshot) => snapshot,
            Err(error) => {
                evaluator.mark_catalog_degraded().await?;
                return Err(SmartPlaylistError::ServiceUnavailable(error.to_string()));
            }
        };
        if self.tracks.generation.load(Ordering::Acquire) != generation {
            return Err(SmartPlaylistError::ServiceUnavailable("Library changed during catalog indexing; retrying shortly.".into()));
        }
        // A recent successful scan and the scheduler may see the same immutable
        // window. Avoid doing the same SQLite writes twice.
        if projected.as_ref().and_then(Weak::upgrade).is_none_or(|previous| !Arc::ptr_eq(&previous, &snapshot)) {
            evaluator.replace_catalog_items(&snapshot.items, snapshot.degraded).await?;
            *projected = Some(Arc::downgrade(&snapshot));
        }
        Ok((snapshot.items.len(), snapshot.degraded))
    }

    pub(crate) async fn wait_for_invalidation(&self) {
        self.invalidated.notified().await;
    }

    pub async fn albums(
        &self,
        catalog: &CatalogService,
    ) -> Result<Arc<CatalogSnapshot<Album>>, ProviderError> {
        let catalog = catalog.clone();
        SnapshotSlot::get_or_load(&self.albums, move || {
            let catalog = catalog.clone();
            async move {
                Ok(CatalogSnapshot::new(
                    catalog.list_albums(None).await?,
                    |album| &album.id,
                ))
            }
        }, false)
        .await
    }

    pub async fn artists(
        &self,
        catalog: &CatalogService,
    ) -> Result<Arc<CatalogSnapshot<Artist>>, ProviderError> {
        let catalog = catalog.clone();
        SnapshotSlot::get_or_load(&self.artists, move || {
            let catalog = catalog.clone();
            async move {
                Ok(CatalogSnapshot::new(
                    catalog.list_artists().await?,
                    |artist| &artist.id,
                ))
            }
        }, false)
        .await
    }

    pub async fn invalidate(&self) {
        self.tracks.invalidate().await;
        self.albums.invalidate().await;
        self.artists.invalidate().await;
        self.invalidated.notify_one();
    }

    #[cfg(test)]
    pub(crate) async fn age_tracks_to_stale(&self) {
        if let Ok(mut guard) = self.tracks.cache.write() {
            if let Some(current) = guard.as_ref() {
                let now = Instant::now();
                *guard = Some(Arc::new(CatalogSnapshot {
                    items: Arc::clone(&current.items),
                    revision: current.revision.clone(),
                    degraded: current.degraded,
                    fresh_until: now - Duration::from_secs(1),
                    stale_until: now + Duration::from_secs(60),
                    track_grid: Arc::new(OnceLock::new()),
                    track_search: Arc::new(OnceLock::new()),
                    recording_matcher: Arc::new(OnceLock::new()),
                }));
            }
        }
    }
}
