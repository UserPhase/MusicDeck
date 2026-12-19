//! # Playlist CRUD, Compare-And-Swap Reordering & Batch Mutation Service (`playlists::service`)
//!
//! Complete Rust port of `server/src/domain/playlist-service.ts`.
//!
//! ## Relational & Concurrency Guarantees
//! 1. **Authoritative Local SQLite Store (`playlists` & `playlist_items`)**:
//!    - Every playlist item row (`id = mdpli_<nanoid>`) stores its zero-based `position`,
//!      `connection_id`, `provider_track_id`, `library_track_id`, `external_track_json`,
//!      and `added_by_user_id`.
//! 2. **Compare-And-Swap (CAS) Entry Reordering ([`PlaylistService::reorder_items`])**:
//!    - Inside an atomic SQLite transaction (`BEGIN` ... `COMMIT`), fetches the current
//!      ordered `playlist_items.id` sequence and verifies it matches `expected_item_ids`
//!      element-by-element. If another collaborator or tab modified the playlist concurrently,
//!      aborts with [`PlaylistError::Conflict`] (`HTTP 409 PLAYLIST_CONFLICT`).
//!    - Validates that `item_ids` is a bijective permutation of the existing item IDs
//!      (every occurrence ID present exactly once) before updating `position = 0..N`.
//! 3. **Batch Track Add & Remove ([`PlaylistService::edit_tracks`])**:
//!    - `Add`: Deduplicates `(connection_id, provider_track_id)` pairs against existing
//!      items and appends new `mdpli_...` entries at contiguous positions starting at `items.len()`.
//!    - `Remove`: Verifies `expected_item_ids` via CAS, deletes the selected `item_ids`,
//!      and compacts remaining item positions to `0..M` inside the same transaction.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::{Duration, Instant};

use chrono::Utc;
use futures_util::future::join_all;
use futures_util::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{Acquire, Executor, Row, Sqlite, SqliteConnection};
use thiserror::Error;

use crate::auth::SessionUser;
use crate::avatars::avatar_url_for;
use crate::catalog::track_dedup::TrackDedup;
use crate::catalog::{CatalogService, LibraryService, SourceRef, SourceResolver};
use crate::db::{DbError, DbPool, create_id};
use crate::playlists::artwork::{
    COLLAGE_SIZE, COLLAGE_TILE_COUNT, PlaylistArtworkCache, PlaylistArtworkDescriptor,
    PlaylistArtworkMode, PlaylistArtworkService, RenderedArtwork, compose_svg_2x2_collage,
    describe_from_refs, describe_on_conn, load_svg_tile, render_custom_cover, resolve_artwork_size,
};

const PLAYLIST_LOOKUPS_PER_REQUEST: usize = 12;
static PLAYLIST_LOOKUP_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(32);

pub(crate) struct PlaylistReadTiming {
    pub database: Duration,
    pub hydration: Duration,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct PlaylistWindow {
    pub offset: u32,
    pub limit: u32,
    pub revision: Option<(i64, i64)>,
}

/// Sharing visibility mode on `playlists.sharing_mode` (Migration 45).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PlaylistVisibility {
    /// Visible and editable only by the owner (and admins).
    #[default]
    Private,
    /// Readable by invited viewers/collaborators or via share link.
    SharedRead,
    /// Editable by invited collaborators.
    Collaborative,
    /// Visible to all authenticated users on the server.
    PublicServer,
}

impl PlaylistVisibility {
    /// Parses a database `sharing_mode` string.
    #[must_use]
    pub fn parse_str(raw: &str) -> Self {
        match raw.trim() {
            "SHARED_READ" => Self::SharedRead,
            "COLLABORATIVE" => Self::Collaborative,
            "PUBLIC_SERVER" => Self::PublicServer,
            _ => Self::Private,
        }
    }

    /// Returns the database string representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Private => "PRIVATE",
            Self::SharedRead => "SHARED_READ",
            Self::Collaborative => "COLLABORATIVE",
            Self::PublicServer => "PUBLIC_SERVER",
        }
    }
}

/// Computed viewer access flags attached to playlist responses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistPermissions {
    /// Whether the viewer can read the playlist and its tracks.
    pub can_read: bool,
    /// Whether the viewer can add, remove, or reorder tracks.
    pub can_edit_tracks: bool,
    /// Whether the viewer can rename, delete, or change artwork/sharing settings.
    pub can_manage: bool,
}

/// Collaborator attribution attached to a hydrated [`PlaylistTrack`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackAddedByUser {
    /// User ID of the collaborator who added the track.
    pub id: String,
    /// Display name (`"Former member"` fallback if user was deleted).
    pub display_name: String,
    /// Optional versioned avatar URL.
    pub avatar_url: Option<String>,
}

/// Hydrated track occurrence inside a [`PlaylistRecord`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistTrack {
    /// Unique occurrence ID in `playlist_items.id` (`mdpli_<nanoid>`).
    pub playlist_item_id: String,
    /// ISO-8601 timestamp when the item was added to the playlist.
    pub playlist_added_at: String,
    /// Optional user ID who added the track.
    pub added_by_user_id: Option<String>,
    /// Optional hydrated collaborator profile.
    pub added_by: Option<TrackAddedByUser>,
    /// Flattened track metadata fields (`id`, `title`, `artistName`, `albumName`, `streamUrl`, etc.).
    #[serde(flatten)]
    pub track: Value,
}

/// Complete MusicDeck playlist representation (`Playlist & { ownerUserId }`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistRecord {
    /// Playlist ID (`mdpl_<nanoid>`).
    pub id: String,
    /// Upstream provider playlist ID (or `id` when local-only).
    pub provider_id: String,
    /// Owning user ID (`None` for server-wide legacy public playlists).
    pub owner_user_id: Option<String>,
    /// Playlist title.
    pub name: String,
    /// Optional playlist description.
    pub description: Option<String>,
    /// ISO-8601 creation timestamp.
    pub created_at: String,
    /// Monotonically incremented edit revision (updated by SQLite triggers on item/metadata changes).
    pub edit_revision: i64,
    /// Sharing mode (`PRIVATE`, `SHARED_READ`, `COLLABORATIVE`, `PUBLIC_SERVER`).
    pub sharing_mode: PlaylistVisibility,
    /// Sharing revision counter.
    pub sharing_revision: i64,
    /// Whether plays from this playlist are excluded from the user's taste profile.
    pub exclude_from_taste: bool,
    /// Opaque artwork ID (`mdplart_<sig>_<playlistId>`).
    pub artwork_id: Option<String>,
    /// Relative MusicDeck artwork URL (`/api/artwork/mdplart_...`).
    pub artwork_url: Option<String>,
    /// Artwork resolution mode (`custom` or `collage`).
    pub artwork_mode: Option<PlaylistArtworkMode>,
    /// Total number of tracks in the playlist.
    pub song_count: usize,
    /// Viewer permissions for this playlist.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permissions: Option<PlaylistPermissions>,
    /// Complete ordered list of `playlist_items.id` occurrence tokens (included on detail reads).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_ids: Option<Vec<String>>,
    /// Hydrated tracks (included on detail reads).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tracks: Option<Vec<PlaylistTrack>>,
}

/// Input payload for `PATCH /api/playlists/:playlistId`.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistUpdatePayload {
    /// Optional updated playlist name (`1..=200` trimmed chars).
    pub name: Option<String>,
    /// Optional updated description (`<= 1000` chars, or `null` to clear).
    #[serde(default, with = "::serde_with::rust::double_option")]
    pub description: Option<Option<String>>,
}

/// Discriminated union payload for `POST /api/v1/playlists/:playlistId/tracks/batch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum PlaylistBatchEdit {
    /// Append tracks (skipping already-present `(connection_id, provider_track_id)` pairs).
    Add {
        /// Track IDs (`md_...`) to append (`1..=20000`).
        #[serde(rename = "trackIds")]
        track_ids: Vec<String>,
    },
    /// Remove specific occurrence IDs with Compare-And-Swap verification.
    Remove {
        /// Occurrence IDs (`mdpli_...`) to remove (`1..=20000`).
        #[serde(rename = "itemIds")]
        item_ids: Vec<String>,
        /// Caller's expected full ordered list of `playlist_items.id` before deletion.
        #[serde(rename = "expectedItemIds")]
        expected_item_ids: Vec<String>,
    },
}

/// Error taxonomy for playlist operations (`PlaylistEditError` in TypeScript).
#[derive(Debug, Error)]
pub enum PlaylistError {
    /// Invalid request parameters or reorder permutation (`400 Bad Request`, `VALIDATION_ERROR`).
    #[error("{0}")]
    Validation(String),

    /// Compare-And-Swap (`expectedItemIds`) mismatch (`409 Conflict`, `PLAYLIST_CONFLICT`).
    #[error("{0}")]
    Conflict(String),

    /// Caller lacks permission to view, edit, or manage the playlist (`403 Forbidden`).
    #[error("Playlist access denied")]
    AccessDenied,

    /// Playlist does not exist or is soft-deleted (`404 Not Found`).
    #[error("Playlist not found")]
    NotFound,

    /// Database error.
    #[error(transparent)]
    Db(#[from] DbError),

    /// Raw SQLx error.
    #[error("Playlist database error: {0}")]
    Sqlx(#[from] sqlx::Error),
}

#[derive(Debug, Clone)]
struct RawPlaylistRow {
    id: String,
    owner_user_id: Option<String>,
    name: String,
    description: Option<String>,
    #[allow(dead_code)]
    source_connection_id: Option<String>,
    source_playlist_id: Option<String>,
    created_at: String,
    edit_revision: i64,
    sharing_mode: PlaylistVisibility,
    sharing_revision: i64,
    exclude_from_taste: bool,
}

/// Playlist metadata for the user's recently played shelf.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentlyPlayedPlaylist {
    id: String,
    name: String,
    cover_art: Option<String>,
    is_smart: bool,
}

#[derive(Debug, Clone)]
struct RawPlaylistItemRow {
    id: String,
    #[allow(dead_code)]
    position: i64,
    connection_id: String,
    provider_track_id: String,
    library_track_id: Option<String>,
    created_at: String,
    external_track_json: Option<String>,
    added_by_user_id: Option<String>,
    added_by_name: Option<String>,
    added_by_avatar: Option<String>,
}

struct PlaylistSource {
    source: SourceRef,
    known_path: Option<String>,
}

/// MusicDeck playlist service coordinating SQLite persistence, permission checks,
/// track hydration, and dynamic 2x2 collage / custom artwork resolution.
#[derive(Debug, Clone)]
pub struct PlaylistService {
    db: DbPool,
    catalog: CatalogService,
    library: LibraryService,
    resolver: SourceResolver,
    artwork: PlaylistArtworkService,
}

impl PlaylistService {
    /// Constructs a new [`PlaylistService`].
    #[must_use]
    pub fn new(
        db: DbPool,
        catalog: CatalogService,
        library: LibraryService,
        resolver: SourceResolver,
    ) -> Self {
        let artwork = PlaylistArtworkService::new(db.clone());
        Self {
            db,
            catalog,
            library,
            resolver,
            artwork,
        }
    }

    /// Returns a reference to the [`PlaylistArtworkService`].
    #[must_use]
    pub const fn artwork(&self) -> &PlaylistArtworkService {
        &self.artwork
    }

    pub(crate) fn with_artwork_cache(mut self, cache: PlaylistArtworkCache) -> Self {
        self.artwork.set_cache(cache);
        self
    }

    /// Computes [`PlaylistPermissions`] for `user` on `playlist_id`.
    pub async fn permissions_for(
        &self,
        playlist_id: &str,
        user: &SessionUser,
    ) -> Result<PlaylistPermissions, PlaylistError> {
        let mut tx = self.db.inner().begin().await?;
        let Some(row) = Self::read_playlist_row(&mut *tx, playlist_id).await? else {
            return Ok(PlaylistPermissions {
                can_read: false,
                can_edit_tracks: false,
                can_manage: false,
            });
        };
        let perms = Self::read_permissions(&mut *tx, &row, user).await?;
        tx.commit().await?;
        Ok(perms)
    }

    async fn permissions_for_row(
        &self,
        row: &RawPlaylistRow,
        user: &SessionUser,
    ) -> Result<PlaylistPermissions, PlaylistError> {
        Self::read_permissions(self.db.inner(), row, user).await
    }

    async fn read_permissions<'e>(
        executor: impl Executor<'e, Database = Sqlite>,
        row: &RawPlaylistRow,
        user: &SessionUser,
    ) -> Result<PlaylistPermissions, PlaylistError> {
        let active = sqlx::query(
            "SELECT (SELECT role FROM playlist_permissions WHERE playlist_id = ? AND user_id = users.id) AS role FROM users WHERE id = ? AND disabled = 0;",
        )
        .bind(&row.id)
        .bind(&user.id)
        .fetch_optional(executor)
        .await?;
        let Some(active) = active else {
            return Ok(PlaylistPermissions { can_read: false, can_edit_tracks: false, can_manage: false });
        };
        let explicit_role: Option<String> = active.try_get("role")?;
        Ok(Self::permissions_for_role(row, user, explicit_role.as_deref()))
    }

    fn permissions_for_role(row: &RawPlaylistRow, user: &SessionUser, role: Option<&str>) -> PlaylistPermissions {
        let can_manage = row.owner_user_id.as_deref() == Some(user.id.as_str());
        if can_manage {
            return PlaylistPermissions { can_read: true, can_edit_tracks: true, can_manage };
        }
        let is_collaborator = role == Some("COLLABORATOR");
        let is_viewer = is_collaborator || role == Some("VIEWER");

        let can_read = match row.sharing_mode {
            PlaylistVisibility::PublicServer => true,
            PlaylistVisibility::SharedRead | PlaylistVisibility::Collaborative => is_viewer,
            PlaylistVisibility::Private => false,
        };

        let can_edit_tracks =
            row.sharing_mode == PlaylistVisibility::Collaborative && is_collaborator;

        PlaylistPermissions {
            can_read,
            can_edit_tracks,
            can_manage: false,
        }
    }

    /// Lists all non-deleted playlists readable by `user` ordered by `created_at ASC`.
    pub async fn list(&self, user: &SessionUser) -> Result<Vec<PlaylistRecord>, PlaylistError> {
        let rows = sqlx::query(
            r"
            SELECT p.*, membership.role AS viewer_role, cover.updated_at AS custom_updated_at,
                   (SELECT COUNT(*) FROM playlist_items WHERE playlist_id = p.id) AS item_count,
                   CASE WHEN cover.updated_at IS NULL THEN (
                       SELECT json_group_array(leading.ref) FROM (
                           SELECT COALESCE(library_track_id, connection_id || ':' || provider_track_id) AS ref
                           FROM playlist_items WHERE playlist_id = p.id ORDER BY position, id LIMIT ?
                       ) AS leading
                   ) END AS artwork_refs
            FROM playlists p
            LEFT JOIN playlist_permissions membership ON membership.playlist_id = p.id AND membership.user_id = ?
            LEFT JOIN playlist_artwork cover ON cover.playlist_id = p.id
            WHERE p.deleted_at IS NULL AND (
                p.owner_user_id = ? OR p.sharing_mode = 'PUBLIC_SERVER'
                OR (p.sharing_mode IN ('SHARED_READ', 'COLLABORATIVE') AND membership.role IN ('VIEWER', 'COLLABORATOR'))
            )
            ORDER BY p.created_at ASC;
            ",
        )
        .bind(COLLAGE_TILE_COUNT as i64)
        .bind(&user.id)
        .bind(&user.id)
        .fetch_all(self.db.inner())
        .await?;

        let mut playlists = Vec::new();
        for raw in rows {
            let row = map_playlist_row(&raw)?;
            let role: Option<String> = raw.try_get("viewer_role")?;
            let perms = Self::permissions_for_role(&row, user, role.as_deref());
            if !perms.can_read {
                continue;
            }
            let custom: Option<String> = raw.try_get("custom_updated_at")?;
            let refs: Option<String> = raw.try_get("artwork_refs")?;
            let refs = refs.as_deref().map(serde_json::from_str::<Vec<String>>).transpose()
                .map_err(|error| sqlx::Error::Decode(Box::new(error)))?.unwrap_or_default();
            let artwork = describe_from_refs(&row.id, custom.as_deref(), &refs);
            let count: i64 = raw.try_get("item_count")?;
            playlists.push(Self::make_record(row, artwork, count as usize, None, None, Some(perms)));
        }
        Ok(playlists)
    }

    /// Lists each playlist played during the listening window, newest play first (capped at 50).
    pub async fn list_recently_played(
        &self,
        user: &SessionUser,
    ) -> Result<Vec<RecentlyPlayedPlaylist>, PlaylistError> {
        let rows = sqlx::query(
            r"
            WITH recent AS (
                SELECT context_playlist_id, MAX(julianday(created_at)) AS last_played
                FROM listening_events
                WHERE user_id = ?1 AND created_at >= ?2 AND counted = 1 AND context_playlist_id IS NOT NULL
                  AND (EXISTS (SELECT 1 FROM playlists visible WHERE visible.id = context_playlist_id
                      AND visible.deleted_at IS NULL AND (visible.owner_user_id = ?1 OR visible.sharing_mode = 'PUBLIC_SERVER'
                          OR (visible.sharing_mode IN ('SHARED_READ', 'COLLABORATIVE') AND EXISTS (
                              SELECT 1 FROM playlist_permissions a WHERE a.playlist_id = visible.id
                                AND a.user_id = ?1 AND a.role IN ('VIEWER', 'COLLABORATOR')))))
                      OR EXISTS (SELECT 1 FROM smart_playlists own WHERE own.id = context_playlist_id AND own.user_id = ?1))
                GROUP BY context_playlist_id
                ORDER BY last_played DESC, context_playlist_id
                LIMIT 50
            )
            SELECT
                r.context_playlist_id AS id,
                p.id AS pl_id,
                p.name AS pl_name,
                p.owner_user_id AS pl_owner,
                p.sharing_mode AS pl_sharing_mode,
                membership.role AS viewer_role,
                cover.updated_at AS custom_updated_at,
                CASE WHEN p.id IS NOT NULL AND cover.updated_at IS NULL THEN (
                    SELECT json_group_array(leading.ref) FROM (
                        SELECT COALESCE(library_track_id, connection_id || ':' || provider_track_id) AS ref
                        FROM playlist_items WHERE playlist_id = p.id ORDER BY position, id LIMIT ?3
                    ) AS leading
                ) END AS artwork_refs,
                sp.name AS smart_name
            FROM recent r
            LEFT JOIN playlists p ON p.id = r.context_playlist_id AND p.deleted_at IS NULL
            LEFT JOIN playlist_permissions membership ON membership.playlist_id = p.id AND membership.user_id = ?1
            LEFT JOIN playlist_artwork cover ON cover.playlist_id = p.id
            LEFT JOIN smart_playlists sp ON sp.id = r.context_playlist_id AND sp.user_id = ?1
            ORDER BY r.last_played DESC, r.context_playlist_id;
            ",
        )
        .bind(&user.id)
        .bind(crate::services::recently_played::listening_window_start_iso())
        .bind(COLLAGE_TILE_COUNT as i64)
        .fetch_all(self.db.inner())
        .await?;

        let mut playlists = Vec::with_capacity(rows.len());
        for raw in rows {
            let id: String = raw.try_get("id")?;
            let pl_id: Option<String> = raw.try_get("pl_id")?;
            if pl_id.is_some() {
                let owner_user_id: Option<String> = raw.try_get("pl_owner")?;
                let sharing_mode = raw
                    .try_get::<Option<String>, _>("pl_sharing_mode")?
                    .as_deref()
                    .map(PlaylistVisibility::parse_str)
                    .unwrap_or(PlaylistVisibility::Private);
                let role: Option<String> = raw.try_get("viewer_role")?;
                let can_read = owner_user_id.as_deref() == Some(user.id.as_str())
                    || sharing_mode == PlaylistVisibility::PublicServer
                    || (matches!(
                        sharing_mode,
                        PlaylistVisibility::SharedRead | PlaylistVisibility::Collaborative
                    ) && matches!(role.as_deref(), Some("VIEWER" | "COLLABORATOR")));
                if can_read {
                    let name: String = raw.try_get("pl_name")?;
                    let custom: Option<String> = raw.try_get("custom_updated_at")?;
                    let refs: Option<String> = raw.try_get("artwork_refs")?;
                    let refs = refs
                        .as_deref()
                        .map(serde_json::from_str::<Vec<String>>)
                        .transpose()
                        .map_err(|error| sqlx::Error::Decode(Box::new(error)))?
                        .unwrap_or_default();
                    let cover_art = describe_from_refs(&id, custom.as_deref(), &refs).artwork_id;
                    playlists.push(RecentlyPlayedPlaylist {
                        id,
                        name,
                        cover_art,
                        is_smart: false,
                    });
                }
            } else if let Some(smart_name) = raw.try_get::<Option<String>, _>("smart_name")? {
                playlists.push(RecentlyPlayedPlaylist {
                    id,
                    name: smart_name,
                    cover_art: None,
                    is_smart: true,
                });
            }
        }
        Ok(playlists)
    }

    /// Fetches playlist metadata, permissions, artwork descriptor, and song count without
    /// hydrating all track rows via upstream providers (used by metadata/artwork mutations).
    pub async fn get_summary(
        &self,
        playlist_id: &str,
        user: &SessionUser,
    ) -> Result<Option<PlaylistRecord>, PlaylistError> {
        let mut tx = self.db.inner().begin().await?;
        let Some(row) = Self::read_playlist_row(&mut *tx, playlist_id).await? else {
            return Ok(None);
        };
        let perms = Self::read_permissions(&mut *tx, &row, user).await?;
        if !perms.can_read {
            return Ok(None);
        }
        let total = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM playlist_items WHERE playlist_id = ?;",
        )
        .bind(playlist_id)
        .fetch_one(&mut *tx)
        .await? as usize;
        let artwork = describe_on_conn(&mut tx, playlist_id).await?;
        tx.commit().await?;
        Ok(Some(Self::make_record(
            row,
            artwork,
            total,
            None,
            None,
            Some(perms),
        )))
    }

    /// Fetches a single playlist with its hydrated tracks and ordered `itemIds`.
    pub async fn get(
        &self,
        playlist_id: &str,
        user: &SessionUser,
    ) -> Result<Option<PlaylistRecord>, PlaylistError> {
        Ok(self
            .get_with_timing(playlist_id, user, None)
            .await?
            .map(|(record, _)| record))
    }

    pub(crate) async fn get_with_timing(
        &self,
        playlist_id: &str,
        user: &SessionUser,
        window: Option<PlaylistWindow>,
    ) -> Result<Option<(PlaylistRecord, PlaylistReadTiming)>, PlaylistError> {
        let started = Instant::now();
        let mut tx = self.db.inner().begin().await?;
        let Some(row) = Self::read_playlist_row(&mut *tx, playlist_id).await? else {
            return Ok(None);
        };
        let perms = Self::read_permissions(&mut *tx, &row, user).await?;
        if !perms.can_read {
            return Ok(None);
        }

        if let Some(expected) = window.and_then(|window| window.revision)
            && expected != (row.edit_revision, row.sharing_revision)
        {
            return Err(PlaylistError::Conflict("The playlist changed while loading its tracks.".into()));
        }
        let (limit, offset) = window.map_or((-1, 0), |window| (i64::from(window.limit), i64::from(window.offset)));
        let items = Self::read_item_rows(&mut *tx, playlist_id, limit, offset).await?;
        let sources = Self::read_item_sources(&mut tx, playlist_id, limit, offset).await?;
        let total = if window.is_some() {
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM playlist_items WHERE playlist_id = ?")
                .bind(playlist_id)
                .fetch_one(&mut *tx)
                .await? as usize
        } else {
            items.len()
        };
        let artwork = describe_on_conn(&mut tx, playlist_id).await?;
        tx.commit().await?;
        let database = started.elapsed();

        // The metadata, permissions and occurrence order came from one snapshot.
        // Let other requests use SQLite while this request waits for providers.
        let hydration_started = Instant::now();
        let item_ids: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
        let tracks = self.hydrate_items(items, sources).await;
        let hydration = hydration_started.elapsed();

        // Provider I/O may outlive a sharing change or account disable. Do not
        // return tracks from a snapshot whose access has since been revoked.
        let mut check = self.db.inner().begin().await?;
        let Some(current) = Self::read_playlist_row(&mut *check, playlist_id).await? else {
            return Ok(None);
        };
        let current_perms = Self::read_permissions(&mut *check, &current, user).await?;
        if !current_perms.can_read {
            return Ok(None);
        }
        if (row.edit_revision, row.sharing_revision) != (current.edit_revision, current.sharing_revision) {
            return Err(PlaylistError::Conflict("The playlist changed while loading its tracks.".into()));
        }
        check.commit().await?;

        Ok(Some((
            Self::make_record(
                row,
                artwork,
                total,
                Some(tracks),
                Some(item_ids),
                Some(current_perms),
            ),
            PlaylistReadTiming {
                database,
                hydration,
            },
        )))
    }

    /// Creates a new MusicDeck-owned playlist in SQLite.
    pub async fn create(
        &self,
        name: &str,
        user: &SessionUser,
        description: Option<&str>,
    ) -> Result<PlaylistRecord, PlaylistError> {
        let trimmed_name = name.trim();
        if trimmed_name.is_empty() || trimmed_name.chars().count() > 200 {
            return Err(PlaylistError::Validation(String::from(
                "Invalid playlist request",
            )));
        }
        if let Some(desc) = description
            && desc.chars().count() > 1000
        {
            return Err(PlaylistError::Validation(String::from(
                "Invalid playlist request",
            )));
        }

        let id = create_id("mdpl");
        let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let primary_conn = self.primary_connection_id().await?;
        let clean_desc = description.map(str::trim).filter(|s| !s.is_empty());

        sqlx::query(
            r"
            INSERT INTO playlists
              (id, owner_user_id, name, description, source_connection_id, source_playlist_id, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, NULL, ?, ?);
            ",
        )
        .bind(&id)
        .bind(&user.id)
        .bind(trimmed_name)
        .bind(clean_desc)
        .bind(primary_conn)
        .bind(&now_iso)
        .bind(&now_iso)
        .execute(self.db.inner())
        .await?;

        self.get(&id, user)
            .await?
            .ok_or(PlaylistError::NotFound)
    }

    /// Updates a playlist's `name` and/or `description`.
    pub async fn update(
        &self,
        playlist_id: &str,
        payload: PlaylistUpdatePayload,
        user: &SessionUser,
    ) -> Result<Option<PlaylistRecord>, PlaylistError> {
        if payload.name.is_none() && payload.description.is_none() {
            return Err(PlaylistError::Validation(String::from(
                "Invalid playlist update request",
            )));
        }
        if let Some(ref name) = payload.name {
            let trimmed = name.trim();
            if trimmed.is_empty() || trimmed.chars().count() > 200 {
                return Err(PlaylistError::Validation(String::from(
                    "Invalid playlist update request",
                )));
            }
        }
        if let Some(Some(ref desc)) = payload.description
            && desc.trim().chars().count() > 1000
        {
            return Err(PlaylistError::Validation(String::from(
                "Invalid playlist update request",
            )));
        }

        let Some(existing) = self.fetch_playlist_row(playlist_id).await? else {
            return Ok(None);
        };
        let perms = self.permissions_for_row(&existing, user).await?;
        if !perms.can_manage {
            return Err(PlaylistError::AccessDenied);
        }

        let next_name = payload
            .name
            .as_deref()
            .map(str::trim)
            .unwrap_or(&existing.name);
        let next_desc: Option<String> = match payload.description {
            Some(Some(d)) => {
                let t = d.trim();
                (!t.is_empty()).then(|| t.to_owned())
            }
            Some(None) => None,
            None => existing.description.clone(),
        };
        let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

        let changed = sqlx::query(
            "UPDATE playlists SET name = ?, description = ?, updated_at = ?
             WHERE id = ? AND deleted_at IS NULL AND owner_user_id = ?
               AND edit_revision = ? AND EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled = 0);",
        )
        .bind(next_name)
        .bind(next_desc)
        .bind(&now_iso)
        .bind(playlist_id)
        .bind(&user.id)
        .bind(existing.edit_revision)
        .bind(&user.id)
        .execute(self.db.inner())
        .await?;
        if changed.rows_affected() == 0 {
            return Err(PlaylistError::Conflict("The playlist changed while editing its details.".into()));
        }

        self.get_summary(playlist_id, user).await
    }

    /// Permanently deletes a playlist (cascading to `playlist_items` and `playlist_artwork`).
    pub async fn remove(
        &self,
        playlist_id: &str,
        user: &SessionUser,
    ) -> Result<bool, PlaylistError> {
        let Some(existing) = self.fetch_playlist_row(playlist_id).await? else {
            return Ok(false);
        };
        let perms = self.permissions_for_row(&existing, user).await?;
        if !perms.can_manage {
            return Err(PlaylistError::AccessDenied);
        }

        let res = sqlx::query("DELETE FROM playlists WHERE id = ? AND deleted_at IS NULL AND owner_user_id = ?
            AND EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled = 0);")
            .bind(playlist_id)
            .bind(&user.id)
            .bind(&user.id)
            .execute(self.db.inner())
            .await?;
        Ok(res.rows_affected() > 0)
    }

    async fn resolve_track_for_dedup(&self, track_id: &str) -> Option<crate::providers::Track> {
        let trimmed = track_id.trim();
        if trimmed.is_empty() {
            return None;
        }
        let candidates = self.resolver.candidate_sources(trimmed, None).await;
        for candidate in candidates {
            if let Ok(Some(track)) = candidate
                .provider
                .provider
                .get_track(&candidate.source.provider_item_id)
                .await
                && let Ok(stamped) = self
                    .catalog
                    .stamp_track(track, &candidate.source.connection_id)
                    .await
            {
                return Some(stamped.item);
            }
        }
        None
    }

    async fn build_playlist_dedup(&self, playlist_id: &str) -> Result<TrackDedup, PlaylistError> {
        let rows = sqlx::query(
            r"
            SELECT provider_track_id, library_track_id, external_track_json
            FROM playlist_items
            WHERE playlist_id = ?
            ORDER BY position ASC;
            ",
        )
        .bind(playlist_id)
        .fetch_all(self.db.inner())
        .await?;

        let mut dedup = TrackDedup::default();
        let mut lookup_ids: Vec<String> = Vec::new();
        for row in rows {
            let ext_json: Option<String> = row.try_get("external_track_json").ok().flatten();
            if let Some(raw) = ext_json
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                dedup.insert_history(&val);
                continue;
            }
            let lookup_id: Option<String> = row
                .try_get::<Option<String>, _>("library_track_id")
                .ok()
                .flatten()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    row.try_get::<String, _>("provider_track_id")
                        .ok()
                        .filter(|s| !s.trim().is_empty())
                });
            if let Some(id) = lookup_id {
                lookup_ids.push(id);
            }
        }

        // Fast path: resolve existing tracks from local SQLite smart_playlist_track_payloads
        // in batched IN (...) queries instead of firing up to 20,000 upstream provider RPCs.
        let mut resolved_from_db = HashSet::new();
        for chunk in lookup_ids.chunks(400) {
            let placeholders = vec!["?"; chunk.len()].join(",");
            let sql = format!(
                "SELECT track_id, track_json FROM smart_playlist_track_payloads WHERE track_id IN ({placeholders});"
            );
            let mut q = sqlx::query(&sql);
            for id in chunk {
                q = q.bind(id);
            }
            if let Ok(payload_rows) = q.fetch_all(self.db.inner()).await {
                for pr in payload_rows {
                    if let (Ok(tid), Ok(raw)) = (
                        pr.try_get::<String, _>("track_id"),
                        pr.try_get::<String, _>("track_json"),
                    ) && let Ok(track) = serde_json::from_str::<crate::providers::Track>(&raw)
                    {
                        dedup.insert_track(&track);
                        resolved_from_db.insert(tid);
                    }
                }
            }
        }

        // Bounded fallback for tracks not yet indexed in smart_playlist_track_payloads
        // (e.g., unit tests or freshly added items before the catalog index runs).
        let missing_ids: Vec<String> = lookup_ids
            .into_iter()
            .filter(|id| !resolved_from_db.contains(id))
            .take(512)
            .collect();
        if !missing_ids.is_empty() {
            let resolved: Vec<Option<crate::providers::Track>> = stream::iter(missing_ids)
                .map(|id| async move { self.resolve_track_for_dedup(&id).await })
                .buffer_unordered(PLAYLIST_LOOKUPS_PER_REQUEST)
                .collect()
                .await;

            for track in resolved.into_iter().flatten() {
                dedup.insert_track(&track);
            }
        }
        Ok(dedup)
    }

    /// Appends `track_id` to `playlist_id` if not already present (by exact ID or
    /// canonical recording equivalence), returning `{ "added": bool }`.
    pub async fn add_track(
        &self,
        playlist_id: &str,
        track_id: &str,
        user: &SessionUser,
    ) -> Result<bool, PlaylistError> {
        let trimmed_track = track_id.trim();
        if trimmed_track.is_empty() {
            return Err(PlaylistError::Validation(String::from(
                "Invalid playlist track request",
            )));
        }

        let Some(row) = self.fetch_playlist_row(playlist_id).await? else {
            return Err(PlaylistError::NotFound);
        };
        let perms = self.permissions_for_row(&row, user).await?;
        if !perms.can_edit_tracks {
            return Err(PlaylistError::AccessDenied);
        }

        let source = self.library.get_primary_source(trimmed_track).await?;
        let primary_conn = self.primary_connection_id().await?.unwrap_or_default();
        let connection_id = source
            .as_ref()
            .map_or(primary_conn.as_str(), |s| s.connection_id.as_str());
        let provider_track_id = source
            .as_ref()
            .map_or(trimmed_track, |s| s.provider_item_id.as_str());
        let library_track_id = source.as_ref().map(|_| trimmed_track);

        let existing = sqlx::query(
            r"
            SELECT id FROM playlist_items
            WHERE playlist_id = ? AND connection_id = ? AND provider_track_id = ?;
            ",
        )
        .bind(playlist_id)
        .bind(connection_id)
        .bind(provider_track_id)
        .fetch_optional(self.db.inner())
        .await?;

        if existing.is_some() {
            return Ok(false);
        }

        // Canonical recording duplicate check (e.g., Single vs Album release).
        if let Some(incoming_track) = self.resolve_track_for_dedup(trimmed_track).await {
            let mut dedup = self.build_playlist_dedup(playlist_id).await?;
            if !dedup.insert_track(&incoming_track) {
                return Ok(false);
            }
        }

        let count_row = sqlx::query(
            "SELECT COUNT(*) AS cnt, COALESCE(MAX(position) + 1, 0) AS next_pos FROM playlist_items WHERE playlist_id = ?;",
        )
        .bind(playlist_id)
        .fetch_one(self.db.inner())
        .await?;
        let current_count: i64 = count_row.try_get("cnt")?;
        if current_count >= 20_000 {
            return Err(PlaylistError::Validation(String::from(
                "A playlist can contain at most 20,000 entries.",
            )));
        }
        let next_pos: i64 = count_row.try_get("next_pos")?;
        let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

        let mut conn = self.db.inner().acquire().await?;
        let mut tx = conn.begin().await?;
        let Some(current) = Self::read_playlist_row(&mut *tx, playlist_id).await? else {
            return Err(PlaylistError::AccessDenied);
        };
        if !Self::read_permissions(&mut *tx, &current, user).await?.can_edit_tracks {
            return Err(PlaylistError::AccessDenied);
        }

        sqlx::query(
            r"
            INSERT INTO playlist_items
              (id, playlist_id, position, connection_id, provider_track_id, library_track_id, created_at, added_by_user_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?);
            ",
        )
        .bind(create_id("mdpli"))
        .bind(playlist_id)
        .bind(next_pos)
        .bind(connection_id)
        .bind(provider_track_id)
        .bind(library_track_id)
        .bind(&now_iso)
        .bind(&user.id)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "UPDATE playlists SET updated_at = ?, edit_revision = edit_revision + 1 WHERE id = ?;",
        )
        .bind(&now_iso)
        .bind(playlist_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;

        Ok(true)
    }

    /// Removes a track occurrence (by `playlist_items.id`, `library_track_id`, or `provider_track_id`)
    /// and compacts subsequent item positions inside an atomic transaction.
    pub async fn remove_item(
        &self,
        playlist_id: &str,
        item_or_track_id: &str,
        user: &SessionUser,
    ) -> Result<bool, PlaylistError> {
        let Some(row) = self.fetch_playlist_row(playlist_id).await? else {
            return Ok(false);
        };
        let perms = self.permissions_for_row(&row, user).await?;
        if !perms.can_edit_tracks {
            return Err(PlaylistError::AccessDenied);
        }

        let mut conn = self.db.inner().acquire().await?;
        let mut tx = conn.begin().await?;
        let Some(current) = Self::read_playlist_row(&mut *tx, playlist_id).await? else {
            return Err(PlaylistError::AccessDenied);
        };
        if !Self::read_permissions(&mut *tx, &current, user).await?.can_edit_tracks {
            return Err(PlaylistError::AccessDenied);
        }


        let target = sqlx::query(
            r"
            SELECT id, position FROM playlist_items
            WHERE playlist_id = ?
              AND (id = ? OR library_track_id = ? OR provider_track_id = ?)
            ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, position ASC
            LIMIT 1;
            ",
        )
        .bind(playlist_id)
        .bind(item_or_track_id)
        .bind(item_or_track_id)
        .bind(item_or_track_id)
        .bind(item_or_track_id)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(target) = target else {
            tx.rollback().await?;
            return Ok(false);
        };

        let item_id: String = target.try_get("id")?;
        let item_pos: i64 = target.try_get("position")?;

        sqlx::query("DELETE FROM playlist_items WHERE id = ?;")
            .bind(&item_id)
            .execute(&mut *tx)
            .await?;

        sqlx::query(
            "UPDATE playlist_items SET position = position - 1 WHERE playlist_id = ? AND position > ?;",
        )
        .bind(playlist_id)
        .bind(item_pos)
        .execute(&mut *tx)
        .await?;

        let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        sqlx::query(
            "UPDATE playlists SET updated_at = ?, edit_revision = edit_revision + 1 WHERE id = ?;",
        )
        .bind(&now_iso)
        .bind(playlist_id)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(true)
    }

    /// Reorders playlist items by track IDs (`PUT /api/playlists/:playlistId/tracks/reorder`),
    /// preserving any unmentioned items at the tail in their relative order.
    pub async fn reorder_by_track_ids(
        &self,
        playlist_id: &str,
        track_ids: &[String],
        user: &SessionUser,
    ) -> Result<Option<PlaylistRecord>, PlaylistError> {
        let Some(row) = self.fetch_playlist_row(playlist_id).await? else {
            return Ok(None);
        };
        let perms = self.permissions_for_row(&row, user).await?;
        if !perms.can_edit_tracks {
            return Err(PlaylistError::AccessDenied);
        }

        let items = self.fetch_item_rows(playlist_id, -1).await?;
        let mut by_lib_id: HashMap<String, String> = HashMap::new();
        let mut by_prov_id: HashMap<String, String> = HashMap::new();
        for item in &items {
            if let Some(ref lib_id) = item.library_track_id {
                by_lib_id.entry(lib_id.clone()).or_insert_with(|| item.id.clone());
            }
            by_prov_id
                .entry(item.provider_track_id.clone())
                .or_insert_with(|| item.id.clone());
        }

        let mut seen_item_ids = HashSet::new();
        let mut ordered_item_ids = Vec::with_capacity(items.len());

        for tid in track_ids {
            if let Some(item_id) = by_lib_id.get(tid).or_else(|| by_prov_id.get(tid))
                && seen_item_ids.insert(item_id.clone())
            {
                ordered_item_ids.push(item_id.clone());
            }
        }
        for item in &items {
            if seen_item_ids.insert(item.id.clone()) {
                ordered_item_ids.push(item.id.clone());
            }
        }

        let mut conn = self.db.inner().acquire().await?;
        let mut tx = conn.begin().await?;
        let Some(current) = Self::read_playlist_row(&mut *tx, playlist_id).await? else {
            return Err(PlaylistError::AccessDenied);
        };
        if !Self::read_permissions(&mut *tx, &current, user).await?.can_edit_tracks {
            return Err(PlaylistError::AccessDenied);
        }

        for (idx, item_id) in ordered_item_ids.iter().enumerate() {
            sqlx::query(
                "UPDATE playlist_items SET position = ? WHERE playlist_id = ? AND id = ?;",
            )
            .bind(i64::try_from(idx).unwrap_or(0))
            .bind(playlist_id)
            .bind(item_id)
            .execute(&mut *tx)
            .await?;
        }
        let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        sqlx::query(
            "UPDATE playlists SET updated_at = ?, edit_revision = edit_revision + 1 WHERE id = ?;",
        )
        .bind(&now_iso)
        .bind(playlist_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        drop(conn);

        self.get(playlist_id, user).await
    }

    /// Exact occurrence permutation reorder with Compare-And-Swap (`expected_item_ids`)
    /// checked inside the SQLite write transaction (`POST /api/v1/playlists/:playlistId/reorder`).
    pub async fn reorder_items(
        &self,
        playlist_id: &str,
        item_ids: &[String],
        expected_item_ids: &[String],
        user: &SessionUser,
    ) -> Result<Option<PlaylistRecord>, PlaylistError> {
        let Some(row) = self.fetch_playlist_row(playlist_id).await? else {
            return Ok(None);
        };
        let perms = self.permissions_for_row(&row, user).await?;
        if !perms.can_edit_tracks {
            return Err(PlaylistError::AccessDenied);
        }

        let mut conn = self.db.inner().acquire().await?;
        let mut tx = conn.begin().await?;
        let Some(current) = Self::read_playlist_row(&mut *tx, playlist_id).await? else {
            return Err(PlaylistError::AccessDenied);
        };
        if !Self::read_permissions(&mut *tx, &current, user).await?.can_edit_tracks {
            return Err(PlaylistError::AccessDenied);
        }


        let current_rows = sqlx::query(
            "SELECT id FROM playlist_items WHERE playlist_id = ? ORDER BY position ASC;",
        )
        .bind(playlist_id)
        .fetch_all(&mut *tx)
        .await?;
        let current_ids: Vec<String> = current_rows
            .iter()
            .filter_map(|r| r.try_get::<String, _>("id").ok())
            .collect();

        if current_ids != expected_item_ids {
            tx.rollback().await?;
            return Err(PlaylistError::Conflict(String::from(
                "This playlist changed elsewhere. Reload it before editing again.",
            )));
        }

        let known_set: HashSet<&String> = current_ids.iter().collect();
        let submitted_set: HashSet<&String> = item_ids.iter().collect();
        if item_ids.len() != current_ids.len()
            || submitted_set.len() != current_ids.len()
            || item_ids.iter().any(|id| !known_set.contains(id))
        {
            tx.rollback().await?;
            return Err(PlaylistError::Validation(String::from(
                "Reorder must contain every playlist entry exactly once.",
            )));
        }

        for (idx, item_id) in item_ids.iter().enumerate() {
            sqlx::query(
                "UPDATE playlist_items SET position = ? WHERE playlist_id = ? AND id = ?;",
            )
            .bind(i64::try_from(idx).unwrap_or(0))
            .bind(playlist_id)
            .bind(item_id)
            .execute(&mut *tx)
            .await?;
        }

        let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        sqlx::query(
            "UPDATE playlists SET updated_at = ?, edit_revision = edit_revision + 1 WHERE id = ?;",
        )
        .bind(&now_iso)
        .bind(playlist_id)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        drop(conn);
        self.get(playlist_id, user).await
    }

    /// Executes an atomic batch track addition or CAS-verified batch removal
    /// (`POST /api/v1/playlists/:playlistId/tracks/batch`).
    pub async fn edit_tracks(
        &self,
        playlist_id: &str,
        edit: PlaylistBatchEdit,
        user: &SessionUser,
    ) -> Result<Option<PlaylistRecord>, PlaylistError> {
        let Some(row) = self.fetch_playlist_row(playlist_id).await? else {
            return Ok(None);
        };
        let perms = self.permissions_for_row(&row, user).await?;
        if !perms.can_edit_tracks {
            return Err(PlaylistError::AccessDenied);
        }

        let primary_conn = self.primary_connection_id().await?.unwrap_or_default();
        let mut pre_resolved_sources = HashMap::new();
        let mut pre_resolved_tracks: HashMap<String, crate::providers::Track> = HashMap::new();
        let mut canonical_dedup: Option<TrackDedup> = None;
        if let PlaylistBatchEdit::Add { ref track_ids } = edit {
            let batched = self.library.get_primary_sources(track_ids).await?;
            for track_id in track_ids {
                pre_resolved_sources.insert(track_id.clone(), batched.get(track_id).cloned());
            }
            let unique_incoming: Vec<String> = {
                let mut seen = HashSet::new();
                track_ids
                    .iter()
                    .filter(|id| seen.insert((*id).clone()))
                    .cloned()
                    .collect()
            };
            let resolved: Vec<(String, Option<crate::providers::Track>)> =
                stream::iter(unique_incoming)
                    .map(|id| async move {
                        let resolved = self.resolve_track_for_dedup(&id).await;
                        (id, resolved)
                    })
                    .buffer_unordered(PLAYLIST_LOOKUPS_PER_REQUEST)
                    .collect()
                    .await;
            for (id, maybe_track) in resolved {
                if let Some(track) = maybe_track {
                    pre_resolved_tracks.insert(id, track);
                }
            }
            if !pre_resolved_tracks.is_empty() {
                canonical_dedup = Some(self.build_playlist_dedup(playlist_id).await?);
            }
        }

        let mut conn = self.db.inner().acquire().await?;
        let mut tx = conn.begin().await?;
        let Some(current) = Self::read_playlist_row(&mut *tx, playlist_id).await? else {
            return Err(PlaylistError::AccessDenied);
        };
        if !Self::read_permissions(&mut *tx, &current, user).await?.can_edit_tracks {
            return Err(PlaylistError::AccessDenied);
        }


        let current_rows = sqlx::query(
            "SELECT id, connection_id, provider_track_id FROM playlist_items WHERE playlist_id = ? ORDER BY position ASC;",
        )
        .bind(playlist_id)
        .fetch_all(&mut *tx)
        .await?;

        let current_ids: Vec<String> = current_rows
            .iter()
            .filter_map(|r| r.try_get::<String, _>("id").ok())
            .collect();

        match edit {
            PlaylistBatchEdit::Remove {
                item_ids,
                expected_item_ids,
            } => {
                if item_ids.is_empty() || item_ids.len() > 20_000 {
                    tx.rollback().await?;
                    return Err(PlaylistError::Validation(String::from(
                        "Invalid playlist batch edit",
                    )));
                }
                if current_ids != expected_item_ids {
                    tx.rollback().await?;
                    return Err(PlaylistError::Conflict(String::from(
                        "This playlist changed elsewhere. Reload it before editing again.",
                    )));
                }

                let selected: HashSet<&String> = item_ids.iter().collect();
                let known: HashSet<&String> = current_ids.iter().collect();
                if selected.len() != item_ids.len()
                    || item_ids.iter().any(|id| !known.contains(id))
                {
                    tx.rollback().await?;
                    return Err(PlaylistError::Validation(String::from(
                        "Selected entries do not belong to this playlist.",
                    )));
                }

                for id in &item_ids {
                    sqlx::query("DELETE FROM playlist_items WHERE playlist_id = ? AND id = ?;")
                        .bind(playlist_id)
                        .bind(id)
                        .execute(&mut *tx)
                        .await?;
                }

                let remaining: Vec<&String> = current_ids
                    .iter()
                    .filter(|id| !selected.contains(id))
                    .collect();
                for (idx, id) in remaining.into_iter().enumerate() {
                    sqlx::query(
                        "UPDATE playlist_items SET position = ? WHERE playlist_id = ? AND id = ?;",
                    )
                    .bind(i64::try_from(idx).unwrap_or(0))
                    .bind(playlist_id)
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
                }
            }
            PlaylistBatchEdit::Add { track_ids } => {
                if track_ids.is_empty() || track_ids.len() > 20_000 {
                    tx.rollback().await?;
                    return Err(PlaylistError::Validation(String::from(
                        "Invalid playlist batch edit",
                    )));
                }

                let mut existing_pairs: HashSet<(String, String)> = current_rows
                    .iter()
                    .filter_map(|r| {
                        Some((
                            r.try_get::<String, _>("connection_id").ok()?,
                            r.try_get::<String, _>("provider_track_id").ok()?,
                        ))
                    })
                    .collect();

                let mut next_position = i64::try_from(current_ids.len()).unwrap_or(0);
                let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

                for track_id in track_ids {
                    if next_position >= 20_000 {
                        tx.rollback().await?;
                        return Err(PlaylistError::Validation(String::from(
                            "A playlist can contain at most 20,000 entries.",
                        )));
                    }
                    let source = pre_resolved_sources.get(&track_id).cloned().flatten();
                    let conn_id = source
                        .as_ref()
                        .map_or_else(|| primary_conn.clone(), |s| s.connection_id.clone());
                    let prov_id = source
                        .as_ref()
                        .map_or_else(|| track_id.clone(), |s| s.provider_item_id.clone());

                    if !existing_pairs.insert((conn_id.clone(), prov_id.clone())) {
                        continue;
                    }
                    if let (Some(dedup), Some(incoming_track)) = (
                        canonical_dedup.as_mut(),
                        pre_resolved_tracks.get(&track_id),
                    ) && !dedup.insert_track(incoming_track)
                    {
                        continue;
                    }

                    let lib_id = source.as_ref().map(|_| track_id.as_str());
                    sqlx::query(
                        r"
                        INSERT INTO playlist_items
                          (id, playlist_id, position, connection_id, provider_track_id, library_track_id, created_at, added_by_user_id)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?);
                        ",
                    )
                    .bind(create_id("mdpli"))
                    .bind(playlist_id)
                    .bind(next_position)
                    .bind(&conn_id)
                    .bind(&prov_id)
                    .bind(lib_id)
                    .bind(&now_iso)
                    .bind(&user.id)
                    .execute(&mut *tx)
                    .await?;
                    next_position += 1;
                }
            }
        }

        let now_iso = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        sqlx::query(
            "UPDATE playlists SET updated_at = ?, edit_revision = edit_revision + 1 WHERE id = ?;",
        )
        .bind(&now_iso)
        .bind(playlist_id)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        drop(conn);
        self.get(playlist_id, user).await
    }

    /// Sets custom artwork for `playlist_id` (`PUT /api/playlists/:playlistId/artwork`).
    pub async fn set_custom_artwork(
        &self,
        playlist_id: &str,
        data: &[u8],
        content_type: &str,
        user: &SessionUser,
    ) -> Result<Option<PlaylistRecord>, PlaylistError> {
        let Some(row) = self.fetch_playlist_row(playlist_id).await? else {
            return Ok(None);
        };
        let perms = self.permissions_for_row(&row, user).await?;
        if !perms.can_manage {
            return Err(PlaylistError::AccessDenied);
        }

        self.artwork
            .set_custom(playlist_id, data, content_type)
            .await?;
        self.get_summary(playlist_id, user).await
    }

    /// Clears custom artwork for `playlist_id` (`DELETE /api/playlists/:playlistId/artwork`).
    pub async fn clear_custom_artwork(
        &self,
        playlist_id: &str,
        user: &SessionUser,
    ) -> Result<Option<PlaylistRecord>, PlaylistError> {
        let Some(row) = self.fetch_playlist_row(playlist_id).await? else {
            return Ok(None);
        };
        let perms = self.permissions_for_row(&row, user).await?;
        if !perms.can_manage {
            return Err(PlaylistError::AccessDenied);
        }

        self.artwork.clear_custom(playlist_id).await?;
        self.get_summary(playlist_id, user).await
    }

    /// Renders custom artwork or the dynamic 2x2 collage for `playlist_id`.
    pub async fn render_artwork(
        &self,
        playlist_id: &str,
        user: &SessionUser,
        size: Option<u32>,
    ) -> Result<Option<RenderedArtwork>, PlaylistError> {
        let mut tx = self.db.inner().begin().await?;
        let Some(row) = Self::read_playlist_row(&mut *tx, playlist_id).await? else {
            return Ok(None);
        };
        let perms = Self::read_permissions(&mut *tx, &row, user).await?;
        if !perms.can_read {
            return Ok(None);
        }

        // Derive the cache key in the authorized SQLite snapshot. Opaque URLs
        // from an older client can still resolve the current playlist cover.
        let descriptor = describe_on_conn(&mut tx, playlist_id).await?;
        let Some(id) = descriptor.artwork_id else { return Ok(None) };
        let custom = descriptor.artwork_mode == Some(PlaylistArtworkMode::Custom);
        let edge = if custom {
            size.filter(|&px| px > 0).map(|px| px.min(COLLAGE_SIZE))
        } else {
            Some(resolve_artwork_size(size))
        };
        if let Some(hit) = self.artwork.cached_variant(&id, edge) {
            tx.commit().await?;
            return Ok(Some(hit));
        }
        if custom {
            let upload = PlaylistArtworkService::get_custom_on_conn(&mut tx, playlist_id).await?;
            tx.commit().await?;
            let Some(upload) = upload else { return Ok(None) };
            let _render = self.artwork.lock_variant(&id, edge).await;
            if let Some(hit) = self.artwork.cached_variant(&id, edge) {
                return Ok(Some(hit));
            }
            let rendered = render_custom_cover(upload, edge).await;
            self.artwork.cache_variant(id, edge, &rendered, true);
            return Ok(Some(rendered));
        }

        let items = Self::read_item_rows(&mut *tx, playlist_id, COLLAGE_TILE_COUNT as i64, 0).await?;
        tx.commit().await?;
        if items.is_empty() {
            return Ok(None);
        }
        let _render = self.artwork.lock_variant(&id, edge).await;
        if let Some(hit) = self.artwork.cached_variant(&id, edge) {
            return Ok(Some(hit));
        }

        let collage_edge = edge.unwrap_or(COLLAGE_SIZE);
        let tile_size = if items.len() == 1 {
            collage_edge
        } else {
            collage_edge.div_ceil(2)
        };
        let tiles = join_all(
            items
                .iter()
                .filter(|item| item.external_track_json.is_none())
                .map(|item| async move {
                    let candidates = if let Some(id) = &item.library_track_id {
                        self.resolver.candidate_sources(id, None).await
                    } else {
                        self.resolver
                            .candidate_for_source(SourceRef {
                                connection_id: item.connection_id.clone(),
                                provider_item_id: item.provider_track_id.clone(),
                            })
                            .into_iter()
                            .collect()
                    };
                    for candidate in candidates {
                        let provider = &candidate.provider.provider;
                        if let Ok(Some(track)) =
                            provider.get_track(&candidate.source.provider_item_id).await
                            && let Some(artwork_id) = track.artwork_id
                            && let Ok(result) =
                                provider.fetch_artwork(&artwork_id, Some(tile_size)).await
                            && result.status.is_success()
                            && let Some(tile) = load_svg_tile(result.response).await
                        {
                            return Some(tile);
                        }
                    }
                    None
                }),
        )
        .await;
        let tiles: Vec<_> = tiles.into_iter().flatten().collect();
        let rendered = compose_svg_2x2_collage(&tiles, collage_edge);
        let complete = tiles.len() == items.iter().filter(|item| item.external_track_json.is_none()).count();
        self.artwork.cache_variant(id, edge, &rendered, complete);
        Ok(Some(rendered))
    }

    async fn fetch_playlist_row(
        &self,
        playlist_id: &str,
    ) -> Result<Option<RawPlaylistRow>, PlaylistError> {
        Self::read_playlist_row(self.db.inner(), playlist_id).await
    }

    async fn read_playlist_row<'e>(
        executor: impl Executor<'e, Database = Sqlite>,
        playlist_id: &str,
    ) -> Result<Option<RawPlaylistRow>, PlaylistError> {
        let row = sqlx::query("SELECT * FROM playlists WHERE id = ? AND deleted_at IS NULL;")
            .bind(playlist_id)
            .fetch_optional(executor)
            .await?;

        row.as_ref().map(map_playlist_row).transpose()
    }

    async fn fetch_item_rows(
        &self,
        playlist_id: &str,
        limit: i64,
    ) -> Result<Vec<RawPlaylistItemRow>, PlaylistError> {
        Self::read_item_rows(self.db.inner(), playlist_id, limit, 0).await
    }

    async fn read_item_rows<'e>(
        executor: impl Executor<'e, Database = Sqlite>,
        playlist_id: &str,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<RawPlaylistItemRow>, PlaylistError> {
        let rows = sqlx::query(
            r"
            SELECT i.*, u.display_name AS added_by_name, u.avatar_updated_at AS added_by_avatar
            FROM playlist_items i
            LEFT JOIN users u ON u.id = i.added_by_user_id
            WHERE i.playlist_id = ?
            ORDER BY i.position, i.id
            LIMIT ? OFFSET ?;
            ",
        )
        .bind(playlist_id)
        .bind(limit)
        .bind(offset)
        .fetch_all(executor)
        .await?;

        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            items.push(RawPlaylistItemRow {
                id: row.try_get("id")?,
                position: row.try_get("position")?,
                connection_id: row.try_get("connection_id")?,
                provider_track_id: row.try_get("provider_track_id")?,
                library_track_id: row.try_get("library_track_id")?,
                created_at: row.try_get("created_at")?,
                external_track_json: row.try_get("external_track_json").ok().flatten(),
                added_by_user_id: row.try_get("added_by_user_id").ok().flatten(),
                added_by_name: row.try_get("added_by_name").ok().flatten(),
                added_by_avatar: row.try_get("added_by_avatar").ok().flatten(),
            });
        }
        Ok(items)
    }

    async fn read_item_sources(
        conn: &mut SqliteConnection,
        playlist_id: &str,
        limit: i64,
        offset: i64,
    ) -> Result<HashMap<String, Vec<PlaylistSource>>, PlaylistError> {
        let rows: Vec<(String, String, String, Option<String>)> = sqlx::query_as(
            r"
            WITH item_window AS (
                SELECT library_track_id, external_track_json FROM playlist_items
                WHERE playlist_id = ? ORDER BY position, id LIMIT ? OFFSET ?
            )
            SELECT s.library_item_id, s.connection_id, s.provider_item_id,
                (SELECT MAX(a.library_path) FROM acquisition_track_sources a
                 WHERE a.connection_id=s.connection_id AND a.provider_track_id=s.provider_item_id)
            FROM library_item_sources s
            WHERE s.library_item_id IN (
                SELECT library_track_id FROM item_window
                WHERE library_track_id IS NOT NULL
                  AND CASE WHEN json_valid(external_track_json) THEN json_type(external_track_json) <> 'object' ELSE 1 END
            )
            ORDER BY s.created_at ASC;
            ",
        )
        .bind(playlist_id)
        .bind(limit)
        .bind(offset)
        .fetch_all(conn)
        .await?;
        let mut sources = HashMap::<String, Vec<PlaylistSource>>::new();
        for (id, connection_id, provider_item_id, known_path) in rows {
            sources.entry(id).or_default().push(PlaylistSource {
                source: SourceRef { connection_id, provider_item_id },
                known_path,
            });
        }
        Ok(sources)
    }

    async fn hydrate_items(
        &self,
        items: Vec<RawPlaylistItemRow>,
        sources: HashMap<String, Vec<PlaylistSource>>,
    ) -> Vec<PlaylistTrack> {
        let root = match self.library.music_root() {
            Some(root) if sources.values().flatten().any(|source| source.known_path.is_some()) => {
                tokio::fs::canonicalize(root).await.ok()
            }
            _ => None,
        };
        let root = root.as_deref();
        let resolved = stream::iter(sources)
            .map(|(id, mappings)| async move {
                self.hydrate_library_track(&id, &mappings, root)
                    .await
                    .map(|track| (id, track))
            })
            .buffer_unordered(PLAYLIST_LOOKUPS_PER_REQUEST)
            .filter_map(std::future::ready)
            .collect::<HashMap<_, _>>()
            .await;
        let mut hydrated = Vec::with_capacity(items.len());

        for item in items {
            let external = item
                .external_track_json
                .as_deref()
                .and_then(|payload| serde_json::from_str::<Value>(payload).ok())
                .filter(Value::is_object);
            let track = if let Some(external) = external {
                external
            } else if let Some(id) = item.library_track_id.as_deref() {
                let Some(track) = resolved.get(id) else {
                    continue;
                };
                track.clone()
            } else {
                json!({
                    "id": item.provider_track_id,
                    "providerId": item.provider_track_id,
                    "connectionId": item.connection_id,
                })
            };
            let added_by = item.added_by_user_id.as_ref().map(|uid| TrackAddedByUser {
                id: uid.clone(),
                display_name: item
                    .added_by_name
                    .unwrap_or_else(|| String::from("Former member")),
                avatar_url: avatar_url_for(uid, item.added_by_avatar.as_deref()),
            });
            hydrated.push(PlaylistTrack {
                playlist_item_id: item.id,
                playlist_added_at: item.created_at,
                added_by_user_id: item.added_by_user_id,
                added_by,
                track,
            });
        }

        hydrated
    }

    async fn hydrate_library_track(
        &self,
        id: &str,
        sources: &[PlaylistSource],
        root: Option<&Path>,
    ) -> Option<Value> {
        let mappings: Vec<_> = sources.iter().map(|mapping| mapping.source.clone()).collect();
        let candidates = self
            .resolver
            .candidates_for_sources(mappings.iter().cloned(), None);
        if candidates.is_empty() {
            return None;
        }
        let _slot = PLAYLIST_LOOKUP_SLOTS.acquire().await.ok()?;
        for candidate in candidates {
            let source = candidate.source;
            let known_path = root.and_then(|root| {
                let file = sources.iter().find(|mapping| mapping.source == source)?.known_path.as_deref()?;
                Some((root, Path::new(file).strip_prefix(root).ok()?))
            });
            let Ok(Some(track)) = candidate
                .provider
                .provider
                .get_track_at_known_path(&source.provider_item_id, known_path)
                .await
            else {
                continue;
            };
            let stamped = if track.provider_id == source.provider_item_id {
                self.catalog
                    .stamp_mapped_track(track, &source.connection_id, id, &mappings)
                    .await
            } else {
                self.catalog.stamp_track(track, &source.connection_id).await
            };
            if let Ok(stamped) = stamped
                && let Ok(track) = serde_json::to_value(stamped)
            {
                return Some(track);
            }
        }
        None
    }

    fn make_record(
        row: RawPlaylistRow,
        art_desc: PlaylistArtworkDescriptor,
        song_count: usize,
        tracks: Option<Vec<PlaylistTrack>>,
        item_ids: Option<Vec<String>>,
        permissions: Option<PlaylistPermissions>,
    ) -> PlaylistRecord {
        PlaylistRecord {
            provider_id: row
                .source_playlist_id
                .clone()
                .unwrap_or_else(|| row.id.clone()),
            id: row.id,
            owner_user_id: row.owner_user_id,
            name: row.name,
            description: row.description,
            created_at: row.created_at,
            edit_revision: row.edit_revision,
            sharing_mode: row.sharing_mode,
            sharing_revision: row.sharing_revision,
            exclude_from_taste: row.exclude_from_taste,
            artwork_id: art_desc.artwork_id,
            artwork_url: art_desc.artwork_url,
            artwork_mode: art_desc.artwork_mode,
            song_count,
            permissions,
            item_ids,
            tracks,
        }
    }

    async fn primary_connection_id(&self) -> Result<Option<String>, PlaylistError> {
        let row = sqlx::query(
            "SELECT id FROM backend_connections WHERE enabled = 1 ORDER BY created_at ASC LIMIT 1;",
        )
        .fetch_optional(self.db.inner())
        .await?;

        row.map(|r| r.try_get("id").map_err(PlaylistError::from))
            .transpose()
    }
}

fn map_playlist_row(row: &sqlx::sqlite::SqliteRow) -> Result<RawPlaylistRow, PlaylistError> {
    let sharing_str: String = row
        .try_get("sharing_mode")
        .unwrap_or_else(|_| String::from("PRIVATE"));
    let exclude_int: i64 = row.try_get("exclude_from_taste").unwrap_or(0);

    Ok(RawPlaylistRow {
        id: row.try_get("id")?,
        owner_user_id: row.try_get("owner_user_id")?,
        name: row.try_get("name")?,
        description: row.try_get("description")?,
        source_connection_id: row.try_get("source_connection_id")?,
        source_playlist_id: row.try_get("source_playlist_id")?,
        created_at: row.try_get("created_at")?,
        edit_revision: row.try_get("edit_revision").unwrap_or(0),
        sharing_mode: PlaylistVisibility::parse_str(&sharing_str),
        sharing_revision: row.try_get("sharing_revision").unwrap_or(0),
        exclude_from_taste: exclude_int != 0,
    })
}
