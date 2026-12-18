//! # Stable Library Identity & Content Revision Mapping (`catalog::library`)
//!
//! Complete Rust port of `server/src/domain/library.ts`.
//!
//! ## Core Invariants
//! - Maps `(connection_id, provider_item_id, item_type)` to a stable MusicDeck ID
//!   (`md_<24-char nanoid>` for tracks/albums/artists, `mdart_<24-char nanoid>` for artwork).
//! - Scoping by `item_type` ensures a Jellyfin item (whose artwork reference is its own
//!   item ID) maintains distinct `md_...` and `mdart_...` identities.
//! - Tracks carry a mutable `content_revision` UUID in `library_items` that rotates
//!   automatically whenever a provider reports a changed content fingerprint/path or
//!   completes a library rescan, invalidating stale silence-trim and loudness caches.

use chrono::Utc;
use std::collections::{HashMap, HashSet};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{Acquire, Row, SqliteConnection};
use uuid::Uuid;

use crate::db::{DbError, DbPool, create_id};

/// Discriminant for `library_items.type` and `library_item_sources.item_type`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LibraryItemType {
    /// Audio track.
    Track,
    /// Album collection.
    Album,
    /// Artist profile.
    Artist,
    /// Cover/avatar artwork asset.
    Artwork,
}

impl LibraryItemType {
    /// Returns the database column literal (`"track"`, `"album"`, `"artist"`, `"artwork"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Track => "track",
            Self::Album => "album",
            Self::Artist => "artist",
            Self::Artwork => "artwork",
        }
    }

    /// Parses a database item type string.
    #[must_use]
    pub fn parse_str(raw: &str) -> Option<Self> {
        match raw.trim() {
            "track" => Some(Self::Track),
            "album" => Some(Self::Album),
            "artist" => Some(Self::Artist),
            "artwork" => Some(Self::Artwork),
            _ => None,
        }
    }
}

/// Provider-scoped reference `(connection_id, provider_item_id)`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRef {
    /// `backend_connections.id` of the upstream provider.
    pub connection_id: String,
    /// Provider-native item identifier.
    pub provider_item_id: String,
}

pub(crate) type ProviderIdentities = HashMap<LibraryItemType, HashMap<String, String>>;

/// Optional track content hint observed during catalog reads (`contentRevision.ts`).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct TrackContentHint {
    /// SHA-256 fingerprint of provider-reported file attributes (size, mtime, suffix).
    pub fingerprint: Option<String>,
    /// Canonical JSON string of sorted provider attributes.
    pub metadata_json: Option<String>,
    /// Optional provider-reported file path.
    pub file_path: Option<String>,
}

/// Service managing `library_items` and `library_item_sources` identity mappings.
#[derive(Debug, Clone)]
pub struct LibraryService {
    db: DbPool,
    music_root: Option<String>,
}

impl LibraryService {
    /// Creates a new [`LibraryService`] backed by `db` and an optional `music_root` path.
    #[must_use]
    pub const fn new(db: DbPool, music_root: Option<String>) -> Self {
        Self { db, music_root }
    }

    /// Returns the configured `music_root` path, if any.
    #[must_use]
    pub fn music_root(&self) -> Option<&str> {
        self.music_root.as_deref()
    }

    /// Resolves or creates the stable MusicDeck ID (`md_...` or `mdart_...`) for `ref_item`
    /// under `item_type`.
    pub async fn ensure_id(
        &self,
        item_type: LibraryItemType,
        ref_item: &SourceRef,
        content: Option<&TrackContentHint>,
    ) -> Result<String, DbError> {
        if let Some(id) = self.find_id(item_type, ref_item).await? {
            if item_type == LibraryItemType::Track
                && let Some(hint) = content
            {
                self.observe_content(&id, ref_item, hint).await?;
            }
            return Ok(id);
        }

        let mut tx = self.db.inner().begin().await?;
        let id = Self::ensure_id_in(&mut tx, item_type, &ref_item.connection_id, &ref_item.provider_item_id).await?;
        tx.commit().await?;

        if item_type == LibraryItemType::Track
            && let Some(hint) = content
        {
            self.observe_content(&id, ref_item, hint).await?;
        }
        Ok(id)
    }

    /// Register missing sources of a given [`LibraryItemType`] in bounded SQLite batches
    /// before serving a cold catalog window.
    pub(crate) async fn ensure_item_ids(
        &self,
        item_type: LibraryItemType,
        connection_id: &str,
        missing: &[&str],
    ) -> Result<HashMap<String, String>, DbError> {
        let mut identities = HashMap::with_capacity(missing.len());
        // Bound each writer lease so playback can continue committing checkpoints.
        for batch in missing.chunks(128) {
            let mut tx = self.db.inner().begin().await?;
            for &provider_id in batch {
                let id = Self::ensure_id_in(&mut tx, item_type, connection_id, provider_id).await?;
                identities.insert(provider_id.to_owned(), id);
            }
            tx.commit().await?;
        }
        Ok(identities)
    }

    /// Register missing track sources before serving a cold catalog window.
    pub(crate) async fn ensure_track_ids(
        &self,
        connection_id: &str,
        missing: &[&str],
    ) -> Result<HashMap<String, String>, DbError> {
        self.ensure_item_ids(LibraryItemType::Track, connection_id, missing)
            .await
    }

    async fn ensure_id_in(
        conn: &mut SqliteConnection,
        item_type: LibraryItemType,
        connection_id: &str,
        provider_id: &str,
    ) -> Result<String, DbError> {
        let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let id = if item_type == LibraryItemType::Artwork {
            create_id("mdart")
        } else {
            create_id("md")
        };
        let revision = if item_type == LibraryItemType::Track {
            Uuid::new_v4().to_string()
        } else {
            String::new()
        };

        // Take the writer lock before checking again. Another request may have
        // discovered this artist, album, or artwork after the initial lookup.
        let inserted = sqlx::query_scalar::<_, String>(
            r"
            INSERT INTO library_items (id, type, created_at, updated_at, content_revision)
            SELECT ?, ?, ?, ?, ?
            WHERE NOT EXISTS (
                SELECT 1 FROM library_item_sources
                WHERE connection_id = ? AND provider_item_id = ? AND item_type = ?
            )
            RETURNING id;
            ",
        )
        .bind(&id)
        .bind(item_type.as_str())
        .bind(&now_iso)
        .bind(&now_iso)
        .bind(&revision)
        .bind(connection_id)
        .bind(provider_id)
        .bind(item_type.as_str())
        .fetch_optional(&mut *conn)
        .await?;

        let id = if let Some(id) = inserted {
            sqlx::query(
                r"
                INSERT INTO library_item_sources
                  (library_item_id, item_type, connection_id, provider_item_id, created_at)
                VALUES (?, ?, ?, ?, ?);
                ",
            )
            .bind(&id)
            .bind(item_type.as_str())
            .bind(connection_id)
            .bind(provider_id)
            .bind(&now_iso)
            .execute(&mut *conn)
            .await?;
            id
        } else {
            sqlx::query_scalar(
                "SELECT library_item_id FROM library_item_sources
                 WHERE connection_id = ? AND provider_item_id = ? AND item_type = ?;",
            )
            .bind(connection_id)
            .bind(provider_id)
            .bind(item_type.as_str())
            .fetch_one(&mut *conn)
            .await?
        };

        Ok(id)
    }

    pub(crate) async fn find_id(
        &self,
        item_type: LibraryItemType,
        ref_item: &SourceRef,
    ) -> Result<Option<String>, DbError> {
        Ok(sqlx::query_scalar(
            r"
            SELECT library_item_id AS id
            FROM library_item_sources
            WHERE connection_id = ? AND provider_item_id = ? AND item_type = ?;
            ",
        )
        .bind(&ref_item.connection_id)
        .bind(&ref_item.provider_item_id)
        .bind(item_type.as_str())
        .fetch_optional(self.db.inner())
        .await?)
    }

    pub(crate) async fn provider_identities(
        &self,
        connection_id: &str,
    ) -> Result<ProviderIdentities, DbError> {
        let mut identities = ProviderIdentities::new();
        let rows = sqlx::query_as::<_, (String, String, String)>(
            "SELECT item_type, provider_item_id, library_item_id FROM library_item_sources
             WHERE connection_id = ? ORDER BY provider_item_id, item_type, library_item_id",
        )
        .bind(connection_id)
        .fetch_all(self.db.inner())
        .await?;
        for (kind, provider_id, library_id) in rows {
            if let Some(kind) = LibraryItemType::parse_str(&kind) {
                identities.entry(kind).or_default().entry(provider_id).or_insert(library_id);
            }
        }
        Ok(identities)
    }

    pub(crate) async fn provider_item_sources(
        &self,
        item_type: LibraryItemType,
        connection_id: &str,
    ) -> Result<HashMap<String, Vec<SourceRef>>, DbError> {
        let rows = sqlx::query_as::<_, (String, String, String)>(
            "SELECT source.library_item_id, source.connection_id, source.provider_item_id
             FROM library_item_sources AS source JOIN (
                 SELECT DISTINCT library_item_id FROM library_item_sources
                 WHERE connection_id = ? AND item_type = ?
             ) AS owned USING (library_item_id)
             ORDER BY source.created_at ASC",
        )
        .bind(connection_id)
        .bind(item_type.as_str())
        .fetch_all(self.db.inner())
        .await?;
        let mut sources = HashMap::<String, Vec<SourceRef>>::new();
        for (id, connection_id, provider_item_id) in rows {
            sources
                .entry(id)
                .or_default()
                .push(SourceRef { connection_id, provider_item_id });
        }
        Ok(sources)
    }

    pub(crate) async fn provider_track_sources(
        &self,
        connection_id: &str,
    ) -> Result<HashMap<String, Vec<SourceRef>>, DbError> {
        self.provider_item_sources(LibraryItemType::Track, connection_id)
            .await
    }

    /// Convenience wrapper for `ensure_id(LibraryItemType::Artwork, ref_item, None)`.
    pub async fn ensure_artwork_id(&self, ref_item: &SourceRef) -> Result<String, DbError> {
        self.ensure_id(LibraryItemType::Artwork, ref_item, None).await
    }

    /// Returns all mapped [`SourceRef`]s for `library_item_id` in insertion order (`created_at ASC`).
    pub async fn get_sources(&self, library_item_id: &str) -> Result<Vec<SourceRef>, DbError> {
        let rows = sqlx::query(
            r"
            SELECT connection_id, provider_item_id
            FROM library_item_sources
            WHERE library_item_id = ?
            ORDER BY created_at ASC;
            ",
        )
        .bind(library_item_id)
        .fetch_all(self.db.inner())
        .await?;

        let mut sources = Vec::with_capacity(rows.len());
        for row in rows {
            sources.push(SourceRef {
                connection_id: row.try_get("connection_id")?,
                provider_item_id: row.try_get("provider_item_id")?,
            });
        }
        Ok(sources)
    }

    /// Returns the first-mapped [`SourceRef`] for `library_item_id`, if any.
    pub async fn get_primary_source(
        &self,
        library_item_id: &str,
    ) -> Result<Option<SourceRef>, DbError> {
        Ok(self.get_sources(library_item_id).await?.into_iter().next())
    }

    /// Batch-fetches the first-mapped [`SourceRef`] for every ID in `library_item_ids`
    /// using chunked `IN (...)` queries (avoiding per-track SQLite round trips on large playlists).
    pub async fn get_primary_sources(
        &self,
        library_item_ids: &[String],
    ) -> Result<HashMap<String, SourceRef>, DbError> {
        let mut unique: Vec<&str> = Vec::with_capacity(library_item_ids.len());
        let mut seen = HashSet::with_capacity(library_item_ids.len());
        for id in library_item_ids {
            let trimmed = id.trim();
            if !trimmed.is_empty() && seen.insert(trimmed) {
                unique.push(trimmed);
            }
        }
        let mut out = HashMap::with_capacity(unique.len());
        for chunk in unique.chunks(400) {
            let placeholders = vec!["?"; chunk.len()].join(",");
            let sql = format!(
                "SELECT library_item_id, connection_id, provider_item_id
                 FROM library_item_sources
                 WHERE library_item_id IN ({placeholders})
                 ORDER BY created_at ASC;"
            );
            let mut q = sqlx::query(&sql);
            for id in chunk {
                q = q.bind(*id);
            }
            let rows = q.fetch_all(self.db.inner()).await?;
            for row in rows {
                let item_id: String = row.try_get("library_item_id")?;
                out.entry(item_id).or_insert_with(|| SourceRef {
                    connection_id: row.try_get("connection_id").unwrap_or_default(),
                    provider_item_id: row.try_get("provider_item_id").unwrap_or_default(),
                });
            }
        }
        Ok(out)
    }

    /// Queries the [`LibraryItemType`] for `library_item_id`.
    pub async fn get_item_type(
        &self,
        library_item_id: &str,
    ) -> Result<Option<LibraryItemType>, DbError> {
        let row = sqlx::query("SELECT type FROM library_items WHERE id = ?;")
            .bind(library_item_id)
            .fetch_optional(self.db.inner())
            .await?;

        let Some(row) = row else {
            return Ok(None);
        };
        let type_str: String = row.try_get("type")?;
        Ok(LibraryItemType::parse_str(&type_str))
    }

    /// Attaches an additional provider [`SourceRef`] to an existing `library_item_id`.
    pub async fn add_source(
        &self,
        library_item_id: &str,
        ref_item: &SourceRef,
    ) -> Result<(), DbError> {
        let Some(item_type) = self.get_item_type(library_item_id).await? else {
            return Err(DbError::InvalidPath(format!(
                "Unknown library item: {library_item_id}"
            )));
        };

        let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        sqlx::query(
            r"
            INSERT OR IGNORE INTO library_item_sources
              (library_item_id, item_type, connection_id, provider_item_id, created_at)
            VALUES (?, ?, ?, ?, ?);
            ",
        )
        .bind(library_item_id)
        .bind(item_type.as_str())
        .bind(&ref_item.connection_id)
        .bind(&ref_item.provider_item_id)
        .bind(&now_iso)
        .execute(self.db.inner())
        .await?;

        Ok(())
    }

    /// Returns `true` if `library_item_id` exists in `library_items`.
    pub async fn exists(&self, library_item_id: &str) -> Result<bool, DbError> {
        let row = sqlx::query("SELECT 1 FROM library_items WHERE id = ?;")
            .bind(library_item_id)
            .fetch_optional(self.db.inner())
            .await?;
        Ok(row.is_some())
    }

    /// Reads the current `content_revision` token for a track.
    pub async fn get_content_revision(&self, track_id: &str) -> Result<Option<String>, DbError> {
        Ok(self.track_content_revision(track_id).await?.filter(|revision| !revision.is_empty()))
    }

    /// An empty revision is valid for an older row. `None` means the track does not exist.
    pub(crate) async fn track_content_revision(&self, track_id: &str) -> Result<Option<String>, DbError> {
        Ok(sqlx::query_scalar(
            "SELECT content_revision FROM library_items WHERE id = ? AND type = 'track';",
        )
        .bind(track_id)
        .fetch_optional(self.db.inner())
        .await?)
    }

    /// Rotates `content_revision` and invalidates cached silence analyses for all tracks
    /// belonging to `connection_id` after a provider rescan in bounded chunks (1,000 rows/tx)
    /// so SQLite writers are never stalled behind a single 1M-row transaction.
    pub async fn invalidate_connection_content(&self, connection_id: &str) -> Result<(), DbError> {
        let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let track_ids: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT library_item_id FROM library_item_sources
             WHERE connection_id = ? AND item_type = 'track';",
        )
        .bind(connection_id)
        .fetch_all(self.db.inner())
        .await?;

        for chunk in track_ids.chunks(400) {
            let mut conn = self.db.inner().acquire().await?;
            let mut tx = conn.begin().await?;
            let placeholders = vec!["?"; chunk.len()].join(",");

            let update_sql = format!(
                "UPDATE library_items
                 SET content_revision = lower(hex(randomblob(16))), updated_at = ?
                 WHERE type = 'track' AND id IN ({placeholders});"
            );
            let mut q1 = sqlx::query(&update_sql).bind(&now_iso);
            for id in chunk {
                q1 = q1.bind(id);
            }
            q1.execute(&mut *tx).await?;

            let del1_sql = format!(
                "DELETE FROM track_silence_analysis WHERE track_id IN ({placeholders});"
            );
            let mut q2 = sqlx::query(&del1_sql);
            for id in chunk {
                q2 = q2.bind(id);
            }
            q2.execute(&mut *tx).await?;

            let del2_sql = format!(
                "DELETE FROM track_silence_analysis_profiles WHERE track_id IN ({placeholders});"
            );
            let mut q3 = sqlx::query(&del2_sql);
            for id in chunk {
                q3 = q3.bind(id);
            }
            q3.execute(&mut *tx).await?;

            tx.commit().await?;
        }
        Ok(())
    }

    async fn observe_content(
        &self,
        track_id: &str,
        ref_item: &SourceRef,
        hint: &TrackContentHint,
    ) -> Result<(), DbError> {
        let mut conn = self.db.inner().acquire().await?;
        let mut tx = conn.begin().await?;

        let prev_row = sqlx::query(
            r"
            SELECT content_fingerprint, file_path
            FROM library_item_sources
            WHERE library_item_id = ? AND connection_id = ? AND provider_item_id = ?;
            ",
        )
        .bind(track_id)
        .bind(&ref_item.connection_id)
        .bind(&ref_item.provider_item_id)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(prev_row) = prev_row else {
            tx.rollback().await?;
            return Ok(());
        };

        let prev_fp: Option<String> = prev_row.try_get("content_fingerprint")?;
        let prev_path: Option<String> = prev_row.try_get("file_path")?;

        let computed_fp = hint.metadata_json.as_deref().map_or_else(
            || hint.fingerprint.clone(),
            |json| {
                let digest = Sha256::digest(json.as_bytes());
                let mut hex = String::with_capacity(64);
                for b in digest {
                    use std::fmt::Write;
                    let _ = write!(&mut hex, "{b:02x}");
                }
                Some(hex)
            },
        );

        let changed = (computed_fp.is_some() && prev_fp != computed_fp)
            || (hint.file_path.is_some() && prev_path.is_some() && prev_path != hint.file_path);

        if changed {
            let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            sqlx::query(
                "UPDATE library_items SET content_revision = ?, updated_at = ? WHERE id = ? AND type = 'track';",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&now_iso)
            .bind(track_id)
            .execute(&mut *tx)
            .await?;

            sqlx::query("DELETE FROM track_silence_analysis WHERE track_id = ?;")
                .bind(track_id)
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM track_silence_analysis_profiles WHERE track_id = ?;")
                .bind(track_id)
                .execute(&mut *tx)
                .await?;
        }

        sqlx::query(
            r"
            UPDATE library_item_sources
            SET content_fingerprint = COALESCE(?, content_fingerprint),
                content_metadata_json = COALESCE(?, content_metadata_json),
                file_path = COALESCE(?, file_path)
            WHERE library_item_id = ? AND connection_id = ? AND provider_item_id = ?;
            ",
        )
        .bind(&computed_fp)
        .bind(&hint.metadata_json)
        .bind(&hint.file_path)
        .bind(track_id)
        .bind(&ref_item.connection_id)
        .bind(&ref_item.provider_item_id)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(())
    }
}
