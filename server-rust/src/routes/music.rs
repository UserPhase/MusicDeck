//! # Core Music, Streaming, Artwork, Favorites & Listening Activity Routes (`routes::music`)
//!
//! Complete Rust port of core catalog, streaming, artwork, favorites, recently-played,
//! and listening-activity endpoints from `server/src/routes/music-routes.ts` and
//! `server/src/routes/listening-activity-routes.ts`.
//!
//! ## Endpoints Mounted
//! - **Catalog & Search**:
//!   - `GET /api/albums`, `GET /api/albums/:album_id`, `GET /api/albums/:album_id/tracks`
//!   - `GET /api/artists`, `GET /api/artists/:artist_id`, `GET /api/artists/:artist_id/albums`,
//!     `GET /api/artists/:artist_id/tracks`, `GET /api/artists/:artist_id/top-tracks`
//!   - `GET /api/tracks`, `GET /api/tracks/:track_id`
//!   - `GET /api/search`
//! - **Streaming, Inspection & Artwork**:
//!   - `GET /api/tracks/:track_id/stream` (and alias `GET /api/stream/:track_id`)
//!   - `GET /api/v1/stream/inspect/:track_id`
//!   - `GET /api/artwork/:artwork_id`
//! - **Favorites & Recently Played**:
//!   - `GET /api/favorites/tracks`, `PUT /api/favorites/tracks/:track_id`, `DELETE /api/favorites/tracks/:track_id`
//!   - `GET /api/favorites/albums`, `PUT /api/library/:item_type/:item_id/favorite`
//!   - `GET /api/recently-played`, `POST /api/recently-played`
//! - **Listening Activity & Analytics**:
//!   - `POST /api/listening-events`
//!   - `GET /api/listening-activity/config`
//!   - `GET /api/listening-activity/history`
//!   - `GET /api/listening-activity/statistics`

use std::collections::{HashMap, HashSet};

use crate::error::ApiJson;
use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::header::RANGE;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use futures_util::{StreamExt, stream};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;

use crate::auth::AuthenticatedUser;
use crate::catalog::{CatalogService, LibraryService, SourceResolver};
use crate::catalog::track_dedup::{TrackDedup, tracks_equivalent};
use crate::db::DbPool;
use crate::error::ServerError;
use crate::services::favorites::{
    list_favorite_albums, list_favorite_track_ids, set_media_favorite, set_track_favorite,
};
use crate::services::listening_activity::{
    ActivityPeriod, HistoryCursor, ListeningActivityError, PlaybackEventInput, listening_history,
    listening_statistics, listening_threshold, record_playback_with_scrobbles,
};
use crate::services::recently_played::{RECENTLY_PLAYED_LIMIT, RecentlyPlayedEntry, add_recently_played, list_recently_played_entries};
use crate::state::AppState;
use crate::streaming::{proxy_upstream_stream, send_error_response};

mod library_views;
use library_views::{AlbumPage, AlbumSort, ArtistPage, ArtistSort, TrackPage, post_filter_tracks_handler, post_library_matches_handler};

#[cfg(test)]
mod tests;

#[derive(Debug, Deserialize)]
struct RecentlyPlayedPostBody {
    #[serde(rename = "trackId")]
    track_id: String,
}

#[derive(Debug, Deserialize)]
struct MediaFavoritePutBody {
    liked: bool,
    metadata: Option<Value>,
}

/// Registers all core music, streaming, artwork, favorites, recently-played,
/// and listening-activity routes.
pub fn music_routes() -> Router<AppState> {
    Router::new()
        // Catalog endpoints
        .route("/api/albums", get(list_albums_handler))
        .route("/api/albums/:album_id", get(get_album_handler))
        .route("/api/albums/:album_id/artwork", get(get_album_artwork_handler))
        .route("/api/albums/:album_id/tracks", get(get_album_tracks_handler))
        .route("/api/artists", get(list_artists_handler))
        .route("/api/artists/:artist_id", get(get_artist_handler))
        .route("/api/artists/:artist_id/albums", get(get_artist_albums_handler))
        .route("/api/artists/:artist_id/tracks", get(get_artist_tracks_handler))
        .route(
            "/api/artists/:artist_id/top-tracks",
            get(get_artist_top_tracks_handler),
        )
        .route("/api/tracks", get(list_tracks_handler))
        .route("/api/tracks/recently-added", get(list_recently_added_tracks_handler))
        .route("/api/tracks/:track_id", get(get_track_handler))
        .route("/api/library/random-albums", get(get_random_albums_handler))
        .route("/api/library/random-tracks", get(get_random_tracks_handler))
        .route("/api/library/tracks/filter", post(post_filter_tracks_handler))
        .route("/api/library/matches", post(post_library_matches_handler))
        .route("/api/search", get(search_catalog_handler))
        // Streaming, inspection & artwork
        .route("/api/tracks/:track_id/stream", get(stream_track_handler))
        .route("/api/stream/:track_id", get(stream_track_handler))
        .route(
            "/api/v1/stream/inspect/:track_id",
            get(inspect_stream_handler),
        )
        .route("/api/artwork/:artwork_id", get(fetch_artwork_handler))
        // Favorites & recently played
        .route("/api/favorites/tracks", get(get_favorite_tracks_handler))
        .route(
            "/api/favorites/tracks/:track_id",
            put(put_favorite_track_handler).delete(delete_favorite_track_handler),
        )
        .route("/api/favorites/albums", get(get_favorite_albums_handler))
        .route(
            "/api/library/:item_type/:item_id/favorite",
            put(put_media_favorite_handler),
        )
        .route(
            "/api/recently-played",
            get(get_recently_played_handler).post(post_recently_played_handler),
        )
        // Listening activity & telemetry
        .route("/api/listening-events", post(post_listening_event_handler))
        .route(
            "/api/listening-activity/config",
            get(get_listening_activity_config_handler),
        )
        .route(
            "/api/listening-activity/history",
            get(get_listening_activity_history_handler),
        )
        .route(
            "/api/listening-activity/statistics",
            get(get_listening_activity_statistics_handler),
        )
}

fn require_db(state: &AppState) -> Result<&DbPool, ServerError> {
    state
        .db()
        .ok_or_else(|| ServerError::Internal(String::from("Database pool is not initialized")))
}

fn build_catalog_and_resolver(state: &AppState) -> Result<(CatalogService, SourceResolver, LibraryService), Response> {
    let Some(db) = state.db().cloned() else {
        return Err(stream_database_unavailable());
    };
    let library = LibraryService::new(db, Some(state.config().music_root.clone()));
    let registry = state.providers().clone();
    let catalog = CatalogService::new(registry.clone(), library.clone());
    let resolver = SourceResolver::new(registry, library.clone());
    Ok((catalog, resolver, library))
}

// ============================================================================
// Catalog Handlers
// ============================================================================

async fn list_albums_handler(
    State(state): State<AppState>,
    _auth: AuthenticatedUser,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let (catalog, _, _) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };
    let limit = params
        .get("limit")
        .and_then(|s| s.parse::<u32>().ok())
        .map(|l| l.clamp(1, 500));
    let offset = params.get("offset").and_then(|s| s.parse::<usize>().ok());

    if offset.is_some() || params.contains_key("q") || params.contains_key("sort") {
        let offset = offset.unwrap_or_default();
        let query = params.get("q").map_or("", String::as_str).trim();
        let sort = params.get("sort").map_or(Ok(AlbumSort::default()), |value| {
            serde_json::from_value::<AlbumSort>(Value::String(value.clone()))
        });
        let Ok(sort) = sort else {
            return send_error_response(StatusCode::BAD_REQUEST, "Invalid album sort order", "BAD_REQUEST");
        };
        if query.chars().count() > 200 {
            return send_error_response(StatusCode::BAD_REQUEST, "Album search exceeds 200 characters", "BAD_REQUEST");
        }
        return match state.catalog_snapshots().albums(&catalog).await {
            Ok(snapshot) => {
                let limit = limit.unwrap_or(200) as usize;
                let ordered;
                let (albums, total, revision) = if query.is_empty() && matches!(sort, AlbumSort::Library) {
                    (snapshot.items.iter().skip(offset).take(limit).collect(), snapshot.items.len(), snapshot.revision.as_str())
                } else {
                    let mut matches: Vec<_> = snapshot.items.iter().collect();
                    sort.arrange(&mut matches, query);
                    let total = matches.len();
                    ordered = crate::catalog::snapshot::catalog_revision(
                        matches.iter().map(|album| album.item.id.as_str()), snapshot.degraded,
                    );
                    (matches.into_iter().skip(offset).take(limit).collect(), total, ordered.as_str())
                };
                Json(AlbumPage { albums, total, revision, degraded: snapshot.degraded }).into_response()
            }
            Err(err) => {
                send_error_response(StatusCode::BAD_GATEWAY, err.to_string(), "BACKEND_ERROR")
            }
        };
    }

    match catalog.list_albums(limit.or(Some(500))).await {
        Ok(res) => Json(json!({
            "albums": res.items,
            "total": res.items.len(),
            "degraded": res.degraded,
        }))
        .into_response(),
        Err(err) => send_error_response(StatusCode::BAD_GATEWAY, err.to_string(), "BACKEND_ERROR"),
    }
}

fn recording_title_key(title: &str) -> String {
    format!(
        "{}|{}",
        crate::catalog::normalize_music_text(Some(title)),
        crate::catalog::version_signature(Some(title))
    )
}

fn local_and_external_tracks_match(
    local: &crate::providers::Track,
    ext: &Value,
) -> bool {
    if let (Some(local_isrc), Some(ext_isrc)) = (
        local
            .identity_hints
            .as_ref()
            .and_then(|h| h.isrc.as_deref())
            .map(|s| crate::catalog::normalize_music_text(Some(s)))
            .filter(|s| !s.is_empty()),
        ext.get("metadata")
            .and_then(|m| m.get("isrc"))
            .and_then(Value::as_str)
            .map(|s| crate::catalog::normalize_music_text(Some(s)))
            .filter(|s| !s.is_empty()),
    ) {
        return local_isrc == ext_isrc;
    }

    let ext_title = ext
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if recording_title_key(&local.title) != recording_title_key(ext_title) {
        return false;
    }

    let local_artist = crate::catalog::normalize_music_text(Some(&local.artist_name));
    let ext_artist = ext
        .get("artist")
        .or_else(|| ext.get("artistName"))
        .and_then(Value::as_str)
        .map(|s| crate::catalog::normalize_music_text(Some(s)))
        .unwrap_or_default();
    if local_artist.is_empty() || ext_artist.is_empty() {
        return false;
    }

    let artist_matches = local_artist == ext_artist
        || local_artist.contains(&ext_artist)
        || ext_artist.contains(&local_artist)
        || local.artist_credits.as_ref().is_some_and(|credits| {
            credits
                .iter()
                .any(|c| crate::catalog::normalize_music_text(Some(&c.name)) == ext_artist)
        });
    if !artist_matches {
        return false;
    }

    let local_dur = i64::from(local.duration_seconds.unwrap_or(0));
    let ext_dur = ext
        .get("durationSeconds")
        .or_else(|| ext.get("metadata").and_then(|m| m.get("durationSeconds")))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    local_dur == 0 || ext_dur == 0 || (local_dur - ext_dur).abs() <= 20
}

const ALBUM_ENRICHMENT_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(900);
const ALBUM_ENRICHMENT_CACHE_MAX: usize = 1_000;

#[derive(Clone)]
struct CachedAlbumEnrichment {
    tracks: Vec<Value>,
    local_count: usize,
    cached_at: std::time::Instant,
}

static ALBUM_ENRICHMENT_CACHE: std::sync::OnceLock<
    std::sync::Mutex<HashMap<String, CachedAlbumEnrichment>>,
> = std::sync::OnceLock::new();

fn external_value_to_unified_item(ext: &Value) -> crate::catalog::UnifiedCatalogItem {
    let title = ext
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let artist = ext
        .get("artist")
        .or_else(|| ext.get("artistName"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let duration_seconds = ext
        .get("durationSeconds")
        .or_else(|| ext.get("metadata").and_then(|m| m.get("durationSeconds")))
        .and_then(Value::as_u64)
        .and_then(|d| u32::try_from(d).ok());
    let hints = ext.get("identityHints").or_else(|| ext.get("identity_hints"));
    let music_brainz_id = hints
        .and_then(|h| h.get("musicBrainzId").or_else(|| h.get("music_brainz_id")))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let isrc = hints
        .and_then(|h| h.get("isrc"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let identity_hints = if music_brainz_id.is_some() || isrc.is_some() {
        Some(crate::providers::IdentityHints {
            music_brainz_id,
            isrc,
            upc: None,
        })
    } else {
        None
    };
    crate::catalog::UnifiedCatalogItem {
        id: ext
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        item_type: crate::catalog::CatalogEntityType::Track,
        provider: "external".into(),
        title,
        artist,
        artist_credits: None,
        album: None,
        duration_seconds,
        artwork: None,
        identity_hints,
        identity: None,
    }
}

fn merge_local_and_external_album_tracks(
    local_candidates: &[crate::catalog::Available<crate::providers::Track>],
    album_local_tracks: &[crate::catalog::Available<crate::providers::Track>],
    external_tracks: &[Value],
    append_unmatched_local: bool,
) -> (Vec<Value>, usize) {
    let matcher = crate::catalog::merge::TrackRecordingMatcher::new(
        local_candidates.iter().map(|lt| &lt.item),
    );
    let by_id: HashMap<&str, &crate::catalog::Available<crate::providers::Track>> =
        local_candidates
            .iter()
            .map(|lt| (lt.item.id.as_str(), lt))
            .collect();
    // Secondary bucket by normalized title_key for substring artist matching fallback
    let mut by_title_key: HashMap<String, Vec<usize>> = HashMap::with_capacity(local_candidates.len());
    for (idx, lt) in local_candidates.iter().enumerate() {
        by_title_key
            .entry(recording_title_key(&lt.item.title))
            .or_default()
            .push(idx);
    }

    let mut matched_local_ids = HashSet::new();
    let mut merged = Vec::with_capacity(external_tracks.len() + album_local_tracks.len());
    let mut local_count = 0usize;

    for ext_tr in external_tracks {
        let candidate = external_value_to_unified_item(ext_tr);
        let local_match = matcher
            .find(&candidate)
            .and_then(|id| by_id.get(id).copied())
            .or_else(|| {
                let key = recording_title_key(&candidate.title);
                by_title_key.get(&key).and_then(|indices| {
                    indices
                        .iter()
                        .map(|&idx| &local_candidates[idx])
                        .find(|lt| local_and_external_tracks_match(&lt.item, ext_tr))
                })
            });
        if let Some(local_match) = local_match {
            matched_local_ids.insert(local_match.item.id.clone());
            local_count += 1;
            if let Ok(mut local_val) = serde_json::to_value(local_match) {
                local_val["inLibrary"] = json!(true);
                local_val["localTrackId"] = json!(local_match.item.id);
                local_val["provider"] = json!("library");
                local_val["source"] = json!({ "kind": "library", "count": 1 });
                if local_match.item.artwork_id.is_none() {
                    if let Some(art_id) = ext_tr.get("artworkId") {
                        local_val["artworkId"] = art_id.clone();
                    }
                    if let Some(art_url) = ext_tr.get("artworkUrl") {
                        local_val["artworkUrl"] = art_url.clone();
                    }
                    if let Some(art) = ext_tr.get("artwork") {
                        local_val["artwork"] = art.clone();
                    }
                }
                merged.push(local_val);
            }
        } else {
            merged.push(ext_tr.clone());
        }
    }

    if append_unmatched_local {
        for lt in album_local_tracks {
            if matched_local_ids.insert(lt.item.id.clone()) {
                local_count += 1;
                if let Ok(mut local_val) = serde_json::to_value(lt) {
                    local_val["inLibrary"] = json!(true);
                    local_val["localTrackId"] = json!(lt.item.id);
                    local_val["provider"] = json!("library");
                    local_val["source"] = json!({ "kind": "library", "count": 1 });
                    merged.push(local_val);
                }
            }
        }
    }

    (merged, local_count)
}

async fn resolve_local_album_with_external_tracks(
    state: &AppState,
    user: &crate::auth::SessionUser,
    catalog: &CatalogService,
    prov: &crate::providers::RegisteredProvider,
    prov_album_id: &str,
    stamped_album: &crate::catalog::Available<crate::providers::Album>,
) -> (Vec<Value>, usize) {
    let external_allowed = (user.is_admin() || user.external_search_enabled)
        && state
            .privacy()
            .is_external_allowed(crate::services::privacy::ExternalCategory::Metadata);

    let cache_key = format!(
        "{}:{}:{}",
        prov.connection_id,
        prov_album_id,
        u8::from(external_allowed)
    );
    let cache = ALBUM_ENRICHMENT_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    if external_allowed {
        let now = std::time::Instant::now();
        if let Ok(guard) = cache.lock() {
            if let Some(entry) = guard.get(&cache_key) {
                if now.duration_since(entry.cached_at) < ALBUM_ENRICHMENT_CACHE_TTL {
                    return (entry.tracks.clone(), entry.local_count);
                }
            }
        }
    }

    let raw_album_tracks = prov
        .provider
        .get_album_tracks(prov_album_id)
        .await
        .unwrap_or_default();
    let mut stamped_album_tracks = Vec::with_capacity(raw_album_tracks.len());
    for tr in raw_album_tracks {
        if let Ok(st) = catalog.stamp_track(tr, &prov.connection_id).await {
            stamped_album_tracks.push(st);
        }
    }

    if !external_allowed {
        let local_vals: Vec<Value> = stamped_album_tracks
            .iter()
            .filter_map(|t| serde_json::to_value(t).ok())
            .collect();
        let len = local_vals.len();
        return (local_vals, len);
    }

    // Also include all local tracks for the same artist so tracks filed under singles/compilations match
    let mut local_candidates = stamped_album_tracks.clone();
    let mut seen_candidate_ids: HashSet<String> = local_candidates
        .iter()
        .map(|c| c.item.id.clone())
        .collect();
    if let Ok(all_tracks_res) = catalog.search(&stamped_album.item.artist_name, &["track"], None).await {
        for t in all_tracks_res.tracks {
            if seen_candidate_ids.insert(t.item.id.clone()) {
                local_candidates.push(t);
            }
        }
    }

    let query = format!(
        "{} {}",
        stamped_album.item.name, stamped_album.item.artist_name
    )
    .trim()
    .to_owned();
    let target_album_key = crate::catalog::normalize_music_text(Some(&stamped_album.item.name));
    let target_artist_key =
        crate::catalog::normalize_music_text(Some(&stamped_album.item.artist_name));

    let deezer = crate::external::DeezerAdapter::new(state.artwork_tokens().clone(), 10);
    let itunes = crate::external::ItunesAdapter::new(state.artwork_tokens().clone(), 10);

    let (dz_albums, it_albums) = tokio::join!(
        crate::external::ExternalProvider::search_albums(&deezer, &query),
        crate::external::ExternalProvider::search_albums(&itunes, &query)
    );

    let matches_album = |item: &crate::external::ExternalSearchItem| {
        let item_title = crate::catalog::normalize_music_text(Some(&item.title));
        let item_artist = crate::catalog::normalize_music_text(item.artist.as_deref());
        item_title == target_album_key
            && (target_artist_key.is_empty()
                || item_artist == target_artist_key
                || item_artist.contains(&target_artist_key)
                || target_artist_key.contains(&item_artist))
    };

    let matched_dz_id = dz_albums
        .ok()
        .and_then(|list| list.into_iter().find(matches_album).map(|a| a.id));
    let matched_it_id = it_albums
        .ok()
        .and_then(|list| list.into_iter().find(matches_album).map(|a| a.id));

    let ext_detail = if let Some(ref dz_id) = matched_dz_id {
        deezer.get_album(dz_id).await
    } else if let Some(ref it_id) = matched_it_id {
        itunes.get_album(it_id).await
    } else {
        None
    };

    let result = if let Some(detail) = ext_detail {
        if let Some(ext_tracks) = detail.get("tracks").and_then(Value::as_array) {
            if !ext_tracks.is_empty() {
                merge_local_and_external_album_tracks(
                    &local_candidates,
                    &stamped_album_tracks,
                    ext_tracks,
                    true,
                )
            } else {
                let local_vals: Vec<Value> = stamped_album_tracks
                    .iter()
                    .filter_map(|t| serde_json::to_value(t).ok())
                    .collect();
                let len = local_vals.len();
                (local_vals, len)
            }
        } else {
            let local_vals: Vec<Value> = stamped_album_tracks
                .iter()
                .filter_map(|t| serde_json::to_value(t).ok())
                .collect();
            let len = local_vals.len();
            (local_vals, len)
        }
    } else {
        let local_vals: Vec<Value> = stamped_album_tracks
            .iter()
            .filter_map(|t| serde_json::to_value(t).ok())
            .collect();
        let len = local_vals.len();
        (local_vals, len)
    };

    if let Ok(mut guard) = cache.lock() {
        let now = std::time::Instant::now();
        if guard.len() >= ALBUM_ENRICHMENT_CACHE_MAX {
            guard.retain(|_, v| now.duration_since(v.cached_at) < ALBUM_ENRICHMENT_CACHE_TTL);
            if guard.len() >= ALBUM_ENRICHMENT_CACHE_MAX {
                if let Some(oldest_key) = guard
                    .iter()
                    .min_by_key(|(_, v)| v.cached_at)
                    .map(|(k, _)| k.clone())
                {
                    guard.remove(&oldest_key);
                }
            }
        }
        guard.insert(
            cache_key,
            CachedAlbumEnrichment {
                tracks: result.0.clone(),
                local_count: result.1,
                cached_at: now,
            },
        );
    }

    result
}

async fn resolve_external_album_with_local_tracks(
    state: &AppState,
    album_id: &str,
) -> Option<Value> {
    let mut album = if album_id.starts_with("external_itunes_album_") {
        crate::external::ItunesAdapter::new(state.artwork_tokens().clone(), 25)
            .get_album(album_id)
            .await?
    } else {
        crate::external::DeezerAdapter::new(state.artwork_tokens().clone(), 25)
            .get_album(album_id)
            .await?
    };

    let Some(pool) = state.db() else {
        return Some(album);
    };
    let catalog = CatalogService::from_pool(pool.clone(), state.providers().clone());
    let artist_name = album
        .get("artist")
        .or_else(|| album.get("artistName"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();

    if artist_name.is_empty() {
        return Some(album);
    }

    let Ok(search_res) = catalog.search(&artist_name, &["track"], None).await else {
        return Some(album);
    };
    if search_res.tracks.is_empty() {
        return Some(album);
    }

    let Some(ext_tracks) = album.get("tracks").and_then(Value::as_array).cloned() else {
        return Some(album);
    };

    let (merged_tracks, local_count) = merge_local_and_external_album_tracks(
        &search_res.tracks,
        &[],
        &ext_tracks,
        false,
    );
    album["tracks"] = json!(merged_tracks);
    album["trackCount"] = json!(merged_tracks.len());
    album["localTrackCount"] = json!(local_count);
    Some(album)
}

async fn get_album_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(album_id): Path<String>,
) -> Response {
    if album_id.starts_with("external_") || album_id.starts_with("extdetail_") {
        if let Err(err) = state
            .privacy()
            .assert_external_allowed(crate::services::privacy::PrivacyCategory::Metadata)
        {
            return crate::routes::privacy::map_privacy_error(err);
        }
        if !auth.user.is_admin() && !auth.user.external_search_enabled {
            return send_error_response(
                StatusCode::FORBIDDEN,
                "External catalog is not available for this user",
                "FORBIDDEN",
            );
        }
        if let Some(album) = resolve_external_album_with_local_tracks(&state, &album_id).await {
            return Json(json!({ "album": album })).into_response();
        }
        return send_error_response(StatusCode::NOT_FOUND, "Album not found", "NOT_FOUND");
    }

    let (catalog, resolver, _) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };

    let mut targets: Vec<(crate::providers::RegisteredProvider, String)> = resolver
        .candidate_sources(&album_id, None)
        .await
        .into_iter()
        .map(|c| (c.provider, c.source.provider_item_id))
        .collect();
    if targets.is_empty() {
        for p in state.providers().list() {
            if p.enabled {
                targets.push((p, album_id.clone()));
            }
        }
    }

    for (prov, prov_album_id) in targets {
        if let Ok(Some(album)) = prov.provider.get_album(&prov_album_id).await
            && let Ok(stamped) = catalog.stamp_album(album, &prov.connection_id).await
        {
            let (tracks, local_count) = resolve_local_album_with_external_tracks(
                &state,
                &auth.user,
                &catalog,
                &prov,
                &prov_album_id,
                &stamped,
            )
            .await;
            let mut album_val = serde_json::to_value(&stamped).unwrap_or_else(|_| json!({}));
            album_val["trackCount"] = json!(tracks.len());
            album_val["localTrackCount"] = json!(local_count);
            return Json(json!({ "album": album_val })).into_response();
        }
    }

    send_error_response(StatusCode::NOT_FOUND, "Album not found", "NOT_FOUND")
}

async fn get_album_tracks_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(album_id): Path<String>,
) -> Response {
    if album_id.starts_with("external_") || album_id.starts_with("extdetail_") {
        if let Err(err) = state
            .privacy()
            .assert_external_allowed(crate::services::privacy::PrivacyCategory::Metadata)
        {
            return crate::routes::privacy::map_privacy_error(err);
        }
        if !auth.user.is_admin() && !auth.user.external_search_enabled {
            return send_error_response(
                StatusCode::FORBIDDEN,
                "External catalog is not available for this user",
                "FORBIDDEN",
            );
        }
        if let Some(album) = resolve_external_album_with_local_tracks(&state, &album_id).await {
            let tracks = album.get("tracks").cloned().unwrap_or_else(|| json!([]));
            return Json(json!({ "tracks": tracks })).into_response();
        }
        return send_error_response(StatusCode::NOT_FOUND, "Album not found", "NOT_FOUND");
    }

    let (catalog, resolver, _) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };

    let mut targets: Vec<(crate::providers::RegisteredProvider, String)> = resolver
        .candidate_sources(&album_id, None)
        .await
        .into_iter()
        .map(|c| (c.provider, c.source.provider_item_id))
        .collect();
    if targets.is_empty() {
        for p in state.providers().list() {
            if p.enabled {
                targets.push((p, album_id.clone()));
            }
        }
    }

    for (prov, prov_album_id) in targets {
        if let Ok(Some(album)) = prov.provider.get_album(&prov_album_id).await
            && let Ok(stamped) = catalog.stamp_album(album, &prov.connection_id).await
        {
            let (tracks, _) = resolve_local_album_with_external_tracks(
                &state,
                &auth.user,
                &catalog,
                &prov,
                &prov_album_id,
                &stamped,
            )
            .await;
            return Json(json!({ "tracks": tracks })).into_response();
        }
    }

    send_error_response(StatusCode::NOT_FOUND, "Album not found", "NOT_FOUND")
}

#[derive(Deserialize)]
struct ArtistPageQuery {
    offset: Option<usize>,
    limit: Option<usize>,
    q: Option<String>,
    sort: Option<ArtistSort>,
}

async fn list_artists_handler(
    State(state): State<AppState>,
    _auth: AuthenticatedUser,
    Query(params): Query<ArtistPageQuery>,
) -> Response {
    let (catalog, _, _) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };

    if params.offset.is_some() || params.limit.is_some() || params.q.is_some() || params.sort.is_some() {
        let query = params.q.as_deref().unwrap_or_default().trim();
        if query.chars().count() > 200 {
            return send_error_response(StatusCode::BAD_REQUEST, "Artist search exceeds 200 characters", "BAD_REQUEST");
        }
        return match state.catalog_snapshots().artists(&catalog).await {
            Ok(snapshot) => {
                let mut artists: Vec<_> = snapshot.items.iter().collect();
                params.sort.unwrap_or_default().arrange(&mut artists, query);
                let total = artists.len();
                let revision = crate::catalog::snapshot::catalog_revision(
                    artists.iter().map(|artist| artist.item.id.as_str()), snapshot.degraded,
                );
                let offset = params.offset.unwrap_or_default();
                let limit = params.limit.unwrap_or(100).clamp(1, 200);
                Json(ArtistPage { artists: artists.into_iter().skip(offset).take(limit).collect(),
                    total, revision: &revision, degraded: snapshot.degraded }).into_response()
            }
            Err(err) => send_error_response(StatusCode::BAD_GATEWAY, err.to_string(), "BACKEND_ERROR"),
        };
    }

    match state.catalog_snapshots().artists(&catalog).await {
        Ok(snapshot) => {
            let cap = snapshot.items.len().min(500);
            Json(json!({
                "artists": &snapshot.items[..cap],
                "degraded": snapshot.degraded,
            }))
            .into_response()
        }
        Err(err) => send_error_response(StatusCode::BAD_GATEWAY, err.to_string(), "BACKEND_ERROR"),
    }
}

async fn get_artist_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(artist_id): Path<String>,
) -> Response {
    if artist_id.starts_with("external_") || artist_id.starts_with("extdetail_") {
        if let Err(err) = state
            .privacy()
            .assert_external_allowed(crate::services::privacy::PrivacyCategory::Metadata)
        {
            return crate::routes::privacy::map_privacy_error(err);
        }
        if !auth.user.is_admin() && !auth.user.external_search_enabled {
            return send_error_response(
                StatusCode::FORBIDDEN,
                "External catalog is not available for this user",
                "FORBIDDEN",
            );
        }
        let artist_opt = if artist_id.starts_with("external_itunes_artist_") {
            crate::external::ItunesAdapter::new(state.artwork_tokens().clone(), 25)
                .get_artist(&artist_id)
                .await
        } else {
            crate::external::DeezerAdapter::new(state.artwork_tokens().clone(), 25)
                .get_artist(&artist_id)
                .await
        };
        if let Some(artist) = artist_opt {
            return Json(json!({ "artist": artist })).into_response();
        }
        return send_error_response(StatusCode::NOT_FOUND, "Artist not found", "NOT_FOUND");
    }

    let (catalog, resolver, _) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };

    let candidates = resolver.candidate_sources(&artist_id, None).await;
    for candidate in candidates {
        if let Ok(Some(artist)) = candidate
            .provider
            .provider
            .get_artist(&candidate.source.provider_item_id, true)
            .await
            && let Ok(stamped) = catalog
                .stamp_artist(artist, &candidate.source.connection_id)
                .await
        {
            return Json(json!({ "artist": stamped })).into_response();
        }
    }

    send_error_response(StatusCode::NOT_FOUND, "Artist not found", "NOT_FOUND")
}

async fn get_artist_albums_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(artist_id): Path<String>,
) -> Response {
    if artist_id.starts_with("external_") || artist_id.starts_with("extdetail_") {
        if let Err(err) = state
            .privacy()
            .assert_external_allowed(crate::services::privacy::PrivacyCategory::Metadata)
        {
            return crate::routes::privacy::map_privacy_error(err);
        }
        if !auth.user.is_admin() && !auth.user.external_search_enabled {
            return send_error_response(
                StatusCode::FORBIDDEN,
                "External catalog is not available for this user",
                "FORBIDDEN",
            );
        }
        let artist_opt = if artist_id.starts_with("external_itunes_artist_") {
            crate::external::ItunesAdapter::new(state.artwork_tokens().clone(), 25)
                .get_artist(&artist_id)
                .await
        } else {
            crate::external::DeezerAdapter::new(state.artwork_tokens().clone(), 25)
                .get_artist(&artist_id)
                .await
        };
        if let Some(artist) = artist_opt {
            let albums = artist.get("albums").cloned().unwrap_or_else(|| json!([]));
            return Json(json!({ "albums": albums })).into_response();
        }
        return send_error_response(StatusCode::NOT_FOUND, "Artist not found", "NOT_FOUND");
    }

    let (catalog, resolver, _) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };

    let candidates = resolver.candidate_sources(&artist_id, None).await;
    for candidate in candidates {
        if let Ok(albums) = candidate
            .provider
            .provider
            .get_artist_albums(&candidate.source.provider_item_id)
            .await
        {
            let mut stamped = Vec::with_capacity(albums.len());
            for album in albums {
                if let Ok(sa) = catalog
                    .stamp_album(album, &candidate.source.connection_id)
                    .await
                {
                    stamped.push(sa);
                }
            }
            return Json(json!({ "albums": stamped })).into_response();
        }
    }

    send_error_response(StatusCode::NOT_FOUND, "Artist not found", "NOT_FOUND")
}

async fn get_artist_tracks_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(artist_id): Path<String>,
) -> Response {
    if artist_id.starts_with("external_") || artist_id.starts_with("extdetail_") {
        if let Err(err) = state
            .privacy()
            .assert_external_allowed(crate::services::privacy::PrivacyCategory::Metadata)
        {
            return crate::routes::privacy::map_privacy_error(err);
        }
        if !auth.user.is_admin() && !auth.user.external_search_enabled {
            return send_error_response(
                StatusCode::FORBIDDEN,
                "External catalog is not available for this user",
                "FORBIDDEN",
            );
        }
        let artist_opt = if artist_id.starts_with("external_itunes_artist_") {
            crate::external::ItunesAdapter::new(state.artwork_tokens().clone(), 25)
                .get_artist(&artist_id)
                .await
        } else {
            crate::external::DeezerAdapter::new(state.artwork_tokens().clone(), 25)
                .get_artist(&artist_id)
                .await
        };
        if let Some(artist) = artist_opt {
            let tracks = artist.get("tracks").cloned().unwrap_or_else(|| json!([]));
            return Json(json!({ "tracks": tracks })).into_response();
        }
        return send_error_response(StatusCode::NOT_FOUND, "Artist not found", "NOT_FOUND");
    }

    let (catalog, resolver, _) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };

    let candidates = resolver.candidate_sources(&artist_id, None).await;
    for candidate in candidates {
        if let Ok(tracks) = candidate
            .provider
            .provider
            .get_artist_tracks(&candidate.source.provider_item_id)
            .await
        {
            let mut stamped = Vec::with_capacity(tracks.len());
            for track in tracks {
                if let Ok(st) = catalog
                    .stamp_track(track, &candidate.source.connection_id)
                    .await
                {
                    stamped.push(st);
                }
            }
            return Json(json!({ "tracks": stamped })).into_response();
        }
    }

    send_error_response(StatusCode::NOT_FOUND, "Artist not found", "NOT_FOUND")
}

async fn get_artist_top_tracks_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(artist_id): Path<String>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let limit = params
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(10)
        .clamp(1, 10);

    if artist_id.starts_with("external_") || artist_id.starts_with("extdetail_") {
        if let Err(err) = state
            .privacy()
            .assert_external_allowed(crate::services::privacy::PrivacyCategory::Metadata)
        {
            return crate::routes::privacy::map_privacy_error(err);
        }
        if !auth.user.is_admin() && !auth.user.external_search_enabled {
            return send_error_response(
                StatusCode::FORBIDDEN,
                "External catalog is not available for this user",
                "FORBIDDEN",
            );
        }
        let artist_opt = if artist_id.starts_with("external_itunes_artist_") {
            crate::external::ItunesAdapter::new(state.artwork_tokens().clone(), 25)
                .get_artist(&artist_id)
                .await
        } else {
            crate::external::DeezerAdapter::new(state.artwork_tokens().clone(), 25)
                .get_artist(&artist_id)
                .await
        };
        if let Some(artist) = artist_opt {
            let tracks = artist
                .get("tracks")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().take(limit).cloned().collect::<Vec<_>>())
                .unwrap_or_default();
            return Json(json!({ "tracks": tracks })).into_response();
        }
        return send_error_response(StatusCode::NOT_FOUND, "Artist not found", "NOT_FOUND");
    }

    let (catalog, resolver, _) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };

    let mut targets: Vec<(crate::providers::RegisteredProvider, String)> = resolver
        .candidate_sources(&artist_id, None)
        .await
        .into_iter()
        .map(|c| (c.provider, c.source.provider_item_id))
        .collect();
    if targets.is_empty() {
        for p in state.providers().list() {
            if p.enabled {
                targets.push((p, artist_id.clone()));
            }
        }
    }

    for (prov, prov_artist_id) in targets {
        let Ok(Some(artist)) = prov.provider.get_artist(&prov_artist_id, false).await else {
            continue;
        };
        let mut raw_tracks = prov
            .provider
            .get_artist_top_tracks(&prov_artist_id, limit)
            .await
            .unwrap_or_default();
        if raw_tracks.is_empty() {
            raw_tracks = prov
                .provider
                .get_artist_tracks(&prov_artist_id)
                .await
                .unwrap_or_default();
        }

        let mut local_stamped = Vec::new();
        for track in raw_tracks {
            if let Ok(st) = catalog.stamp_track(track, &prov.connection_id).await {
                local_stamped.push(st);
            }
        }

        let external_allowed = (auth.user.is_admin() || auth.user.external_search_enabled)
            && state
                .privacy()
                .is_external_allowed(crate::services::privacy::ExternalCategory::Metadata);

        let mut merged_tracks: Vec<Value> = Vec::new();
        let mut seen_keys = HashSet::new();

        if external_allowed {
            let deezer = crate::external::DeezerAdapter::new(state.artwork_tokens().clone(), 8);
            let target_key = crate::catalog::normalize_music_text(Some(&artist.name));
            if let Ok(candidates) =
                crate::external::ExternalProvider::search_artists(&deezer, &artist.name).await
            {
                if let Some(matched) = candidates
                    .into_iter()
                    .find(|c| crate::catalog::normalize_music_text(Some(&c.title)) == target_key)
                {
                    if let Some(detail) = deezer.get_artist(&matched.id).await {
                        if let Some(ext_tracks) = detail.get("tracks").and_then(Value::as_array) {
                            for ext_tr in ext_tracks {
                                if merged_tracks.len() >= limit {
                                    break;
                                }
                                let ext_title = ext_tr
                                    .get("title")
                                    .and_then(Value::as_str)
                                    .unwrap_or_default();
                                let norm_title =
                                    crate::catalog::normalize_music_text(Some(ext_title));
                                if norm_title.is_empty() || !seen_keys.insert(norm_title.clone()) {
                                    continue;
                                }
                                if let Some(local_match) = local_stamped.iter().find(|lt| {
                                    crate::catalog::normalize_music_text(Some(&lt.item.title))
                                        == norm_title
                                }) {
                                    if let Ok(mut val) = serde_json::to_value(local_match) {
                                        val["coverArt"] = json!(local_match.item.artwork_id);
                                        val["duration"] = json!(local_match.item.duration_seconds);
                                        val["isDownloaded"] = json!(true);
                                        val["discographySource"] = json!("local");
                                        merged_tracks.push(val);
                                    }
                                } else {
                                    let mut val = ext_tr.clone();
                                    val["coverArt"] =
                                        ext_tr.get("artworkId").cloned().unwrap_or(Value::Null);
                                    val["duration"] = ext_tr
                                        .get("durationSeconds")
                                        .cloned()
                                        .unwrap_or(Value::Null);
                                    val["isDownloaded"] = json!(false);
                                    val["discographySource"] = json!("external");
                                    merged_tracks.push(val);
                                }
                            }
                        }
                    }
                }
            }
        }

        for lt in &local_stamped {
            if merged_tracks.len() >= limit {
                break;
            }
            let norm_title = crate::catalog::normalize_music_text(Some(&lt.item.title));
            if seen_keys.insert(norm_title) {
                if let Ok(mut val) = serde_json::to_value(lt) {
                    val["coverArt"] = json!(lt.item.artwork_id);
                    val["duration"] = json!(lt.item.duration_seconds);
                    val["isDownloaded"] = json!(true);
                    val["discographySource"] = json!("local");
                    merged_tracks.push(val);
                }
            }
        }

        return Json(json!({ "tracks": merged_tracks })).into_response();
    }

    send_error_response(StatusCode::NOT_FOUND, "Artist not found", "NOT_FOUND")
}

async fn get_track_handler(
    State(state): State<AppState>,
    _auth: AuthenticatedUser,
    Path(track_id): Path<String>,
) -> Response {
    let (catalog, resolver, library) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };

    match tokio::time::timeout(
        std::time::Duration::from_secs(2),
        library.track_content_revision(&track_id),
    )
    .await
    {
        Ok(Ok(Some(_))) => {}
        Ok(Ok(None)) => {
            return send_error_response(StatusCode::NOT_FOUND, "Track not found", "NOT_FOUND");
        }
        _ => return stream_database_unavailable(),
    }
    let candidates = match resolver.try_candidate_sources(&track_id, None).await {
        Ok(candidates) if !candidates.is_empty() => candidates,
        _ => return stream_database_unavailable(),
    };
    let mut unavailable = false;
    for candidate in candidates {
        match candidate
            .provider
            .provider
            .get_track(&candidate.source.provider_item_id)
            .await
        {
            Ok(Some(track)) => match catalog
                .stamp_track(track, &candidate.source.connection_id)
                .await
            {
                Ok(track) => return Json(json!({ "track": track })).into_response(),
                Err(_) => unavailable = true,
            },
            Ok(None) | Err(crate::providers::ProviderError::NotFound { .. }) => {}
            Err(_) => unavailable = true,
        }
    }

    if unavailable {
        stream_database_unavailable()
    } else {
        send_error_response(StatusCode::NOT_FOUND, "Track not found", "NOT_FOUND")
    }
}

async fn search_catalog_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let query = params
        .get("q")
        .or_else(|| params.get("query"))
        .cloned()
        .unwrap_or_default();

    let types = params.get("types").map(|raw| {
        raw.split(',')
            .filter_map(|token| match token.trim() {
                "track" | "tracks" | "songs" => Some(crate::search::SearchResultType::Track),
                "album" | "albums" => Some(crate::search::SearchResultType::Album),
                "artist" | "artists" => Some(crate::search::SearchResultType::Artist),
                "playlist" | "playlists" => Some(crate::search::SearchResultType::Playlist),
                _ => None,
            })
            .collect::<Vec<_>>()
    });

    let requested_mode = match params.get("mode").map(String::as_str) {
        Some("library") => crate::search::SearchMode::Library,
        Some("external") => crate::search::SearchMode::External,
        _ => crate::search::SearchMode::Hybrid,
    };

    let can_search_external = (auth.user.is_admin() || auth.user.external_search_enabled)
        && state
            .privacy()
            .is_external_allowed(crate::services::privacy::ExternalCategory::Metadata);

    if requested_mode == crate::search::SearchMode::External && !can_search_external {
        return send_error_response(
            StatusCode::FORBIDDEN,
            "External search is not available for this user",
            "FORBIDDEN",
        );
    }

    let effective_mode = if can_search_external {
        requested_mode
    } else {
        crate::search::SearchMode::Library
    };

    let limit = params
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok());

    match params.get("phase").map(String::as_str) {
        Some("local") => {
            let opts = crate::search::SearchOptions {
                types,
                mode: crate::search::SearchMode::Library,
                limit,
                user: Some(auth),
            };
            match state.search_providers().search(&query, &opts).await {
                Ok(outcome) => {
                    let groups = crate::search::deduplicate_unified_search_groups(outcome.groups);
                    let mut resp = crate::search::to_legacy_search_response(&groups);
                    resp["results"] = json!(groups);
                    resp["degraded"] = json!(outcome.degraded);
                    Json(resp).into_response()
                }
                Err(_) => Json(json!({
                    "tracks": [],
                    "albums": [],
                    "artists": [],
                    "playlists": [],
                    "results": { "track": [], "album": [], "artist": [], "playlist": [] },
                    "degraded": true,
                }))
                .into_response(),
            }
        }
        Some("external") => {
            if !can_search_external || effective_mode == crate::search::SearchMode::Library {
                return Json(json!({
                    "results": { "track": [], "album": [], "artist": [], "playlist": [] },
                    "degraded": false,
                }))
                .into_response();
            }
            let opts = crate::search::SearchOptions {
                types,
                mode: crate::search::SearchMode::External,
                limit,
                user: Some(auth),
            };
            match state.search_providers().search(&query, &opts).await {
                Ok(outcome) => {
                    let groups = crate::search::deduplicate_unified_search_groups(outcome.groups);
                    Json(json!({
                        "results": groups,
                        "degraded": outcome.degraded,
                    }))
                    .into_response()
                }
                Err(_) => Json(json!({
                    "results": { "track": [], "album": [], "artist": [], "playlist": [] },
                    "degraded": true,
                }))
                .into_response(),
            }
        }
        _ => {
            let opts = crate::search::SearchOptions {
                types,
                mode: effective_mode,
                limit,
                user: Some(auth),
            };
            match state.search_providers().search(&query, &opts).await {
                Ok(outcome) => {
                    let groups = crate::search::deduplicate_unified_search_groups(outcome.groups);
                    let mut resp = crate::search::to_legacy_search_response(&groups);
                    resp["results"] = json!(groups);
                    resp["degraded"] = json!(outcome.degraded);
                    Json(resp).into_response()
                }
                Err(_) => Json(json!({
                    "tracks": [],
                    "albums": [],
                    "artists": [],
                    "playlists": [],
                    "results": { "track": [], "album": [], "artist": [], "playlist": [] },
                    "degraded": true,
                }))
                .into_response(),
            }
        }
    }
}

// ============================================================================
// Stream, Inspection & Artwork Handlers
// ============================================================================

async fn stream_track_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(track_id): Path<String>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let deadline = tokio::time::Instant::now() + crate::providers::MEDIA_HEADER_BUDGET;
    let (_, resolver, library) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };

    let range_header = headers
        .get(RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let if_range = headers
        .get(axum::http::header::IF_RANGE)
        .and_then(|value| value.to_str().ok());

    // The wire name predates stream recovery. Keep using it as the playback pin
    // even for clients that opt out of collecting quality observations.
    let playback_session = params
        .get("inspectionId")
        .map(String::as_str)
        .filter(|id| !id.is_empty());
    let inspect = params.get("inspect").is_none_or(|value| value != "false");
    let previous_session = params.get("retryFrom").map(String::as_str);
    if playback_session.is_some_and(|id| !valid_session_id(id))
        || previous_session.is_some_and(|id| {
            !valid_session_id(id) || playback_session.is_none() || playback_session == Some(id)
        })
    {
        return send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid playback session identifier",
            "BAD_REQUEST",
        );
    }
    let max_bit_rate = params
        .get("maxBitRate")
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|kbps| matches!(kbps, 128 | 192 | 256 | 320));
    let inspection_context = || {
        playback_session.filter(|_| inspect).map(|id| {
            (
                state.inspector().clone(),
                auth.user.id.clone(),
                track_id.clone(),
                id.to_owned(),
                range_header.clone(),
            )
        })
    };
    let playable_source = params
        .get("playableSource")
        .map(String::as_str)
        .filter(|s| !s.is_empty());
    // Older web and desktop clients send a selected connection as playableSource.
    let library_connection = playable_source.filter(|id| {
        state
            .providers()
            .get_by_connection_id(id)
            .is_some_and(|provider| provider.enabled)
    });
    if let Some(playable_source) = playable_source.filter(|_| library_connection.is_none()) {
        if state
            .source_providers()
            .is_external_source(&track_id, playable_source)
            && !auth.user.is_admin()
            && !auth.user.external_playback_enabled
        {
            return send_error_response(
                StatusCode::FORBIDDEN,
                "External playback is not available for this user",
                "FORBIDDEN",
            );
        }

        let external = state
            .source_providers()
            .is_external_source(&track_id, playable_source);
        let permit = if external {
            match state
                .privacy()
                .outbound_permit(crate::services::privacy::PrivacyCategory::External)
            {
                Ok(permit) => Some(permit),
                Err(err) => return crate::routes::privacy::map_privacy_error(err),
            }
        } else {
            None
        };
        let key = crate::catalog::resolver::PlaybackStreamKey {
            scope: &auth.user.id,
            session: playback_session,
            track: &track_id,
            preferred_source: None,
            max_bit_rate,
        };
        let fetch = state.source_providers().fetch_stream_for_session(
            &key,
            playable_source,
            range_header.as_deref(),
            if_range,
            previous_session,
            deadline,
        );
        let fetched = if let Some(permit) = &permit {
            tokio::select! {
                biased;
                () = permit.cancelled() => return send_error_response(StatusCode::FORBIDDEN, "External playback is disabled", "FORBIDDEN"),
                result = fetch => result,
            }
        } else {
            fetch.await
        };
        return match fetched {
            Ok(crate::registry::source_providers::ResolvedPlayableStream::Library(stream)) => {
                proxy_upstream_stream(stream, inspection_context())
            }
            Ok(crate::registry::source_providers::ResolvedPlayableStream::External(
                stream_result,
            )) => match permit {
                Some(permit) => stream_result.into_response(permit),
                None => send_error_response(
                    StatusCode::FORBIDDEN,
                    "External playback is disabled",
                    "FORBIDDEN",
                ),
            },
            Err(error) if error.database_unavailable => stream_database_unavailable(),
            Err(_) => send_error_response(
                StatusCode::BAD_GATEWAY,
                "Playback unavailable",
                "BAD_GATEWAY",
            ),
        };
    }

    match tokio::time::timeout(
        std::time::Duration::from_secs(2),
        library.track_content_revision(&track_id),
    )
    .await
    {
        Ok(Ok(Some(_))) => {}
        Ok(Ok(None)) => {
            return send_error_response(StatusCode::NOT_FOUND, "Track not found", "NOT_FOUND");
        }
        Ok(Err(error)) => {
            tracing::warn!(%error, "Could not check media identity");
            return stream_database_unavailable();
        }
        Err(_) => return stream_database_unavailable(),
    }

    let preferred_source = params
        .get("source")
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .or(library_connection);
    let key = crate::catalog::resolver::PlaybackStreamKey {
        scope: &auth.user.id,
        session: playback_session,
        track: &track_id,
        preferred_source,
        max_bit_rate,
    };
    if params.get("deviceDownload").is_some_and(|flag| flag == "1") {
        return match resolver.fetch_device_download(&key, range_header.as_deref(), if_range, deadline).await {
            Ok(upstream) => {
                let headers: Vec<_> = ["x-musicdeck-download-mode", "x-musicdeck-source-audio"].into_iter()
                    .filter_map(|name| upstream.headers.get(name).cloned().map(|value| (name, value))).collect();
                let mut response = proxy_upstream_stream(upstream, None);
                for (name, value) in headers { response.headers_mut().insert(name, value); }
                response
            }
            Err(error) if error.database_unavailable => stream_database_unavailable(),
            Err(_) => send_error_response(StatusCode::BAD_GATEWAY, "Download unavailable", "BACKEND_ERROR"),
        };
    }
    match resolver
        .fetch_recoverable_stream(
            &key,
            range_header.as_deref(),
            if_range,
            deadline,
            previous_session,
        )
        .await
    {
        Ok(stream_result) => proxy_upstream_stream(stream_result, inspection_context()),
        Err(error) if error.database_unavailable => stream_database_unavailable(),
        Err(_) => send_error_response(
            StatusCode::BAD_GATEWAY,
            "Playback unavailable",
            "BACKEND_ERROR",
        ),
    }
}

pub(super) fn stream_database_unavailable() -> Response {
    let mut response = send_error_response(
        StatusCode::SERVICE_UNAVAILABLE,
        "Playback database temporarily unavailable",
        "BACKEND_ERROR",
    );
    response.headers_mut().insert(
        axum::http::header::RETRY_AFTER,
        axum::http::HeaderValue::from_static("1"),
    );
    response
}

fn valid_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 160
        && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

async fn inspect_stream_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(track_id): Path<String>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let Some(inspection_id) = params.get("inspectionId").filter(|id| valid_session_id(id)) else {
        return send_error_response(
            StatusCode::BAD_REQUEST,
            "A valid inspectionId query parameter is required",
            "VALIDATION_ERROR",
        );
    };

    let inspector = state.inspector();
    let pipe = inspector.source_descriptor(&auth.user.id, &track_id, inspection_id);
    let source_meta = if let Some(pipe) = &pipe {
        let result = inspector
            .cached_source_metadata(&track_id, pipe, async {
                SourceResolver::stream_source_metadata(state.providers(), pipe)
                    .await
                    .map_err(|_| ())
            })
            .await;
        Some((pipe, result))
    } else {
        None
    };

    let report = inspector.inspect_snapshot(&auth.user.id, &track_id, inspection_id, source_meta);
    let mut response = Json(report).into_response();
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    response
}

async fn fetch_artwork_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(artwork_id): Path<String>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let size = params
        .get("size")
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|&px| px > 0 && px <= 2048);

    // If `artwork_id` is a `mdplart_<signature>_<playlistId>` token, resolve playlist cover art.
    if let Some((playlist_id, _sig)) = crate::playlists::parse_playlist_artwork_id(&artwork_id) {
        let (catalog, resolver, library) = match build_catalog_and_resolver(&state) {
            Ok(t) => t,
            Err(res) => return res,
        };
        let Some(db) = state.db().cloned() else {
            return send_error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "Database unavailable",
                "BACKEND_ERROR",
            );
        };
        let service = crate::playlists::PlaylistService::new(db, catalog, library, resolver)
            .with_artwork_cache(state.playlist_artwork_cache().clone());
        return match service.render_artwork(&playlist_id, &auth.user, size).await {
            Ok(Some(rendered)) => {
                if let Err(error) = super::playlists::validate_playlist_session(&state, &auth).await {
                    return error.into_response();
                }
                match service.permissions_for(&playlist_id, &auth.user).await {
                    Ok(p) if p.can_read => {}
                    Ok(_) => return send_error_response(StatusCode::NOT_FOUND, "Artwork not found", "NOT_FOUND"),
                    Err(error) => return super::playlists::map_playlist_error(error),
                }
                let mut res = (StatusCode::OK, rendered.body).into_response();
                if let Ok(ct) = axum::http::HeaderValue::from_str(&rendered.content_type) {
                    res.headers_mut()
                        .insert(axum::http::header::CONTENT_TYPE, ct);
                }
                res.headers_mut().insert(
                    axum::http::header::CACHE_CONTROL,
                    axum::http::HeaderValue::from_static("private, no-store"),
                );
                if let Ok(etag) = axum::http::HeaderValue::from_str(&rendered.etag) {
                    res.headers_mut().insert(axum::http::header::ETAG, etag);
                }
                res
            }
            Ok(None) => send_error_response(StatusCode::NOT_FOUND, "Artwork not found", "NOT_FOUND"),
            Err(_) => send_error_response(
                StatusCode::BAD_GATEWAY,
                "Artwork unavailable",
                "BACKEND_ERROR",
            ),
        };
    }

    let (_, resolver, _) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };

    const ARTWORK_NEGATIVE_TTL: std::time::Duration = std::time::Duration::from_secs(300);
    const ARTWORK_NEGATIVE_MAX: usize = 2_000;
    static ARTWORK_NOT_FOUND_CACHE: std::sync::OnceLock<
        std::sync::Mutex<HashMap<String, std::time::Instant>>,
    > = std::sync::OnceLock::new();

    let neg_key = format!("{artwork_id}:{}", size.unwrap_or(0));
    let neg_cache = ARTWORK_NOT_FOUND_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let now = std::time::Instant::now();
    if let Ok(guard) = neg_cache.lock() {
        if let Some(&ts) = guard.get(&neg_key) {
            if now.duration_since(ts) < ARTWORK_NEGATIVE_TTL {
                return send_error_response(StatusCode::NOT_FOUND, "Artwork not found", "NOT_FOUND");
            }
        }
    }

    match resolver.fetch_artwork(&artwork_id, size).await {
        Ok(stream_result) => proxy_upstream_stream(stream_result, None),
        Err(err) if err.all_not_found => {
            if let Ok(mut guard) = neg_cache.lock() {
                if guard.len() >= ARTWORK_NEGATIVE_MAX {
                    guard.retain(|_, ts| now.duration_since(*ts) < ARTWORK_NEGATIVE_TTL);
                    if guard.len() >= ARTWORK_NEGATIVE_MAX {
                        guard.clear();
                    }
                }
                guard.insert(neg_key, now);
            }
            send_error_response(StatusCode::NOT_FOUND, "Artwork not found", "NOT_FOUND")
        }
        Err(_) => send_error_response(
            StatusCode::BAD_GATEWAY,
            "Artwork unavailable",
            "BACKEND_ERROR",
        ),
    }
}

// ============================================================================
// Favorites & Recently Played Handlers
// ============================================================================

async fn get_favorite_tracks_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
) -> Response {
    let Ok(db) = require_db(&state) else {
        return ServerError::Internal(String::from("Database unavailable")).into_response();
    };
    let (catalog, resolver, _) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };

    let Ok(track_ids) = list_favorite_track_ids(db, &auth.user.id).await else {
        return send_error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not load favorite tracks",
            "INTERNAL_ERROR",
        );
    };

    let cached_snapshot = state.catalog_snapshots().cached_tracks();
    let cached_by_id: HashMap<&str, &crate::catalog::Available<crate::providers::Track>> =
        cached_snapshot
            .as_ref()
            .map(|snapshot| {
                snapshot
                    .items
                    .iter()
                    .map(|track| (track.item.id.as_str(), track))
                    .collect()
            })
            .unwrap_or_default();

    let mut resolved = stream::iter(track_ids)
        .map(|track_id| {
            let cached = cached_by_id.get(track_id.as_str()).copied().cloned();
            let catalog = &catalog;
            let resolver = &resolver;
            async move {
                if let Some(stamped) = cached {
                    return (Some(stamped), false);
                }
                let Ok(candidates) = resolver.try_candidate_sources(&track_id, None).await else {
                    return (None, true);
                };
                let mut source_failed = false;
                for candidate in candidates {
                    let track = match candidate
                        .provider
                        .provider
                        .get_track(&candidate.source.provider_item_id)
                        .await
                    {
                        Ok(Some(track)) => track,
                        Ok(None) | Err(crate::providers::ProviderError::NotFound { .. }) => continue,
                        Err(_) => {
                            source_failed = true;
                            continue;
                        }
                    };
                    match catalog
                        .stamp_track(track, &candidate.source.connection_id)
                        .await
                    {
                        Ok(stamped) => return (Some(stamped), false),
                        Err(_) => source_failed = true,
                    }
                }
                (None, source_failed)
            }
        })
        .buffered(8);

    let mut seen = TrackDedup::default();
    let mut tracks = Vec::new();
    let mut degraded = false;
    while let Some((stamped, failed)) = resolved.next().await {
        if let Some(stamped) = stamped {
            if seen.insert_track(&stamped.item) {
                tracks.push(stamped);
            }
        } else {
            degraded |= failed;
        }
    }

    if degraded && tracks.is_empty() {
        return ServerError::ServiceUnavailable(String::from(
            "Could not load favorite tracks. Try again when the media server is available.",
        ))
        .into_response();
    }
    if degraded {
        Json(json!({ "tracks": tracks, "degraded": true })).into_response()
    } else {
        Json(json!({ "tracks": tracks })).into_response()
    }
}

async fn put_favorite_track_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(track_id): Path<String>,
) -> Response {
    if track_id.trim().is_empty() || track_id.contains('/') {
        return send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid track ID",
            "VALIDATION_ERROR",
        );
    }

    let Ok(db) = require_db(&state) else {
        return ServerError::Internal(String::from("Database unavailable")).into_response();
    };

    match set_track_favorite(db, &auth.user.id, &track_id, true).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(err) => ServerError::Database(err).into_response(),
    }
}

async fn delete_favorite_track_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(track_id): Path<String>,
) -> Response {
    if track_id.trim().is_empty() || track_id.contains('/') {
        return send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid track ID",
            "VALIDATION_ERROR",
        );
    }

    let Ok(db) = require_db(&state) else {
        return ServerError::Internal(String::from("Database unavailable")).into_response();
    };

    if let Err(err) = set_track_favorite(db, &auth.user.id, &track_id, false).await {
        return ServerError::Database(err).into_response();
    }

    // Also unstar any canonically equivalent favorited releases (e.g. Single vs Album)
    // so unliking one release unmarks all equivalent recordings for this user.
    if let Ok((catalog, resolver, _)) = build_catalog_and_resolver(&state)
        && let Ok(remaining_ids) = list_favorite_track_ids(db, &auth.user.id).await
        && !remaining_ids.is_empty()
    {
        let cached_snapshot = state.catalog_snapshots().cached_tracks();
        let cached_by_id: HashMap<&str, &crate::providers::Track> = cached_snapshot
            .as_ref()
            .map(|snap| {
                snap.items
                    .iter()
                    .map(|t| (t.item.id.as_str(), &t.item))
                    .collect()
            })
            .unwrap_or_default();

        let mut target_track: Option<crate::providers::Track> =
            cached_by_id.get(track_id.as_str()).map(|t| (*t).clone());
        if target_track.is_none() {
            for candidate in resolver.candidate_sources(&track_id, None).await {
                if let Ok(Some(track)) = candidate
                    .provider
                    .provider
                    .get_track(&candidate.source.provider_item_id)
                    .await
                    && let Ok(stamped) = catalog
                        .stamp_track(track, &candidate.source.connection_id)
                        .await
                {
                    target_track = Some(stamped.item);
                    break;
                }
            }
        }

        if let Some(target) = target_track {
            let mut uncached_ids = Vec::new();
            for other_id in remaining_ids {
                if other_id == track_id {
                    continue;
                }
                if let Some(other_track) = cached_by_id.get(other_id.as_str()) {
                    if tracks_equivalent(&target, other_track) {
                        let _ = set_track_favorite(db, &auth.user.id, &other_id, false).await;
                    }
                } else {
                    uncached_ids.push(other_id);
                }
            }
            // Resolve remaining uncached favorite IDs from local SQLite payloads before bounded RPC fallback.
            let mut still_missing = Vec::new();
            for chunk in uncached_ids.chunks(400) {
                let ph = vec!["?"; chunk.len()].join(",");
                let sql = format!(
                    "SELECT track_id, track_json FROM smart_playlist_track_payloads WHERE track_id IN ({ph});"
                );
                let mut q = sqlx::query(&sql);
                for id in chunk {
                    q = q.bind(id);
                }
                let mut found = HashSet::new();
                if let Ok(rows) = q.fetch_all(db.inner()).await {
                    for row in rows {
                        if let (Ok(tid), Ok(raw)) = (
                            row.try_get::<String, _>("track_id"),
                            row.try_get::<String, _>("track_json"),
                        ) && let Ok(other_track) =
                            serde_json::from_str::<crate::providers::Track>(&raw)
                        {
                            found.insert(tid.clone());
                            if tracks_equivalent(&target, &other_track) {
                                let _ = set_track_favorite(db, &auth.user.id, &tid, false).await;
                            }
                        }
                    }
                }
                for id in chunk {
                    if !found.contains(id) {
                        still_missing.push(id.clone());
                    }
                }
            }
            // Bounded upstream fallback only for unindexed tracks.
            for other_id in still_missing.into_iter().take(64) {
                for candidate in resolver.candidate_sources(&other_id, None).await {
                    if let Ok(Some(track)) = candidate
                        .provider
                        .provider
                        .get_track(&candidate.source.provider_item_id)
                        .await
                        && let Ok(stamped) = catalog
                            .stamp_track(track, &candidate.source.connection_id)
                            .await
                    {
                        if tracks_equivalent(&target, &stamped.item) {
                            let _ = set_track_favorite(db, &auth.user.id, &other_id, false).await;
                        }
                        break;
                    }
                }
            }
        }
    }

    Json(json!({ "ok": true })).into_response()
}

async fn get_favorite_albums_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
) -> Response {
    let Ok(db) = require_db(&state) else {
        return ServerError::Internal(String::from("Database unavailable")).into_response();
    };

    match list_favorite_albums(db, &auth.user.id).await {
        Ok(albums) => Json(json!({ "albums": albums })).into_response(),
        Err(err) => ServerError::Database(err).into_response(),
    }
}

async fn put_media_favorite_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path((item_type, item_id)): Path<(String, String)>,
    payload_res: Result<ApiJson<MediaFavoritePutBody>, crate::error::ApiJsonRejection>,
) -> Response {
    if !matches!(item_type.as_str(), "album" | "artist" | "track") || item_id.trim().is_empty() {
        return send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid favorite item type or ID",
            "VALIDATION_ERROR",
        );
    }

    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    let Ok(db) = require_db(&state) else {
        return ServerError::Internal(String::from("Database unavailable")).into_response();
    };

    match set_media_favorite(
        db,
        &auth.user.id,
        &item_type,
        &item_id,
        body.liked,
        body.metadata.as_ref(),
    )
    .await
    {
        Ok(()) => Json(json!({ "ok": true, "liked": body.liked })).into_response(),
        Err(err) => ServerError::Database(err).into_response(),
    }
}

async fn get_recently_played_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let Ok(db) = require_db(&state) else {
        return ServerError::Internal(String::from("Database unavailable")).into_response();
    };

    let taste_only = params.get("tasteOnly").is_some_and(|v| v == "1");
    let taste = crate::profile::TasteProfileManager::new(db.clone());
    let revision = if taste_only {
        match taste.try_state(&auth.user.id).await { Ok(s) => Some(s.revision), Err(_) => return ServerError::ServiceUnavailable("Taste policy is unavailable".into()).into_response() }
    } else { None };
    let limit = params
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .map(|n| n.clamp(1, RECENTLY_PLAYED_LIMIT as usize))
        .unwrap_or(RECENTLY_PLAYED_LIMIT as usize);
    let catalog = CatalogService::from_pool(db.clone(), state.providers().clone());
    let cached_snapshot = state.catalog_snapshots().cached_tracks();
    let cached_by_id: HashMap<&str, &crate::catalog::Available<crate::providers::Track>> =
        cached_snapshot
            .as_ref()
            .map(|snapshot| {
                snapshot
                    .items
                    .iter()
                    .map(|track| (track.item.id.as_str(), track))
                    .collect()
            })
            .unwrap_or_default();
    let mut offset = 0;
    let mut seen = TrackDedup::default();
    let mut tracks = Vec::with_capacity(limit);
    while tracks.len() < limit {
        let entries = match list_recently_played_entries(db, &auth.user.id, taste_only, offset).await {
            Ok(entries) => entries,
            Err(err) => return ServerError::Database(err).into_response(),
        };
        let count = entries.len() as i64;
        let mut hydrated = stream::iter(entries)
            .map(|entry| {
                let cached = cached_by_id.get(entry.track_id.as_str()).copied();
                hydrate_recent_play(&catalog, entry, cached)
            })
            .buffered(8);
        while let Some(track) = hydrated.next().await {
            if seen.insert_history(&track) {
                tracks.push(track);
                if tracks.len() == limit {
                    break;
                }
            }
        }
        if count < RECENTLY_PLAYED_LIMIT {
            break;
        }
        offset += count;
    }
    if let Some(revision) = revision {
        if taste.try_state(&auth.user.id).await.map(|s| s.revision).ok() != Some(revision) {
            return ServerError::ServiceUnavailable("Taste preferences changed during history lookup; retry.".into()).into_response();
        }
    }
    Json(json!({ "tracks": tracks })).into_response()
}

async fn hydrate_recent_play(
    catalog: &CatalogService,
    entry: RecentlyPlayedEntry,
    cached: Option<&crate::catalog::Available<crate::providers::Track>>,
) -> Value {
    let snapshot = entry
        .track_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let known_title = snapshot["title"].as_str().is_some_and(|title| {
        !matches!(title.trim(), "" | "Unknown title" | "Unavailable track")
    });
    let known_artist = snapshot["artist"]
        .as_str()
        .or_else(|| snapshot["artistName"].as_str())
        .is_some_and(|artist| !matches!(artist.trim(), "" | "Unknown artist"));
    let mut track = if known_title && known_artist {
        snapshot
    } else if let Some(cached_track) = cached.and_then(|track| serde_json::to_value(track).ok()) {
        cached_track
    } else {
        catalog
            .get_track(&entry.track_id)
            .await
            .and_then(|track| serde_json::to_value(track).ok())
            .unwrap_or(snapshot)
    };
    if track["title"]
        .as_str()
        .is_none_or(|title| matches!(title.trim(), "" | "Unknown title"))
    {
        track["title"] = json!("Unavailable track");
    }
    if track["duration"].is_null() && track["durationSeconds"].is_null() {
        track["duration"] = json!(entry.duration_seconds);
    }
    track["id"] = json!(entry.track_id);
    track["trackId"] = json!(entry.track_id);
    track["playedAt"] = json!(entry.played_at);
    track
}

async fn post_recently_played_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    payload_res: Result<ApiJson<RecentlyPlayedPostBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    let track_id = body.track_id.trim();
    if track_id.is_empty() || track_id.contains('/') {
        return send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid recently played request",
            "VALIDATION_ERROR",
        );
    }

    let Ok(db) = require_db(&state) else {
        return ServerError::Internal(String::from("Database unavailable")).into_response();
    };

    match add_recently_played(db, &auth.user.id, track_id, None, false, None, None).await {
        Ok(_) => (StatusCode::CREATED, Json(json!({ "ok": true }))).into_response(),
        Err(err) => ServerError::Database(err).into_response(),
    }
}

// ============================================================================
// Listening Activity & Analytics Handlers
// ============================================================================

async fn post_listening_event_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    payload_res: Result<ApiJson<PlaybackEventInput>, crate::error::ApiJsonRejection>,
) -> Response {
    let ApiJson(event) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    if event
        .owner_user_id
        .as_ref()
        .is_some_and(|owner| owner != &auth.user.id)
    {
        return send_error_response(
            StatusCode::FORBIDDEN,
            "Playback report belongs to a different signed-in user",
            "USER_MISMATCH",
        );
    }

    let result = match state.db() {
        Some(db) => record_playback_with_scrobbles(db, &auth.user.id, &event, Some(state.scrobble_queue())).await,
        None => Err(ListeningActivityError::StorageUnavailable),
    };
    let mut response = match result {
        Ok(outcome) => Json(outcome).into_response(),
        Err(ListeningActivityError::Validation(msg)) => {
            send_error_response(StatusCode::BAD_REQUEST, msg, "VALIDATION_ERROR")
        }
        Err(ListeningActivityError::Sqlx(err) | ListeningActivityError::Db(crate::db::DbError::Sqlx(err))) => {
            ServerError::playback_storage("save listening event", err).into_response()
        }
        Err(err @ ListeningActivityError::StorageUnavailable) => {
            ServerError::ServiceUnavailable(err.to_string()).into_response()
        }
        Err(err) => ServerError::Internal(err.to_string()).into_response(),
    };
    if response.status() == StatusCode::SERVICE_UNAVAILABLE {
        response.headers_mut().insert(axum::http::header::RETRY_AFTER, axum::http::HeaderValue::from_static("1"));
    }
    response
}

async fn get_listening_activity_config_handler(
    State(state): State<AppState>,
    _auth: AuthenticatedUser,
) -> Response {
    let Ok(db) = require_db(&state) else {
        return ServerError::Internal(String::from("Database unavailable")).into_response();
    };

    match listening_threshold(db).await {
        Ok(threshold) => Json(json!({ "thresholdSeconds": threshold })).into_response(),
        Err(err) => ServerError::Internal(err.to_string()).into_response(),
    }
}

async fn get_listening_activity_history_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let Ok(db) = require_db(&state) else {
        return ServerError::Internal(String::from("Database unavailable")).into_response();
    };

    let period_str = params.get("period").map_or("all", String::as_str);
    let Ok(period) = ActivityPeriod::parse_str(period_str) else {
        return send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid history query",
            "VALIDATION_ERROR",
        );
    };

    let search = params.get("search").cloned().unwrap_or_default();
    if search.chars().count() > 200 {
        return send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid history query",
            "VALIDATION_ERROR",
        );
    }

    let limit = if let Some(raw_limit) = params.get("limit") {
        let Ok(parsed) = raw_limit.parse::<usize>() else {
            return send_error_response(
                StatusCode::BAD_REQUEST,
                "Invalid history query",
                "VALIDATION_ERROR",
            );
        };
        if !(1..=50).contains(&parsed) {
            return send_error_response(
                StatusCode::BAD_REQUEST,
                "Invalid history query",
                "VALIDATION_ERROR",
            );
        }
        parsed
    } else {
        30
    };

    let cursor = if let Some(raw_cursor) = params.get("cursor") {
        match HistoryCursor::decode(raw_cursor) {
            Ok(c) => Some(c),
            Err(_) => {
                return send_error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid history cursor",
                    "VALIDATION_ERROR",
                );
            }
        }
    } else {
        None
    };

    match listening_history(db, &auth.user.id, period, &search, limit, cursor.as_ref()).await {
        Ok(res) => Json(res).into_response(),
        Err(err) => ServerError::Internal(err.to_string()).into_response(),
    }
}

async fn get_listening_activity_statistics_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let Ok(db) = require_db(&state) else {
        return ServerError::Internal(String::from("Database unavailable")).into_response();
    };

    let period_str = params.get("period").map_or("all", String::as_str);
    let Ok(period) = ActivityPeriod::parse_str(period_str) else {
        return send_error_response(
            StatusCode::BAD_REQUEST,
            "Invalid statistics period",
            "VALIDATION_ERROR",
        );
    };

    match listening_statistics(db, &auth.user.id, period).await {
        Ok(stats) => Json(stats).into_response(),
        Err(err) => ServerError::Internal(err.to_string()).into_response(),
    }
}

async fn get_album_artwork_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    Path(album_id): Path<String>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    const ALBUM_ART_ID_TTL: std::time::Duration = std::time::Duration::from_secs(900);
    const ALBUM_ART_ID_MAX: usize = 2_000;
    static ALBUM_ART_ID_CACHE: std::sync::OnceLock<
        std::sync::Mutex<HashMap<String, (std::time::Instant, Option<String>)>>,
    > = std::sync::OnceLock::new();

    let cache = ALBUM_ART_ID_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let now = std::time::Instant::now();
    let cached_target = cache.lock().ok().and_then(|guard| {
        guard.get(&album_id).and_then(|(ts, cached_art_id)| {
            if now.duration_since(*ts) < ALBUM_ART_ID_TTL {
                Some(cached_art_id.clone().unwrap_or_else(|| album_id.clone()))
            } else {
                None
            }
        })
    });
    if let Some(target_id) = cached_target {
        return fetch_artwork_handler(State(state), auth, Path(target_id), Query(params)).await;
    }

    let (catalog, resolver, _) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };

    let mut resolved_art_id: Option<String> = None;
    let candidates = resolver.candidate_sources(&album_id, None).await;
    for candidate in candidates {
        if let Ok(Some(album)) = candidate
            .provider
            .provider
            .get_album(&candidate.source.provider_item_id)
            .await
            && let Ok(stamped) = catalog
                .stamp_album(album, &candidate.source.connection_id)
                .await
            && let Some(art_id) = stamped.item.artwork_id
        {
            resolved_art_id = Some(art_id);
            break;
        }
    }

    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= ALBUM_ART_ID_MAX {
            guard.retain(|_, (ts, _)| now.duration_since(*ts) < ALBUM_ART_ID_TTL);
            if guard.len() >= ALBUM_ART_ID_MAX {
                guard.clear();
            }
        }
        guard.insert(album_id.clone(), (now, resolved_art_id.clone()));
    }

    let target_id = resolved_art_id.unwrap_or(album_id);
    fetch_artwork_handler(State(state), auth, Path(target_id), Query(params)).await
}

async fn list_tracks_handler(
    State(state): State<AppState>,
    _auth: AuthenticatedUser,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let (catalog, _, _) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };
    let limit = params.get("limit").and_then(|s| s.parse::<usize>().ok());
    let offset = params
        .get("offset")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);

    let snapshot = state.catalog_snapshots().tracks(&catalog).await;
    let (unique, revision) = snapshot.unique_tracks();
    let total = unique.len();
    let limit = limit
        .map(|limit| limit.clamp(1, 500))
        .unwrap_or(if params.contains_key("offset") {
            200
        } else {
            total.min(500)
        });
    let tracks: Vec<_> = unique.skip(offset).take(limit).collect();

    Json(TrackPage { tracks, total, offset, revision, degraded: snapshot.degraded })
    .into_response()
}

async fn list_recently_added_tracks_handler(
    State(state): State<AppState>,
    _auth: AuthenticatedUser,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let (catalog, _, _) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };
    let limit = params
        .get("limit")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(20)
        .clamp(1, 100);

    let (mut items, degraded) = if let Some(recent) = catalog.list_recently_added_tracks(limit).await {
        (recent.items, recent.degraded)
    } else {
        let snapshot = state.catalog_snapshots().tracks(&catalog).await;
        (snapshot.items.as_ref().clone(), snapshot.degraded)
    };
    items.sort_by(|a, b| b.item.added_at.cmp(&a.item.added_at));
    let mut seen = TrackDedup::default();
    let tracks: Vec<_> = items
        .into_iter()
        .filter(|track| seen.insert_track(&track.item))
        .take(limit)
        .collect();

    Json(json!({
        "tracks": tracks,
        "degraded": degraded,
    }))
    .into_response()
}

async fn get_random_albums_handler(
    State(state): State<AppState>,
    _auth: AuthenticatedUser,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let (catalog, _, _) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };
    let limit = params
        .get("limit")
        .or_else(|| params.get("size"))
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(12)
        .clamp(1, 100);

    match catalog.list_albums(Some(u32::try_from(limit).unwrap_or(12))).await {
        Ok(res) => Json(json!({
            "albums": res.items,
            "degraded": res.degraded,
        }))
        .into_response(),
        Err(err) => send_error_response(StatusCode::BAD_GATEWAY, err.to_string(), "BACKEND_ERROR"),
    }
}

async fn get_random_tracks_handler(
    State(state): State<AppState>,
    _auth: AuthenticatedUser,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let (catalog, _, _) = match build_catalog_and_resolver(&state) {
        Ok(t) => t,
        Err(res) => return res,
    };
    let limit = params
        .get("limit")
        .or_else(|| params.get("size"))
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(20)
        .clamp(1, 100);

    // Reuse an already-warm track snapshot with zero extra provider RPCs; only fall back
    // to bounded native `get_random_tracks` when the snapshot is cold (avoiding a 1M-track warm).
    if let Some(snapshot) = state.catalog_snapshots().cached_tracks() {
        let tracks: Vec<_> = snapshot.items.iter().take(limit).collect();
        return Json(json!({
            "tracks": tracks,
            "degraded": snapshot.degraded,
        }))
        .into_response();
    }

    if let Some(random) = catalog.list_random_tracks(limit).await {
        let mut seen = TrackDedup::default();
        let tracks: Vec<_> = random
            .items
            .into_iter()
            .filter(|track| seen.insert_track(&track.item))
            .take(limit)
            .collect();
        return Json(json!({
            "tracks": tracks,
            "degraded": random.degraded,
        }))
        .into_response();
    }

    let snapshot = state.catalog_snapshots().tracks(&catalog).await;
    let tracks: Vec<_> = snapshot.items.iter().take(limit).collect();
    Json(json!({
        "tracks": tracks,
        "degraded": snapshot.degraded,
    }))
    .into_response()
}
