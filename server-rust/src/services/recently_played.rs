//! # Recently Played Queue & Retention Service (`services::recently_played`)
//!
//! Complete Rust port of `server/src/domain/recently-played.ts`.
//!
//! ## Retention & Multi-User Rules
//! - Stores up to [`RECENTLY_PLAYED_RETENTION`] (`100`) rows per user in `recently_played`,
//!   returning the most recent [`RECENTLY_PLAYED_LIMIT`] (`50`) distinct tracks played
//!   within the last [`LISTENING_WINDOW_DAYS`] (`45` days).
//! - The `taste_recently_played` eligibility view has its own bounded 100-row
//!   retention (migration 59); ordinary private reports cannot evict taste rows.
//! - [`can_use_provider_history`] returns `true` only when at most 1 enabled user account
//!   exists on the server so shared Navidrome/Jellyfin service accounts never leak one
//!   person's external client plays into another user's recently played list.

use chrono::{Duration, Utc};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use crate::profile::{TasteProfileManager, taste_recording_key as recording_key};

use crate::db::{DbError, DbPool, create_id};

/// Maximum number of distinct recently-played tracks returned to clients.
pub const RECENTLY_PLAYED_LIMIT: i64 = 50;

/// Maximum number of raw rows retained per user in `recently_played`.
pub const RECENTLY_PLAYED_RETENTION: i64 = 100;

/// Rolling window in days (`45`) for recently played queries.
pub const LISTENING_WINDOW_DAYS: i64 = 45;

/// Deduplicated play from listening history or the legacy recently played table.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentlyPlayedEntry {
    /// Stable MusicDeck track ID.
    pub track_id: String,
    /// ISO-8601 timestamp of the most recent play.
    pub played_at: String,
    #[serde(skip)]
    pub(crate) track_json: Option<String>,
    #[serde(skip)]
    pub(crate) duration_seconds: Option<f64>,
}

/// Computes the ISO-8601 cutoff timestamp for [`LISTENING_WINDOW_DAYS`] ago.
#[must_use]
pub fn listening_window_start_iso() -> String {
    (Utc::now() - Duration::days(LISTENING_WINDOW_DAYS))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Returns `true` if at most one active (`disabled = 0`) user exists in `users`,
/// matching `canUseProviderHistory(db)` in `server/src/domain/recently-played.ts`.
pub async fn can_use_provider_history(pool: &DbPool) -> Result<bool, DbError> {
    let row = sqlx::query("SELECT COUNT(*) AS count FROM users WHERE disabled = 0;")
        .fetch_one(pool.inner())
        .await?;
    let count: i64 = row.try_get("count")?;
    Ok(count <= 1)
}

/// Records a track play in `recently_played` and trims rows older than the newest
/// [`RECENTLY_PLAYED_RETENTION`] (`100`) entries for `user_id` inside a single transaction.
pub async fn add_recently_played(
    pool: &DbPool,
    user_id: &str,
    track_id: &str,
    played_at_iso: Option<&str>,
    taste_excluded: bool,
    playback_session_id: Option<&str>,
    taste_recording_key: Option<&str>,
) -> Result<String, DbError> {
    let id = create_id("recent");
    let played_at = played_at_iso.map_or_else(
        || Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        str::to_owned,
    );

    let mut tx = crate::db::begin_sqlite_write(pool.inner(), "UPDATE recently_played SET id = id WHERE 0").await?;
    let snapshot: Option<String> = sqlx::query_scalar("SELECT track_json FROM smart_playlist_track_payloads WHERE track_id = ?")
        .bind(track_id).fetch_optional(&mut *tx).await?;
    let key = taste_recording_key.map(str::to_owned).or_else(|| {
        let value: serde_json::Value = serde_json::from_str(snapshot.as_deref()?).ok()?;
        Some(recording_key(value.get("title")?.as_str()?, value.get("artistName")?.as_str()?))
    });
    let session_excluded: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM listening_events WHERE user_id = ? AND playback_session_id = ? AND taste_excluded = 1)")
        .bind(user_id).bind(playback_session_id).fetch_one(&mut *tx).await?;
    let policy = TasteProfileManager::assess_on_conn(&mut tx, user_id, track_id,
        &played_at, Some(&played_at), taste_excluded || session_excluded, None, key.as_deref()).await?;
    let taste_excluded = policy.excluded;

    sqlx::query(
        r"
        INSERT INTO recently_played
          (id, user_id, track_id, played_at, taste_excluded, playback_session_id, taste_recording_key)
        VALUES (?, ?, ?, ?, ?, ?, ?);
        ",
    )
    .bind(&id)
    .bind(user_id)
    .bind(track_id)
    .bind(&played_at)
    .bind(i64::from(taste_excluded))
    .bind(playback_session_id)
    .bind(&key)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        r"
        DELETE FROM recently_played
        WHERE user_id = ?
          AND id NOT IN (
            SELECT id
            FROM recently_played
            WHERE user_id = ?
            ORDER BY played_at DESC
            LIMIT ?
          );
        ",
    )
    .bind(user_id)
    .bind(user_id)
    .bind(RECENTLY_PLAYED_RETENTION)
    .execute(&mut *tx)
    .await?;

    TasteProfileManager::record_policy_change(&mut tx, user_id, taste_excluded, !taste_excluded).await?;
    tx.commit().await?;
    Ok(id)
}

/// Queries a page of distinct track IDs from counted listening events and legacy plays.
pub async fn list_recently_played_entries(
    pool: &DbPool,
    user_id: &str,
    taste_only: bool,
    offset: i64,
) -> Result<Vec<RecentlyPlayedEntry>, DbError> {
    let table = if taste_only {
        "taste_recently_played"
    } else {
        "recently_played"
    };
    let events = if taste_only {
        "taste_listening_events"
    } else {
        "listening_events"
    };
    let cutoff = listening_window_start_iso();
    let sql = format!(
        r"
        WITH plays AS (
            SELECT track_id, played_at, NULL AS track_json, NULL AS duration_seconds
            FROM {table}
            WHERE user_id = ?1 AND played_at >= ?2
            UNION ALL
            SELECT track_id, created_at, track_json, duration_seconds
            FROM {events}
            WHERE user_id = ?1 AND created_at >= ?2 AND counted = 1
        ), ranked AS (
            SELECT *, MAX(played_at) OVER (PARTITION BY track_id) AS latest_played_at,
            ROW_NUMBER() OVER (
                PARTITION BY track_id
                ORDER BY track_json IS NULL, played_at DESC
            ) AS play_rank
            FROM plays
        )
        SELECT track_id, latest_played_at AS played_at, track_json, duration_seconds
        FROM ranked
        WHERE play_rank = 1
        ORDER BY latest_played_at DESC, track_id
        LIMIT ?3 OFFSET ?4;
        "
    );

    let rows = sqlx::query(&sql)
        .bind(user_id)
        .bind(cutoff)
        .bind(RECENTLY_PLAYED_LIMIT)
        .bind(offset)
        .fetch_all(pool.inner())
        .await?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(RecentlyPlayedEntry {
            track_id: row.try_get("track_id")?,
            played_at: row.try_get("played_at")?,
            track_json: row.try_get("track_json")?,
            duration_seconds: row.try_get("duration_seconds")?,
        });
    }
    Ok(out)
}
