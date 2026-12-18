use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use futures_util::{StreamExt, stream};
use sqlx::QueryBuilder;

use super::playlist_files::{deezer_track_url, regular_library_file, spotify_track_url};
use super::repository::{ImportEntry, ImportEntryStatus};
use crate::catalog::library::{LibraryItemType, LibraryService, SourceRef};
use crate::db::{DbPool, begin_sqlite_write};
use crate::providers::MusicBackend;
use crate::tasks::{TaskError, TaskRunContext};

const LOOKUP_BATCH: usize = 400;
const PROVIDER_LOOKUPS: usize = 8;

type PriorSource = (String, String, Option<String>);

fn database_error(error: impl std::fmt::Display) -> TaskError {
    TaskError::ExecutionFailed(format!("Could not restore playlist recordings: {error}"))
}

fn unique_mapping<'a>(map: &mut HashMap<String, Option<&'a str>>, key: String, id: &'a str) {
    map.entry(key)
        .and_modify(|previous| {
            if *previous != Some(id) {
                *previous = None;
            }
        })
        .or_insert(Some(id));
}

/// Reattach saved occurrences after verified audio is published and reconciled with Navidrome.
/// Keep the occurrence IDs and positions, even when a playlist contains a recording more than once.
pub(super) async fn restore_playlist_recordings(
    context: &TaskRunContext,
    db: &DbPool,
    provider: &Arc<dyn MusicBackend>,
    connection_id: &str,
    root: &Path,
    entries: &[ImportEntry],
    retry_playlist: Option<(&str, i64)>,
) -> Result<Option<i64>, TaskError> {
    let mut verified_paths = HashMap::<&str, Option<PathBuf>>::new();
    let mut recordings = HashMap::new();
    let mut replacements_by_url = HashMap::new();
    let mut indexed_ids = HashSet::new();
    for entry in entries {
        context.throw_if_cancelled()?;
        let (Some(id), Some(relative)) = (&entry.provider_track_id, entry.library_path.as_deref())
        else {
            continue;
        };
        if entry.status != ImportEntryStatus::Ready {
            continue;
        }
        indexed_ids.insert(id.as_str());
        let Some(url) =
            spotify_track_url(&entry.source.url).or_else(|| deezer_track_url(&entry.source.url))
        else {
            continue;
        };
        if let std::collections::hash_map::Entry::Vacant(slot) = verified_paths.entry(relative) {
            slot.insert(regular_library_file(root, Path::new(relative)).await);
        }
        if let Some(path) = verified_paths[relative].as_ref() {
            unique_mapping(&mut replacements_by_url, url.clone(), id);
            recordings.insert((id.as_str(), url), path.clone());
        }
    }

    let urls: Vec<_> = replacements_by_url
        .iter()
        .filter_map(|(url, replacement)| replacement.map(|_| url))
        .collect();
    let mut prior = Vec::<PriorSource>::new();
    for urls in urls.chunks(LOOKUP_BATCH) {
        let mut query = QueryBuilder::new(
            "SELECT source.provider_track_id, source.source_url, source.library_path
             FROM acquisition_track_sources source
             WHERE source.connection_id=",
        );
        query
            .push_bind(connection_id)
            .push(" AND source.source_url IN (");
        {
            let mut list = query.separated(", ");
            for url in urls {
                list.push_bind(url.as_str());
            }
        }
        query.push(
            ") AND EXISTS (
            SELECT 1 FROM playlist_items item WHERE item.connection_id=source.connection_id
            AND item.provider_track_id=source.provider_track_id AND item.external_track_json IS NULL
        )",
        );
        prior.extend(
            query
                .build_query_as()
                .fetch_all(db.inner())
                .await
                .map_err(database_error)?,
        );
    }

    let mut candidates = HashMap::new();
    let mut known_paths = HashMap::new();
    for (old_id, url, path) in prior {
        let Some(new_id) = replacements_by_url[&url] else {
            continue;
        };
        if indexed_ids.contains(old_id.as_str()) {
            continue;
        }
        if let Some(path) = path.as_deref().map(Path::new)
            && let Ok(relative) = path.strip_prefix(root)
            && path != recordings[&(new_id, url)]
        {
            if !matches!(tokio::fs::symlink_metadata(path).await,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound)
            {
                continue;
            }
            known_paths.insert(old_id.clone(), relative.to_path_buf());
        }
        unique_mapping(&mut candidates, old_id, new_id);
    }
    let candidates: Vec<_> = candidates
        .into_iter()
        .filter_map(|(old, new)| Some((old, new?.to_owned())))
        .collect();
    let missing = context
        .cancel_token()
        .run_until_cancelled(
            stream::iter(candidates)
                .map(|(old, new)| {
                    let provider = Arc::clone(provider);
                    let relative = known_paths.get(&old).cloned();
                    let root = root.to_path_buf();
                    async move {
                        let known_path = relative
                            .as_deref()
                            .map(|relative| (root.as_path(), relative));
                        // Require a definitive absence. Leave references intact during an outage.
                        matches!(
                            provider.get_track_at_known_path(&old, known_path).await,
                            Ok(None)
                        )
                        .then_some((old, new))
                    }
                })
                .buffer_unordered(PROVIDER_LOOKUPS)
                .collect::<Vec<_>>(),
        )
        .await
        .ok_or(TaskError::Cancelled)?;

    let library = LibraryService::new(db.clone(), None);
    let missing = missing.into_iter().flatten().collect::<Vec<_>>();
    let mut library_ids = HashMap::new();
    for (_, id) in &missing {
        context.throw_if_cancelled()?;
        if let std::collections::hash_map::Entry::Vacant(slot) = library_ids.entry(id.clone()) {
            let source = SourceRef {
                connection_id: connection_id.to_owned(),
                provider_item_id: id.clone(),
            };
            slot.insert(
                library
                    .ensure_id(LibraryItemType::Track, &source, None)
                    .await
                    .map_err(database_error)?,
            );
        }
    }

    context.checkpoint().await?;
    let mut tx = begin_sqlite_write(
        db.inner(),
        "UPDATE acquisition_track_sources SET library_path=library_path WHERE 0",
    )
    .await
    .map_err(database_error)?;
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM background_tasks WHERE id=? AND state IN ('PROCESSING','PAUSED'))",
    ).bind(context.task_id()).fetch_one(&mut *tx).await.map_err(database_error)?;
    if !active {
        return Err(TaskError::Cancelled);
    }
    let read_revision = |id: &str| {
        sqlx::query_scalar::<_, i64>(
            "SELECT edit_revision FROM playlists WHERE id=? AND deleted_at IS NULL",
        )
        .bind(id.to_owned())
    };
    let retry_id = if let Some((id, revision)) = retry_playlist {
        (read_revision(id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(database_error)?
            == Some(revision))
        .then_some(id)
    } else {
        None
    };

    let recordings: Vec<_> = recordings.into_iter().collect();
    for batch in recordings.chunks(LOOKUP_BATCH) {
        let mut insert = QueryBuilder::new(
            "INSERT INTO acquisition_track_sources(connection_id,provider_track_id,source_url,library_path) ",
        );
        insert.push_values(batch, |mut row, ((id, url), path)| {
            row.push_bind(connection_id)
                .push_bind(*id)
                .push_bind(url)
                .push_bind(path.to_string_lossy().into_owned());
        });
        insert.push(" ON CONFLICT(connection_id,provider_track_id,source_url) DO UPDATE SET library_path=excluded.library_path");
        insert
            .build()
            .execute(&mut *tx)
            .await
            .map_err(database_error)?;
    }

    let mut touched_playlists: HashSet<String> = HashSet::new();
    for (old, new) in missing {
        let affected: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT playlist_id FROM playlist_items
             WHERE connection_id=? AND provider_track_id=? AND external_track_json IS NULL",
        )
        .bind(connection_id)
        .bind(&old)
        .fetch_all(&mut *tx)
        .await
        .map_err(database_error)?;
        touched_playlists.extend(affected);

        sqlx::query(
            "UPDATE playlist_items SET provider_track_id=?, library_track_id=?
             WHERE connection_id=? AND provider_track_id=? AND external_track_json IS NULL",
        )
        .bind(&new)
        .bind(&library_ids[&new])
        .bind(connection_id)
        .bind(old)
        .execute(&mut *tx)
        .await
        .map_err(database_error)?;
    }
    for playlist_id in &touched_playlists {
        sqlx::query("UPDATE playlists SET edit_revision = edit_revision + 1 WHERE id = ?")
            .bind(playlist_id)
            .execute(&mut *tx)
            .await
            .map_err(database_error)?;
    }

    // An automatic repair advances the revision via playlist item triggers. Allow an import retry
    // to use the current revision when this transaction started from its own unchanged snapshot.
    let revision = if let Some(id) = retry_id {
        read_revision(id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(database_error)?
    } else {
        None
    };
    tx.commit().await.map_err(database_error)?;
    Ok(revision)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    use axum::{Json, Router, extract::Query, routing::get};
    use serde_json::{Value, json};

    use crate::acquisition::{SpotifyImportTrackMetadata, repository::ManifestDownload, resume};
    use crate::auth::{SessionUser, UserRole};
    use crate::catalog::{CatalogService, SourceResolver};
    use crate::config::NavidromeConfig;
    use crate::db::run_migrations;
    use crate::playlists::PlaylistService;
    use crate::providers::{BackendRegistry, NavidromeClient, RegisteredProvider};
    use crate::tasks::{TaskDefinition, TaskManager, TaskStatus, TaskType};

    const SOURCE_A: &str = "https://open.spotify.com/track/recordinga";
    const SOURCE_B: &str = "https://open.spotify.com/track/recordingb";
    const DIFFERENT_EDITION: &str = "https://open.spotify.com/track/differentedition";
    const FILES: [(&str, &str); 6] = [
        ("lead", "Lead.flac"),
        ("old-a", "Old A.m4a"),
        ("old-b", "Old B.webm"),
        ("native-a", "Native A.opus"),
        ("fixed-b", "Fixed B.m4a"),
        ("different", "Other Edition.opus"),
    ];

    struct IndexProbe {
        provider: Arc<dyn MusicBackend>,
        root: PathBuf,
        stage: PathBuf,
    }

    #[async_trait::async_trait]
    impl TaskDefinition for IndexProbe {
        fn validate(&self, payload: &Value) -> bool {
            payload.is_array()
        }

        async fn run(&self, payload: Value, context: TaskRunContext) -> Result<(), TaskError> {
            let entries: Vec<ImportEntry> = serde_json::from_value(payload).unwrap();
            let mut manifest = ManifestDownload {
                expected_count: entries.len(),
                entries,
                name: None,
                indexed_connection: None,
            };
            resume::index(
                &context,
                self.provider.as_ref(),
                "fixture",
                &self.stage,
                &self.root,
                &mut manifest,
                |_| std::future::ready(()),
            )
            .await?;
            assert!(
                manifest
                    .entries
                    .iter()
                    .all(|entry| entry.status == ImportEntryStatus::Ready)
            );
            restore_playlist_recordings(
                &context,
                context.db().unwrap(),
                &self.provider,
                "fixture",
                &self.root,
                &manifest.entries,
                None,
            )
            .await?;
            Ok(())
        }
    }

    fn published(position: usize, url: &str, path: &str) -> ImportEntry {
        ImportEntry {
            position,
            source: SpotifyImportTrackMetadata {
                url: url.into(),
                // A different edition deliberately has the same display metadata.
                title: "Test Recording".into(),
                artist: "Test Artist".into(),
                duration: 180.0,
                position,
                artists: Vec::new(),
                album: None,
                album_artist: None,
                year: None,
                artwork_url: None,
                isrc: None,
            },
            status: ImportEntryStatus::Downloaded,
            error: None,
            error_code: None,
            file_path: None,
            library_path: Some(path.into()),
            library_reused: false,
            provider_track_id: None,
            duplicate_of: None,
            requires_scan: Some(true),
            audio: None,
            catalog: None,
        }
    }

    #[tokio::test]
    async fn redownload_restores_original_playlist_occurrences_across_formats() {
        let temp = tempfile::tempdir().unwrap();
        let music = temp.path().join("music");
        let stage = temp.path().join("stage");
        std::fs::create_dir(&music).unwrap();
        std::fs::create_dir(&stage).unwrap();
        let root = music.canonicalize().unwrap();
        for (_, path) in &FILES[..3] {
            std::fs::write(root.join(path), b"indexed fixture audio").unwrap();
        }
        let db = DbPool::connect_memory().await.unwrap();
        run_migrations(&db, Some(54)).await.unwrap();
        sqlx::raw_sql(
            "INSERT INTO roles(name,description) VALUES ('user','Listener');
             INSERT INTO users(id,username,display_name,password_hash,role,created_at,updated_at)
             VALUES ('listener','listener','Listener','unused','user','2026-01-01','2026-01-01');
             INSERT INTO backend_connections(id,type,name,config_json,enabled,created_at,updated_at)
             VALUES ('fixture','navidrome','Fixture','{}',1,'2026-01-01','2026-01-01');
             INSERT INTO playlists(id,name,owner_user_id,created_at,updated_at)
             VALUES ('test','Test playlist','listener','2026-01-01','2026-01-01');",
        )
        .execute(db.inner())
        .await
        .unwrap();

        let library = LibraryService::new(db.clone(), Some(root.to_string_lossy().into_owned()));
        let item_ids = ["before", "a-first", "b", "a-repeat"];
        for (position, (occurrence, provider_id)) in item_ids
            .iter()
            .zip(["lead", "old-a", "old-b", "old-a"])
            .enumerate()
        {
            let source = SourceRef {
                connection_id: "fixture".into(),
                provider_item_id: provider_id.into(),
            };
            let id = library
                .ensure_id(LibraryItemType::Track, &source, None)
                .await
                .unwrap();
            sqlx::query("INSERT INTO playlist_items(id,playlist_id,position,connection_id,provider_track_id,library_track_id,created_at)
                VALUES (?,'test',?,'fixture',?,?,'2026-01-01')")
                .bind(occurrence).bind(position as i64).bind(provider_id).bind(id)
                .execute(db.inner()).await.unwrap();
        }
        // Old playlist imports retained source IDs in their manifest. Single-track downloads
        // kept provider IDs in their results and recording IDs in their publication receipts.
        let history = json!({
            "playlistIntent": { "connectionId": "fixture" },
            "job": { "manifest": [
                { "status": "COMPLETED", "providerTrackId": "old-a", "source": { "url": SOURCE_A } },
                { "status": "COMPLETED", "providerTrackId": "lead", "source": { "url": SOURCE_A } }
            ] },
        });
        sqlx::query(
            "INSERT INTO import_jobs(id,user_id,status,manifest_json,created_at,updated_at)
            VALUES ('old-playlist','listener','COMPLETED',?,'2026-01-01','2026-01-01')",
        )
        .bind(history.to_string())
        .execute(db.inner())
        .await
        .unwrap();
        let files = json!([{
            "connectionId":"fixture", "providerTrackId":"old-b", "status":"imported",
            "path": root.join("Old B.webm"),
        }]);
        sqlx::query(
            "INSERT INTO acquisition_jobs(id,user_id,status,files_json,created_at,updated_at)
            VALUES ('old-single','listener','completed',?,'2026-01-01','2026-01-01')",
        )
        .bind(files.to_string())
        .execute(db.inner())
        .await
        .unwrap();
        sqlx::query("INSERT INTO acquisition_library_files VALUES (?,'Old B.webm',X'00',?,'old-single','2026-01-01')")
            .bind(root.to_string_lossy().as_ref()).bind(SOURCE_B).execute(db.inner()).await.unwrap();
        run_migrations(&db, None).await.unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let provider = Arc::new(
            NavidromeClient::new(NavidromeConfig {
                url: format!("http://{}", listener.local_addr().unwrap()),
                username: "fixture".into(),
                password: "fixture".into(),
            })
            .unwrap(),
        );
        let provider_root = root.clone();
        let upstream = tokio::spawn(async move {
            use axum::extract::Path as RoutePath;
            let router = Router::new().route("/rest/:endpoint", get(move |
                RoutePath(endpoint): RoutePath<String>, Query(params): Query<HashMap<String, String>>,
            | {
                let root = provider_root.clone();
                async move {
                    let song = |id: &str, path: &str| json!({
                        "id": id, "title": "Test Recording", "artist": "Test Artist",
                        "duration": 180, "path": path, "suffix": path.rsplit('.').next(),
                    });
                    let payload = match endpoint.as_str() {
                        "startScan.view" => json!({ "status": "ok" }),
                        "getScanStatus.view" => json!({ "status": "ok", "scanStatus": { "scanning": false } }),
                        "search3.view" => {
                            let offset = params["songOffset"].parse::<usize>().unwrap();
                            let tracks: Vec<_> = FILES.iter().filter(|(_, file)| root.join(file).is_file())
                                .skip(offset).map(|(id, path)| song(id, path)).collect();
                            json!({ "status": "ok", "searchResult3": { "song": tracks } })
                        }
                        "getSong.view" => {
                            // Retain a ghost getSong record for the deleted WebM file.
                            match FILES.iter().find(|(id, path)| {
                                *id == params["id"] && (*id == "old-b" || root.join(path).is_file())
                            }) {
                                Some((id, path)) => json!({ "status": "ok", "song": song(id, path) }),
                                None => json!({ "status": "failed", "error": { "code": 70, "message": "Song not found" } }),
                            }
                        }
                        other => panic!("Unexpected request {other}"),
                    };
                    Json(json!({ "subsonic-response": payload }))
                }
            }));
            axum::serve(listener, router).await.unwrap();
        });

        let providers = BackendRegistry::new(vec![RegisteredProvider {
            connection_id: "fixture".into(),
            provider_type: "navidrome".into(),
            name: "Fixture".into(),
            enabled: true,
            provider: provider.clone(),
        }]);
        let catalog = CatalogService::new(providers.clone(), library.clone());
        let resolver = SourceResolver::new(providers, library.clone());
        let playlists = PlaylistService::new(db.clone(), catalog.clone(), library, resolver);
        let user = SessionUser {
            id: "listener".into(),
            username: "listener".into(),
            display_name: "Listener".into(),
            role: UserRole::User,
            avatar_ref: None,
            avatar_url: None,
            disabled: false,
            is_master_admin: false,
            external_search_enabled: true,
            external_playback_enabled: true,
            last_login_at: None,
            last_playback_at: None,
            created_at: String::new(),
            updated_at: String::new(),
        };
        let read = || async {
            let playlist = playlists.get("test", &user).await.unwrap().unwrap();
            assert_eq!(playlist.item_ids.unwrap(), item_ids);
            (playlist.edit_revision, playlist.tracks.unwrap())
        };
        let (_, initial) = read().await;
        assert_eq!(initial.len(), 4);
        std::fs::remove_file(root.join("Old A.m4a")).unwrap();
        std::fs::remove_file(root.join("Old B.webm")).unwrap();
        let (old_revision, missing) = read().await;
        assert_eq!(missing.len(), 1);
        assert_eq!(missing[0].playlist_item_id, "before");

        let tasks = TaskManager::new(Some(db.clone()));
        tasks.initialize_tables().await;
        tasks.register(
            TaskType::SpotdlDownload,
            Arc::new(IndexProbe {
                provider,
                root: root.clone(),
                stage,
            }),
        );
        let index = |entries: Vec<ImportEntry>| {
            let tasks = &tasks;
            async move {
                let task = tasks
                    .enqueue(TaskType::SpotdlDownload, json!(entries), "listener", None)
                    .await
                    .unwrap();
                let task = tasks
                    .wait_for_settlement(&task.id, Duration::from_secs(8))
                    .await
                    .unwrap();
                assert_eq!(task.state, TaskStatus::Finished, "{:?}", task.error);
            }
        };

        std::fs::write(root.join("Other Edition.opus"), b"different fixture audio").unwrap();
        index(vec![published(0, DIFFERENT_EDITION, "Other Edition.opus")]).await;
        assert_eq!(read().await.1.len(), 1);

        std::fs::write(root.join("Native A.opus"), b"replacement fixture audio").unwrap();
        std::fs::write(root.join("Fixed B.m4a"), b"replacement fixture audio").unwrap();
        let replacements = vec![
            published(0, SOURCE_A, "Native A.opus"),
            published(1, SOURCE_B, "Fixed B.m4a"),
        ];
        index(replacements.clone()).await;
        let (revision, restored) = read().await;
        assert!(revision > old_revision);
        assert_eq!(
            restored
                .iter()
                .map(|track| track.playlist_item_id.as_str())
                .collect::<Vec<_>>(),
            item_ids
        );
        for (track, provider_id) in restored
            .iter()
            .zip(["lead", "native-a", "fixed-b", "native-a"])
        {
            assert_eq!(track.track["providerId"], provider_id);
            let id = track.track["id"].as_str().unwrap();
            assert_eq!(track.track["streamUrl"], format!("/api/tracks/{id}/stream"));
            assert_eq!(
                catalog.get_track(id).await.unwrap().item.provider_id,
                provider_id
            );
        }
        assert_eq!(restored[1].track["id"], restored[3].track["id"]);
        index(replacements).await;
        let (after_retry, tracks) = read().await;
        assert_eq!(after_retry, revision);
        assert_eq!(tracks.len(), 4);

        tasks.close();
        upstream.abort();
    }
}
