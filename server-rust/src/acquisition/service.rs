//! # Automated Media Acquisition Coordinator & SSE Progress Broadcaster (`acquisition::service`)
//!
//! Ports:
//! - `server/src/domain/acquisition-limits.ts`:
//!   - [`AcquisitionLimits`] (`max_pending = 50`, `max_pending_per_user = 10`,
//!     `submissions_per_user = 20`, `submissions_global = 100`, `sse_per_user = 3`, `sse_global = 20`)
//!   - [`AcquisitionCapacityError`] (`429 Too Many Requests` with `Retry-After`)
//! - `server/src/domain/acquisition.ts`:
//!   - [`AcquisitionJobStatus`] (`queued | discovering | downloading | processing | importing | completed | failed | cancelled`)
//!   - [`AcquisitionJob`], [`AcquiredFileRecord`], [`AcquisitionCreateOptions`], [`AcquisitionJobError`]
//!   - [`AcquisitionService`]:
//!     - Persists jobs in `acquisition_jobs`
//!     - Enforces per-user and global pending job caps and sliding-window submission rate limits
//!     - Recovers interrupted (`discovering`, `downloading`, `processing`, `importing`) jobs on startup (`SERVER_RESTARTED`)
//!     - Broadcasts live `job.created`, `job.updated`, `job.progress`, `job.completed`, `job.failed`,
//!       and `job.cancelled` events via `tokio::sync::broadcast`

use std::path::Path;
use std::sync::Arc;

use chrono::Utc;
use nanoid::nanoid;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::Row;
use tokio::sync::broadcast;

use super::input::{AcquisitionKind, AcquisitionResult, DeezerTarget, Operand, ValidatedTarget};
use super::playlist_files::{
    AcquisitionLibrary, PublicationJournal, cleanup_staging, regular_library_file, staging_path,
};
use super::playlist_timeout::{POST_DOWNLOAD_TIMEOUT, PlaylistImportTimeout, within_phase};
use super::progress::{DownloadTelemetry, ProviderRetries, TrackIssue};
use super::repository::{ImportEntry, download_manifest};
use super::resume;
use crate::acquisition::spotdl::{
    AcquisitionProgress, SpotDLDownloaderAdapter, TrackImportRequest, scan_downloaded_audio_files,
};
use crate::config::AppConfig;
use crate::db::DbPool;
use crate::providers::BackendRegistry;
use crate::registry::SourceCandidate;
use crate::tasks::{TaskError, TaskManager, TaskProgressPatch, TaskRunContext, TaskType};
use tokio::time::Instant;

pub use crate::config::AcquisitionLimits;

/// Error returned when pending acquisition queues or rate limits are saturated.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("Acquisition capacity temporarily unavailable; retry later")]
pub struct AcquisitionCapacityError {
    pub retry_after: u64,
}

impl AcquisitionCapacityError {
    /// Creates a new [`AcquisitionCapacityError`].
    #[must_use]
    pub const fn new(retry_after: u64) -> Self {
        Self { retry_after }
    }
}

/// Error returned when an acquisition job is missing or not in a retryable state.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AcquisitionJobError {
    #[error("Job not found")]
    NotFound,
    #[error("Only settled failed, cancelled, or partial jobs can be retried")]
    NotRetryable,
    #[error(transparent)]
    Capacity(#[from] AcquisitionCapacityError),
    #[error("Could not queue acquisition: {0}")]
    Storage(String),
}

impl AcquisitionJobError {
    /// Canonical error code (`"ACQUISITION_NOT_FOUND"` or `"ACQUISITION_NOT_RETRYABLE"`).
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::NotFound => "ACQUISITION_NOT_FOUND",
            Self::NotRetryable => "ACQUISITION_NOT_RETRYABLE",
            Self::Storage(_) => "ACQUISITION_STORAGE_ERROR",
            Self::Capacity(_) => "ACQUISITION_CAPACITY",
        }
    }
}

/// Lifecycle state of an [`AcquisitionJob`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AcquisitionJobStatus {
    Queued,
    Discovering,
    Downloading,
    Processing,
    Importing,
    Completed,
    Partial,
    Failed,
    Cancelled,
}

impl AcquisitionJobStatus {
    /// Canonical lowercase string representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Discovering => "discovering",
            Self::Downloading => "downloading",
            Self::Processing => "processing",
            Self::Importing => "importing",
            Self::Completed => "completed",
            Self::Partial => "partial",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    /// Parses a string into an [`AcquisitionJobStatus`].
    #[must_use]
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "queued" => Self::Queued,
            "discovering" => Self::Discovering,
            "downloading" => Self::Downloading,
            "processing" => Self::Processing,
            "importing" => Self::Importing,
            "completed" => Self::Completed,
            "partial" => Self::Partial,
            "cancelled" => Self::Cancelled,
            _ => Self::Failed,
        }
    }

    /// Returns `true` if the job is currently pending or active.
    #[must_use]
    pub const fn is_active(self) -> bool {
        matches!(
            self,
            Self::Queued
                | Self::Discovering
                | Self::Downloading
                | Self::Processing
                | Self::Importing
        )
    }
}

/// File entry recorded inside [`AcquisitionJob::files`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcquiredFileRecord {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_track_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    /// True when the job linked to an existing library file.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<crate::audio::tagger::AudioEncoding>,
    pub status: String,
}

/// Persisted acquisition job record (`AcquisitionJob`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcquisitionJob {
    pub id: String,
    pub user_id: String,
    pub status: AcquisitionJobStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_candidate_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_track_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_album_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_play: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed_bytes_per_second: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<AcquisitionProgress>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imported_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub downloaded_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub track_errors: Vec<TrackIssue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<AcquiredFileRecord>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
}

/// Input options for [`AcquisitionService::create_job`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcquisitionCreateOptions {
    // The HTTP handler supplies the owner from the authenticated session.
    #[serde(skip_deserializing)]
    pub user_id: String,
    #[serde(default)]
    pub candidate: Option<SourceCandidate>,
    #[serde(default)]
    pub candidate_id: Option<String>,
    #[serde(default)]
    pub result: Option<AcquisitionResult>,
    #[serde(default)]
    pub albums: Vec<AcquisitionResult>,
    pub query: Option<String>,
    pub source_url: Option<String>,
    #[serde(default)]
    pub source_provider: Option<String>,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub container_id: Option<String>,
    #[serde(default)]
    pub track_id: Option<String>,
    #[serde(default)]
    pub album_id: Option<String>,
    #[serde(default)]
    pub spotify_track_url: Option<String>,
    #[serde(default)]
    pub spotify_url: Option<String>,
    #[serde(default)]
    pub auto_play: Option<bool>,
    pub output_format: Option<super::spotdl::SpotDLOutputFormat>,
}

/// Real-time SSE event broadcast by [`AcquisitionService`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcquisitionEvent {
    pub event: String,
    pub job: AcquisitionJob,
}

fn safe_acquisition_failure(code: Option<&str>) -> &'static str {
    match code {
        Some("NO_CANDIDATES") => "No candidates found for requested recording",
        Some("NO_ACQUIREABLE_SOURCE") => "No acquireable source found for requested recording",
        Some("SERVER_RESTARTED") => "Acquisition was interrupted by server restart",
        Some("CANCELLED") => "Cancelled by user",
        _ => "Acquisition failed. Please retry or contact an administrator.",
    }
}

/// Service managing on-demand media acquisition jobs, SQLite persistence, and SSE broadcasting.
#[derive(Clone)]
pub struct AcquisitionService {
    db: Option<DbPool>,
    events_tx: broadcast::Sender<AcquisitionEvent>,
    library: Option<AcquisitionLibrary>,
    catalog_snapshots: Option<Arc<crate::catalog::snapshot::CatalogSnapshots>>,
}

impl std::fmt::Debug for AcquisitionService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AcquisitionService").finish()
    }
}

impl AcquisitionService {
    /// Creates a new [`AcquisitionService`].
    #[must_use]
    pub fn new(db: Option<DbPool>) -> Self {
        let (events_tx, _) = broadcast::channel(256);
        Self {
            db,
            events_tx,
            library: None,
            catalog_snapshots: None,
        }
    }

    pub(crate) fn with_library(
        mut self,
        config: Arc<std::sync::RwLock<Arc<AppConfig>>>,
        providers: BackendRegistry,
    ) -> Self {
        self.library = Some(AcquisitionLibrary { config, providers });
        self
    }

    pub(crate) fn with_catalog_snapshots(
        mut self,
        snapshots: Arc<crate::catalog::snapshot::CatalogSnapshots>,
    ) -> Self {
        self.catalog_snapshots = Some(snapshots);
        self
    }

    /// Prunes expired history and per-attempt staging while the server is running.
    pub async fn run_retention(self, tasks: TaskManager) {
        let (Some(db), Some(library)) = (&self.db, &self.library) else {
            return;
        };
        loop {
            let config = library
                .config
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone();
            if let Err(error) = super::retention::prune(db, &config, &tasks).await {
                tracing::warn!(%error, "Could not clean up expired acquisition jobs");
            }
            tokio::time::sleep(std::time::Duration::from_millis(
                config.acquisition_limits.cleanup_interval_ms.max(1000),
            ))
            .await;
        }
    }

    /// Subscribes to live [`AcquisitionEvent`] broadcasts.
    #[must_use]
    pub fn subscribe(&self) -> broadcast::Receiver<AcquisitionEvent> {
        self.events_tx.subscribe()
    }

    /// Recovers interrupted acquisition jobs on startup by marking in-flight jobs `failed` (`SERVER_RESTARTED`).
    pub async fn recover_interrupted_jobs(&self) -> Result<(), sqlx::Error> {
        let Some(pool) = &self.db else {
            return Ok(());
        };
        let now = Utc::now().to_rfc3339();
        let mut tx = crate::db::begin_sqlite_write(
            pool.inner(),
            "UPDATE acquisition_jobs SET status=status WHERE 0",
        )
        .await?;
        sqlx::query("UPDATE background_tasks SET state='QUEUED', error=NULL, started_at=NULL, finished_at=NULL, updated_at=?
            WHERE type='SPOTDL_DOWNLOAD' AND state='FAILED' AND error='Task was interrupted by a server restart'
              AND EXISTS (SELECT 1 FROM acquisition_jobs j JOIN acquisition_job_inputs i ON i.job_id=j.id
              WHERE j.active_task_id=background_tasks.id AND j.status IN ('queued','discovering','downloading','processing','importing'))")
            .bind(&now).execute(&mut *tx).await?;
        sqlx::query("UPDATE acquisition_jobs SET status='queued',stage='queued',updated_at=?
            WHERE status IN ('discovering','downloading','processing','importing')
              AND EXISTS (SELECT 1 FROM background_tasks WHERE id=active_task_id AND state='QUEUED')")
            .bind(&now).execute(&mut *tx).await?;
        sqlx::query("UPDATE acquisition_jobs SET status='failed',stage='failed',error_code='SERVER_RESTARTED',
            error_message='Acquisition was interrupted. Retry to resume it.',updated_at=?,completed_at=?
            WHERE status IN ('queued','discovering','downloading','processing','importing')
              AND NOT EXISTS (SELECT 1 FROM background_tasks WHERE id=active_task_id AND state='QUEUED')")
            .bind(&now).bind(&now).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }

    fn map_row(row: &sqlx::sqlite::SqliteRow) -> Option<AcquisitionJob> {
        let optional_text = |name| row.try_get::<Option<String>, _>(name).ok().flatten();
        let optional_integer = |name| row.try_get::<Option<i64>, _>(name).ok().flatten();
        let status_str: String = row.try_get("status").ok()?;
        let status = AcquisitionJobStatus::parse(&status_str);
        let files_str = optional_text("files_json");

        let bytes_downloaded = row
            .try_get::<i64, _>("bytes_downloaded")
            .ok()
            .map(|n| n.max(0) as u64)
            .unwrap_or(0);
        let total_bytes = optional_integer("total_bytes").map(|n| n.max(0) as u64);
        let percent = row.try_get::<Option<f64>, _>("percent").ok().flatten();
        let stage = optional_text("stage");
        let speed_bytes_per_second =
            optional_integer("speed_bytes_per_second").map(|n| n.max(0) as u64);
        let auto_play = optional_integer("auto_play").map(|n| n != 0);

        let progress = Some(AcquisitionProgress {
            bytes_downloaded: Some(bytes_downloaded),
            total_bytes,
            percent,
            speed_bytes_per_second,
            stage: stage.clone(),
            message: None,
        });
        let files = files_str
            .filter(|s| !s.is_empty())
            .and_then(|s| serde_json::from_str::<Vec<AcquiredFileRecord>>(&s).ok());

        let error_code = optional_text("error_code");
        let db_error_message = optional_text("error_message").filter(|s| !s.is_empty());
        let error_message = if status == AcquisitionJobStatus::Failed {
            Some(
                db_error_message
                    .unwrap_or_else(|| safe_acquisition_failure(error_code.as_deref()).to_owned()),
            )
        } else {
            db_error_message
        };

        Some(AcquisitionJob {
            id: row.try_get("id").ok()?,
            user_id: row.try_get("user_id").ok()?,
            status,
            source_provider: optional_text("source_provider"),
            source_candidate_id: optional_text("source_candidate_id"),
            requested_track_id: optional_text("requested_track_id"),
            requested_album_id: optional_text("requested_album_id"),
            expected_count: row
                .try_get::<Option<i64>, _>("expected_count")
                .ok()
                .flatten()
                .and_then(|n| usize::try_from(n).ok()),
            imported_count: row
                .try_get::<Option<i64>, _>("imported_count")
                .ok()
                .flatten()
                .and_then(|n| usize::try_from(n).ok()),
            downloaded_count: optional_integer("downloaded_count")
                .and_then(|n| usize::try_from(n).ok()),
            track_errors: optional_text("track_errors_json")
                .and_then(|value| serde_json::from_str(&value).ok())
                .unwrap_or_default(),
            requested_title: optional_text("requested_title"),
            requested_artist: optional_text("requested_artist"),
            container_id: optional_text("container_id"),
            auto_play,
            stage,
            speed_bytes_per_second,
            progress,
            files,
            error_code,
            error_message,
            created_at: row.try_get("created_at").unwrap_or_default(),
            updated_at: row.try_get("updated_at").unwrap_or_default(),
            completed_at: optional_text("completed_at"),
        })
    }

    fn limits(&self) -> AcquisitionLimits {
        self.library
            .as_ref()
            .map(|library| {
                library
                    .config
                    .read()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .acquisition_limits
            })
            .unwrap_or_default()
    }

    /// Validates `options`, creates a new [`AcquisitionJob`] in `acquisition_jobs`, and enqueues it on `tasks`.
    pub async fn create_job(
        &self,
        options: AcquisitionCreateOptions,
        tasks: Option<&TaskManager>,
    ) -> Result<AcquisitionJob, String> {
        let target = ValidatedTarget::resolve(&options)?;
        let input = serde_json::to_string(&target).map_err(|e| e.to_string())?;
        let pool = self.db.as_ref().ok_or("Database is unavailable")?;
        let id = format!("acq_{}", nanoid!(16));
        let now = Utc::now().to_rfc3339();
        let result = options.result.as_ref();
        let candidate = options.candidate.as_ref();
        let catalog_id = result.and_then(|item| item.id.as_deref());
        let track_id = (target.kind == AcquisitionKind::Track)
            .then(|| options.track_id.as_deref().or(catalog_id))
            .flatten();
        let album_id = if target.kind == AcquisitionKind::Album || options.album_id.is_some() {
            options.album_id.as_deref().or(catalog_id)
        } else {
            None
        };
        let title = result
            .and_then(|item| item.title.as_deref())
            .or_else(|| candidate.and_then(|item| item.title.as_deref()))
            .or_else(|| target.fallback_title());
        let artist = result
            .and_then(|item| item.artist.as_deref())
            .or_else(|| candidate.and_then(|item| item.artist.as_deref()));
        let candidate_id = options
            .candidate_id
            .as_deref()
            .or_else(|| candidate.map(|item| item.id.as_str()));

        let mut tx = crate::db::begin_sqlite_write(
            pool.inner(),
            "UPDATE acquisition_jobs SET status=status WHERE 0",
        )
        .await
        .map_err(|e| format!("STORAGE:{e}"))?;
        if tasks.is_some() {
            // Coalesce inside the admission transaction so repeated clicks don't
            // consume queue capacity or start an additional worker.
            let row = sqlx::query(
                "SELECT j.* FROM acquisition_jobs j JOIN acquisition_job_inputs i ON i.job_id=j.id
                 JOIN background_tasks t ON t.id=j.active_task_id
                 WHERE j.user_id=?1 AND j.container_id IS ?2 AND COALESCE(j.auto_play,0)=?3
                 AND t.state IN ('QUEUED','PROCESSING','PAUSED')
                 AND j.status IN ('queued','discovering','downloading','processing','importing')
                 AND CASE WHEN json_valid(i.input_json) THEN
                     json_extract(i.input_json,'$.kind')=json_extract(?4,'$.kind')
                     AND json_extract(i.input_json,'$.operands')=json_extract(?4,'$.operands')
                     AND json_extract(i.input_json,'$.deezer') IS json_extract(?4,'$.deezer')
                     ELSE 0 END
                 ORDER BY j.created_at DESC LIMIT 1",
            )
            .bind(&options.user_id)
            .bind(&options.container_id)
            .bind(options.auto_play.unwrap_or(false))
            .bind(&input)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| format!("STORAGE:{e}"))?;
            if let Some(row) = row {
                let job = Self::map_row(&row).ok_or("STORAGE:Could not read active acquisition")?;
                tx.commit().await.map_err(|e| format!("STORAGE:{e}"))?;
                return Ok(job);
            }
        }
        super::admission::admit(&mut tx, &options.user_id, self.limits()).await?;
        sqlx::query(
            "INSERT INTO acquisition_jobs (
                id, user_id, status, source_provider, source_candidate_id, requested_track_id, requested_album_id,
                requested_title, requested_artist, container_id, auto_play, stage, created_at, updated_at
            ) VALUES (?, ?, 'queued', 'spotdl', ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)",
        ).bind(&id).bind(&options.user_id).bind(candidate_id).bind(track_id).bind(album_id)
            .bind(title).bind(artist).bind(&options.container_id).bind(options.auto_play.unwrap_or(false))
            .bind(&now).bind(&now).execute(&mut *tx).await.map_err(|e| format!("STORAGE:{e}"))?;
        sqlx::query("INSERT INTO acquisition_job_inputs (job_id, input_json) VALUES (?, ?)")
            .bind(&id)
            .bind(input)
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("STORAGE:{e}"))?;
        let task = if let Some(manager) = tasks {
            let task = manager
                .enqueue_on(
                    &mut tx,
                    TaskType::SpotdlDownload,
                    json!({ "kind": "acquisition", "jobId": id }),
                    &options.user_id,
                    None,
                )
                .await
                .map_err(|e| format!("STORAGE:{e}"))?;
            sqlx::query("UPDATE acquisition_jobs SET active_task_id = ? WHERE id = ?")
                .bind(&task.id)
                .bind(&id)
                .execute(&mut *tx)
                .await
                .map_err(|e| format!("STORAGE:{e}"))?;
            Some(task)
        } else {
            None
        };
        let row = sqlx::query("SELECT * FROM acquisition_jobs WHERE id = ?")
            .bind(&id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| format!("STORAGE:{e}"))?;
        let job = Self::map_row(&row).ok_or("STORAGE:Could not read created acquisition")?;
        tx.commit().await.map_err(|e| format!("STORAGE:{e}"))?;
        let _ = self.events_tx.send(AcquisitionEvent {
            event: "job.created".into(),
            job: job.clone(),
        });
        if let (Some(manager), Some(task)) = (tasks, task) {
            manager.notify_committed(&task);
        }
        Ok(job)
    }

    /// Lists acquisition jobs visible to `user_id` (`include_all` when admin and `scope != "mine"`).
    pub async fn list_jobs(&self, user_id: &str, include_all: bool) -> Vec<AcquisitionJob> {
        let Some(pool) = &self.db else {
            return Vec::new();
        };

        let rows = if include_all {
            sqlx::query(
                "SELECT * FROM acquisition_jobs ORDER BY created_at DESC, rowid DESC LIMIT 200",
            )
            .fetch_all(pool.inner())
            .await
            .unwrap_or_default()
        } else {
            sqlx::query(
                "SELECT * FROM acquisition_jobs WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 200",
            )
            .bind(user_id)
            .fetch_all(pool.inner())
            .await
            .unwrap_or_default()
        };

        rows.iter().filter_map(Self::map_row).collect()
    }

    /// Retrieves a single acquisition job by ID if visible to `user_id` (`is_admin`).
    pub async fn get_job(&self, id: &str, user_id: &str, is_admin: bool) -> Option<AcquisitionJob> {
        let pool = self.db.as_ref()?;
        let row = if is_admin {
            sqlx::query("SELECT * FROM acquisition_jobs WHERE id = ?")
                .bind(id)
                .fetch_optional(pool.inner())
                .await
                .ok()
                .flatten()?
        } else {
            sqlx::query("SELECT * FROM acquisition_jobs WHERE id = ? AND user_id = ?")
                .bind(id)
                .bind(user_id)
                .fetch_optional(pool.inner())
                .await
                .ok()
                .flatten()?
        };

        Self::map_row(&row)
    }

    /// Retrieves an acquisition job by `id` regardless of owner (used by background workers).
    pub async fn get_job_by_id(&self, id: &str) -> Option<AcquisitionJob> {
        let pool = self.db.as_ref()?;
        let row = sqlx::query("SELECT * FROM acquisition_jobs WHERE id = ?")
            .bind(id)
            .fetch_optional(pool.inner())
            .await
            .ok()
            .flatten()?;
        Self::map_row(&row)
    }

    /// Executes a queued acquisition job inside a [`TaskRunContext`] using `downloader`,
    /// persisting state transitions (`discovering` -> `downloading` -> `importing` -> `completed` / `failed`)
    /// to `acquisition_jobs` in SQLite.
    pub async fn run_managed_job(
        &self,
        id: &str,
        context: &TaskRunContext,
        downloader: &SpotDLDownloaderAdapter,
        output_dir: Option<&Path>,
    ) -> Result<AcquisitionJob, TaskError> {
        let pool = self
            .db
            .as_ref()
            .or_else(|| context.db())
            .ok_or(TaskError::NotFound)?;
        let job = self
            .get_job_from_pool(pool, id)
            .await
            .ok_or(TaskError::NotFound)?;
        match job.status {
            AcquisitionJobStatus::Cancelled => return Err(TaskError::Cancelled),
            AcquisitionJobStatus::Completed | AcquisitionJobStatus::Partial => return Ok(job),
            AcquisitionJobStatus::Failed => {
                return Err(TaskError::ExecutionFailed(
                    job.error_message
                        .unwrap_or_else(|| "Acquisition failed".into()),
                ));
            }
            _ => {}
        }
        let row = sqlx::query("UPDATE acquisition_jobs SET status='downloading', stage='download', active_task_id=?,
            updated_at=? WHERE id=? AND status='queued' AND (active_task_id IS NULL OR active_task_id=?)")
            .bind(context.task_id()).bind(Utc::now().to_rfc3339()).bind(id).bind(context.task_id())
            .execute(pool.inner()).await.map_err(task_db_error)?;
        if row.rows_affected() != 1 {
            return Err(TaskError::Conflict(
                "Acquisition is no longer queued for this task".into(),
            ));
        }
        let config = self.library.as_ref().map(|library| {
            library
                .config
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone()
        });
        let default_stage = config
            .as_ref()
            .map(|cfg| std::path::PathBuf::from(&cfg.acquisition_tmp_dir))
            .unwrap_or_else(|| std::env::temp_dir().join("musicdeck-acquisitions"));
        let staging_task: String = sqlx::query_scalar("UPDATE acquisition_job_inputs SET staging_task_id=COALESCE(staging_task_id,?) WHERE job_id=? RETURNING staging_task_id")
            .bind(context.task_id()).bind(id).fetch_optional(pool.inner()).await.map_err(task_db_error)?
            .unwrap_or_else(|| context.task_id().to_owned());
        let attempt = format!("{id}-{staging_task}");
        let staging_dir = staging_path(output_dir.unwrap_or(&default_stage), &attempt);
        let result = match &staging_dir {
            Ok(stage) => {
                self.execute_media_job(pool, &job, context, downloader, stage, config.as_deref())
                    .await
            }
            Err(err) => Err(TaskError::ExecutionFailed(format!(
                "Could not open acquisition staging: {err}"
            ))),
        };
        if let Err(err) = &result {
            if let Some(committed) = self.get_job_from_pool(pool, id).await
                && matches!(
                    committed.status,
                    AcquisitionJobStatus::Completed | AcquisitionJobStatus::Partial
                )
            {
                return Ok(committed);
            }
            let cancelled =
                matches!(err, TaskError::Cancelled) || context.cancel_token().is_cancelled();
            if cancelled && context.manager().is_stopping() {
                return Err(TaskError::Cancelled);
            }
            let message = err.to_string();
            let (status, code) = if cancelled {
                ("cancelled", "CANCELLED")
            } else {
                (
                    "failed",
                    super::spotdl::downloader_failure_code(&message)
                        .unwrap_or("ACQUISITION_FAILED"),
                )
            };
            let now = Utc::now().to_rfc3339();
            sqlx::query("UPDATE acquisition_jobs SET status=?, stage=CASE WHEN ?='cancelled' THEN 'cancelled' ELSE stage END, error_code=?, error_message=?, updated_at=?, completed_at=?
                WHERE id=? AND active_task_id=? AND status IN ('downloading','importing')")
                .bind(status).bind(status).bind(code).bind(&message).bind(&now).bind(&now)
                .bind(id).bind(context.task_id()).execute(pool.inner()).await.map_err(task_db_error)?;
            if let Ok(stage) = &staging_dir {
                if resume::load(stage)
                    .await
                    .is_ok_and(|checkpoint| checkpoint.is_none())
                    && !super::spotify_playlist::has_checkpoint(stage).await
                    && scan_downloaded_audio_files(stage)
                        .await
                        .is_ok_and(|files| files.is_empty())
                {
                    cleanup_staging(stage).await;
                }
            }
            self.emit_job(
                pool,
                id,
                if cancelled {
                    "job.cancelled"
                } else {
                    "job.failed"
                },
            )
            .await;
        }
        result?;
        self.get_job_from_pool(pool, id)
            .await
            .ok_or(TaskError::NotFound)
    }

    async fn report_download(
        &self,
        pool: &DbPool,
        id: &str,
        task_id: &str,
        update: DownloadTelemetry,
    ) {
        let to_i64 = |value: u64| value.min(i64::MAX as u64) as i64;
        let changed = sqlx::query(
            "UPDATE acquisition_jobs SET stage=?, percent=COALESCE(?,percent), bytes_downloaded=COALESCE(?,bytes_downloaded),
             total_bytes=COALESCE(?,total_bytes), speed_bytes_per_second=?, expected_count=COALESCE(?,expected_count), downloaded_count=?, updated_at=?
             WHERE id=? AND active_task_id=? AND status='downloading'",
        ).bind(update.stage).bind(update.percent).bind(update.bytes.map(to_i64)).bind(update.total_bytes.map(to_i64))
         .bind(update.speed.map(to_i64)).bind(update.expected.map(|n| n as i64)).bind(update.downloaded as i64)
         .bind(Utc::now().to_rfc3339()).bind(id).bind(task_id).execute(pool.inner()).await;
        match changed {
            Ok(result) if result.rows_affected() > 0 => {
                self.emit_job(pool, id, "job.progress").await
            }
            Err(error) => tracing::warn!(%error, "Could not update acquisition download progress"),
            _ => {}
        }
    }

    async fn execute_media_job(
        &self,
        pool: &DbPool,
        job: &AcquisitionJob,
        context: &TaskRunContext,
        downloader: &SpotDLDownloaderAdapter,
        stage: &Path,
        config: Option<&AppConfig>,
    ) -> Result<(), TaskError> {
        context.checkpoint().await?;
        let input: Option<String> =
            sqlx::query_scalar("SELECT input_json FROM acquisition_job_inputs WHERE job_id=?")
                .bind(&job.id)
                .fetch_optional(pool.inner())
                .await
                .map_err(task_db_error)?;
        let target = input
            .as_deref()
            .and_then(ValidatedTarget::decode_saved)
            .ok_or_else(|| {
                TaskError::Validation(
                    "Saved download target is unavailable. Submit the download again.".into(),
                )
            })?;
        let override_adapter = target.output_format.map(|format| downloader.for_output_format(format));
        let downloader = override_adapter.as_ref().unwrap_or(downloader);
        let job_id = &job.id;
        let library = match self.library.as_ref().zip(config) {
            Some((library, config)) => Some(library.ready(config).await?),
            None => None,
        };
        let stage =
            resume::open_stage(stage, library.as_ref().map(|(_, root)| root.as_path())).await?;
        let download_end = Instant::now() + std::time::Duration::from_secs(5 * 60);
        let cached = resume::load(&stage).await?;
        let catalog_checkpoint = cached
            .as_ref()
            .is_some_and(|manifest| manifest.entries.iter().any(|entry| entry.catalog.is_some()));
        let catalog_enabled = config.is_some_and(|cfg| cfg.acquisition_deezer_ytdlp);
        if catalog_checkpoint && !catalog_enabled {
            return Err(TaskError::Validation(
                "Re-enable the Deezer downloader to resume this job, or start a new import.".into(),
            ));
        }
        let mut deezer = target.deezer.clone();
        if deezer.is_empty()
            && matches!(
                target.operands.as_slice(),
                [Operand::TrackSearch { .. } | Operand::AlbumSearch { .. }]
            )
        {
            let id = match target.kind {
                AcquisitionKind::Track => job.requested_track_id.as_deref(),
                AcquisitionKind::Album => job.requested_album_id.as_deref(),
                _ => None,
            };
            if let Some(id) = id.and_then(|id| DeezerTarget::parse(id, target.kind)) {
                deezer.push(id);
            }
        }
        let use_catalog =
            catalog_checkpoint || (catalog_enabled && cached.is_none() && !deezer.is_empty());
        let root = library.as_ref().map(|(_, root)| root.as_path());
        let report = |update| self.report_download(pool, job_id, context.task_id(), update);
        let source_provider = if use_catalog {
            "deezer-ytdlp"
        } else {
            "spotdl"
        };
        if job.source_provider.as_deref() != Some(source_provider) {
            sqlx::query("UPDATE acquisition_jobs SET source_provider=? WHERE id=? AND active_task_id=? AND status='downloading'")
                .bind(source_provider).bind(job_id).bind(context.task_id()).execute(pool.inner()).await.map_err(task_db_error)?;
        }
        let (mut manifest, download_error) = if use_catalog {
            let worker = super::catalog_audio::CatalogAudio::new(
                downloader,
                pool,
                context,
                &stage,
                download_end,
            )?;
            let work = worker.acquire(&deezer, cached, root, report);
            let permitted = async {
                match downloader.catalog_tools().2 {
                    Some(privacy) => privacy
                        .run_external(crate::services::privacy::PrivacyCategory::Imports, work)
                        .await
                        .map_err(|error| TaskError::ExecutionFailed(error.to_string()))?,
                    None => work.await,
                }
            };
            context
                .cancel_token()
                .run_until_cancelled(permitted)
                .await
                .ok_or(TaskError::Cancelled)??
        } else {
            let mut manifest = match cached {
                Some(manifest) => manifest,
                None if target
                    .operands
                    .iter()
                    .any(|operand| matches!(operand, super::input::Operand::Manual { .. })) =>
                {
                    let request = TrackImportRequest {
                        output_directory: stage.clone(),
                        playlist_m3u_name: Some(format!("musicdeck-{job_id}.m3u8")),
                        operands: target.operands.clone(),
                        ..Default::default()
                    };
                    let mut retries = ProviderRetries::default();
                    let manifest = loop {
                        let report =
                            |update| self.report_download(pool, job_id, context.task_id(), update);
                        match download_manifest(
                            context,
                            downloader,
                            &request,
                            job_id,
                            None,
                            download_end,
                            report,
                        )
                        .await
                        {
                            Ok(manifest) => break manifest,
                            Err(error) => {
                                let message = error.to_string();
                                let code = super::spotdl::downloader_failure_code(&message)
                                    .unwrap_or("general");
                                if !retries
                                    .wait(context, download_end, code, |stage| {
                                        report(DownloadTelemetry {
                                            stage,
                                            ..Default::default()
                                        })
                                    })
                                    .await?
                                {
                                    return Err(error);
                                }
                            }
                        }
                    };
                    resume::save(&stage, &manifest).await?;
                    manifest
                }
                None => {
                    resume::discover(
                        context,
                        downloader,
                        &stage,
                        &target.operands,
                        target.kind == AcquisitionKind::Playlist,
                        download_end,
                        |update| self.report_download(pool, job_id, context.task_id(), update),
                    )
                    .await?
                }
            };
            let download_error = resume::fetch_missing(
                context,
                downloader,
                pool,
                &stage,
                root,
                &mut manifest,
                PlaylistImportTimeout::Auto,
                download_end,
                report,
            )
            .await?;
            (manifest, download_error)
        };
        let expected = if use_catalog {
            manifest.expected_count
        } else {
            manifest
                .expected_count
                .max(target.expected_count.unwrap_or(0))
        };
        let downloaded = manifest
            .entries
            .iter()
            .filter(|entry| entry.file_path.is_some() || entry.library_path.is_some())
            .count();
        self.save_track_issues(pool, context, job_id, &manifest.entries)
            .await?;
        if downloaded == 0 {
            return Err(download_error.unwrap_or_else(|| {
                TaskError::ExecutionFailed("No usable tracks were downloaded".into())
            }));
        }
        let (backend, music_root) = library.ok_or_else(|| {
            TaskError::ExecutionFailed("Shared Navidrome library is not configured".into())
        })?;
        let scan_deadline = Instant::now() + POST_DOWNLOAD_TIMEOUT;
        let journal = PublicationJournal { db: pool, job_id };
        within_phase(
            context,
            scan_deadline,
            "publication",
            resume::publish(
                context,
                &journal,
                &stage,
                &music_root,
                &mut manifest,
                &downloader.tagger(),
                downloader.output_format(),
            ),
        )
        .await?;
        self.save_track_issues(pool, context, job_id, &manifest.entries)
            .await?;
        let phase = sqlx::query("UPDATE acquisition_jobs SET status='importing',stage='scan',percent=85,
            downloaded_count=?,expected_count=?,imported_count=0,updated_at=? WHERE id=? AND active_task_id=? AND status='downloading'")
            .bind(downloaded as i64).bind(expected as i64).bind(Utc::now().to_rfc3339()).bind(job_id).bind(context.task_id())
            .execute(pool.inner()).await.map_err(task_db_error)?;
        if phase.rows_affected() != 1 {
            return Err(TaskError::Cancelled);
        }
        self.emit_job(pool, job_id, "job.updated").await;
        let indexed = within_phase(context, scan_deadline, "scan", resume::index(context, backend.provider.as_ref(), &backend.connection_id, &stage, &music_root, &mut manifest, |count| async move {
            let percent = 85.0 + 10.0 * count as f64 / expected.max(1) as f64;
            let result = sqlx::query("UPDATE acquisition_jobs SET imported_count=?,percent=?,updated_at=? WHERE id=? AND active_task_id=? AND status='importing'")
                .bind(count as i64).bind(percent).bind(Utc::now().to_rfc3339()).bind(job_id).bind(context.task_id()).execute(pool.inner()).await;
            if let Err(error) = result { tracing::warn!(%error, "Could not report indexed acquisition tracks"); }
        })).await;
        self.save_track_issues(pool, context, job_id, &manifest.entries)
            .await?;
        indexed?;
        within_phase(
            context,
            scan_deadline,
            "playlist reconciliation",
            super::relink::restore_playlist_recordings(
                context,
                pool,
                &backend.provider,
                &backend.connection_id,
                &music_root,
                &manifest.entries,
                None,
            ),
        )
        .await?;
        let mut files = Vec::new();
        for entry in &manifest.entries {
            let (Some(path), Some(id)) = (
                entry.library_path.as_deref(),
                entry.provider_track_id.as_ref(),
            ) else {
                continue;
            };
            let Some(path) = regular_library_file(&music_root, Path::new(path)).await else {
                continue;
            };
            let size = tokio::fs::metadata(&path)
                .await
                .map_err(task_db_error)?
                .len();
            files.push(AcquiredFileRecord {
                path: path.to_string_lossy().into_owned(),
                title: Some(entry.source.title.clone()),
                artist: Some(entry.source.artist.clone()),
                album: entry.source.album.clone(),
                size: Some(size),
                provider_track_id: Some(id.clone()),
                connection_id: Some(backend.connection_id.clone()),
                reused: entry.library_reused,
                audio: entry.audio.clone(),
                status: "imported".into(),
            });
        }
        if files.is_empty() {
            return Err(TaskError::ExecutionFailed(
                "No downloaded tracks were indexed".into(),
            ));
        }
        if let Some(snapshots) = &self.catalog_snapshots {
            within_phase(context, scan_deadline, "catalog refresh", async {
                snapshots.invalidate().await;
                Ok(())
            })
            .await?;
        }
        context.checkpoint().await?;
        let count = files.len();
        let status = if count == expected {
            "completed"
        } else {
            "partial"
        };
        let error = (count != expected).then(|| {
            format!("Imported {count} of {expected} tracks. Some tracks are still unavailable.")
        });
        let issues: Vec<_> = manifest
            .entries
            .iter()
            .filter_map(ImportEntry::issue)
            .collect();
        let errors_json = serde_json::to_string(&issues).map_err(task_db_error)?;
        let files_json = serde_json::to_string(&files).map_err(task_db_error)?;
        let now = Utc::now().to_rfc3339();
        let mut tx = pool.inner().begin().await.map_err(task_db_error)?;
        let updated = sqlx::query("UPDATE acquisition_jobs SET status=?, stage=?, percent=100, files_json=?,
            imported_count=?, expected_count=?, error_message=?, track_errors_json=?, updated_at=?, completed_at=?
            WHERE id=? AND active_task_id=? AND status='importing'
            AND EXISTS(SELECT 1 FROM background_tasks WHERE id=? AND state IN ('PROCESSING','PAUSED'))")
            .bind(status).bind(status).bind(&files_json).bind(count as i64).bind(expected as i64).bind(error).bind(errors_json)
            .bind(&now).bind(&now).bind(job_id).bind(context.task_id()).bind(context.task_id())
            .execute(&mut *tx).await.map_err(task_db_error)?;
        if updated.rows_affected() != 1 {
            return Err(TaskError::Cancelled);
        }
        if let Some(container) = &job.container_id {
            sqlx::query("INSERT INTO acquisition_containers (container_key, provider_id, job_id, status, files_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(container_key) DO UPDATE SET job_id=excluded.job_id, provider_id=excluded.provider_id,
                status=excluded.status, files_json=excluded.files_json, updated_at=excluded.updated_at")
                .bind(container).bind(source_provider)
                .bind(job_id).bind(if status == "completed" { "ready" } else { "partial" })
                .bind(&files_json).bind(&now).bind(&now).execute(&mut *tx).await.map_err(task_db_error)?;
        }
        tx.commit().await.map_err(task_db_error)?;
        if status == "completed" {
            cleanup_staging(&stage).await;
        }
        self.emit_job(
            pool,
            job_id,
            if status == "completed" {
                "job.completed"
            } else {
                "job.partial"
            },
        )
        .await;
        context
            .report(TaskProgressPatch {
                percent: Some(100.0),
                items_processed: Some(count as u64),
                total_items: Some(Some(expected as u64)),
                message: Some(Some(format!("Imported {count} of {expected} tracks"))),
                ..Default::default()
            })
            .await;
        Ok(())
    }

    async fn save_track_issues(
        &self,
        pool: &DbPool,
        context: &TaskRunContext,
        job_id: &str,
        entries: &[ImportEntry],
    ) -> Result<(), TaskError> {
        let issues: Vec<_> = entries.iter().filter_map(ImportEntry::issue).collect();
        let json = serde_json::to_string(&issues).map_err(task_db_error)?;
        sqlx::query("UPDATE acquisition_jobs SET track_errors_json=? WHERE id=? AND active_task_id=? AND status IN ('downloading','importing')")
            .bind(json).bind(job_id).bind(context.task_id()).execute(pool.inner()).await.map_err(task_db_error)?;
        Ok(())
    }

    async fn get_job_from_pool(&self, pool: &DbPool, id: &str) -> Option<AcquisitionJob> {
        let row = sqlx::query("SELECT * FROM acquisition_jobs WHERE id = ?")
            .bind(id)
            .fetch_optional(pool.inner())
            .await
            .ok()
            .flatten()?;
        Self::map_row(&row)
    }

    async fn emit_job(&self, pool: &DbPool, id: &str, event: &str) {
        if let Some(job) = self.get_job_from_pool(pool, id).await {
            let _ = self.events_tx.send(AcquisitionEvent {
                event: event.into(),
                job,
            });
        }
    }

    /// Cancels the acquisition and its active task in the same transaction.
    pub async fn cancel_job(
        &self,
        id: &str,
        user_id: &str,
        is_admin: bool,
        tasks: &TaskManager,
    ) -> Result<bool, TaskError> {
        let pool = self.db.as_ref().ok_or(TaskError::NotFound)?;
        let mut tx = pool.inner().begin().await.map_err(task_db_error)?;
        let now = Utc::now().to_rfc3339();
        let row: Option<(Option<String>,)> = sqlx::query_as("UPDATE acquisition_jobs
            SET status='cancelled', stage='cancelled', error_code='CANCELLED', error_message='Cancelled by user',
                updated_at=?, completed_at=?
            WHERE id=? AND (user_id=? OR ?) AND status IN ('queued','discovering','downloading','processing','importing')
            RETURNING active_task_id")
            .bind(&now).bind(&now).bind(id).bind(user_id).bind(is_admin)
            .fetch_optional(&mut *tx).await.map_err(task_db_error)?;
        let Some((task_id,)) = row else {
            return Ok(false);
        };
        let cancelled = match task_id {
            Some(task_id) => tasks.cancel_on(&mut tx, &task_id).await?,
            None => None,
        };
        tx.commit().await.map_err(task_db_error)?;
        if let Some(task) = cancelled {
            tasks.notify_cancelled(&task);
        }
        self.emit_job(pool, id, "job.cancelled").await;
        Ok(true)
    }

    /// Atomically claims a retry and creates its new task.
    pub async fn retry_job(
        &self,
        id: &str,
        user_id: &str,
        is_admin: bool,
        tasks: &TaskManager,
    ) -> Result<AcquisitionJob, AcquisitionJobError> {
        let job = self
            .get_job(id, user_id, is_admin)
            .await
            .ok_or(AcquisitionJobError::NotFound)?;
        let pool = self.db.as_ref().ok_or(AcquisitionJobError::NotFound)?;
        let storage = |err: sqlx::Error| AcquisitionJobError::Storage(err.to_string());
        let saved: Option<String> =
            sqlx::query_scalar("SELECT input_json FROM acquisition_job_inputs WHERE job_id=?")
                .bind(id)
                .fetch_optional(pool.inner())
                .await
                .map_err(storage)?;
        if saved
            .as_deref()
            .and_then(ValidatedTarget::decode_saved)
            .is_none()
        {
            return Err(AcquisitionJobError::NotRetryable);
        }
        if !matches!(
            job.status,
            AcquisitionJobStatus::Failed
                | AcquisitionJobStatus::Cancelled
                | AcquisitionJobStatus::Partial
        ) {
            return Err(AcquisitionJobError::NotRetryable);
        }
        let mut tx = crate::db::begin_sqlite_write(
            pool.inner(),
            "UPDATE acquisition_jobs SET status=status WHERE 0",
        )
        .await
        .map_err(storage)?;
        let previous_task: Option<String> =
            sqlx::query_scalar("SELECT active_task_id FROM acquisition_jobs WHERE id=?")
                .bind(id)
                .fetch_one(&mut *tx)
                .await
                .map_err(storage)?;
        if previous_task
            .as_deref()
            .is_some_and(|id| tasks.is_executing(id))
        {
            return Err(AcquisitionJobError::NotRetryable);
        }
        if let Some(previous_task) = previous_task {
            sqlx::query("UPDATE acquisition_job_inputs SET staging_task_id=COALESCE(staging_task_id,?) WHERE job_id=?")
                .bind(previous_task).bind(id).execute(&mut *tx).await.map_err(storage)?;
        }
        super::admission::admit(&mut tx, &job.user_id, self.limits())
            .await
            .map_err(|error| {
                if let Some(seconds) = error
                    .strip_prefix("CAPACITY:")
                    .and_then(|value| value.parse().ok())
                {
                    AcquisitionCapacityError::new(seconds).into()
                } else {
                    AcquisitionJobError::Storage(error)
                }
            })?;
        let now = Utc::now().to_rfc3339();
        let claimed = sqlx::query("UPDATE acquisition_jobs SET status='queued', stage='queued',
            error_code=NULL, error_message=NULL, completed_at=NULL, percent=0, bytes_downloaded=0, total_bytes=NULL, speed_bytes_per_second=NULL, downloaded_count=NULL, track_errors_json=NULL, updated_at=?, imported_count=0
            WHERE id=? AND user_id=? AND status IN ('failed','cancelled','partial')
            AND EXISTS(SELECT 1 FROM acquisition_job_inputs WHERE job_id=?)")
            .bind(&now).bind(id).bind(&job.user_id).bind(id)
            .execute(&mut *tx).await.map_err(storage)?;
        if claimed.rows_affected() != 1 {
            return Err(AcquisitionJobError::NotRetryable);
        }
        let task = tasks
            .enqueue_on(
                &mut tx,
                TaskType::SpotdlDownload,
                json!({ "kind": "acquisition", "jobId": id }),
                &job.user_id,
                None,
            )
            .await
            .map_err(|err| AcquisitionJobError::Storage(err.to_string()))?;
        let row =
            sqlx::query("UPDATE acquisition_jobs SET active_task_id=? WHERE id=? RETURNING *")
                .bind(&task.id)
                .bind(id)
                .fetch_one(&mut *tx)
                .await
                .map_err(storage)?;
        let updated = Self::map_row(&row).ok_or(AcquisitionJobError::NotFound)?;
        tx.commit().await.map_err(storage)?;
        let _ = self.events_tx.send(AcquisitionEvent {
            event: "job.updated".into(),
            job: updated.clone(),
        });
        tasks.notify_committed(&task);
        Ok(updated)
    }
}

fn task_db_error(err: impl std::fmt::Display) -> TaskError {
    TaskError::ExecutionFailed(err.to_string())
}
