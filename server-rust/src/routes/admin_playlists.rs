use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::header::CACHE_CONTROL,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::{SecondsFormat, Utc};
use serde::Deserialize;
use serde_json::json;
use sqlx::Row;

use crate::{auth::RequireAdmin, error::{ApiJson, ServerError}, state::AppState};
use crate::playlists::TRASH_RETENTION_MS;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/admin/playlists", get(list))
        .route("/api/v1/admin/playlists/:playlist_id/maintenance", post(maintain))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListQuery {
    actor_id: String,
    search: Option<String>,
    visibility: Option<String>,
    trash: Option<bool>,
    limit: Option<u32>,
    offset: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MaintenanceBody {
    actor_id: String,
    edit_revision: i64,
    sharing_revision: i64,
    action: MaintenanceAction,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum MaintenanceAction {
    Details { name: String, description: Option<String> },
    Trash,
    Restore,
}

fn db_error(err: sqlx::Error) -> ServerError {
    tracing::error!(error = %err, "Admin playlist maintenance database failure");
    ServerError::Internal("Playlist maintenance database failure".into())
}

fn check_actor(admin: &RequireAdmin, actor_id: &str) -> Result<(), ServerError> {
    if admin.user.id != actor_id {
        return Err(ServerError::Forbidden("Account changed; reopen playlist administration.".into()));
    }
    Ok(())
}

async fn list(
    State(state): State<AppState>,
    admin: RequireAdmin,
    Query(query): Query<ListQuery>,
) -> Result<Response, ServerError> {
    check_actor(&admin, &query.actor_id)?;
    let limit = query.limit.unwrap_or(50);
    if !(1..=100).contains(&limit) || query.search.as_ref().is_some_and(|s| s.chars().count() > 200)
        || query.visibility.as_deref().is_some_and(|v| !matches!(v, "PRIVATE" | "PUBLIC_SERVER" | "SHARED_READ" | "COLLABORATIVE"))
    {
        return Err(ServerError::BadRequest("Invalid playlist management filter.".into()));
    }
    let db = state.db().ok_or_else(|| ServerError::ServiceUnavailable("Database unavailable".into()))?;
    let search = query.search.unwrap_or_default().trim().replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
    let pattern = format!("%{search}%");
    let offset = query.offset.unwrap_or_default();
    let trash = query.trash.unwrap_or(false);
    let rows = sqlx::query(
        r"SELECT p.id, p.name, p.description, p.owner_user_id, u.display_name, u.username,
                 p.sharing_mode, p.edit_revision, p.sharing_revision, p.deleted_at, p.updated_at
          FROM playlists p LEFT JOIN users u ON u.id = p.owner_user_id
          WHERE (p.deleted_at IS NOT NULL) = ?
            AND (? IS NULL OR p.sharing_mode = ?)
            AND (p.name LIKE ? ESCAPE '\' OR COALESCE(u.display_name, '') LIKE ? ESCAPE '\'
                 OR COALESCE(u.username, '') LIKE ? ESCAPE '\' OR p.id LIKE ? ESCAPE '\')
            AND EXISTS (SELECT 1 FROM sessions s JOIN users a ON a.id = s.user_id
                        WHERE s.id = ? AND s.user_id = ? AND julianday(s.expires_at) > julianday('now')
                          AND a.disabled = 0 AND a.role = 'admin')
          ORDER BY p.name COLLATE NOCASE, p.id
          LIMIT ? OFFSET ?"
    )
    .bind(trash).bind(&query.visibility).bind(&query.visibility)
    .bind(&pattern).bind(&pattern).bind(&pattern).bind(&pattern)
    .bind(&admin.session_id).bind(&admin.user.id)
    .bind(i64::from(limit) + 1).bind(i64::from(offset))
    .fetch_all(db.inner()).await.map_err(db_error)?;
    // A queued or long read must not return administrative data after demotion or logout.
    state.revalidate_admin(&admin.session_id).await?;
    let items = rows.iter().take(limit as usize).map(|row| -> Result<_, sqlx::Error> {
        Ok(json!({
            "id": row.try_get::<String, _>("id")?,
            "name": row.try_get::<String, _>("name")?,
            "description": row.try_get::<Option<String>, _>("description")?,
            "ownerId": row.try_get::<Option<String>, _>("owner_user_id")?,
            "ownerName": row.try_get::<Option<String>, _>("display_name")?,
            "ownerUsername": row.try_get::<Option<String>, _>("username")?,
            "visibility": row.try_get::<String, _>("sharing_mode")?,
            "editRevision": row.try_get::<i64, _>("edit_revision")?,
            "sharingRevision": row.try_get::<i64, _>("sharing_revision")?,
            "deletedAt": row.try_get::<Option<String>, _>("deleted_at")?,
            "updatedAt": row.try_get::<String, _>("updated_at")?,
        }))
    }).collect::<Result<Vec<_>, _>>().map_err(db_error)?;
    let next_offset = (rows.len() > limit as usize).then(|| offset.saturating_add(limit));
    Ok(([(CACHE_CONTROL, "private, no-store")], Json(json!({ "items": items, "nextOffset": next_offset }))).into_response())
}

async fn maintain(
    State(state): State<AppState>,
    admin: RequireAdmin,
    Path(playlist_id): Path<String>,
    ApiJson(body): ApiJson<MaintenanceBody>,
) -> Result<Response, ServerError> {
    check_actor(&admin, &body.actor_id)?;
    let db = state.db().ok_or_else(|| ServerError::ServiceUnavailable("Database unavailable".into()))?;
    let now = Utc::now();
    let now_iso = now.to_rfc3339_opts(SecondsFormat::Millis, true);
    let cutoff = (now - chrono::Duration::milliseconds(TRASH_RETENTION_MS)).to_rfc3339_opts(SecondsFormat::Millis, true);
    let (action, name, description) = match body.action {
        MaintenanceAction::Details { name, description } => {
            let name = name.trim().to_owned();
            let description = description.map(|d| d.trim().to_owned()).filter(|d| !d.is_empty());
            if name.is_empty() || name.chars().count() > 200 || description.as_ref().is_some_and(|d| d.chars().count() > 1000) {
                return Err(ServerError::BadRequest("Invalid playlist details.".into()));
            }
            ("details", Some(name), description)
        }
        MaintenanceAction::Trash => ("trash", None, None),
        MaintenanceAction::Restore => ("restore", None, None),
    };
    // A single atomic write checks both playlist revisions and the *live* session
    // and role. No listener override, no impersonation, and no ownership/grant
    // changes. Restoring uses the same rolling retention window as ordinary Trash.
    let mut tx = crate::db::begin_sqlite_write(db.inner(), "UPDATE playlists SET edit_revision = edit_revision WHERE 0").await.map_err(db_error)?;
    let result = sqlx::query(
        r"UPDATE playlists SET
             name = CASE WHEN ? = 'details' THEN ? ELSE name END,
             description = CASE WHEN ? = 'details' THEN ? ELSE description END,
             deleted_at = CASE WHEN ? = 'trash' THEN ? WHEN ? = 'restore' THEN NULL ELSE deleted_at END,
             updated_at = ?
          WHERE id = ? AND edit_revision = ? AND sharing_revision = ?
            AND ((? IN ('details', 'trash') AND deleted_at IS NULL)
                 OR (? = 'restore' AND deleted_at > ?))
            AND EXISTS (SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
                        WHERE s.id = ? AND s.user_id = ? AND julianday(s.expires_at) > julianday('now')
                          AND u.disabled = 0 AND u.role = 'admin')
          RETURNING owner_user_id"
    )
    .bind(action).bind(name).bind(action).bind(description)
    .bind(action).bind(&now_iso).bind(action).bind(&now_iso)
    .bind(&playlist_id).bind(body.edit_revision).bind(body.sharing_revision)
    .bind(action).bind(action).bind(cutoff)
    .bind(&admin.session_id).bind(&admin.user.id)
    .fetch_optional(&mut *tx).await.map_err(db_error)?;
    let Some(row) = result else {
        tx.rollback().await.map_err(db_error)?;
        state.revalidate_admin(&admin.session_id).await?;
        return Err(ServerError::Conflict("Playlist changed, is unavailable, or its recovery period expired. Reload before editing.".into()));
    };
    // The existing metadata trigger bumps the edit revision. Read its final
    // value inside the write transaction (SQLite RETURNING precedes AFTER triggers).
    let edit_revision: i64 = sqlx::query_scalar("SELECT edit_revision FROM playlists WHERE id = ?")
        .bind(&playlist_id).fetch_one(&mut *tx).await.map_err(db_error)?;
    tx.commit().await.map_err(db_error)?;
    if let Some(owner) = row.try_get::<Option<String>, _>("owner_user_id").map_err(db_error)? {
        state.remote_hub().playlists_changed(&owner);
    }
    tracing::info!(actor = %admin.user.id, playlist = %playlist_id, action, "Admin playlist maintenance");
    Ok(([(CACHE_CONTROL, "private, no-store")], Json(json!({ "editRevision": edit_revision }))).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{config::AppConfig, db::{DbPool, run_migrations}};

    #[tokio::test]
    async fn stale_admin_authorization_cannot_read_or_mutate_after_demotion_or_revocation() {
        let db = DbPool::connect_memory().await.unwrap();
        run_migrations(&db, None).await.unwrap();
        sqlx::raw_sql(r"
            INSERT OR IGNORE INTO roles(name, description) VALUES ('admin', 'Admin'), ('user', 'Listener');
            INSERT INTO users (id, username, password_hash, display_name, role, created_at, updated_at)
            VALUES ('operator', 'operator', 'unused', 'Operator', 'admin', '2026-01-01', '2026-01-01'),
                   ('owner', 'owner', 'unused', 'Owner', 'user', '2026-01-01', '2026-01-01');
            INSERT INTO playlists (id, owner_user_id, name, created_at, updated_at)
            VALUES ('private', 'owner', 'Original', '2026-01-01', '2026-01-01');
        ").execute(db.inner()).await.unwrap();
        let state = AppState::with_database(AppConfig::default(), db.clone()).await.unwrap();
        let store = state.session_store().unwrap();
        let session = store.create_session("operator", true).await.unwrap();
        // Hold the exact authorization snapshot an extractor would have captured
        // before a request paused. Demote/revoke before the handler uses it.
        let admin = RequireAdmin {
            user: store.get_session_user_by_id(&session.id).await.unwrap().unwrap(),
            session_id: session.id,
        };
        let row = sqlx::query("SELECT edit_revision, sharing_revision FROM playlists WHERE id='private'").fetch_one(db.inner()).await.unwrap();
        let build_body = || MaintenanceBody {
            actor_id: "operator".into(),
            edit_revision: row.get("edit_revision"),
            sharing_revision: row.get("sharing_revision"),
            action: MaintenanceAction::Details { name: "Changed".into(), description: None },
        };
        let build_query = || ListQuery {
            actor_id: "operator".into(), search: None, visibility: None, trash: None, limit: None, offset: None,
        };
        sqlx::query("UPDATE users SET role='user' WHERE id='operator'").execute(db.inner()).await.unwrap();
        assert!(matches!(list(State(state.clone()), admin.clone(), Query(build_query())).await, Err(ServerError::Forbidden(_))));
        assert!(matches!(maintain(State(state.clone()), admin.clone(), Path("private".into()), ApiJson(build_body())).await, Err(ServerError::Forbidden(_))));
        sqlx::query("UPDATE users SET role='admin' WHERE id='operator'").execute(db.inner()).await.unwrap();
        sqlx::query("DELETE FROM sessions WHERE id=?").bind(&admin.session_id).execute(db.inner()).await.unwrap();
        assert!(matches!(list(State(state.clone()), admin.clone(), Query(build_query())).await, Err(ServerError::Unauthorized(_))));
        assert!(matches!(maintain(State(state), admin, Path("private".into()), ApiJson(build_body())).await, Err(ServerError::Unauthorized(_))));
        let name: String = sqlx::query_scalar("SELECT name FROM playlists WHERE id='private'").fetch_one(db.inner()).await.unwrap();
        assert_eq!(name, "Original");
    }
}
