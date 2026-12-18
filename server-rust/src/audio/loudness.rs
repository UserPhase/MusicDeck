//! # EBU R128 Loudness Normalization, Safe Music Paths & Library Scan Queue (`audio::loudness`)
//!
//! Ports:
//! - `server/src/services/media/safeMusicPath.ts`:
//!   - [`safe_music_path`]: Verifies lexical and physical (`std::fs::canonicalize`) containment
//!     inside `root_directory`, rejecting symlinks that escape the music root or dangling links.
//! - `server/src/services/media/loudnessService.ts`:
//!   - [`LOUDNESS_TARGET`] (`-16.0 LUFS`) and [`TRUE_PEAK_LIMIT`] (`-1.0 dBTP`)
//!   - [`parse_loudness`]: Extracts the FFmpeg `loudnorm=I=-16:TP=-1:LRA=20:print_format=json`
//!     measurement block from `stderr` and validates all 7 finite EBU R128 parameters
//!   - [`measured_playback_gain`]: $\max(-60, \min(12, I_{\text{target}} - I_{\text{in}}, \text{TP}_{\text{limit}} - \text{TP}_{\text{in}}))$
//!   - [`playback_identity`], [`is_allowed_preview`], and [`LoudnessService`]
//! - `server/src/services/media/libraryAnalysisScanService.ts` & `loudnessScanService.ts`:
//!   - [`LibraryScanStatus`] and [`ScanParametersConflict`]

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::Row;
use url::Url;

use super::ffmpeg::{AUDIO_INPUT_FORMATS, Ffmpeg};
use super::silence::stage_audio;
use crate::catalog::SourceResolver;
use crate::db::{DbPool, begin_sqlite_write};
use crate::error::ServerError;
use crate::providers::Track;
use crate::tasks::{DefaultProcessRunner, ProcessOptions, ProcessRunner};

/// Default EBU R128 integrated loudness target (`-16.0 LUFS`).
pub const LOUDNESS_TARGET: f64 = -16.0;
/// Maximum allowed true peak ceiling (`-1.0 dBTP`).
pub const TRUE_PEAK_LIMIT: f64 = -1.0;
pub(super) const MEASUREMENT_FILTER: &str = "loudnorm=dual_mono=true:print_format=json";
const LOW_LEVEL_LUFS: f64 = -65.0;
/// Maximum input audio size for loudness/silence analysis (`1 GiB`, supporting large lossless `.wav` tracks).
pub const MAX_LOUDNESS_INPUT_BYTES: u64 = 1024 * 1024 * 1024;
/// Cache TTL for loudness measurements and normalized streams (`7 days` in milliseconds).
pub const LOUDNESS_CACHE_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1_000;

/// Validates that `target_path` resides strictly within `root_directory`,
/// verifying every existing path component's canonical physical path to prevent symlink escapes.
pub fn safe_music_path(
    root_directory: &Path,
    target_path: &Path,
    create_parents: bool,
) -> Result<PathBuf, String> {
    let physical_root = std::fs::canonicalize(root_directory)
        .map_err(|_| String::from("Music root directory does not exist"))?;

    let resolved_target = if target_path.is_absolute() {
        target_path.to_path_buf()
    } else {
        physical_root.join(target_path)
    };

    // Reject parent traversal (`..`) components
    for comp in resolved_target.components() {
        if matches!(comp, std::path::Component::ParentDir) {
            return Err(String::from("Path is outside the music root"));
        }
    }

    if let Ok(canon_target) = std::fs::canonicalize(&resolved_target) {
        if !canon_target.starts_with(&physical_root) || canon_target == physical_root {
            return Err(String::from("Symlink path escapes the music root"));
        }
        return Ok(canon_target);
    }

    // Target itself may not exist yet; verify its parent chain
    let parent = resolved_target
        .parent()
        .ok_or_else(|| String::from("Path is outside the music root"))?;

    if create_parents && !parent.exists() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Could not create music directory: {e}"))?;
    }

    let canon_parent = std::fs::canonicalize(parent)
        .map_err(|_| String::from("Path is outside the music root"))?;
    if !canon_parent.starts_with(&physical_root) {
        return Err(String::from("Symlink path escapes the music root"));
    }

    let file_name = resolved_target
        .file_name()
        .ok_or_else(|| String::from("Invalid target filename"))?;

    let final_path = canon_parent.join(file_name);
    if let Ok(meta) = std::fs::symlink_metadata(&final_path) {
        if meta.file_type().is_symlink() && !final_path.exists() {
            return Err(String::from("Dangling link in music path"));
        }
    }

    Ok(final_path)
}

/// Raw JSON measurement emitted by FFmpeg's `loudnorm=print_format=json` filter.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LoudnessMeasurement {
    pub input_i: String,
    pub input_tp: String,
    pub input_lra: String,
    pub input_thresh: String,
    pub target_offset: String,
    pub output_i: String,
    pub output_tp: String,
}

impl LoudnessMeasurement {
    /// Parses `input_i` as a finite `f64`.
    #[must_use]
    pub fn integrated_lufs(&self) -> Option<f64> {
        self.input_i
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite())
    }

    /// Parses `input_tp` as a finite `f64`.
    #[must_use]
    pub fn true_peak_db(&self) -> Option<f64> {
        self.input_tp
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite())
    }
}

/// Normalized track loudness metadata (`TrackLoudness` / `LoudnessMetadata`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoudnessMetadata {
    pub integrated_lufs: f64,
    pub true_peak_db: f64,
    pub gain_db: f64,
}

/// Parses the last FFmpeg `loudnorm` JSON block from `stderr` and validates that all
/// 7 EBU R128 fields (`input_i`, `input_tp`, `input_lra`, `input_thresh`, `target_offset`,
/// `output_i`, `output_tp`) contain finite numbers.
pub fn parse_loudness(stderr: &str) -> Result<LoudnessMeasurement, String> {
    static PATTERN: std::sync::OnceLock<Option<Regex>> = std::sync::OnceLock::new();
    let re = PATTERN
        .get_or_init(|| Regex::new(r#"\{[^{}]*"input_i"[^{}]*\}"#).ok())
        .as_ref()
        .ok_or_else(|| "Loudness measurement parser unavailable".to_owned())?;
    let last_match = re
        .find_iter(stderr)
        .last()
        .ok_or_else(|| String::from("Loudness measurement missing"))?;

    let measurement: LoudnessMeasurement = serde_json::from_str(last_match.as_str())
        .map_err(|_| String::from("Loudness measurement missing"))?;

    for field in [
        &measurement.input_i,
        &measurement.input_tp,
        &measurement.input_lra,
        &measurement.input_thresh,
        &measurement.target_offset,
        &measurement.output_i,
        &measurement.output_tp,
    ] {
        let Ok(val) = field.trim().parse::<f64>() else {
            return Err(String::from("Audio has no measurable loudness"));
        };
        if !val.is_finite() {
            return Err(String::from("Audio has no measurable loudness"));
        }
    }

    Ok(measurement)
}

/// Computes a fixed gain with true-peak protection and a bounded boost.
#[must_use]
pub fn measured_playback_gain(integrated_lufs: f64, true_peak_db: f64, target_lufs: f64) -> f64 {
    gain_with_peak_limit(integrated_lufs, true_peak_db, target_lufs, TRUE_PEAK_LIMIT)
}

pub(super) fn gain_with_peak_limit(
    integrated_lufs: f64,
    true_peak_db: f64,
    target_lufs: f64,
    peak_limit: f64,
) -> f64 {
    // Avoid raising near-silent noise, and leave unusually spiky material below target.
    let max_boost = if integrated_lufs < LOW_LEVEL_LUFS { 0.0 } else { 12.0 };
    (target_lufs - integrated_lufs)
        .min(max_boost)
        .min(peak_limit - true_peak_db)
}

/// Builds the canonical playback identity string for loudness caching.
#[must_use]
pub fn playback_identity(
    track_id: &str,
    revision: Option<&str>,
    source: Option<&str>,
    playable_source: Option<&str>,
    preview: Option<&str>,
) -> String {
    serde_json::to_string(&json!([
        track_id,
        preview,
        playable_source,
        source,
        revision,
    ]))
    .unwrap_or_default()
}

/// Validates whether a preview URL points to an allowlisted HTTPS preview CDN (`*.dzcdn.net` or `*.itunes.apple.com`).
#[must_use]
pub fn is_allowed_preview(raw_url: &str) -> bool {
    let Ok(parsed) = Url::parse(raw_url.trim()) else {
        return false;
    };
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port().is_some_and(|p| p != 443)
    {
        return false;
    }
    let Some(host) = parsed.host_str().map(str::to_ascii_lowercase) else {
        return false;
    };
    host == "dzcdn.net"
        || host.ends_with(".dzcdn.net")
        || host == "itunes.apple.com"
        || host.ends_with(".itunes.apple.com")
}

fn sha256_hex(input: &str) -> String {
    let mut sha = Sha256::new();
    sha.update(input.as_bytes());
    format!("{:x}", sha.finalize())
}

/// Computes the deterministic SHA-256 measurement cache key for `(identity, external_tag)`.
#[must_use]
pub fn loudness_measurement_key(identity: &str, external_tag: &str) -> String {
    sha256_hex(&format!("measurement-v2:{external_tag}:{identity}"))
}

/// Computes the deterministic SHA-256 stream cache key for `(identity, external_tag, bit_rate, target_lufs)`.
#[must_use]
pub fn loudness_stream_cache_key(
    identity: &str,
    external_tag: &str,
    bit_rate: Option<u32>,
    target_lufs: i32,
) -> String {
    let br = bit_rate.map_or_else(|| String::from("flac"), |b| b.to_string());
    sha256_hex(&format!("v3:{target_lufs}:{external_tag}:{br}:{identity}"))
}

/// Service managing EBU R128 loudness measurements and normalized audio stream caching.
#[derive(Clone)]
pub struct LoudnessService {
    db: Option<DbPool>,
    pub(super) runner: Arc<dyn ProcessRunner>,
    ffmpeg: Ffmpeg,
}

impl std::fmt::Debug for LoudnessService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoudnessService")
            .field("ffmpeg", &self.ffmpeg)
            .finish()
    }
}

impl LoudnessService {
    /// Creates a new [`LoudnessService`].
    #[must_use]
    pub fn new(db: Option<DbPool>) -> Self {
        Self {
            db,
            runner: Arc::new(DefaultProcessRunner::new()),
            ffmpeg: Ffmpeg::from_env("loudnorm"),
        }
    }

    /// Creates a new [`LoudnessService`] with a custom [`ProcessRunner`].
    #[must_use]
    pub fn with_runner(
        db: Option<DbPool>,
        runner: Arc<dyn ProcessRunner>,
        ffmpeg_bin: impl Into<String>,
    ) -> Self {
        Self {
            db,
            runner,
            ffmpeg: Ffmpeg::configured("loudnorm", ffmpeg_bin.into()),
        }
    }

    pub(super) async fn executable(&self) -> Result<&str, String> {
        self.ffmpeg.resolve(self.runner.as_ref()).await
    }

    /// Reads a cached [`LoudnessMetadata`] for `identity` from `playback_loudness_measurements`.
    pub async fn cached_measurement(
        &self,
        identity: &str,
        external_tag: &str,
        target_lufs: f64,
    ) -> Option<LoudnessMetadata> {
        let pool = self.db.as_ref()?;
        let m = read_measurement(pool, identity, external_tag)
            .await
            .ok()
            .flatten()?;
        let i_lufs = m.integrated_lufs()?;
        let tp_db = m.true_peak_db()?;

        Some(LoudnessMetadata {
            integrated_lufs: i_lufs,
            true_peak_db: tp_db,
            gain_db: measured_playback_gain(i_lufs, tp_db, target_lufs),
        })
    }

    /// Renews a valid measurement when playback normalization reuses it.
    pub(crate) async fn reuse_cached_measurement(
        &self,
        identity: &str,
        external_tag: &str,
        target_lufs: f64,
    ) -> Option<LoudnessMetadata> {
        let pool = self.db.as_ref()?;
        let measurement = self.cached_measurement(identity, external_tag, target_lufs).await?;
        let now = Utc::now().timestamp_millis();
        let renewed = sqlx::query(
            "UPDATE playback_loudness_measurements SET expires_at = ?
             WHERE cache_key = ? AND expires_at > ? AND expires_at < ?",
        )
        .bind(now + LOUDNESS_CACHE_TTL_MS)
        .bind(loudness_measurement_key(identity, external_tag))
        .bind(now)
        .bind(now + LOUDNESS_CACHE_TTL_MS)
        .execute(pool.inner())
        .await;
        if let Err(error) = renewed {
            tracing::debug!(%error, "Could not renew playback loudness measurement");
        }
        Some(measurement)
    }

    /// Measures an audio file on disk using FFmpeg `loudnorm=print_format=json` and caches the result.
    pub async fn analyze_file(
        &self,
        file_path: &Path,
        identity: &str,
        external_tag: &str,
        target_lufs: f64,
    ) -> Result<LoudnessMetadata, String> {
        if let Some(cached) = self
            .cached_measurement(identity, external_tag, target_lufs)
            .await
        {
            return Ok(cached);
        }

        let args = vec![
            String::from("-nostdin"),
            String::from("-hide_banner"),
            String::from("-nostats"),
            String::from("-xerror"),
            String::from("-threads"),
            String::from("1"),
            String::from("-filter_threads"),
            String::from("1"),
            String::from("-protocol_whitelist"),
            String::from("file,pipe"),
            String::from("-format_whitelist"),
            AUDIO_INPUT_FORMATS.into(),
            String::from("-i"),
            file_path.to_string_lossy().into_owned(),
            String::from("-map"),
            String::from("0:a:0"),
            String::from("-af"),
            MEASUREMENT_FILTER.into(),
            String::from("-f"),
            String::from("null"),
            String::from("-"),
        ];

        let res = self
            .runner
            .run(
                self.executable().await?,
                &args,
                ProcessOptions {
                    timeout_ms: Some(180_000),
                    ..ProcessOptions::default()
                },
            )
            .await
            .map_err(|e| e.to_string())?;

        if res.exit_code != Some(0) {
            return Err(String::from("Audio loudness analysis failed"));
        }

        let measurement = parse_loudness(&res.stderr)?;
        let i_lufs = measurement
            .integrated_lufs()
            .ok_or_else(|| String::from("Audio has no measurable loudness"))?;
        let tp_db = measurement
            .true_peak_db()
            .ok_or_else(|| String::from("Audio has no measurable loudness"))?;

        if let Some(pool) = &self.db {
            store_measurement(pool, identity, external_tag, &measurement)
                .await
                .map_err(|error| error.to_string())?;
        }

        Ok(LoudnessMetadata {
            integrated_lufs: i_lufs,
            true_peak_db: tp_db,
            gain_db: measured_playback_gain(i_lufs, tp_db, target_lufs),
        })
    }

    /// Precompute the default library measurement without transcoding any audio.
    pub(super) async fn scan_track(
        &self,
        resolver: &SourceResolver,
        track_id: &str,
    ) -> Result<bool, ServerError> {
        let revision = resolver
            .library()
            .track_content_revision(track_id)
            .await
            .map_err(loudness_storage_error)?
            .ok_or_else(|| ServerError::NotFound("Library track not found".into()))?;
        let identity = playback_identity(
            track_id,
            (!revision.is_empty()).then_some(revision.as_str()),
            None,
            None,
            None,
        );
        let pool = self
            .db
            .as_ref()
            .ok_or_else(|| loudness_storage_error("Database unavailable"))?;
        if read_measurement(pool, &identity, "false")
            .await
            .map_err(loudness_storage_error)?
            .is_some()
        {
            return Ok(true);
        }
        // The default playback identity refers to the first source. Do not cache
        // an alternate provider's measurement under the default representation.
        let Some(source) = resolver
            .try_candidate_sources(track_id, None)
            .await
            .map_err(loudness_storage_error)?
            .into_iter()
            .next()
        else {
            return Err(ServerError::NotFound(
                "Original library audio is unavailable".into(),
            ));
        };
        self.executable()
            .await
            .map_err(ServerError::ServiceUnavailable)?;
        let (_staging, file) = match tokio::time::timeout(
            std::time::Duration::from_secs(45),
            stage_audio(vec![source], track_id),
        )
        .await
        {
            Ok(Ok(staged)) => staged,
            Ok(Err(super::silence::StageError::Storage)) => {
                return Err(ServerError::ServiceUnavailable(
                    "Could not stage audio for loudness analysis".into(),
                ));
            }
            _ => {
                return Err(ServerError::BadGateway(
                    "Original library audio could not be read for loudness analysis".into(),
                ));
            }
        };
        self.analyze_file(&file, &identity, "false", LOUDNESS_TARGET)
            .await
            .map_err(ServerError::BadGateway)?;
        Ok(false)
    }

    /// Returns cached or inline loudness metadata for a catalog [`Track`].
    pub async fn track_loudness(
        &self,
        track: &Track,
        target_lufs: f64,
    ) -> Option<LoudnessMetadata> {
        if let Some(loudness) = track.loudness
            && loudness.integrated_lufs.is_finite()
            && loudness.true_peak_db.is_finite()
        {
            return Some(LoudnessMetadata {
                integrated_lufs: loudness.integrated_lufs,
                true_peak_db: loudness.true_peak_db,
                gain_db: measured_playback_gain(
                    loudness.integrated_lufs,
                    loudness.true_peak_db,
                    target_lufs,
                ),
            });
        }
        let rev = self.read_content_revision(&track.id).await;
        let ident = playback_identity(&track.id, rev.as_deref(), None, None, None);
        self.cached_measurement(&ident, "false", target_lufs).await
    }

    async fn read_content_revision(&self, track_id: &str) -> Option<String> {
        let pool = self.db.as_ref()?;
        let row = sqlx::query(
            "SELECT content_revision FROM library_items WHERE id = ? AND type = 'track'",
        )
        .bind(track_id)
        .fetch_optional(pool.inner())
        .await
        .ok()
        .flatten()?;
        row.try_get("content_revision").ok()
    }
}

pub(super) async fn read_measurement(
    pool: &DbPool,
    identity: &str,
    tag: &str,
) -> Result<Option<LoudnessMeasurement>, sqlx::Error> {
    let raw: Option<String> = sqlx::query_scalar(
        "SELECT measurement_json FROM playback_loudness_measurements WHERE cache_key = ? AND expires_at > ?",
    ).bind(loudness_measurement_key(identity, tag)).bind(Utc::now().timestamp_millis())
        .fetch_optional(pool.inner()).await?;
    Ok(raw.and_then(|raw| parse_loudness(&raw).ok()))
}

pub(super) async fn store_measurement(
    pool: &DbPool,
    identity: &str,
    tag: &str,
    measurement: &LoudnessMeasurement,
) -> Result<(), sqlx::Error> {
    let encoded =
        serde_json::to_string(measurement).map_err(|error| sqlx::Error::Encode(Box::new(error)))?;
    let now = Utc::now().timestamp_millis();
    let mut tx = begin_sqlite_write(
        pool.inner(),
        "UPDATE playback_loudness_measurements SET expires_at=expires_at WHERE 0",
    )
    .await?;
    sqlx::query(
        "INSERT INTO playback_loudness_measurements (cache_key, measurement_json, expires_at)
         VALUES (?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET
         measurement_json=excluded.measurement_json, expires_at=excluded.expires_at",
    )
    .bind(loudness_measurement_key(identity, tag))
    .bind(encoded)
    .bind(now + LOUDNESS_CACHE_TTL_MS)
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

// ============================================================================
// Shared Library Analysis Scan Queue (`loudness_scan_jobs` & `silence_scan_jobs`)
// ============================================================================

/// Status of a library-wide or playlist-scoped loudness/silence scan job.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryScanStatus {
    pub id: String,
    /// `"discovering" | "running" | "completed" | "failed"`.
    pub status: String,
    pub total_tracks: i64,
    pub completed_tracks: i64,
    pub skipped_tracks: i64,
    pub failed_tracks: i64,
    pub current_track: Option<String>,
    pub warning: Option<String>,
    pub parameters: HashMap<String, f64>,
}

/// Error returned when a conflicting scan job with different parameters or scope is already running.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("Another scan is already running. Wait for it to finish before starting this scan.")]
pub struct ScanParametersConflict;

pub(super) fn loudness_storage_error(error: impl std::fmt::Display) -> ServerError {
    tracing::warn!(%error, "Loudness analysis database operation failed");
    ServerError::ServiceUnavailable("Loudness analysis storage is unavailable".into())
}
