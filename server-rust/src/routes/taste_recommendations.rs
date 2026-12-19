//! # Taste Profile, Recommendations, Radio & Library Insights Routes (`routes::taste_recommendations`)
//!
//! Ports `server/src/routes/taste-profile.ts` and the recommendation/insight handlers
//! from `server/src/routes/music-routes.ts`:
//! - `GET /api/v1/taste-profile/state`
//! - `GET /api/v1/taste-profile`
//! - `POST /api/v1/taste-profile/private`
//! - `POST /api/v1/taste-profile/playlist`
//! - `POST /api/v1/taste-profile/track`
//! - `POST /api/v1/taste-profile/restore`
//! - `POST /api/v1/taste-profile/reset`
//! - `GET /api/recommendations`
//! - `POST /api/recommendations/feedback`
//! - `POST /api/recommendations/autoplay`
//! - `GET /api/radio`
//! - `GET /api/library/health`
//! - `GET /api/library/insights/statistics`

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use crate::error::ApiJson;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::{get, post};
use serde::Deserialize;
use serde_json::json;
use sqlx::Row;

use crate::AppState;
use crate::auth::AuthenticatedUser;
use crate::catalog::{CatalogService, normalize_music_text};
use crate::error::ServerError;
use crate::external::DeezerAdapter;
use crate::profile::{
    LibraryInsightsService, TasteProfileError, TasteProfileManager, TasteTarget, taste_artist_id,
};
use crate::recommendations::{
    FeedbackAction, RecommendationContext, RecommendationKind, RecommendationSeed,
};
use crate::recommendations::service::{
    PlaylistRecommendationSeeds, recommend_external_for_playlist, recommend_for_playlist,
};
use crate::services::privacy::ExternalCategory;

use super::external_discovery::find_external_artist_by_name;
use super::playlists::{build_playlist_service, map_playlist_error};

fn taste_error_response(err: TasteProfileError) -> Response {
    let status = StatusCode::from_u16(err.status_code).unwrap_or(StatusCode::BAD_REQUEST);
    (
        status,
        Json(json!({
            "error": {
                "code": "TASTE_PROFILE_ERROR",
                "message": err.message,
            }
        })),
    )
        .into_response()
}

fn no_store_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetPrivateBody {
    pub owner_id: String,
    pub enabled: bool,
    pub revision: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetPlaylistBody {
    pub owner_id: String,
    pub playlist_id: String,
    pub excluded: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetTrackBody {
    pub owner_id: String,
    pub track_id: String,
    pub excluded: bool,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub artist: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestoreTasteBody {
    pub owner_id: String,
    #[serde(rename = "type")]
    pub item_type: String,
    pub id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetTasteBody {
    pub owner_id: String,
    pub revision: i64,
    pub confirmation: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecommendationFeedbackBody {
    pub action: String,
    pub item_type: String,
    pub item_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub album: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutoplayBody {
    seed_id: String,
    limit: Option<usize>,
    #[serde(default)]
    exclude_ids: Vec<String>,
    playlist_id: Option<String>,
    #[serde(default)]
    exclude_from_taste: bool,
}

/// Builds the router for `/api/v1/taste-profile/*`, `/api/recommendations/*`, `/api/radio`, and `/api/library/*`.
pub fn taste_and_recommendation_routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/taste-profile/state",
            get(get_taste_profile_state_handler),
        )
        .route("/api/v1/taste-profile", get(get_taste_profile_handler))
        .route(
            "/api/v1/taste-profile/private",
            post(post_taste_private_handler),
        )
        .route(
            "/api/v1/taste-profile/playlist",
            post(post_taste_playlist_handler),
        )
        .route(
            "/api/v1/taste-profile/track",
            post(post_taste_track_handler),
        )
        .route(
            "/api/v1/taste-profile/restore",
            post(post_taste_restore_handler),
        )
        .route(
            "/api/v1/taste-profile/reset",
            post(post_taste_reset_handler),
        )
        .route("/api/recommendations", get(get_recommendations_handler))
        .route(
            "/api/v1/playlists/:playlist_id/recommendations",
            get(get_playlist_recommendations_handler),
        )
        .route(
            "/api/recommendations/feedback",
            post(post_recommendation_feedback_handler),
        )
        .route("/api/radio", get(get_radio_handler))
        .route("/api/recommendations/radio", post(post_radio_handler))
        .route("/api/recommendations/autoplay", post(post_autoplay_handler))
        .route("/api/library/health", get(get_library_health_handler))
        .route(
            "/api/library/insights/statistics",
            get(get_library_insights_statistics_handler),
        )
        .route(
            "/api/library/statistics",
            get(get_library_insights_statistics_handler),
        )
        .route(
            "/api/library/collections/:kind",
            get(get_library_collection_handler),
        )
        .route(
            "/api/library/saved-filters",
            get(get_saved_filters_handler).post(post_saved_filters_handler),
        )
        .route("/api/library/collector", get(get_library_collector_handler))
}

async fn get_taste_profile_state_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
) -> Result<Response, ServerError> {
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };

    let unavailable = |_| ServerError::ServiceUnavailable(String::from("Taste preferences are temporarily unavailable"));
    let mut tx = pool.inner().begin().await.map_err(unavailable)?;
    let taste_state = TasteProfileManager::state_on_conn(&mut tx, &auth.user.id).await.map_err(unavailable)?;

    let playlist_rows = sqlx::query(
        r"
        SELECT p.id FROM playlists p
        WHERE p.exclude_from_taste = 1
          AND p.deleted_at IS NULL
          AND (p.owner_user_id = ? OR p.sharing_mode = 'PUBLIC_SERVER'
            OR (p.sharing_mode IN ('SHARED_READ', 'COLLABORATIVE') AND EXISTS (
              SELECT 1 FROM playlist_permissions perm WHERE perm.playlist_id = p.id
                AND perm.user_id = ? AND perm.role IN ('VIEWER', 'COLLABORATOR')
            )))
        ORDER BY p.id
        ",
    )
    .bind(&auth.user.id)
    .bind(&auth.user.id)
    .fetch_all(&mut *tx)
    .await
    .map_err(unavailable)?;

    let excluded_playlist_ids: Vec<String> = playlist_rows
        .into_iter()
        .filter_map(|r| r.try_get("id").ok())
        .collect();

    let track_rows = sqlx::query(
        "SELECT track_id AS id, recording_key FROM taste_track_exclusions WHERE user_id = ? ORDER BY track_id",
    )
    .bind(&auth.user.id)
    .fetch_all(&mut *tx)
    .await
    .map_err(unavailable)?;

    let excluded_recording_keys: Vec<String> = track_rows.iter().filter_map(|r| r.try_get("recording_key").ok()).collect();
    let excluded_track_ids: Vec<String> = track_rows
        .into_iter()
        .filter_map(|r| r.try_get("id").ok())
        .collect();

    tx.commit().await.map_err(unavailable)?;

    Ok((
        StatusCode::OK,
        no_store_headers(),
        Json(json!({
            "privateListening": taste_state.private_listening,
            "revision": taste_state.revision,
            "resetBefore": taste_state.reset_before,
            "providerHistoryDisabled": taste_state.provider_history_disabled,
            "excludedPlaylistIds": excluded_playlist_ids,
            "excludedTrackIds": excluded_track_ids,
            "excludedRecordingKeys": excluded_recording_keys,
        })),
    )
        .into_response())
}

async fn get_taste_profile_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
) -> Result<Response, ServerError> {
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };
    let manager = TasteProfileManager::new(pool.clone());
    let overview = manager.overview(&auth.user.id).await;
    Ok((StatusCode::OK, no_store_headers(), Json(overview)).into_response())
}

async fn post_taste_private_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    ApiJson(body): ApiJson<SetPrivateBody>,
) -> Result<Response, ServerError> {
    if body.owner_id != auth.user.id {
        return Err(ServerError::Conflict(String::from(
            "The signed-in account changed. Reopen taste settings.",
        )));
    }
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };
    let manager = TasteProfileManager::new(pool.clone());
    if let Err(err) = manager
        .set_private(&auth.user.id, body.enabled, body.revision)
        .await
    {
        return Ok(taste_error_response(err));
    }
    state
        .recommendations()
        .invalidate_listening_taste(&auth.user.id);
    let overview = manager.overview(&auth.user.id).await;
    Ok((StatusCode::OK, no_store_headers(), Json(overview)).into_response())
}

async fn post_taste_playlist_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    ApiJson(body): ApiJson<SetPlaylistBody>,
) -> Result<Response, ServerError> {
    if body.owner_id != auth.user.id {
        return Err(ServerError::Conflict(String::from(
            "The signed-in account changed. Reopen taste settings.",
        )));
    }
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };
    let manager = TasteProfileManager::new(pool.clone());
    if let Err(err) = manager
        .set_playlist(&auth.user, &body.playlist_id, body.excluded)
        .await
    {
        return Ok(taste_error_response(err));
    }
    state
        .recommendations()
        .invalidate_listening_taste(&auth.user.id);
    let overview = manager.overview(&auth.user.id).await;
    Ok((StatusCode::OK, no_store_headers(), Json(overview)).into_response())
}

async fn post_taste_track_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    ApiJson(body): ApiJson<SetTrackBody>,
) -> Result<Response, ServerError> {
    if body.owner_id != auth.user.id {
        return Err(ServerError::Conflict(String::from(
            "The signed-in account changed. Reopen taste settings.",
        )));
    }
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };
    let manager = TasteProfileManager::new(pool.clone());
    if let Err(err) = manager
        .set_track(
            &auth.user.id,
            TasteTarget {
                id: body.track_id,
                item_type: Some(String::from("track")),
                title: body.title,
                artist: body.artist,
                album: None,
                artist_id: None,
                album_id: None,
            },
            body.excluded,
        )
        .await
    {
        return Ok(taste_error_response(err));
    }
    state
        .recommendations()
        .invalidate_listening_taste(&auth.user.id);
    let overview = manager.overview(&auth.user.id).await;
    Ok((StatusCode::OK, no_store_headers(), Json(overview)).into_response())
}

async fn post_taste_restore_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    ApiJson(body): ApiJson<RestoreTasteBody>,
) -> Result<Response, ServerError> {
    if body.owner_id != auth.user.id {
        return Err(ServerError::Conflict(String::from(
            "The signed-in account changed. Reopen taste settings.",
        )));
    }
    if !matches!(body.item_type.as_str(), "track" | "artist" | "album") {
        return Err(ServerError::BadRequest(String::from(
            "Invalid taste preference request.",
        )));
    }
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };
    let manager = TasteProfileManager::new(pool.clone());
    if let Err(err) = manager
        .restore(&auth.user.id, &body.item_type, &body.id)
        .await
    {
        return Ok(taste_error_response(err));
    }
    state
        .recommendations()
        .invalidate_listening_taste(&auth.user.id);
    let overview = manager.overview(&auth.user.id).await;
    Ok((StatusCode::OK, no_store_headers(), Json(overview)).into_response())
}

async fn post_taste_reset_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    ApiJson(body): ApiJson<ResetTasteBody>,
) -> Result<Response, ServerError> {
    if body.owner_id != auth.user.id {
        return Err(ServerError::Conflict(String::from(
            "The signed-in account changed. Reopen taste settings.",
        )));
    }
    if body.confirmation != "RESET" {
        return Err(ServerError::BadRequest(String::from(
            "Invalid taste preference request.",
        )));
    }
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };
    let manager = TasteProfileManager::new(pool.clone());
    if let Err(err) = manager.reset(&auth.user.id, body.revision).await {
        return Ok(taste_error_response(err));
    }
    state
        .recommendations()
        .invalidate_listening_taste(&auth.user.id);
    let overview = manager.overview(&auth.user.id).await;
    Ok((StatusCode::OK, no_store_headers(), Json(overview)).into_response())
}

async fn get_recommendations_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Response, ServerError> {
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };
    let taste = TasteProfileManager::new(pool.clone());
    let revision = taste.try_state(&auth.user.id).await
        .map_err(|_| ServerError::ServiceUnavailable("Taste policy is unavailable".into()))?.revision;
    let verify_revision = || async {
        if taste.try_state(&auth.user.id).await
            .map_err(|_| ServerError::ServiceUnavailable("Taste policy is unavailable".into()))?.revision != revision {
            return Err(ServerError::ServiceUnavailable("Taste preferences changed during recommendations; retry.".into()));
        }
        Ok(())
    };
    let catalog = CatalogService::from_pool(pool.clone(), state.providers().clone());
    let limit = params
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(12)
        .clamp(1, 30);

    if let Some(kind_str) = params.get("kind") {
        let Some(kind) = RecommendationKind::parse(kind_str) else {
            return Err(ServerError::BadRequest(String::from(
                "Invalid recommendation kind",
            )));
        };
        let items = state
            .recommendations()
            .recommend_with_snapshots(
                &catalog,
                state.catalog_snapshots(),
                &RecommendationContext {
                    user_id: auth.user.id.clone(),
                    kind,
                    limit,
                    seed: None,
                },
            )
            .await;
        verify_revision().await?;
        return Ok((
            StatusCode::OK,
            Json(json!({
                "items": items,
                "degraded": false,
            })),
        )
            .into_response());
    }

    let default_kinds = [
        RecommendationKind::ContinueListening,
        RecommendationKind::FavoritesMix,
        RecommendationKind::ForgottenFavorites,
        RecommendationKind::Discover,
        RecommendationKind::SimilarArtists,
    ];
    let mut requested = Vec::new();
    if let Some(kinds) = params.get("kinds").filter(|kinds| !kinds.trim().is_empty()) {
        for raw in kinds.split(',') {
            let kind = RecommendationKind::parse(raw)
                .ok_or_else(|| ServerError::BadRequest("Invalid recommendation kind".into()))?;
            if !requested.contains(&kind) {
                requested.push(kind);
            }
        }
    }
    let kinds = if requested.is_empty() { &default_kinds[..] } else { &requested };
    let sections = state
        .recommendations()
        .sections_with_snapshots(&catalog, state.catalog_snapshots(), &auth.user.id, kinds, limit)
        .await;

    verify_revision().await?;
    Ok((
        StatusCode::OK,
        Json(json!({
            "sections": sections,
            "degraded": false,
        })),
    )
        .into_response())
}

async fn post_recommendation_feedback_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    ApiJson(body): ApiJson<RecommendationFeedbackBody>,
) -> Result<Response, ServerError> {
    let Some(action) = FeedbackAction::parse(&body.action) else {
        return Err(ServerError::BadRequest(String::from(
            "Invalid feedback action",
        )));
    };
    let item_id = body.item_id.filter(|id| !id.trim().is_empty()).or_else(|| {
        if action != FeedbackAction::BlockArtist || body.item_type != "artist" {
            return None;
        }
        let artist = body.artist.as_deref()?;
        (!normalize_music_text(Some(artist)).is_empty()).then(|| taste_artist_id(artist))
    });
    let Some(item_id) = item_id.filter(|_| matches!(body.item_type.as_str(), "track" | "artist" | "album")) else {
        return Err(ServerError::BadRequest(String::from(
            "Invalid feedback target",
        )));
    };

    state
        .recommendations()
        .set_feedback(
            &auth.user.id,
            action,
            &body.item_type,
            &item_id,
            body.title.as_deref(),
            body.artist.as_deref(),
            body.album.as_deref(),
        )
        .await;

    Ok((StatusCode::OK, Json(json!({ "ok": true }))).into_response())
}

async fn get_radio_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Response, ServerError> {
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };
    let seed_type = params
        .get("type")
        .map(String::as_str)
        .unwrap_or("track")
        .to_owned();
    let Some(seed_id) = params.get("id").filter(|s| !s.trim().is_empty()).cloned() else {
        return Err(ServerError::BadRequest(String::from(
            "Radio seed id is required",
        )));
    };
    let limit = params
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(20)
        .clamp(1, 50);

    let catalog = CatalogService::from_pool(pool.clone(), state.providers().clone());
    let items = state
        .recommendations()
        .radio_with_snapshots(
            &catalog,
            state.catalog_snapshots(),
            &auth.user.id,
            RecommendationSeed {
                seed_type,
                id: seed_id,
                title: params.get("title").cloned(),
                artist: params.get("artist").cloned(),
                album: params.get("album").cloned(),
                artist_id: params.get("artistId").cloned(),
                album_id: params.get("albumId").cloned(),
            },
            limit,
        )
        .await;

    Ok((StatusCode::OK, Json(json!({ "items": items }))).into_response())
}

async fn get_library_health_handler(
    State(state): State<AppState>,
    _auth: AuthenticatedUser,
) -> Result<Response, ServerError> {
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };
    let catalog = CatalogService::from_pool(pool.clone(), state.providers().clone());
    let insights = LibraryInsightsService::new(pool.clone(), catalog);
    Ok((
        StatusCode::OK,
        Json(insights.health_with_snapshots(state.catalog_snapshots()).await),
    )
        .into_response())
}

async fn get_library_insights_statistics_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
) -> Result<Response, ServerError> {
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };
    let catalog = CatalogService::from_pool(pool.clone(), state.providers().clone());
    let insights = LibraryInsightsService::new(pool.clone(), catalog);
    Ok((
        StatusCode::OK,
        Json(
            insights
                .statistics_with_snapshots(&auth.user.id, state.catalog_snapshots())
                .await,
        ),
    )
        .into_response())
}

async fn get_playlist_recommendations_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(playlist_id): Path<String>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Response, ServerError> {
    let external = match params.get("source").map(String::as_str) {
        None | Some("library") => false,
        Some("external") => true,
        _ => {
            return Err(ServerError::BadRequest(
                "Invalid recommendation source".into(),
            ));
        }
    };
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };
    let service = match build_playlist_service(&state) {
        Ok(service) => service,
        Err(response) => return Ok(response),
    };
    let playlist = match service.get(&playlist_id, &auth.user).await {
        Ok(Some(playlist)) => playlist,
        Ok(None) => return Err(ServerError::NotFound("Playlist not found".into())),
        Err(err) => return Ok(map_playlist_error(err)),
    };
    let can_modify = playlist
        .permissions
        .is_some_and(|permissions| permissions.can_edit_tracks);
    let check_access = || async {
        super::playlists::validate_playlist_session(&state, &auth).await?;
        let perms = service.permissions_for(&playlist_id, &auth.user).await
            .map_err(|err| ServerError::Internal(err.to_string()))?;
        if !perms.can_read {
            return Err(ServerError::NotFound("Playlist not found".into()));
        }
        if perms.can_edit_tracks != can_modify {
            return Err(ServerError::Conflict("Playlist permissions changed. Reload before continuing.".into()));
        }
        Ok(())
    };
    let response = |items, message: Option<&str>| {
        (
            no_store_headers(),
            Json(json!({ "items": items, "message": message, "canModify": can_modify })),
        )
            .into_response()
    };
    let external_allowed = || {
        (auth.user.is_admin() || auth.user.external_search_enabled)
            && state
                .privacy()
                .is_external_allowed(ExternalCategory::Metadata)
    };
    if external && !external_allowed() {
        return Ok(response(
            Vec::new(),
            Some("External suggestions are disabled."),
        ));
    }
    let seeds = PlaylistRecommendationSeeds::new(playlist.tracks.as_deref().unwrap_or_default());
    if seeds.is_empty() {
        return Ok(response(Vec::new(), None));
    }

    let limit = params
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(30)
        .clamp(1, 30);
    let catalog = CatalogService::from_pool(pool.clone(), state.providers().clone());
    let inventory = state.catalog_snapshots().tracks(&catalog).await;
    check_access().await?;
    if !external {
        let items =
            recommend_for_playlist(pool, &auth.user.id, &seeds, &inventory.items, limit).await;
        check_access().await?;
        return Ok(response(
            items,
            inventory
                .degraded
                .then_some("Some library sources are unavailable."),
        ));
    }
    if inventory.degraded {
        return Ok(response(
            Vec::new(),
            Some("External suggestions will return when all library sources can be checked."),
        ));
    }
    if !external_allowed() {
        return Ok(response(
            Vec::new(),
            Some("External suggestions are disabled."),
        ));
    }

    let artists = seeds.external_artist_names();
    let lookups = futures_util::future::join_all(
        artists
            .iter()
            .map(|name| find_external_artist_by_name(&state, name)),
    )
    .await;
    check_access().await?;
    if !external_allowed() {
        return Ok(response(
            Vec::new(),
            Some("External suggestions are disabled."),
        ));
    }
    let no_artist_matches = !lookups.is_empty()
        && lookups
            .iter()
            .all(|(deezer, itunes)| deezer.is_none() && itunes.is_none());
    let deezer = DeezerAdapter::new(state.artwork_tokens().clone(), 8);
    let deezer_seeds: Vec<_> = artists
        .iter()
        .copied()
        .zip(&lookups)
        .filter_map(|(name, (detail, _))| Some((name, detail.as_ref()?.get("id")?.as_str()?)))
        .collect();
    let mut seen_ids: HashSet<_> = deezer_seeds
        .iter()
        .map(|(_, id)| (*id).to_owned())
        .collect();
    let matches = futures_util::future::join_all(
        deezer_seeds
            .iter()
            .map(|(_, id)| deezer.related_artists(id)),
    )
    .await;
    check_access().await?;
    if !external_allowed() {
        return Ok(response(
            Vec::new(),
            Some("External suggestions are disabled."),
        ));
    }
    let related_artists: Vec<_> = matches
        .into_iter()
        .zip(deezer_seeds)
        .flat_map(|(matches, (seed, _))| {
            matches.into_iter().map(move |(id, name)| (id, name, seed))
        })
        .filter(|(id, _, _)| seen_ids.insert(id.clone()))
        .take(6)
        .collect();
    let related_tracks = futures_util::future::join_all(
        related_artists
            .iter()
            .map(|(id, name, _)| deezer.top_tracks(id, name)),
    )
    .await;
    check_access().await?;
    if !external_allowed() {
        return Ok(response(
            Vec::new(),
            Some("External suggestions are disabled."),
        ));
    }
    let related =
        related_tracks
            .into_iter()
            .zip(related_artists)
            .flat_map(|(tracks, (_, _, seed))| {
                tracks.into_iter().map(move |track| (track, Some(seed)))
            });
    let candidates = lookups
        .into_iter()
        .flat_map(|(deezer, itunes)| [deezer, itunes].into_iter().flatten())
        .flat_map(|mut artist| {
            artist
                .get_mut("tracks")
                .map(serde_json::Value::take)
                .and_then(|tracks| match tracks {
                    serde_json::Value::Array(tracks) => Some(tracks),
                    _ => None,
                })
                .unwrap_or_default()
        })
        .map(|track| (track, None))
        .chain(related);
    let items = recommend_external_for_playlist(
        pool,
        &auth.user.id,
        &seeds,
        &inventory.items,
        candidates,
        limit,
    )
    .await;
    check_access().await?;
    Ok(response(
        items,
        no_artist_matches.then_some("External catalogs returned no matching artists."),
    ))
}

async fn post_autoplay_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    ApiJson(body): ApiJson<AutoplayBody>,
) -> Result<Response, ServerError> {
    let limit = body.limit.unwrap_or(10);
    let invalid_id = |id: &str, max| id.trim().is_empty() || id.chars().count() > max;
    if invalid_id(&body.seed_id, 256)
        || !(1..=50).contains(&limit)
        || body.exclude_ids.len() > 500
        || body.exclude_ids.iter().any(|id| invalid_id(id, 256))
        || body
            .playlist_id
            .as_deref()
            .is_some_and(|id| invalid_id(id, 300))
    {
        return Err(ServerError::BadRequest("Invalid autoplay request".into()));
    }
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(
            "Database is unavailable".into(),
        ));
    };
    let taste = TasteProfileManager::new(pool.clone());
    let revision = taste.try_state(&auth.user.id).await.map_err(|_| ServerError::ServiceUnavailable("Taste policy is unavailable".into()))?.revision;
    let (tracks, degraded) = if body.exclude_from_taste {
        (Vec::new(), false)
    } else {
        let catalog = CatalogService::from_pool(pool.clone(), state.providers().clone());
        // Return before the player's request deadline so it can start its library fallback.
        let result = tokio::time::timeout(
            Duration::from_secs(2),
            state.recommendations().playback_autoplay(
                &catalog,
                state.catalog_snapshots(),
                &auth.user.id,
                &body.seed_id,
                limit,
                &body.exclude_ids,
                body.playlist_id.as_deref(),
            ),
        )
        .await;
        let degraded = result.is_err();
        (result.unwrap_or_default(), degraded)
    };

    if !body.exclude_from_taste && taste.try_state(&auth.user.id).await.map_err(|_| ServerError::ServiceUnavailable("Taste policy is unavailable".into()))?.revision != revision {
        return Err(ServerError::ServiceUnavailable("Taste preferences changed during autoplay; retry.".into()));
    }
    Ok((
        no_store_headers(),
        Json(json!({ "tracks": tracks, "items": tracks, "degraded": degraded })),
    )
        .into_response())
}

async fn post_radio_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    ApiJson(body): ApiJson<serde_json::Value>,
) -> Result<Response, ServerError> {
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };
    let seed_obj = body.get("seed").unwrap_or(&body);
    let seed_type = seed_obj
        .get("type")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("track")
        .to_owned();
    let seed_id = seed_obj
        .get("id")
        .or_else(|| body.get("trackId"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let limit = body
        .get("limit")
        .and_then(serde_json::Value::as_u64)
        .map(|n| n as usize)
        .unwrap_or(20)
        .clamp(1, 50);

    let catalog = CatalogService::from_pool(pool.clone(), state.providers().clone());
    let items = if seed_id.is_empty() {
        state
            .recommendations()
            .recommend_with_snapshots(
                &catalog,
                state.catalog_snapshots(),
                &RecommendationContext {
                    user_id: auth.user.id,
                    kind: RecommendationKind::Discover,
                    limit,
                    seed: None,
                },
            )
            .await
    } else {
        state
            .recommendations()
            .radio_with_snapshots(
                &catalog,
                state.catalog_snapshots(),
                &auth.user.id,
                RecommendationSeed {
                    seed_type,
                    id: seed_id,
                    title: seed_obj.get("title").and_then(serde_json::Value::as_str).map(str::to_owned),
                    artist: seed_obj.get("artist").and_then(serde_json::Value::as_str).map(str::to_owned),
                    album: seed_obj.get("album").and_then(serde_json::Value::as_str).map(str::to_owned),
                    artist_id: seed_obj.get("artistId").and_then(serde_json::Value::as_str).map(str::to_owned),
                    album_id: seed_obj.get("albumId").and_then(serde_json::Value::as_str).map(str::to_owned),
                },
                limit,
            )
            .await
    };

    Ok((
        StatusCode::OK,
        Json(json!({
            "items": items,
            "tracks": items,
        })),
    )
        .into_response())
}

async fn get_library_collection_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    axum::extract::Path(_kind): axum::extract::Path<String>,
) -> Result<Response, ServerError> {
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };
    let catalog = CatalogService::from_pool(pool.clone(), state.providers().clone());
    let insights = LibraryInsightsService::new(pool.clone(), catalog);
    Ok((
        StatusCode::OK,
        Json(
            insights
                .statistics_with_snapshots(&auth.user.id, state.catalog_snapshots())
                .await,
        ),
    )
        .into_response())
}

async fn get_saved_filters_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
) -> Result<Response, ServerError> {
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };
    let catalog = CatalogService::from_pool(pool.clone(), state.providers().clone());
    let insights = LibraryInsightsService::new(pool.clone(), catalog);
    let filters = insights.list_filters(&auth.user.id).await?;
    Ok((
        StatusCode::OK,
        Json(json!({ "filters": filters })),
    )
        .into_response())
}

async fn post_saved_filters_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    ApiJson(body): ApiJson<serde_json::Value>,
) -> Result<Response, ServerError> {
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };
    let name = body
        .get("name")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .trim();
    if name.is_empty() {
        return Err(ServerError::BadRequest(String::from(
            "Filter name is required",
        )));
    }
    let filters = body
        .get("filters")
        .or_else(|| body.get("filter"))
        .and_then(|v| serde_json::from_value::<Vec<crate::profile::LibraryFilter>>(v.clone()).ok())
        .unwrap_or_default();
    let catalog = CatalogService::from_pool(pool.clone(), state.providers().clone());
    let insights = LibraryInsightsService::new(pool.clone(), catalog);
    let saved = insights.save_filter(&auth.user.id, name, filters).await?;
    Ok((StatusCode::CREATED, Json(json!({ "filter": saved }))).into_response())
}

async fn get_library_collector_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
) -> Result<Response, ServerError> {
    let Some(pool) = state.db() else {
        return Err(ServerError::ServiceUnavailable(String::from(
            "Database is unavailable",
        )));
    };
    let catalog = CatalogService::from_pool(pool.clone(), state.providers().clone());
    let insights = LibraryInsightsService::new(pool.clone(), catalog);
    Ok((
        StatusCode::OK,
        Json(
            insights
                .statistics_with_snapshots(&auth.user.id, state.catalog_snapshots())
                .await,
        ),
    )
        .into_response())
}
