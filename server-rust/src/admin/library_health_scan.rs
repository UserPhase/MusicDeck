//! # Admin Library Health Scanner & Orphan Pruning Service (`admin::library_health_scan`)
//!
//! Ports `server/src/services/library/libraryHealthScanService.ts`:
//! - [`LibraryHealthScanState`] (`idle | running | completed | failed`)
//! - [`LibraryHealthScanPhase`] (`listing | catalog | records | pruning`)
//! - [`LibraryHealthPruneResult`], [`LibraryHealthReportSummary`], [`LibraryHealthReport`],
//!   [`LibraryHealthScanStatus`], and [`LibraryHealthScanBusy`]
//! - [`LibraryHealthScanService`]:
//!   - Runs catalog auditing (`audit_catalog`), orphaned track detection (`find_orphaned_tracks`),
//!     and dangling reference counting (`count_dangling_references`) off the request path
//!   - `start_prune`: Re-lists the library first and prunes only orphaned `library_items`
//!     confirmed absent by the fresh listing while preserving tracks referenced by `playlist_items`

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};

use chrono::Utc;
use nanoid::nanoid;
use serde::{Deserialize, Serialize};
use sqlx::Row;

use crate::catalog::CatalogService;
use crate::db::DbPool;
use crate::profile::{
    LibraryHealthIssue, LibraryHealthIssueType, audit_catalog, count_issues,
};
use crate::providers::{BackendRegistry, ProviderError};

/// Maximum issues included in a [`LibraryHealthReport`] (`500`).
pub const HEALTH_REPORT_ISSUE_LIMIT: usize = 500;

/// Lifecycle state of an admin library health scan (`LibraryHealthScanState`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LibraryHealthScanState {
    Idle,
    Running,
    Completed,
    Failed,
}

/// Active phase of a running library health scan (`LibraryHealthScanPhase`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LibraryHealthScanPhase {
    Listing,
    Catalog,
    Records,
    Pruning,
}

/// Summary of an orphan-track pruning pass (`LibraryHealthPruneResult`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryHealthPruneResult {
    pub pruned_tracks: usize,
    pub kept_in_playlists: usize,
    pub removed_favorites: usize,
    pub removed_ratings: usize,
    pub skipped_reason: Option<String>,
}

/// Quantitative summary inside a [`LibraryHealthReport`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryHealthReportSummary {
    pub albums: usize,
    pub tracks: usize,
    pub artists: usize,
    pub track_records: usize,
    pub missing_artwork: usize,
    pub metadata_issues: usize,
    pub duplicates: usize,
    pub unavailable: usize,
    pub incomplete_albums: usize,
    pub sync_mismatches: usize,
    pub orphaned_tracks: usize,
    pub dangling_references: usize,
}

/// Completed library health report (`LibraryHealthReport`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryHealthReport {
    pub completed_at: String,
    pub degraded: bool,
    pub summary: LibraryHealthReportSummary,
    pub issues: Vec<LibraryHealthIssue>,
    pub issue_total: usize,
    pub prune: Option<LibraryHealthPruneResult>,
}

/// Pollable status snapshot returned by `GET /api/admin/library/health/scan`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryHealthScanStatus {
    pub id: Option<String>,
    pub state: LibraryHealthScanState,
    pub phase: Option<LibraryHealthScanPhase>,
    pub processed: usize,
    pub total: usize,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub error: Option<String>,
    pub warnings: Vec<String>,
    pub stale_reason: Option<String>,
    pub report: Option<LibraryHealthReport>,
}

impl Default for LibraryHealthScanStatus {
    fn default() -> Self {
        Self {
            id: None,
            state: LibraryHealthScanState::Idle,
            phase: None,
            processed: 0,
            total: 0,
            started_at: None,
            finished_at: None,
            error: None,
            warnings: Vec::new(),
            stale_reason: None,
            report: None,
        }
    }
}

/// Error returned when a health check or prune pass is requested while another is already running.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("A library health check is already running. Wait for it to finish first.")]
pub struct LibraryHealthScanBusy;

/// Background service executing admin library health scans and orphan track pruning.
#[derive(Clone)]
pub struct LibraryHealthScanService {
    db: Option<DbPool>,
    backends: BackendRegistry,
    status: Arc<RwLock<LibraryHealthScanStatus>>,
    running: Arc<AtomicBool>,
}

impl std::fmt::Debug for LibraryHealthScanService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LibraryHealthScanService")
            .field("running", &self.running.load(Ordering::Relaxed))
            .finish()
    }
}

impl LibraryHealthScanService {
    /// Creates a new [`LibraryHealthScanService`].
    #[must_use]
    pub fn new(db: Option<DbPool>, backends: BackendRegistry) -> Self {
        Self {
            db,
            backends,
            status: Arc::new(RwLock::new(LibraryHealthScanStatus::default())),
            running: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Returns a snapshot of the current [`LibraryHealthScanStatus`].
    #[must_use]
    pub fn status(&self) -> LibraryHealthScanStatus {
        self.status
            .read()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    /// Starts a background library health scan, or returns `(false, status)` if one is already running.
    pub fn start(&self) -> (bool, LibraryHealthScanStatus) {
        if self
            .running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return (false, self.status());
        }
        self.launch(false);
        (true, self.status())
    }

    /// Starts a fresh scan + orphan-pruning pass, returning [`LibraryHealthScanBusy`] if a scan is already running.
    pub fn start_prune(&self) -> Result<LibraryHealthScanStatus, LibraryHealthScanBusy> {
        if self
            .running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err(LibraryHealthScanBusy);
        }
        self.launch(true);
        Ok(self.status())
    }

    /// Requests a rescan from the primary media server, then marks the current report as stale.
    pub async fn request_artwork_rescan(&self) -> Result<LibraryHealthScanStatus, ProviderError> {
        let backend = self.backends.get_primary()?;
        backend.provider.request_library_rescan().await?;

        if let Ok(mut guard) = self.status.write() {
            if guard.report.is_some() {
                guard.stale_reason = Some(String::from(
                    "A media server rescan was requested. Run the health check again once it finishes.",
                ));
            }
        }
        Ok(self.status())
    }

    fn launch(&self, prune: bool) {
        let id = format!("health_{}", nanoid!(16));
        let now = Utc::now().to_rfc3339();

        if let Ok(mut guard) = self.status.write() {
            let prev_report = guard.report.clone();
            let prev_stale = guard.stale_reason.clone();
            *guard = LibraryHealthScanStatus {
                id: Some(id.clone()),
                state: LibraryHealthScanState::Running,
                phase: Some(LibraryHealthScanPhase::Listing),
                processed: 0,
                total: 0,
                started_at: Some(now),
                finished_at: None,
                error: None,
                warnings: Vec::new(),
                stale_reason: prev_stale,
                report: prev_report,
            };
        }

        let svc = self.clone();
        tokio::spawn(async move {
            svc.execute_scan(&id, prune).await;
            svc.running.store(false, Ordering::Release);
        });
    }

    async fn execute_scan(&self, run_id: &str, prune: bool) {
        let Some(pool) = &self.db else {
            if let Ok(mut guard) = self.status.write() {
                guard.state = LibraryHealthScanState::Failed;
                guard.phase = None;
                guard.finished_at = Some(Utc::now().to_rfc3339());
                guard.error = Some(String::from("Database is unavailable"));
            }
            return;
        };

        let catalog = CatalogService::from_pool(pool.clone(), self.backends.clone());
        let (tracks_res, albums_res, artists_res) = tokio::join!(
            catalog.list_tracks(),
            catalog.list_albums(Some(10_000)),
            catalog.list_artists()
        );
        let albums_res = albums_res.unwrap_or(crate::catalog::CatalogListResult {
            items: Vec::new(),
            degraded: true,
        });
        let artists_res = artists_res.unwrap_or(crate::catalog::CatalogListResult {
            items: Vec::new(),
            degraded: true,
        });

        let degraded = tracks_res.degraded || albums_res.degraded || artists_res.degraded;
        let mut warnings = Vec::new();
        if degraded {
            warnings.push(String::from(
                "Some media servers did not respond. Their records were not checked for orphans.",
            ));
        }

        let track_record_count: usize = sqlx::query(
            "SELECT COUNT(*) AS count FROM library_items WHERE type = 'track'",
        )
        .fetch_optional(pool.inner())
        .await
        .ok()
        .flatten()
        .and_then(|r| r.try_get::<i64, _>("count").ok())
        .unwrap_or(0)
        .max(0) as usize;

        let catalog_work = tracks_res.items.len() * 2 + albums_res.items.len();
        let total_work = catalog_work + track_record_count;

        if let Ok(mut guard) = self.status.write() {
            if guard.id.as_deref() == Some(run_id) {
                guard.phase = Some(LibraryHealthScanPhase::Catalog);
                guard.total = total_work;
                guard.warnings.clone_from(&warnings);
            }
        }

        let albums_complete = !albums_res.degraded && albums_res.items.len() < 10_000;
        let mut catalog_issues = audit_catalog(&tracks_res.items, &albums_res.items, albums_complete);

        if let Ok(mut guard) = self.status.write() {
            if guard.id.as_deref() == Some(run_id) {
                guard.phase = Some(LibraryHealthScanPhase::Records);
                guard.processed = catalog_work;
            }
        }

        let listed_track_ids: HashSet<String> =
            tracks_res.items.iter().map(|t| t.item.id.clone()).collect();
        let listed_connections: HashSet<String> = self
            .backends
            .list()
            .into_iter()
            .filter(|b| b.enabled)
            .map(|b| b.connection_id)
            .collect();

        let mut orphans = self
            .find_orphaned_tracks(pool, &listed_track_ids, &listed_connections)
            .await;

        let prune_summary = if prune {
            if let Ok(mut guard) = self.status.write() {
                if guard.id.as_deref() == Some(run_id) {
                    guard.phase = Some(LibraryHealthScanPhase::Pruning);
                }
            }
            if degraded {
                Some(LibraryHealthPruneResult {
                    skipped_reason: Some(String::from(
                        "Pruning was skipped because a media server did not respond. Nothing was removed.",
                    )),
                    ..LibraryHealthPruneResult::default()
                })
            } else {
                let (summary, kept) = match self.prune_tracks(pool, &orphans).await {
                    Ok(result) => result,
                    Err(error) => {
                        tracing::warn!(%error, "Could not prune orphaned tracks");
                        if let Ok(mut guard) = self.status.write() {
                            if guard.id.as_deref() == Some(run_id) {
                                guard.state = LibraryHealthScanState::Failed;
                                guard.phase = None;
                                guard.finished_at = Some(Utc::now().to_rfc3339());
                                guard.error = Some(String::from(
                                    "Could not prune orphaned tracks. Run the prune again to retry.",
                                ));
                            }
                        }
                        return;
                    }
                };
                orphans = kept;
                Some(summary)
            }
        } else {
            None
        };

        let counts = count_issues(&catalog_issues);
        let orphan_count = orphans.len();

        for orphan_id in orphans.into_iter().take(HEALTH_REPORT_ISSUE_LIMIT) {
            catalog_issues.push(LibraryHealthIssue {
                issue_type: LibraryHealthIssueType::OrphanedTrack,
                item_type: String::from("track"),
                item_id: orphan_id,
                title: String::from("Unknown track"),
                detail: String::from(
                    "MusicDeck still has a record for this track, but the media server no longer lists it",
                ),
            });
        }

        let dangling = self.count_dangling_references(pool).await;
        let finished_at = Utc::now().to_rfc3339();
        let pruned_count = prune_summary.as_ref().map_or(0, |p| p.pruned_tracks);
        let issue_total = catalog_issues.len();
        catalog_issues.truncate(HEALTH_REPORT_ISSUE_LIMIT);

        let report = LibraryHealthReport {
            completed_at: finished_at.clone(),
            degraded,
            summary: LibraryHealthReportSummary {
                albums: albums_res.items.len(),
                tracks: tracks_res.items.len(),
                artists: artists_res.items.len(),
                track_records: track_record_count.saturating_sub(pruned_count),
                missing_artwork: counts.missing_artwork,
                metadata_issues: counts.metadata_issues,
                duplicates: counts.duplicates,
                unavailable: counts.unavailable,
                incomplete_albums: counts.incomplete_albums,
                sync_mismatches: counts.sync_mismatches,
                orphaned_tracks: orphan_count,
                dangling_references: dangling,
            },
            issues: catalog_issues,
            issue_total,
            prune: prune_summary,
        };

        if let Ok(mut guard) = self.status.write() {
            if guard.id.as_deref() == Some(run_id) {
                guard.state = LibraryHealthScanState::Completed;
                guard.phase = None;
                guard.processed = total_work;
                guard.finished_at = Some(finished_at);
                guard.stale_reason = None;
                guard.report = Some(report);
            }
        }
    }

    async fn find_orphaned_tracks(
        &self,
        pool: &DbPool,
        listed: &HashSet<String>,
        listed_connections: &HashSet<String>,
    ) -> Vec<String> {
        let rows = sqlx::query(
            r"
            SELECT i.id AS id, s.connection_id AS connection_id
            FROM library_items i
            LEFT JOIN library_item_sources s ON s.library_item_id = i.id AND s.item_type = 'track'
            WHERE i.type = 'track'
            ",
        )
        .fetch_all(pool.inner())
        .await
        .unwrap_or_default();

        let mut judged: HashMap<String, bool> = HashMap::new();
        for row in rows {
            let Ok(id) = row.try_get::<String, _>("id") else {
                continue;
            };
            if listed.contains(&id) {
                continue;
            }
            let conn_id: Option<String> = row.try_get("connection_id").ok();
            let verifiable = conn_id
                .as_ref()
                .is_none_or(|cid| listed_connections.contains(cid));
            let prev = judged.get(&id).copied().unwrap_or(true);
            judged.insert(id, prev && verifiable);
        }

        let mut orphans: Vec<String> = judged
            .into_iter()
            .filter_map(|(id, verifiable)| verifiable.then_some(id))
            .collect();
        orphans.sort();
        orphans
    }

    async fn prune_tracks(
        &self,
        pool: &DbPool,
        orphans: &[String],
    ) -> Result<(LibraryHealthPruneResult, Vec<String>), sqlx::Error> {
        let mut summary = LibraryHealthPruneResult::default();
        let mut kept = Vec::new();
        if orphans.is_empty() {
            return Ok((summary, kept));
        }

        for chunk in orphans.chunks(400) {
            let mut tx = pool.inner().begin().await?;
            let placeholders = vec!["?"; chunk.len()].join(",");
            let pl_sql = format!(
                "SELECT DISTINCT library_track_id FROM playlist_items WHERE library_track_id IN ({placeholders});"
            );
            let mut pl_q = sqlx::query_scalar::<_, String>(&pl_sql);
            for id in chunk {
                pl_q = pl_q.bind(id);
            }
            let in_playlists: HashSet<String> = pl_q.fetch_all(&mut *tx).await?.into_iter().collect();

            let mut to_delete: Vec<&String> = Vec::with_capacity(chunk.len());
            for id in chunk {
                if in_playlists.contains(id) {
                    summary.kept_in_playlists += 1;
                    kept.push(id.clone());
                } else {
                    to_delete.push(id);
                }
            }

            if !to_delete.is_empty() {
                let del_ph = vec!["?"; to_delete.len()].join(",");

                let fav_sql = format!("DELETE FROM favorites WHERE track_id IN ({del_ph});");
                let mut q1 = sqlx::query(&fav_sql);
                for id in &to_delete {
                    q1 = q1.bind(*id);
                }
                let fav_del = q1.execute(&mut *tx).await?.rows_affected() as usize;

                let mfav_sql = format!(
                    "DELETE FROM media_favorites WHERE item_type = 'track' AND item_id IN ({del_ph});"
                );
                let mut q2 = sqlx::query(&mfav_sql);
                for id in &to_delete {
                    q2 = q2.bind(*id);
                }
                let mfav_del = q2.execute(&mut *tx).await?.rows_affected() as usize;

                let rat_sql = format!(
                    "DELETE FROM media_ratings WHERE item_type = 'track' AND item_id IN ({del_ph});"
                );
                let mut q3 = sqlx::query(&rat_sql);
                for id in &to_delete {
                    q3 = q3.bind(*id);
                }
                let rat_del = q3.execute(&mut *tx).await?.rows_affected() as usize;

                let item_sql = format!(
                    "DELETE FROM library_items WHERE type = 'track' AND id IN ({del_ph});"
                );
                let mut q4 = sqlx::query(&item_sql);
                for id in &to_delete {
                    q4 = q4.bind(*id);
                }
                let pruned = q4.execute(&mut *tx).await?.rows_affected() as usize;

                summary.removed_favorites += fav_del + mfav_del;
                summary.removed_ratings += rat_del;
                summary.pruned_tracks += pruned;
            }

            tx.commit().await?;
        }

        Ok((summary, kept))
    }

    async fn count_dangling_references(&self, pool: &DbPool) -> usize {
        let row = sqlx::query(
            r"
            SELECT
                (SELECT COUNT(*) FROM favorites f
                    WHERE NOT EXISTS (SELECT 1 FROM library_items i WHERE i.id = f.track_id)) +
                (SELECT COUNT(*) FROM media_favorites m
                    WHERE m.item_type IN ('track', 'album', 'artist')
                      AND NOT EXISTS (SELECT 1 FROM library_items i WHERE i.id = m.item_id)) +
                (SELECT COUNT(*) FROM media_ratings r
                    WHERE r.item_type IN ('track', 'album', 'artist')
                      AND NOT EXISTS (SELECT 1 FROM library_items i WHERE i.id = r.item_id)) AS count
            ",
        )
        .fetch_optional(pool.inner())
        .await
        .ok()
        .flatten();

        row.and_then(|r| r.try_get::<i64, _>("count").ok())
            .unwrap_or(0)
            .max(0) as usize
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, Router, http::StatusCode, response::IntoResponse};
    use crate::config::NavidromeConfig;
    use crate::db::run_migrations;
    use crate::providers::{NavidromeClient, RegisteredProvider};
    use serde_json::json;
    use std::time::Duration;
    use tokio::task::JoinHandle;

    async fn navidrome_fixture(status: StatusCode) -> (BackendRegistry, JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let provider = NavidromeClient::new(NavidromeConfig {
            url: format!("http://{}", listener.local_addr().unwrap()),
            username: "fixture".into(),
            password: "fixture".into(),
        })
        .unwrap();
        let server = tokio::spawn(async move {
            let router = Router::new().fallback(move || async move {
                if !status.is_success() {
                    return status.into_response();
                }
                Json(json!({ "subsonic-response": {
                    "status": "ok",
                    "albumList2": { "album": [] },
                    "artists": { "index": [] },
                } }))
                .into_response()
            });
            axum::serve(listener, router).await.unwrap();
        });
        let backends = BackendRegistry::new(vec![RegisteredProvider {
            connection_id: "nav".into(),
            provider_type: "navidrome".into(),
            name: "Navidrome".into(),
            enabled: true,
            provider: Arc::new(provider),
        }]);
        (backends, server)
    }

    async fn prune_and_wait(service: &LibraryHealthScanService) -> LibraryHealthScanStatus {
        service.start_prune().unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            while service.running.load(Ordering::Acquire) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("prune finished");
        service.status()
    }

    #[tokio::test]
    async fn failed_orphan_deletion_rolls_back_prune_and_can_be_retried() {
        let pool = DbPool::connect_memory().await.unwrap();
        run_migrations(&pool, None).await.unwrap();
        sqlx::raw_sql(
            "
            INSERT INTO roles (name, description) VALUES ('user', 'Listener');
            INSERT INTO users (id, username, password_hash, display_name, role, created_at, updated_at)
            VALUES ('listener', 'listener', 'unused', 'Listener', 'user', '2026-01-01', '2026-01-01');
            INSERT INTO library_items (id, type, created_at, updated_at)
            VALUES ('md_1', 'track', '2026-01-01', '2026-01-01'),
                   ('md_2', 'track', '2026-01-01', '2026-01-01');
            INSERT INTO library_item_sources
                (library_item_id, item_type, connection_id, provider_item_id, created_at)
            VALUES ('md_1', 'track', 'nav', 'song-1', '2026-01-01'),
                   ('md_2', 'track', 'nav', 'song-2', '2026-01-01');
            INSERT INTO favorites (user_id, track_id, created_at)
            VALUES ('listener', 'md_1', '2026-01-01'), ('listener', 'md_2', '2026-01-01');
            INSERT INTO media_favorites (user_id, item_type, item_id, created_at)
            VALUES ('listener', 'track', 'md_2', '2026-01-01');
            INSERT INTO media_ratings (user_id, item_type, item_id, rating, created_at, updated_at)
            VALUES ('listener', 'track', 'md_2', 4, '2026-01-01', '2026-01-01');
            CREATE TRIGGER reject_orphan_delete BEFORE DELETE ON library_items WHEN OLD.id = 'md_2'
            BEGIN SELECT RAISE(ABORT, 'fixture rejected track deletion'); END;
            ",
        )
        .execute(pool.inner())
        .await
        .unwrap();
        let (backends, server) = navidrome_fixture(StatusCode::OK).await;
        let service = LibraryHealthScanService::new(Some(pool.clone()), backends);

        let failed = prune_and_wait(&service).await;
        assert_eq!(failed.state, LibraryHealthScanState::Failed);
        assert!(failed.finished_at.is_some());
        assert!(failed.error.as_deref().unwrap().contains("Could not prune"));
        assert!(failed.report.is_none());
        let counts = sqlx::query_as::<_, (i64, i64, i64, i64)>(
            "SELECT (SELECT COUNT(*) FROM library_items), (SELECT COUNT(*) FROM favorites),
                    (SELECT COUNT(*) FROM media_favorites), (SELECT COUNT(*) FROM media_ratings)",
        )
        .fetch_one(pool.inner())
        .await
        .unwrap();
        assert_eq!(counts, (2, 2, 1, 1));

        sqlx::query("DROP TRIGGER reject_orphan_delete")
            .execute(pool.inner())
            .await
            .unwrap();
        let completed = prune_and_wait(&service).await;
        assert_eq!(completed.state, LibraryHealthScanState::Completed);
        assert_eq!(
            completed.report.unwrap().prune.unwrap(),
            LibraryHealthPruneResult {
                pruned_tracks: 2,
                removed_favorites: 3,
                removed_ratings: 1,
                ..LibraryHealthPruneResult::default()
            }
        );
        server.abort();
    }

    #[tokio::test]
    async fn degraded_prune_preserves_tracks_from_an_unavailable_provider() {
        let pool = DbPool::connect_memory().await.unwrap();
        run_migrations(&pool, None).await.unwrap();
        sqlx::raw_sql(
            "INSERT INTO library_items (id, type, created_at, updated_at)
             VALUES ('md_old', 'track', '2026-01-01', '2026-01-01');
             INSERT INTO library_item_sources
                 (library_item_id, item_type, connection_id, provider_item_id, created_at)
             VALUES ('md_old', 'track', 'nav', 'song', '2026-01-01');",
        )
        .execute(pool.inner())
        .await
        .unwrap();
        let (backends, server) = navidrome_fixture(StatusCode::SERVICE_UNAVAILABLE).await;
        let service = LibraryHealthScanService::new(Some(pool.clone()), backends);
        let completed = prune_and_wait(&service).await;
        assert_eq!(completed.state, LibraryHealthScanState::Completed);
        let report = completed.report.unwrap();
        assert!(report.degraded);
        let prune = report.prune.unwrap();
        assert_eq!(prune.pruned_tracks, 0);
        assert!(prune.skipped_reason.is_some());
        let count =
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM library_items WHERE id = 'md_old'")
                .fetch_one(pool.inner())
                .await
                .unwrap();
        assert_eq!(count, 1);
        server.abort();
    }
}
