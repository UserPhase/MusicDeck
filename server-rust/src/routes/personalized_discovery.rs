use std::collections::HashSet;

use axum::extract::State;
use axum::http::header;
use axum::response::{IntoResponse, Json, Response};
use serde::Serialize;
use serde_json::{Value, json};

use super::external_discovery::find_external_artist_by_name;
use crate::AppState;
use crate::auth::{AuthenticatedUser, SessionUser};
use crate::catalog::{Available, CatalogService, normalize_music_text};
use crate::error::ServerError;
use crate::external::{DeezerAdapter, discovery::ExternalCharts};
use crate::profile::{TasteFeedbackFilter, TasteProfileManager, TasteTarget, taste_recording_key};
use crate::providers::{Album, Track};
use crate::services::privacy::ExternalCategory;

#[derive(Serialize)]
struct DiscoveryResponse {
    #[serde(flatten)]
    picks: ExternalCharts,
    personalized: bool,
    degraded: bool,
    message: Option<&'static str>,
}

impl IntoResponse for DiscoveryResponse {
    fn into_response(self) -> Response {
        ([(header::CACHE_CONTROL, "private, no-store")], Json(self)).into_response()
    }
}

fn external_allowed(state: &AppState, user: &SessionUser) -> bool {
    (user.is_admin() || user.external_search_enabled)
        && state
            .privacy()
            .is_external_allowed(ExternalCategory::Metadata)
}

pub(super) async fn get_personalized_discovery(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
) -> Result<Response, ServerError> {
    let assert_allowed = || {
        if external_allowed(&state, &auth.user) {
            Ok(())
        } else {
            Err(ServerError::Forbidden(
                "External discovery is disabled.".into(),
            ))
        }
    };
    assert_allowed()?;
    let pool = state
        .db()
        .ok_or_else(|| ServerError::ServiceUnavailable("Database is unavailable".into()))?;
    let catalog = CatalogService::from_pool(pool.clone(), state.providers().clone());
    let (tracks, albums) = tokio::join!(
        state.catalog_snapshots().tracks(&catalog),
        state.catalog_snapshots().albums(&catalog)
    );
    let Ok(albums) = albums else {
        return Ok(unavailable_library());
    };
    if tracks.degraded || albums.degraded {
        return Ok(unavailable_library());
    }
    let seeds = state
        .recommendations()
        .discovery_seeds(&auth.user.id, &tracks.items, 3)
        .await;
    let targets: Vec<_> = tracks
        .items
        .iter()
        .map(|track| TasteTarget::from_track(&track.item))
        .collect();
    let filter = TasteProfileManager::new(pool.clone())
        .feedback_filter(&auth.user.id, &targets)
        .await;
    let inventory = Inventory::new(&tracks.items, &albums.items);
    let mut picks = ExternalCharts::default();
    assert_allowed()?;
    if !seeds.is_empty() {
        let results = futures_util::future::join_all(
            seeds
                .iter()
                .map(|seed| find_external_artist_by_name(&state, &seed.name)),
        )
        .await;
        assert_allowed()?;
        let deezer = DeezerAdapter::new(state.artwork_tokens().clone(), 8);
        let deezer_ids: Vec<_> = results
            .iter()
            .zip(&seeds)
            .filter_map(|((detail, _), seed)| {
                Some((detail.as_ref()?.get("id")?.as_str()?, seed.name.as_str()))
            })
            .collect();
        let mut seen: HashSet<_> = deezer_ids.iter().map(|(id, _)| (*id).to_owned()).collect();
        let related = futures_util::future::join_all(
            deezer_ids.iter().map(|(id, _)| deezer.related_artists(id)),
        )
        .await;
        assert_allowed()?;
        let adjacent: Vec<_> = related
            .into_iter()
            .zip(&deezer_ids)
            .flat_map(|(items, (_, seed))| {
                items.into_iter().map(move |(id, name)| (id, name, *seed))
            })
            .filter(|(id, _, _)| seen.insert(id.clone()))
            .collect();
        let adjacent_details = futures_util::future::join_all(
            adjacent
                .iter()
                .take(3)
                .map(|(id, _, _)| deezer.get_artist(id)),
        )
        .await;
        assert_allowed()?;

        let mut favourites =
            results
                .into_iter()
                .zip(&seeds)
                .flat_map(|((deezer, itunes), seed)| {
                    deezer
                        .into_iter()
                        .chain(itunes)
                        .map(move |detail| (detail, &seed.name))
                });
        let mut details = adjacent_details.into_iter();
        let mut adjacent = adjacent.into_iter();
        loop {
            let favourite = favourites.next();
            let related = adjacent.next();
            if favourite.is_none() && related.is_none() {
                break;
            }
            if let Some((detail, seed)) = favourite {
                inventory.add_artist_bundle(
                    &mut picks,
                    detail,
                    &filter,
                    "favourite",
                    &format!("More from {seed}"),
                );
            }
            if let Some((id, name, seed)) = related {
                let detail = details
                    .next()
                    .flatten()
                    .unwrap_or_else(|| json!({ "id": id, "name": name }));
                inventory.add_artist_bundle(
                    &mut picks,
                    detail,
                    &filter,
                    "adjacent",
                    &format!("Because you listen to {seed}"),
                );
            }
        }
    }

    let personalized =
        !picks.tracks.is_empty() || !picks.albums.is_empty() || !picks.artists.is_empty();
    let mut degraded = false;
    if picks.tracks.is_empty() || picks.albums.is_empty() || picks.artists.is_empty() {
        assert_allowed()?;
        match state.deezer_discovery().get_charts().await {
            Ok(charts) => inventory.fill_empty_shelves(&mut picks, charts, &filter),
            Err(error) => {
                tracing::debug!(%error, "Discover chart fallback was unavailable");
                degraded = true;
            }
        }
    }
    assert_allowed()?;
    let empty = picks.tracks.is_empty() && picks.albums.is_empty() && picks.artists.is_empty();
    let message = if empty && degraded {
        Some("External discovery is temporarily unavailable.")
    } else {
        None
    };
    Ok(DiscoveryResponse {
        picks,
        personalized,
        degraded,
        message,
    }
    .into_response())
}

fn unavailable_library() -> Response {
    DiscoveryResponse {
        picks: ExternalCharts::default(),
        personalized: false,
        degraded: true,
        message: Some("Discover will return when all library sources can be checked."),
    }
    .into_response()
}

#[derive(Default)]
struct Inventory {
    tracks: HashSet<String>,
    albums: HashSet<String>,
    artists: HashSet<String>,
    isrcs: HashSet<String>,
}

fn album_key(title: &str, artist: &str) -> String {
    format!(
        "{}:{}",
        normalize_music_text(Some(artist)),
        normalize_music_text(Some(title))
    )
}

impl Inventory {
    fn new(tracks: &[Available<Track>], albums: &[Available<Album>]) -> Self {
        let mut inventory = Self::default();
        for track in tracks.iter().map(|track| &track.item) {
            inventory
                .tracks
                .insert(taste_recording_key(&track.title, &track.artist_name));
            inventory
                .albums
                .insert(album_key(&track.album_name, &track.artist_name));
            inventory
                .artists
                .insert(normalize_music_text(Some(&track.artist_name)));
            if let Some(isrc) = track
                .identity_hints
                .as_ref()
                .and_then(|hints| hints.isrc.as_deref())
            {
                inventory.isrcs.insert(normalize_music_text(Some(isrc)));
            }
        }
        for album in albums.iter().map(|album| &album.item) {
            inventory
                .albums
                .insert(album_key(&album.name, &album.artist_name));
            inventory
                .artists
                .insert(normalize_music_text(Some(&album.artist_name)));
        }
        inventory
    }

    fn add_artist_bundle(
        &self,
        picks: &mut ExternalCharts,
        mut detail: Value,
        filter: &TasteFeedbackFilter,
        group: &str,
        reason: &str,
    ) {
        let Some(artist) = target(&detail, "artist").filter(|artist| filter.allows(artist)) else {
            return;
        };
        let take_items = |value: &mut Value, key: &str| {
            value
                .as_object_mut()
                .and_then(|obj| obj.remove(key))
                .and_then(|value| match value {
                    Value::Array(items) => Some(items),
                    _ => None,
                })
                .unwrap_or_default()
        };
        let tracks = take_items(&mut detail, "tracks");
        let albums = take_items(&mut detail, "albums");
        self.add(
            &mut picks.artists,
            [detail],
            "artist",
            filter,
            (group, reason),
            7,
        );
        for (kind, shelf, items, limit) in [
            ("track", &mut picks.tracks, tracks, 6),
            ("album", &mut picks.albums, albums, 7),
        ] {
            // Reserve room for other favourite and related artists on the shelf.
            let cap = limit.min(shelf.len() + 2);
            let items = items.into_iter().map(|mut item| {
                if let Some(fields) = item.as_object_mut() {
                    fields
                        .entry("artistId")
                        .or_insert_with(|| Value::String(artist.id.clone()));
                }
                item
            });
            self.add(shelf, items, kind, filter, (group, reason), cap);
        }
    }

    fn add(
        &self,
        shelf: &mut Vec<Value>,
        items: impl IntoIterator<Item = Value>,
        kind: &str,
        filter: &TasteFeedbackFilter,
        annotation: (&str, &str),
        limit: usize,
    ) {
        let (group, reason) = annotation;
        let owned = match kind {
            "track" => &self.tracks,
            "album" => &self.albums,
            _ => &self.artists,
        };
        let mut seen: HashSet<_> = shelf
            .iter()
            .filter_map(|item| target(item, kind).map(|target| target_key(&target, kind)))
            .collect();
        let mut seen_isrcs: HashSet<_> = shelf.iter().filter_map(isrc).collect();
        for mut item in items {
            if shelf.len() >= limit {
                break;
            }
            let Some(target) = target(&item, kind).filter(|target| filter.allows(target)) else {
                continue;
            };
            let key = target_key(&target, kind);
            let isrc = (kind == "track").then(|| isrc(&item)).flatten();
            if owned.contains(&key)
                || seen.contains(&key)
                || isrc
                    .as_ref()
                    .is_some_and(|code| self.isrcs.contains(code) || seen_isrcs.contains(code))
            {
                continue;
            }
            let Some(fields) = item.as_object_mut() else {
                continue;
            };
            fields.insert("type".into(), Value::String(kind.to_owned()));
            fields.insert("external".into(), Value::Bool(true));
            fields.insert("source".into(), json!({ "kind": "external", "count": 0 }));
            fields.insert("discoveryGroup".into(), Value::String(group.to_owned()));
            fields.insert(
                "recommendationReason".into(),
                Value::String(reason.to_owned()),
            );
            seen.insert(key);
            seen_isrcs.extend(isrc);
            shelf.push(item);
        }
    }

    fn fill_empty_shelves(
        &self,
        picks: &mut ExternalCharts,
        charts: ExternalCharts,
        filter: &TasteFeedbackFilter,
    ) {
        for (shelf, items, kind, limit) in [
            (&mut picks.tracks, charts.tracks, "track", 6),
            (&mut picks.albums, charts.albums, "album", 7),
            (&mut picks.artists, charts.artists, "artist", 7),
        ] {
            if shelf.is_empty() {
                self.add(
                    shelf,
                    items,
                    kind,
                    filter,
                    ("popular", "Popular picks to get started"),
                    limit,
                );
            }
        }
    }
}

fn isrc(item: &Value) -> Option<String> {
    item.get("isrc")
        .or_else(|| item.pointer("/metadata/isrc"))
        .and_then(Value::as_str)
        .map(|value| normalize_music_text(Some(value)))
        .filter(|value| !value.is_empty())
}

fn target(item: &Value, kind: &str) -> Option<TasteTarget> {
    let text = |keys: &[&str]| {
        keys.iter()
            .find_map(|key| item.get(*key)?.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    let metadata = |key| item.get("metadata")?.get(key)?.as_str().map(str::to_owned);
    Some(TasteTarget {
        id: text(&["id"])?,
        item_type: Some(kind.to_owned()),
        title: Some(text(&["title", "name"])?),
        artist: text(&["artist", "artistName"]),
        album: text(&["album", "albumName"]),
        artist_id: text(&["artistId"]).or_else(|| metadata("artistId")),
        album_id: text(&["albumId"]).or_else(|| metadata("albumId")),
    })
}

fn target_key(target: &TasteTarget, kind: &str) -> String {
    let title = target.title.as_deref().unwrap_or_default();
    let artist = target.artist.as_deref().unwrap_or_default();
    match kind {
        "track" => taste_recording_key(title, artist),
        "album" => album_key(title, artist),
        _ => normalize_music_text(Some(title)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn personalized_shelves_drop_owned_media_and_duplicate_recordings() {
        let inventory = Inventory {
            tracks: HashSet::from([taste_recording_key("Already owned", "Favorite")]),
            albums: HashSet::from([album_key("Owned album", "Favorite")]),
            artists: HashSet::from([normalize_music_text(Some("Favorite"))]),
            ..Inventory::default()
        };
        let mut picks = ExternalCharts::default();
        let filter = TasteFeedbackFilter::default();
        inventory.add_artist_bundle(&mut picks, json!({
            "id": "external_deezer_artist_1", "name": "Favorite",
            "tracks": [
                {"id": "owned", "title": "Already owned", "artist": "Favorite"},
                {"id": "new", "title": "New Song", "artist": "Favorite", "previewUrl": "https://example.test/preview"},
                {"id": "duplicate", "title": "New Song", "artist": "Favorite"}
            ],
            "albums": [
                {"id": "owned-album", "title": "Owned album", "artist": "Favorite"},
                {"id": "new-album", "title": "New Album", "artist": "Favorite"}
            ]
        }), &filter, "favourite", "More from Favorite");
        inventory.add_artist_bundle(
            &mut picks,
            json!({
                "id": "external_deezer_artist_2", "name": "Related"
            }),
            &filter,
            "adjacent",
            "Because you listen to Favorite",
        );
        assert_eq!(picks.tracks.len(), 1);
        assert_eq!(
            picks.tracks[0]["previewUrl"],
            "https://example.test/preview"
        );
        assert_eq!(picks.tracks[0]["discoveryGroup"], "favourite");
        assert_eq!(picks.albums.len(), 1);
        assert_eq!(picks.albums[0]["id"], "new-album");
        assert_eq!(picks.artists.len(), 1);
        assert_eq!(picks.artists[0]["discoveryGroup"], "adjacent");
    }
}
