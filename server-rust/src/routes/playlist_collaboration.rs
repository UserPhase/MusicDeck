//! # Playlist Organization, Sharing & Live Party Collaboration Routes (`routes::playlist_collaboration`)
//!
//! Complete Rust port of `server/src/routes/playlist-organization.ts` and
//! `server/src/routes/playlist-collaboration.ts`, plus the live party WebSocket
//! endpoint (`GET /api/v1/playlists/:playlist_id/party/ws`).

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use crate::error::ApiJson;
use axum::Json;
use axum::Router;
use axum::extract::ws::{
    CloseFrame, Message as WsMessage, WebSocket, WebSocketUpgrade, close_code,
};
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::StatusCode;
use axum::http::header::{CACHE_CONTROL, HeaderValue};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use futures_util::{StreamExt, stream};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use crate::auth::{AuthenticatedUser, SessionStreamGuard, SessionUser};
use crate::catalog::{CatalogService, LibraryService, SourceResolver};
use crate::error::{ApiErrorBody, ApiErrorEnvelope};
use crate::playlists::collaboration::{
    CollaborationError, CommandDirection, OrganizationError, OrganizationOperation,
    PartyHostAction, PartyWsClientFrame, PartyWsServerFrame, PlaylistCollaborationService,
    PlaylistGrant, PlaylistOrganizationService, ReversiblePlaylistEdit,
};
use crate::playlists::service::PlaylistWindow;
use crate::playlists::{PlaylistRecord, PlaylistService, PlaylistVisibility};
use crate::state::AppState;
use crate::streaming::send_error_response;

/// Maximum request body size (`3 MiB`) for reversible playlist command endpoints.
pub const MAX_COMMAND_BODY_BYTES: usize = 3 * 1024 * 1024;

/// Maximum tracks hydrated inline in playlist command / undo / redo responses.
/// Playlists larger than this return the first 200 tracks plus a `window.nextOffset`
/// cursor rather than hydrating up to 20,000 tracks on every edit.
const COMMAND_PLAYLIST_WINDOW_LIMIT: u32 = 200;

async fn hydrate_command_playlist(
    playlists: &PlaylistService,
    playlist_id: &str,
    user: &SessionUser,
    summary_only: bool,
    deleted: bool,
) -> (Option<PlaylistRecord>, Option<serde_json::Value>) {
    if deleted || playlist_id.is_empty() {
        return (None, None);
    }
    if summary_only {
        let summary = playlists.get_summary(playlist_id, user).await.ok().flatten();
        return (summary, None);
    }
    let window = PlaylistWindow {
        limit: COMMAND_PLAYLIST_WINDOW_LIMIT,
        offset: 0,
        revision: None,
    };
    match playlists
        .get_with_timing(playlist_id, user, Some(window))
        .await
        .ok()
        .flatten()
    {
        Some((playlist, _)) => {
            let end = playlist.item_ids.as_ref().map_or(0, Vec::len);
            let next_offset = (end < playlist.song_count).then_some(end);
            let window_json = next_offset.map(|next| json!({ "offset": 0, "nextOffset": next }));
            (Some(playlist), window_json)
        }
        None => (None, None),
    }
}

fn command_response_json(
    command: impl serde::Serialize,
    revision: i64,
    deleted_at: Option<String>,
    hydrated: Option<PlaylistRecord>,
    window: Option<serde_json::Value>,
) -> serde_json::Value {
    let mut payload = json!({
        "command": command,
        "revision": revision,
        "deletedAt": deleted_at,
        "playlist": hydrated,
    });
    if let Some(window) = window {
        payload["window"] = window;
    }
    payload
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct OrganizeRequestBody {
    #[serde(rename = "ownerId")]
    owner_id: String,
    revision: i64,
    operation: OrganizationOperation,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ExecuteCommandBody {
    #[serde(rename = "ownerId")]
    owner_id: String,
    revision: i64,
    edit: ReversiblePlaylistEdit,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ReverseCommandBody {
    #[serde(rename = "ownerId")]
    owner_id: String,
    revision: i64,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateSharingBody {
    #[serde(rename = "ownerId")]
    owner_id: String,
    revision: i64,
    mode: PlaylistVisibility,
    grants: Vec<PlaylistGrant>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateLinkBody {
    #[serde(rename = "ownerId")]
    owner_id: String,
    #[serde(rename = "recipientUserId")]
    recipient_user_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ActorOnlyBody {
    #[serde(rename = "ownerId")]
    owner_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ResolveShareTokenBody {
    token: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct StartPartyBody {
    #[serde(rename = "ownerId")]
    owner_id: String,
    #[serde(rename = "deviceId")]
    device_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PartyTrackRequestBody {
    #[serde(rename = "ownerId")]
    owner_id: String,
    #[serde(rename = "trackId")]
    track_id: String,
    #[serde(rename = "idempotencyKey")]
    idempotency_key: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PartyControlBody {
    #[serde(rename = "ownerId")]
    owner_id: String,
    #[serde(rename = "deviceId")]
    device_id: String,
    action: PartyHostAction,
    #[serde(rename = "requestId")]
    request_id: Option<String>,
}

/// Registers all playlist organization, reversible command, sharing, invitation link,
/// and live party routes.
pub fn playlist_collaboration_routes() -> Router<AppState> {
    let command_routes = Router::new()
        .route(
            "/api/v1/playlists/:playlist_id/commands",
            post(execute_playlist_command_handler),
        )
        .route(
            "/api/v1/playlists/:playlist_id/tracks",
            put(collaborative_edit_tracks_handler),
        )
        .layer(DefaultBodyLimit::max(MAX_COMMAND_BODY_BYTES));

    Router::new()
        // Organization & reversible commands
        .route(
            "/api/v1/playlist-organization",
            get(get_organization_tree_handler).post(post_organization_operation_handler),
        )
        .route("/api/v1/playlists/trash", get(get_playlist_trash_handler))
        .route(
            "/api/v1/playlists/:playlist_id/edit-state",
            get(get_playlist_edit_state_handler),
        )
        .route(
            "/api/v1/playlist-commands/:command_id/:direction",
            post(reverse_playlist_command_handler),
        )
        // Sharing & invitation links
        .route(
            "/api/v1/playlists/:playlist_id/sharing",
            get(get_playlist_sharing_handler).put(put_playlist_sharing_handler),
        )
        .route(
            "/api/v1/playlists/:playlist_id/access-state",
            get(get_playlist_access_state_handler),
        )
        .route(
            "/api/v1/playlists/:playlist_id/sharing/users",
            get(search_sharing_users_handler),
        )
        .route(
            "/api/v1/playlists/:playlist_id/sharing/links",
            post(create_share_link_handler),
        )
        .route(
            "/api/v1/playlists/:playlist_id/sharing/links/:link_id",
            delete(revoke_share_link_handler),
        )
        .route(
            "/api/v1/playlist-shares/resolve",
            post(resolve_share_link_handler),
        )
        // Live Party Sessions (REST + WebSocket)
        .route(
            "/api/v1/playlists/:playlist_id/party",
            get(get_party_state_handler).post(start_party_session_handler),
        )
        .route(
            "/api/v1/playlists/:playlist_id/party/requests",
            post(post_party_track_request_handler),
        )
        .route(
            "/api/v1/playlists/:playlist_id/party/control",
            post(post_party_control_handler),
        )
        .route(
            "/api/v1/playlists/:playlist_id/party/ws",
            get(party_websocket_upgrade_handler),
        )
        .merge(command_routes)
}

fn build_services(
    state: &AppState,
) -> Result<
    (
        PlaylistOrganizationService,
        PlaylistCollaborationService,
        PlaylistService,
    ),
    Response,
> {
    let Some(db) = state.db().cloned() else {
        return Err(send_error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "Database pool is not initialized",
            "BACKEND_ERROR",
        ));
    };
    let library = LibraryService::new(db.clone(), Some(state.config().music_root.clone()));
    let registry = state.providers().clone();
    let catalog = CatalogService::new(registry.clone(), library.clone());
    let resolver = SourceResolver::new(registry, library.clone());

    let org = PlaylistOrganizationService::new(db.clone(), library.clone());
    let collab = PlaylistCollaborationService::with_hub(db.clone(), state.party_hub().clone());
    let playlists = PlaylistService::new(db, catalog, library, resolver);

    Ok((org, collab, playlists))
}

fn with_no_store(mut response: Response) -> Response {
    response.headers_mut().insert(
        CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}

fn map_org_error(err: OrganizationError) -> Response {
    let status = StatusCode::from_u16(err.status_code()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let code = if status == StatusCode::CONFLICT {
        "PLAYLIST_CONFLICT"
    } else {
        "PLAYLIST_ACCESS_ERROR"
    };
    with_no_store(
        (
            status,
            Json(ApiErrorEnvelope {
                error: ApiErrorBody {
                    request_id: crate::error::current_request_id(),
                    code: String::from(code),
                    message: err.to_string(),
                },
            }),
        )
            .into_response(),
    )
}

fn map_collab_error(err: CollaborationError) -> Response {
    let status = StatusCode::from_u16(err.status_code()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    with_no_store(
        (
            status,
            Json(ApiErrorEnvelope {
                error: ApiErrorBody {
                    request_id: crate::error::current_request_id(),
                    code: String::from("PLAYLIST_ACCESS_ERROR"),
                    message: err.to_string(),
                },
            }),
        )
            .into_response(),
    )
}

// ============================================================================
// Organization & Reversible Command Handlers
// ============================================================================

async fn get_organization_tree_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
) -> Response {
    let (org, _, _) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match org.tree(&auth.user).await {
        Ok(tree) => with_no_store(Json(tree).into_response()),
        Err(err) => map_org_error(err),
    }
}

async fn post_organization_operation_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    payload_res: Result<ApiJson<OrganizeRequestBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    if body.owner_id != auth.user.id {
        return with_no_store(send_error_response(
            StatusCode::CONFLICT,
            "The signed-in account changed. Reload before editing.",
            "CONFLICT",
        ));
    }

    let (org, _, _) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match org.organize(&auth.user, body.revision, body.operation).await {
        Ok(tree) => {
            state.remote_hub().playlists_changed(&auth.user.id);
            with_no_store(Json(tree).into_response())
        }
        Err(err) => map_org_error(err),
    }
}

async fn get_playlist_trash_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
) -> Response {
    let (org, _, _) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match org.trash(&auth.user).await {
        Ok(playlists) => with_no_store(
            Json(json!({
                "playlists": playlists,
                "retentionDays": 30,
            }))
            .into_response(),
        ),
        Err(err) => map_org_error(err),
    }
}

async fn get_playlist_edit_state_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
) -> Response {
    let (org, _, _) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match org.edit_state(&auth.user, &playlist_id).await {
        Ok((revision, item_ids, deleted_at)) => with_no_store(
            Json(json!({
                "revision": revision,
                "itemIds": item_ids,
                "deletedAt": deleted_at,
            }))
            .into_response(),
        ),
        Err(err) => map_org_error(err),
    }
}

async fn execute_playlist_command_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    payload_res: Result<ApiJson<ExecuteCommandBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    if body.owner_id != auth.user.id {
        return with_no_store(send_error_response(
            StatusCode::CONFLICT,
            "The signed-in account changed. Reload before editing.",
            "CONFLICT",
        ));
    }

    let (org, _, playlists) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    let summary_only = matches!(body.edit, ReversiblePlaylistEdit::Details { .. });
    match org
        .execute(&auth.user, &playlist_id, body.revision, body.edit)
        .await
    {
        Ok(result) => {
            state.remote_hub().playlists_changed(&auth.user.id);
            let (hydrated, window) = hydrate_command_playlist(
                &playlists,
                &playlist_id,
                &auth.user,
                summary_only,
                result.deleted_at.is_some(),
            )
            .await;
            with_no_store(
                Json(command_response_json(
                    result.command,
                    result.revision,
                    result.deleted_at,
                    hydrated,
                    window,
                ))
                .into_response(),
            )
        }
        Err(err) => map_org_error(err),
    }
}

async fn reverse_playlist_command_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path((command_id, direction_str)): Path<(String, String)>,
    payload_res: Result<ApiJson<ReverseCommandBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let direction = match direction_str.as_str() {
        "undo" => CommandDirection::Undo,
        "redo" => CommandDirection::Redo,
        _ => {
            return with_no_store(send_error_response(
                StatusCode::BAD_REQUEST,
                "Invalid undo or redo request.",
                "BAD_REQUEST",
            ));
        }
    };

    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    if body.owner_id != auth.user.id {
        return with_no_store(send_error_response(
            StatusCode::CONFLICT,
            "The signed-in account changed. Reload before editing.",
            "CONFLICT",
        ));
    }

    let (org, _, playlists) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match org
        .reverse(&auth.user, &command_id, body.revision, direction)
        .await
    {
        Ok(result) => {
            state.remote_hub().playlists_changed(&auth.user.id);
            let playlist_id = result
                .command
                .as_ref()
                .map_or("", |c| c.playlist_id.as_str());
            let (hydrated, window) = hydrate_command_playlist(
                &playlists,
                playlist_id,
                &auth.user,
                false,
                result.deleted_at.is_some(),
            )
            .await;
            with_no_store(
                Json(command_response_json(
                    result.command,
                    result.revision,
                    result.deleted_at,
                    hydrated,
                    window,
                ))
                .into_response(),
            )
        }
        Err(err) => map_org_error(err),
    }
}

// ============================================================================
// Sharing, Invitations & Collaborative Edit Handlers
// ============================================================================

async fn get_playlist_sharing_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
) -> Response {
    let (_, collab, _) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match collab.snapshot(&playlist_id, &auth.user).await {
        Ok(snap) => with_no_store(Json(snap).into_response()),
        Err(err) => map_collab_error(err),
    }
}

async fn get_playlist_access_state_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
) -> Response {
    let (_, collab, _) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    let Some(db) = state.db() else {
        return send_error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "Database unavailable",
            "BACKEND_ERROR",
        );
    };

    let mut tx = match db.inner().begin().await {
        Ok(tx) => tx,
        Err(err) => return map_collab_error(CollaborationError::Sqlx(err)),
    };
    let perms = match collab.access_on_conn(&mut tx, &playlist_id, &auth.user, false).await {
        Ok(p) if p.can_read => p,
        Ok(_) => return with_no_store(send_error_response(StatusCode::FORBIDDEN, "Playlist access denied", "FORBIDDEN")),
        Err(err) => return map_collab_error(err),
    };
    let row = match sqlx::query(
        "SELECT edit_revision, sharing_revision, sharing_mode FROM playlists WHERE id = ? AND deleted_at IS NULL;",
    )
    .bind(&playlist_id)
    .fetch_optional(&mut *tx)
    .await {
        Ok(row) => row,
        Err(err) => return map_collab_error(CollaborationError::Sqlx(err)),
    };

    let Some(row) = row else {
        return with_no_store(send_error_response(
            StatusCode::NOT_FOUND,
            "Playlist not found",
            "NOT_FOUND",
        ));
    };

    use sqlx::Row;
    let edit_revision: i64 = row.try_get("edit_revision").unwrap_or(0);
    let sharing_revision: i64 = row.try_get("sharing_revision").unwrap_or(0);
    let sharing_mode: String = row
        .try_get("sharing_mode")
        .unwrap_or_else(|_| String::from("PRIVATE"));

    with_no_store(
        Json(json!({
            "editRevision": edit_revision,
            "sharingRevision": sharing_revision,
            "sharingMode": sharing_mode,
            "permissions": perms,
        }))
        .into_response(),
    )
}

async fn search_sharing_users_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let query = params.get("q").cloned().unwrap_or_default();
    if query.chars().count() > 100 || params.keys().any(|k| k != "q") {
        return with_no_store(send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid household member search.",
            "BAD_REQUEST",
        ));
    }

    let (_, collab, _) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match collab
        .search_household_users(&playlist_id, &auth.user, &query)
        .await
    {
        Ok(users) => with_no_store(Json(json!({ "users": users })).into_response()),
        Err(err) => map_collab_error(err),
    }
}

async fn put_playlist_sharing_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    payload_res: Result<ApiJson<UpdateSharingBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    if body.owner_id != auth.user.id {
        return with_no_store(send_error_response(
            StatusCode::CONFLICT,
            "The signed-in account changed. Reopen sharing settings.",
            "CONFLICT",
        ));
    }

    let (_, collab, _) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match collab
        .update_sharing(
            &playlist_id,
            &auth.user,
            body.revision,
            body.mode,
            &body.grants,
        )
        .await
    {
        Ok(snap) => {
            state.remote_hub().playlists_changed(&auth.user.id);
            with_no_store(Json(snap).into_response())
        }
        Err(err) => map_collab_error(err),
    }
}

async fn create_share_link_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    payload_res: Result<ApiJson<CreateLinkBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    if body.owner_id != auth.user.id {
        return with_no_store(send_error_response(
            StatusCode::CONFLICT,
            "Your signed-in account changed.",
            "CONFLICT",
        ));
    }

    let (_, collab, _) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match collab
        .create_link(
            &playlist_id,
            &auth.user,
            body.recipient_user_id.as_deref(),
        )
        .await
    {
        Ok(token) => with_no_store((StatusCode::CREATED, Json(token)).into_response()),
        Err(err) => map_collab_error(err),
    }
}

async fn revoke_share_link_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path((playlist_id, link_id)): Path<(String, String)>,
    payload_res: Result<ApiJson<ActorOnlyBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    if body.owner_id != auth.user.id {
        return with_no_store(send_error_response(
            StatusCode::CONFLICT,
            "Your signed-in account changed.",
            "CONFLICT",
        ));
    }

    let (_, collab, _) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match collab.revoke_link(&playlist_id, &auth.user, &link_id).await {
        Ok(()) => with_no_store(StatusCode::NO_CONTENT.into_response()),
        Err(err) => map_collab_error(err),
    }
}

async fn resolve_share_link_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    payload_res: Result<ApiJson<ResolveShareTokenBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    if body.token.len() != 64
        || !body
            .token
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return with_no_store(send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid playlist invitation.",
            "BAD_REQUEST",
        ));
    }

    let (_, collab, _) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match collab.resolve_link(&auth.user, &body.token).await {
        Ok(playlist_id) => {
            state.remote_hub().playlists_changed(&auth.user.id);
            with_no_store(Json(json!({ "playlistId": playlist_id })).into_response())
        }
        Err(err) => map_collab_error(err),
    }
}

async fn collaborative_edit_tracks_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    payload_res: Result<ApiJson<ExecuteCommandBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let (org, collab, playlists) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    if let Err(err) = collab
        .require_capability(&playlist_id, &auth.user, "canEditTracks")
        .await
    {
        return map_collab_error(err);
    }

    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    if body.owner_id != auth.user.id {
        return with_no_store(send_error_response(
            StatusCode::CONFLICT,
            "Your signed-in account changed.",
            "CONFLICT",
        ));
    }

    let summary_only = matches!(body.edit, ReversiblePlaylistEdit::Details { .. });
    match org
        .execute(&auth.user, &playlist_id, body.revision, body.edit)
        .await
    {
        Ok(result) => {
            state.remote_hub().playlists_changed(&auth.user.id);
            let (hydrated, window) = hydrate_command_playlist(
                &playlists,
                &playlist_id,
                &auth.user,
                summary_only,
                result.deleted_at.is_some(),
            )
            .await;
            with_no_store(
                Json(command_response_json(
                    result.command,
                    result.revision,
                    result.deleted_at,
                    hydrated,
                    window,
                ))
                .into_response(),
            )
        }
        Err(err) => map_org_error(err),
    }
}

// ============================================================================
// Live Party Queue REST & WebSocket Handlers
// ============================================================================

async fn get_party_state_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let Some(device_id) = params.get("deviceId") else {
        return with_no_store(send_error_response(
            StatusCode::BAD_REQUEST,
            "Valid player identity is required.",
            "BAD_REQUEST",
        ));
    };
    if Uuid::parse_str(device_id).is_err() || params.keys().any(|k| k != "deviceId") {
        return with_no_store(send_error_response(
            StatusCode::BAD_REQUEST,
            "Valid player identity is required.",
            "BAD_REQUEST",
        ));
    }

    let (_, collab, _) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match collab
        .party_state(&playlist_id, &auth.user, &auth.session_id, device_id)
        .await
    {
        Ok(mut party_state) => {
            if let Some(db) = state.db() && !party_state.requests.is_empty() {
                let library = LibraryService::new(db.clone(), Some(state.config().music_root.clone()));
                let catalog = CatalogService::new(state.providers().clone(), library);
                let ids: HashSet<_> = party_state.requests.iter().map(|request| request.track_id.clone()).collect();
                let mut lookups = stream::iter(ids).map(|id| {
                    let catalog = &catalog;
                    async move {
                        let track = catalog.get_track(&id).await
                            .and_then(|track| serde_json::to_value(track).ok());
                        (id, track)
                    }
                }).buffer_unordered(8);
                let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
                let mut tracks = HashMap::new();
                // A slow or unavailable source must not hold up the party queue.
                while let Ok(Some((id, track))) = tokio::time::timeout_at(deadline, lookups.next()).await {
                    tracks.insert(id, track);
                }
                for request in &mut party_state.requests {
                    request.track = tracks.get(&request.track_id).cloned().flatten();
                }
            }
            with_no_store(Json(party_state).into_response())
        }
        Err(err) => map_collab_error(err),
    }
}

async fn start_party_session_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    payload_res: Result<ApiJson<StartPartyBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    if Uuid::parse_str(&body.device_id).is_err() {
        return with_no_store(send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid party player identity.",
            "BAD_REQUEST",
        ));
    }

    if body.owner_id != auth.user.id {
        return with_no_store(send_error_response(
            StatusCode::CONFLICT,
            "Your signed-in account changed.",
            "CONFLICT",
        ));
    }

    let (_, collab, _) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match collab
        .start_party(&playlist_id, &auth.user, &auth.session_id, &body.device_id)
        .await
    {
        Ok((id, expires_at)) => with_no_store(
            (
                StatusCode::CREATED,
                Json(json!({ "id": id, "expiresAt": expires_at })),
            )
                .into_response(),
        ),
        Err(err) => map_collab_error(err),
    }
}

async fn post_party_track_request_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    payload_res: Result<ApiJson<PartyTrackRequestBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    if Uuid::parse_str(&body.idempotency_key).is_err() || body.track_id.trim().is_empty() {
        return with_no_store(send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid party track request.",
            "BAD_REQUEST",
        ));
    }

    if body.owner_id != auth.user.id {
        return with_no_store(send_error_response(
            StatusCode::CONFLICT,
            "Your signed-in account changed.",
            "CONFLICT",
        ));
    }

    let (_, collab, _) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match collab
        .request_track(
            &playlist_id,
            &auth.user,
            &body.track_id,
            &body.idempotency_key,
        )
        .await
    {
        Ok((id, track_id, req_state)) => with_no_store(
            (
                StatusCode::CREATED,
                Json(json!({
                    "id": id,
                    "trackId": track_id,
                    "state": req_state,
                })),
            )
                .into_response(),
        ),
        Err(err) => map_collab_error(err),
    }
}

async fn post_party_control_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    payload_res: Result<ApiJson<PartyControlBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    if Uuid::parse_str(&body.device_id).is_err() {
        return with_no_store(send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid party action.",
            "BAD_REQUEST",
        ));
    }

    if body.owner_id != auth.user.id {
        return with_no_store(send_error_response(
            StatusCode::CONFLICT,
            "Your signed-in account changed.",
            "CONFLICT",
        ));
    }

    let (_, collab, _) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match collab
        .host_action(
            &playlist_id,
            &auth.user,
            &auth.session_id,
            &body.device_id,
            body.action,
            body.request_id.as_deref(),
        )
        .await
    {
        Ok(()) => with_no_store(Json(json!({ "ok": true })).into_response()),
        Err(err) => map_collab_error(err),
    }
}

/// `GET /api/v1/playlists/:playlist_id/party/ws` (WebSocket party room upgrade)
async fn party_websocket_upgrade_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    ws: WebSocketUpgrade,
) -> Response {
    let (_, collab, _) = match build_services(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    if let Err(err) = collab
        .require_capability(&playlist_id, &auth.user, "canEditTracks")
        .await
    {
        return map_collab_error(err);
    }

    let Some(store) = state.session_store().cloned() else {
        return crate::error::ServerError::ServiceUnavailable(String::from(
            "Session store unavailable",
        ))
        .into_response();
    };
    let guard = SessionStreamGuard::new(store, auth.session_id.clone(), false);
    ws.max_message_size(64 * 1024).on_upgrade(move |socket| {
        handle_party_websocket(socket, collab, playlist_id, guard, auth.session_id)
    })
}

async fn current_party_user(
    guard: &SessionStreamGuard,
    collab: &PlaylistCollaborationService,
    playlist_id: &str,
) -> Option<SessionUser> {
    let user = guard.current_user().await?;
    collab
        .require_capability(playlist_id, &user, "canEditTracks")
        .await
        .ok()?;
    Some(user)
}

async fn send_party_message(socket: &mut WebSocket, message: WsMessage) -> bool {
    tokio::time::timeout(Duration::from_secs(5), socket.send(message))
        .await
        .is_ok_and(|result| result.is_ok())
}

async fn close_revoked_party_socket(socket: &mut WebSocket) {
    send_party_message(
        socket,
        WsMessage::Close(Some(CloseFrame {
            code: close_code::POLICY,
            reason: "Party access revoked".into(),
        })),
    )
    .await;
}

async fn handle_party_websocket(
    mut socket: WebSocket,
    collab: PlaylistCollaborationService,
    playlist_id: String,
    guard: SessionStreamGuard,
    session_id: String,
) {
    let mut watch = guard.watch();
    if current_party_user(&guard, &collab, &playlist_id).await.is_none() {
        close_revoked_party_socket(&mut socket).await;
        return;
    }
    let mut rx = collab.hub().subscribe(&playlist_id);

    let revoked = loop {
        tokio::select! {
            () = watch.changed() => {
                if current_party_user(&guard, &collab, &playlist_id).await.is_none() {
                    break true;
                }
            }
            inbound = socket.recv() => {
                let Some(Ok(msg)) = inbound else {
                    break false;
                };
                let WsMessage::Text(text) = msg else {
                    if matches!(msg, WsMessage::Close(_)) {
                        break false;
                    }
                    continue;
                };

                let Some(user) = current_party_user(&guard, &collab, &playlist_id).await else {
                    break true;
                };
                let reply = match serde_json::from_str::<PartyWsClientFrame>(&text) {
                    Err(_) => Some(PartyWsServerFrame::Error {
                        code: String::from("INVALID_FRAME"),
                        message: String::from("Malformed party WebSocket frame"),
                    }),
                    Ok(PartyWsClientFrame::JoinSession { device_id } | PartyWsClientFrame::SyncState { device_id }) => {
                        collab.party_state(&playlist_id, &user, &session_id, &device_id)
                            .await.ok().map(|state| PartyWsServerFrame::SyncState {
                                playlist_id: playlist_id.clone(),
                                state,
                            })
                    }
                    Ok(PartyWsClientFrame::QueueAdd {
                        track_id,
                        idempotency_key,
                    }) => {
                        collab.request_track(&playlist_id, &user, &track_id, &idempotency_key)
                            .await.err().map(|err| PartyWsServerFrame::Error {
                                code: String::from("PARTY_REQUEST_REJECTED"),
                                message: err.to_string(),
                            })
                    }
                    Ok(PartyWsClientFrame::TrackVote { request_id, upvote }) => {
                        collab.hub().publish(
                            &playlist_id,
                            PartyWsServerFrame::TrackVoted {
                                playlist_id: playlist_id.clone(),
                                request_id,
                                voter_user_id: user.id,
                                upvote,
                            },
                        );
                        None
                    }
                };
                if let Some(reply) = reply
                    && let Ok(serialized) = serde_json::to_string(&reply)
                {
                    if current_party_user(&guard, &collab, &playlist_id).await.is_none() {
                        break true;
                    }
                    if !send_party_message(&mut socket, WsMessage::Text(serialized)).await {
                        break false;
                    }
                }
            }
            broadcast_res = rx.recv() => {
                match broadcast_res {
                    Ok(server_frame) => {
                        if current_party_user(&guard, &collab, &playlist_id).await.is_none() {
                            break true;
                        }
                        if let Ok(serialized) = serde_json::to_string(&server_frame)
                            && !send_party_message(&mut socket, WsMessage::Text(serialized)).await
                        {
                            break false;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break false,
                }
            }
        }
    };
    if revoked {
        close_revoked_party_socket(&mut socket).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use crate::auth::SESSION_COOKIE;
    use crate::config::AppConfig;
    use crate::db::{DbPool, run_migrations};

    async fn send_vote(socket: &mut reqwest::Upgraded) {
        let payload = br#"{"type":"track_vote","request_id":"request-1","upvote":true}"#;
        let mask = [1, 2, 3, 4];
        let mut frame = vec![0x81, 0x80 | u8::try_from(payload.len()).unwrap()];
        frame.extend(mask);
        frame.extend(
            payload
                .iter()
                .enumerate()
                .map(|(i, byte)| byte ^ mask[i % 4]),
        );
        socket.write_all(&frame).await.unwrap();
    }

    async fn receive_frame(socket: &mut reqwest::Upgraded) -> (u8, Vec<u8>) {
        let timeout = Duration::from_millis(crate::auth::STREAM_AUTH_CHECK_MS)
            + Duration::from_secs(3);
        tokio::time::timeout(timeout, async {
            let opcode = socket.read_u8().await.unwrap();
            let len = match socket.read_u8().await.unwrap() {
                len @ 0..=125 => usize::from(len),
                126 => usize::from(socket.read_u16().await.unwrap()),
                len => panic!("unexpected party frame length: {len}"),
            };
            let mut payload = vec![0; len];
            socket.read_exact(&mut payload).await.unwrap();
            (opcode, payload)
        })
        .await
        .expect("party WebSocket stalled")
    }

    #[tokio::test]
    async fn party_socket_revokes_outbound_inbound_and_idle_access() {
        let pool = DbPool::connect_memory().await.unwrap();
        run_migrations(&pool, None).await.unwrap();
        sqlx::raw_sql(
            "INSERT OR IGNORE INTO roles VALUES ('user','Listener');
             INSERT INTO users (id,username,password_hash,display_name,role,created_at,updated_at)
             VALUES ('host','host','unused','Host','user','now','now'),
                    ('guest','guest','unused','Guest','user','now','now');
             INSERT INTO playlists (id,owner_user_id,name,sharing_mode,created_at,updated_at)
             VALUES ('party','host','Party','COLLABORATIVE','now','now');",
        )
        .execute(pool.inner())
        .await
        .unwrap();
        let state = AppState::with_database_dispatch(AppConfig::default(), pool.clone(), false)
            .await
            .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = playlist_collaboration_routes().with_state(state.clone());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let sessions = state.session_store().unwrap();
        let client = reqwest::Client::new();

        for action in ["broadcast", "vote", "idle removal", "logout"] {
            sqlx::query("INSERT INTO playlist_permissions VALUES ('party','guest','COLLABORATOR','host','now')")
                .execute(pool.inner())
                .await
                .unwrap();
            let session = sessions.create_session("guest", false).await.unwrap();
            let response = client
                .get(format!("http://{addr}/api/v1/playlists/party/party/ws"))
                .header("Cookie", format!("{SESSION_COOKIE}={}", session.id))
                .header("Connection", "Upgrade")
                .header("Upgrade", "websocket")
                .header("Sec-WebSocket-Version", "13")
                .header("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::SWITCHING_PROTOCOLS);
            let mut socket = response.upgrade().await.unwrap();
            let mut room = state.party_hub().subscribe("party");

            send_vote(&mut socket).await;
            let (opcode, message) = receive_frame(&mut socket).await;
            assert_eq!(opcode, 0x81);
            let vote: serde_json::Value = serde_json::from_slice(&message).unwrap();
            assert_eq!(vote["type"], "track_voted");
            assert_eq!(vote["voter_user_id"], "guest");
            assert!(matches!(
                room.try_recv(),
                Ok(PartyWsServerFrame::TrackVoted { .. })
            ));

            if action == "logout" {
                sessions.delete_session(Some(&session.id)).await.unwrap();
            } else {
                sqlx::query("DELETE FROM playlist_permissions WHERE playlist_id='party' AND user_id='guest'")
                    .execute(pool.inner())
                    .await
                    .unwrap();
            }
            if action == "vote" {
                send_vote(&mut socket).await;
            }
            if action == "broadcast" {
                let event = PartyWsServerFrame::PartyUpdated {
                    playlist_id: "party".into(),
                    action: "heartbeat".into(),
                    request_id: None,
                };
                state.party_hub().publish("party", event);
                assert!(matches!(
                    room.try_recv(),
                    Ok(PartyWsServerFrame::PartyUpdated { .. })
                ));
            }

            let (opcode, message) = receive_frame(&mut socket).await;
            assert_eq!(opcode, 0x88, "expected policy close after {action}");
            assert_eq!(&message[..2], &close_code::POLICY.to_be_bytes());
            assert!(matches!(
                room.try_recv(),
                Err(tokio::sync::broadcast::error::TryRecvError::Empty)
            ));
        }
        server.abort();
        state.tasks().close();
    }
}
