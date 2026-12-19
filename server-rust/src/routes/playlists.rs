//! # Playlist CRUD, Reordering, Batch Mutation & Artwork HTTP Routes (`routes::playlists`)
//!
//! Complete Rust port of `server/src/routes/playlist-routes.ts`.
//!
//! ## Endpoints Mounted
//! - `GET /api/playlists`: Lists all playlists visible to the authenticated user.
//! - `GET /api/v1/playlists/recently-played`: Lists the authenticated user's recently played playlists.
//! - `POST /api/playlists`: Creates a new playlist (`201 Created`).
//! - `GET /api/playlists/:playlist_id`: Returns hydrated playlist details and `itemIds`.
//! - `PATCH /api/playlists/:playlist_id`: Updates playlist `name` and/or `description`.
//! - `DELETE /api/playlists/:playlist_id`: Deletes a playlist (`204 No Content`).
//! - `POST /api/playlists/:playlist_id/tracks`: Appends a track (`{ "added": bool }`).
//! - `DELETE /api/playlists/:playlist_id/tracks/:playlist_item_id`: Removes a track occurrence (`204 No Content`).
//! - `PUT /api/playlists/:playlist_id/tracks/reorder`: Reorders tracks by track IDs.
//! - `POST /api/v1/playlists/:playlist_id/reorder`: Compare-And-Swap (`expectedItemIds`) occurrence reorder.
//! - `POST /api/v1/playlists/:playlist_id/tracks/batch`: Atomic batch track add or CAS batch remove.
//! - `GET /api/playlists/:playlist_id/artwork`: Serves custom or generated 2x2 collage artwork.
//! - `PUT /api/playlists/:playlist_id/artwork`: Uploads custom base64 artwork under an 8 MiB limit.
//! - `DELETE /api/playlists/:playlist_id/artwork`: Clears custom artwork (`reverts to collage`).

use std::collections::HashMap;
use std::time::{Duration, Instant};

use crate::error::ApiJson;
use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, ETAG, X_CONTENT_TYPE_OPTIONS};
use axum::http::{HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tower_http::CompressionLevel;
use tower_http::compression::CompressionLayer;

use crate::auth::AuthenticatedUser;
use crate::catalog::{CatalogService, LibraryService, SourceResolver};
use crate::error::{ApiErrorBody, ApiErrorEnvelope};
use crate::playlists::{
    MAX_ARTWORK_REQUEST_BYTES, PlaylistBatchEdit, PlaylistError, PlaylistRecord, PlaylistService,
    PlaylistUpdatePayload, parse_image_data_url,
};
use crate::playlists::service::PlaylistWindow;
use crate::state::AppState;
use crate::streaming::send_error_response;

#[derive(Debug, Deserialize)]
struct CreatePlaylistBody {
    name: String,
    description: Option<String>,
}

#[derive(Debug, Deserialize)]
struct AddTrackBody {
    #[serde(rename = "trackId")]
    track_id: String,
}

#[derive(Debug, Deserialize)]
struct LegacyReorderBody {
    #[serde(rename = "trackIds")]
    track_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CasReorderBody {
    #[serde(rename = "itemIds")]
    item_ids: Vec<String>,
    #[serde(rename = "expectedItemIds")]
    expected_item_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct ArtworkUploadBody {
    image: String,
}

#[derive(Serialize)]
struct PlaylistDetailResponse {
    playlist: PlaylistRecord,
    #[serde(skip_serializing_if = "Option::is_none")]
    window: Option<PlaylistWindowResponse>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlaylistDetailQuery {
    limit: Option<u32>,
    offset: Option<u32>,
    edit_revision: Option<i64>,
    sharing_revision: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PlaylistWindowResponse {
    offset: u32,
    next_offset: Option<usize>,
}

/// Mounts all `/api/playlists` and `/api/v1/playlists` routes.
pub fn playlist_routes() -> Router<AppState> {
    let artwork_upload_route = Router::new()
        .route(
            "/api/playlists/:playlist_id/artwork",
            put(put_playlist_artwork_handler),
        )
        .layer(DefaultBodyLimit::max(MAX_ARTWORK_REQUEST_BYTES))
        .layer(CompressionLayer::new().quality(CompressionLevel::Fastest));

    let json_routes = Router::new()
        .route(
            "/api/playlists",
            get(list_playlists_handler).post(create_playlist_handler),
        )
        .route(
            "/api/v1/playlists/recently-played",
            get(list_recently_played_playlists_handler),
        )
        .route(
            "/api/playlists/:playlist_id",
            get(get_playlist_handler)
                .patch(patch_playlist_handler)
                .delete(delete_playlist_handler),
        )
        .route(
            "/api/playlists/:playlist_id/tracks",
            post(add_playlist_track_handler),
        )
        .route(
            "/api/playlists/:playlist_id/tracks/:playlist_item_id",
            delete(remove_playlist_item_handler),
        )
        .route(
            "/api/playlists/:playlist_id/tracks/reorder",
            put(reorder_playlist_tracks_handler),
        )
        .route(
            "/api/v1/playlists/:playlist_id/reorder",
            post(cas_reorder_playlist_items_handler),
        )
        .route(
            "/api/v1/playlists/:playlist_id/tracks/batch",
            post(batch_edit_playlist_tracks_handler),
        )
        .route(
            "/api/playlists/:playlist_id/artwork",
            delete(delete_playlist_artwork_handler),
        )
        .layer(CompressionLayer::new().quality(CompressionLevel::Fastest));

    Router::new()
        .route(
            "/api/playlists/:playlist_id/artwork",
            get(get_playlist_artwork_handler),
        )
        .merge(json_routes)
        .merge(super::admin_playlists::routes())
        .merge(artwork_upload_route)
}

pub(super) async fn validate_playlist_session(state: &AppState, auth: &AuthenticatedUser) -> Result<(), crate::error::ServerError> {
    use crate::error::ServerError;
    let store = state.session_store().ok_or_else(|| ServerError::Unauthorized("Authentication required".into()))?;
    let user = store.get_session_user_by_id(&auth.session_id).await
        .map_err(|error| ServerError::Internal(error.to_string()))?;
    if user.is_some_and(|user| user.id == auth.user.id) {
        Ok(())
    } else {
        Err(ServerError::Unauthorized("Authentication required".into()))
    }
}

pub(super) fn build_playlist_service(state: &AppState) -> Result<PlaylistService, Response> {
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
    Ok(PlaylistService::new(db, catalog, library, resolver)
        .with_artwork_cache(state.playlist_artwork_cache().clone()))
}

pub(super) fn map_playlist_error(err: PlaylistError) -> Response {
    let (status, code, message) = match err {
        PlaylistError::Validation(msg) => (StatusCode::BAD_REQUEST, "VALIDATION_ERROR", msg),
        PlaylistError::Conflict(msg) => (StatusCode::CONFLICT, "PLAYLIST_CONFLICT", msg),
        PlaylistError::AccessDenied => (
            StatusCode::FORBIDDEN,
            "FORBIDDEN",
            String::from("Playlist access denied"),
        ),
        PlaylistError::NotFound => (
            StatusCode::NOT_FOUND,
            "NOT_FOUND",
            String::from("Playlist not found"),
        ),
        PlaylistError::Db(db_err) => {
            tracing::error!(error = %db_err, "Database error in playlist route");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "INTERNAL_ERROR",
                String::from("Playlist database error"),
            )
        }
        PlaylistError::Sqlx(sql_err) => {
            tracing::error!(error = %sql_err, "SQLx error in playlist route");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "INTERNAL_ERROR",
                String::from("Playlist database error"),
            )
        }
    };

    (
        status,
        Json(ApiErrorEnvelope {
            error: ApiErrorBody {
                request_id: crate::error::current_request_id(),
                code: String::from(code),
                message,
            },
        }),
    )
        .into_response()
}

/// `GET /api/playlists`
async fn list_playlists_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
) -> Response {
    let service = match build_playlist_service(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match service.list(&auth.user).await {
        Ok(playlists) => Json(json!({ "playlists": playlists })).into_response(),
        Err(err) => map_playlist_error(err),
    }
}

async fn list_recently_played_playlists_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
) -> Response {
    let service = match build_playlist_service(&state) {
        Ok(service) => service,
        Err(response) => return response,
    };
    match service.list_recently_played(&auth.user).await {
        Ok(playlists) => (
            [(CACHE_CONTROL, "private, no-store")],
            Json(json!({ "playlists": playlists })),
        )
            .into_response(),
        Err(error) => map_playlist_error(error),
    }
}

/// `POST /api/playlists`
async fn create_playlist_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    payload_res: Result<ApiJson<CreatePlaylistBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    let service = match build_playlist_service(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match service
        .create(&body.name, &auth.user, body.description.as_deref())
        .await
    {
        Ok(playlist) => {
            state.remote_hub().playlists_changed(&auth.user.id);
            (StatusCode::CREATED, Json(json!({ "playlist": playlist }))).into_response()
        }
        Err(PlaylistError::Validation(msg)) => {
            send_error_response(StatusCode::BAD_REQUEST, msg, "BAD_REQUEST")
        }
        Err(err) => map_playlist_error(err),
    }
}

/// Default safety cap applied to unwindowed `GET /api/playlists/:playlist_id` requests.
/// Playlists larger than this return the first window plus `window.nextOffset` instead
/// of hydrating up to `MAX_PLAYLIST_ITEMS` (20,000) tracks in one request.
const DEFAULT_UNWINDOWED_PLAYLIST_LIMIT: u32 = 2_000;

/// `GET /api/playlists/:playlist_id`
async fn get_playlist_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    Query(params): Query<PlaylistDetailQuery>,
) -> Response {
    let service = match build_playlist_service(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    let revision = params.edit_revision.zip(params.sharing_revision);
    let (explicit_window, effective_window) =
        match (params.limit, params.offset.unwrap_or_default(), revision) {
            (None, 0, None)
                if params.offset.is_none()
                    && params.edit_revision.is_none()
                    && params.sharing_revision.is_none() =>
            {
                (
                    false,
                    PlaylistWindow {
                        limit: DEFAULT_UNWINDOWED_PLAYLIST_LIMIT,
                        offset: 0,
                        revision: None,
                    },
                )
            }
            (Some(limit @ 1..=200), offset, revision)
                if (offset == 0 || revision.is_some())
                    && params.edit_revision.is_some() == params.sharing_revision.is_some() =>
            {
                (
                    true,
                    PlaylistWindow {
                        limit,
                        offset,
                        revision,
                    },
                )
            }
            _ => {
                return send_error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid playlist window or missing playlist revision",
                    "VALIDATION_ERROR",
                );
            }
        };
    match service
        .get_with_timing(&playlist_id, &auth.user, Some(effective_window))
        .await
    {
        Ok(Some((playlist, timing))) => {
            if let Err(error) = validate_playlist_session(&state, &auth).await {
                return error.into_response();
            }
            let started = Instant::now();
            let end = effective_window.offset as usize
                + playlist.item_ids.as_ref().map_or(0, Vec::len);
            let truncated = end < playlist.song_count;
            let window = (explicit_window || truncated).then_some(PlaylistWindowResponse {
                offset: effective_window.offset,
                next_offset: truncated.then_some(end),
            });
            let mut response = Json(PlaylistDetailResponse { playlist, window }).into_response();
            let millis = |elapsed: Duration| elapsed.as_secs_f64() * 1000.0;
            let header = format!(
                "playlist_db;dur={:.2}, playlist_hydrate;dur={:.2}, playlist_json;dur={:.2}",
                millis(timing.database),
                millis(timing.hydration),
                millis(started.elapsed())
            );
            if let Ok(value) = HeaderValue::from_str(&header) {
                response.headers_mut().insert("server-timing", value);
            }
            response
        }
        Ok(None) => send_error_response(StatusCode::NOT_FOUND, "Playlist not found", "NOT_FOUND"),
        Err(err) => map_playlist_error(err),
    }
}

/// `PATCH /api/playlists/:playlist_id`
async fn patch_playlist_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    payload_res: Result<ApiJson<PlaylistUpdatePayload>, crate::error::ApiJsonRejection>,
) -> Response {
    let service = match build_playlist_service(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    let perms = match service.permissions_for(&playlist_id, &auth.user).await {
        Ok(p) => p,
        Err(err) => return map_playlist_error(err),
    };
    if !perms.can_manage {
        return send_error_response(
            StatusCode::FORBIDDEN,
            "Playlist access denied",
            "FORBIDDEN",
        );
    }

    let ApiJson(payload) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    match service.update(&playlist_id, payload, &auth.user).await {
        Ok(Some(playlist)) => {
            state.remote_hub().playlists_changed(&auth.user.id);
            Json(json!({ "playlist": playlist })).into_response()
        }
        Ok(None) => send_error_response(StatusCode::NOT_FOUND, "Playlist not found", "NOT_FOUND"),
        Err(PlaylistError::Validation(msg)) => {
            send_error_response(StatusCode::BAD_REQUEST, msg, "BAD_REQUEST")
        }
        Err(err) => map_playlist_error(err),
    }
}

/// `DELETE /api/playlists/:playlist_id`
async fn delete_playlist_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
) -> Response {
    let service = match build_playlist_service(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    match service.remove(&playlist_id, &auth.user).await {
        Ok(true) => {
            state.remote_hub().playlists_changed(&auth.user.id);
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => send_error_response(StatusCode::NOT_FOUND, "Playlist not found", "NOT_FOUND"),
        Err(err) => map_playlist_error(err),
    }
}

/// `POST /api/playlists/:playlist_id/tracks`
async fn add_playlist_track_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    payload_res: Result<ApiJson<AddTrackBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let service = match build_playlist_service(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    let perms = match service.permissions_for(&playlist_id, &auth.user).await {
        Ok(p) => p,
        Err(err) => return map_playlist_error(err),
    };
    if !perms.can_edit_tracks {
        return send_error_response(
            StatusCode::FORBIDDEN,
            "Playlist access denied",
            "FORBIDDEN",
        );
    }

    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    match service
        .add_track(&playlist_id, &body.track_id, &auth.user)
        .await
    {
        Ok(added) => {
            if added {
                state.remote_hub().playlists_changed(&auth.user.id);
            }
            Json(json!({ "added": added })).into_response()
        }
        Err(PlaylistError::Validation(msg)) => {
            send_error_response(StatusCode::BAD_REQUEST, msg, "BAD_REQUEST")
        }
        Err(err) => map_playlist_error(err),
    }
}

/// `DELETE /api/playlists/:playlist_id/tracks/:playlist_item_id`
async fn remove_playlist_item_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path((playlist_id, playlist_item_id)): Path<(String, String)>,
) -> Response {
    let service = match build_playlist_service(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    let perms = match service.permissions_for(&playlist_id, &auth.user).await {
        Ok(p) => p,
        Err(err) => return map_playlist_error(err),
    };
    if !perms.can_edit_tracks {
        return send_error_response(
            StatusCode::FORBIDDEN,
            "Playlist access denied",
            "FORBIDDEN",
        );
    }

    match service
        .remove_item(&playlist_id, &playlist_item_id, &auth.user)
        .await
    {
        Ok(true) => {
            state.remote_hub().playlists_changed(&auth.user.id);
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => send_error_response(StatusCode::NOT_FOUND, "Playlist not found", "NOT_FOUND"),
        Err(err) => map_playlist_error(err),
    }
}

/// `PUT /api/playlists/:playlist_id/tracks/reorder`
async fn reorder_playlist_tracks_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    payload_res: Result<ApiJson<LegacyReorderBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let service = match build_playlist_service(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    let perms = match service.permissions_for(&playlist_id, &auth.user).await {
        Ok(p) => p,
        Err(err) => return map_playlist_error(err),
    };
    if !perms.can_edit_tracks {
        return send_error_response(
            StatusCode::FORBIDDEN,
            "Playlist access denied",
            "FORBIDDEN",
        );
    }

    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    if body.track_ids.iter().any(|id| id.trim().is_empty()) {
        return send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid playlist reorder request",
            "BAD_REQUEST",
        );
    }

    match service
        .reorder_by_track_ids(&playlist_id, &body.track_ids, &auth.user)
        .await
    {
        Ok(Some(playlist)) => {
            state.remote_hub().playlists_changed(&auth.user.id);
            Json(json!({ "playlist": playlist })).into_response()
        }
        Ok(None) => send_error_response(StatusCode::NOT_FOUND, "Playlist not found", "NOT_FOUND"),
        Err(err) => map_playlist_error(err),
    }
}

/// `POST /api/v1/playlists/:playlist_id/reorder`
async fn cas_reorder_playlist_items_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    payload_res: Result<ApiJson<CasReorderBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let service = match build_playlist_service(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    let perms = match service.permissions_for(&playlist_id, &auth.user).await {
        Ok(p) => p,
        Err(err) => return map_playlist_error(err),
    };
    if !perms.can_edit_tracks {
        return send_error_response(
            StatusCode::FORBIDDEN,
            "Playlist access denied",
            "FORBIDDEN",
        );
    }

    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    if body.item_ids.len() > 20_000
        || body.expected_item_ids.len() > 20_000
        || body
            .item_ids
            .iter()
            .chain(body.expected_item_ids.iter())
            .any(|s| s.is_empty() || s.len() > 300)
    {
        return send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid playlist entry reorder",
            "VALIDATION_ERROR",
        );
    }

    match service
        .reorder_items(
            &playlist_id,
            &body.item_ids,
            &body.expected_item_ids,
            &auth.user,
        )
        .await
    {
        Ok(Some(playlist)) => {
            state.remote_hub().playlists_changed(&auth.user.id);
            Json(json!({ "playlist": playlist })).into_response()
        }
        Ok(None) => send_error_response(StatusCode::NOT_FOUND, "Playlist not found", "NOT_FOUND"),
        Err(err) => map_playlist_error(err),
    }
}

/// `POST /api/v1/playlists/:playlist_id/tracks/batch`
async fn batch_edit_playlist_tracks_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    payload_res: Result<ApiJson<PlaylistBatchEdit>, crate::error::ApiJsonRejection>,
) -> Response {
    let service = match build_playlist_service(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    let perms = match service.permissions_for(&playlist_id, &auth.user).await {
        Ok(p) => p,
        Err(err) => return map_playlist_error(err),
    };
    if !perms.can_edit_tracks {
        return send_error_response(
            StatusCode::FORBIDDEN,
            "Playlist access denied",
            "FORBIDDEN",
        );
    }

    let ApiJson(edit) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    match service.edit_tracks(&playlist_id, edit, &auth.user).await {
        Ok(Some(playlist)) => {
            state.remote_hub().playlists_changed(&auth.user.id);
            Json(json!({ "playlist": playlist })).into_response()
        }
        Ok(None) => send_error_response(StatusCode::NOT_FOUND, "Playlist not found", "NOT_FOUND"),
        Err(err) => map_playlist_error(err),
    }
}

/// `GET /api/playlists/:playlist_id/artwork`
async fn get_playlist_artwork_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let service = match build_playlist_service(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    let size = params.get("size").and_then(|s| s.parse::<u32>().ok());
    match service.render_artwork(&playlist_id, &auth.user, size).await {
        Ok(Some(rendered)) => {
            if let Err(error) = validate_playlist_session(&state, &auth).await {
                return error.into_response();
            }
            match service.permissions_for(&playlist_id, &auth.user).await {
                Ok(p) if p.can_read => {}
                Ok(_) => return send_error_response(StatusCode::NOT_FOUND, "Artwork not found", "NOT_FOUND"),
                Err(err) => return map_playlist_error(err),
            }
            let mut res = (StatusCode::OK, rendered.body).into_response();
            let headers = res.headers_mut();
            if let Ok(ct) = HeaderValue::from_str(&rendered.content_type) {
                headers.insert(CONTENT_TYPE, ct);
            }
            if let Ok(etag_val) = HeaderValue::from_str(&rendered.etag) {
                headers.insert(ETAG, etag_val);
            }
            headers.insert(
                CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            );
            headers.insert(
                X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            );
            res
        }
        Ok(None) => send_error_response(StatusCode::NOT_FOUND, "Artwork not found", "NOT_FOUND"),
        Err(err) => map_playlist_error(err),
    }
}

/// `PUT /api/playlists/:playlist_id/artwork`
async fn put_playlist_artwork_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    request: Request,
) -> Response {
    let service = match build_playlist_service(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    let perms = match service.permissions_for(&playlist_id, &auth.user).await {
        Ok(p) => p,
        Err(err) => return map_playlist_error(err),
    };
    if !perms.can_manage {
        return send_error_response(
            StatusCode::FORBIDDEN,
            "Playlist access denied",
            "FORBIDDEN",
        );
    }

    let Ok(body_bytes): Result<Bytes, _> =
        axum::body::to_bytes(request.into_body(), MAX_ARTWORK_REQUEST_BYTES).await
    else {
        return send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid playlist artwork upload",
            "VALIDATION_ERROR",
        );
    };

    let Ok(parsed_body) = serde_json::from_slice::<ArtworkUploadBody>(&body_bytes) else {
        return send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid playlist artwork upload",
            "VALIDATION_ERROR",
        );
    };

    let Some((data, content_type)) = parse_image_data_url(&parsed_body.image) else {
        return send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid playlist artwork upload",
            "VALIDATION_ERROR",
        );
    };

    match service
        .set_custom_artwork(&playlist_id, &data, &content_type, &auth.user)
        .await
    {
        Ok(Some(playlist)) => {
            state.remote_hub().playlists_changed(&auth.user.id);
            Json(json!({ "playlist": playlist })).into_response()
        }
        Ok(None) => send_error_response(StatusCode::NOT_FOUND, "Playlist not found", "NOT_FOUND"),
        Err(err) => map_playlist_error(err),
    }
}

/// `DELETE /api/playlists/:playlist_id/artwork`
async fn delete_playlist_artwork_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
) -> Response {
    let service = match build_playlist_service(&state) {
        Ok(s) => s,
        Err(res) => return res,
    };

    let perms = match service.permissions_for(&playlist_id, &auth.user).await {
        Ok(p) => p,
        Err(err) => return map_playlist_error(err),
    };
    if !perms.can_manage {
        return send_error_response(
            StatusCode::FORBIDDEN,
            "Playlist access denied",
            "FORBIDDEN",
        );
    }

    match service.clear_custom_artwork(&playlist_id, &auth.user).await {
        Ok(Some(playlist)) => {
            state.remote_hub().playlists_changed(&auth.user.id);
            Json(json!({ "playlist": playlist })).into_response()
        }
        Ok(None) => send_error_response(StatusCode::NOT_FOUND, "Playlist not found", "NOT_FOUND"),
        Err(err) => map_playlist_error(err),
    }
}
