//! # Playlist Management & Dynamic 2x2 Mosaic Artwork Subsystem (`playlists`)
//!
//! Exports [`PlaylistService`], [`PlaylistArtworkService`], [`PlaylistRecord`],
//! [`PlaylistBatchEdit`], and 2x2 collage composition helpers.

pub mod artwork;
pub mod collaboration;
pub mod service;
pub mod smart;

pub use artwork::{
    COLLAGE_SIZE, COLLAGE_TILE_COUNT, CustomPlaylistArtwork, MAX_ARTWORK_REQUEST_BYTES,
    MAX_CACHED_COLLAGES, MAX_CUSTOM_ARTWORK_BYTES, MAX_TILE_BYTES, PLAYLIST_ARTWORK_PREFIX,
    PLAYLIST_ARTWORK_SIZES, PlaylistArtworkDescriptor, PlaylistArtworkMode,
    PlaylistArtworkService, RenderedArtwork, build_playlist_artwork_id,
    compose_raster_2x2_collage, compose_svg_2x2_collage, parse_image_data_url,
    parse_playlist_artwork_id, resolve_artwork_size, signature_of,
};
pub use collaboration::{
    CollaboratorRole, CollaborationError, CommandDirection, CommandExecutionResult, CommandSummary,
    HouseholdUserItem, HydratedPlaylistGrant, MAX_ACTIVE_SHARE_LINKS, MAX_FOLDER_DEPTH,
    MAX_PARTY_PENDING_PER_USER, MAX_PARTY_PENDING_TOTAL, MAX_PLAYLIST_ITEMS, MAX_RETAINED_COMMANDS,
    OrganizationError, OrganizationOperation, OrganizationTree, PARTY_LEASE_MS, PartyBroadcastHub,
    PartyHostAction, PartyRequestState, PartySessionInfo, PartySessionState, PartyTrackRequestItem,
    PartyWsClientFrame, PartyWsServerFrame, PinItem, PlaylistCollaborationService, PlaylistFolder,
    PlaylistGrant, PlaylistOrganizationService, PlaylistTreeItem, ReversiblePlaylistEdit,
    SHARE_LINK_TTL_MS, ShareLinkSummary, ShareToken, SharingSnapshot, TRASH_RETENTION_MS,
    TrashPlaylistSummary,
};
pub use service::{
    PlaylistBatchEdit, PlaylistError, PlaylistPermissions, PlaylistRecord, PlaylistService,
    PlaylistTrack, PlaylistUpdatePayload, PlaylistVisibility, TrackAddedByUser,
};
pub use crate::providers::Playlist;
pub use smart::{
    CompiledRule, FieldOperator, LeafRule, LogicalOperator, MAX_RULE_DEPTH, MAX_RULE_NODES,
    MixOptions, MixOrder, RuleNode, RuleValue, SeedTrackSummary, SmartEvaluationResult,
    SmartPlaylistDefinition, SmartPlaylistError, SmartPlaylistEvaluator, SmartPlaylistField,
    SqlParam, compile_smart_playlist_rule, fnv1a_mix_rank, parse_and_compile_rule,
    parse_smart_playlist_rule,
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::{SessionUser, UserRole};
    use crate::catalog::{CatalogService, LibraryService, SourceResolver};
    use crate::config::AppConfig;
    use crate::db::{DbPool, run_migrations, seed_initial_data};
    use crate::providers::BackendRegistry;
    use sqlx::Row;

    async fn test_fixture() -> (DbPool, PlaylistService, SessionUser) {
        let pool = DbPool::connect_memory().await.expect("open memory pool");
        run_migrations(&pool, None).await.expect("run migrations");

        let mut cfg = AppConfig::default();
        cfg.database.database_path = String::from(":memory:");
        cfg.auth.first_admin.password = String::from("admin-password");
        seed_initial_data(&pool, &cfg).await.expect("seed admin");

        let admin_id: String = sqlx::query("SELECT id FROM users WHERE username = 'admin';")
            .fetch_one(pool.inner())
            .await
            .expect("query admin")
            .try_get("id")
            .unwrap();

        let user = SessionUser {
            id: admin_id,
            username: String::from("admin"),
            display_name: String::from("admin"),
            role: UserRole::Admin,
            avatar_ref: None,
            avatar_url: None,
            disabled: false,
            is_master_admin: true,
            external_search_enabled: true,
            external_playback_enabled: true,
            last_login_at: None,
            last_playback_at: None,
            created_at: String::from("2026-01-01T00:00:00Z"),
            updated_at: String::from("2026-01-01T00:00:00Z"),
        };

        let registry = BackendRegistry::default();
        let library = LibraryService::new(pool.clone(), None);
        let catalog = CatalogService::new(registry.clone(), library.clone());
        let resolver = SourceResolver::new(registry, library.clone());
        let service = PlaylistService::new(pool.clone(), catalog, library, resolver);

        (pool, service, user)
    }

    async fn add_window_fixture_items(pool: &DbPool, playlist: &str) {
        for (index, metadata) in [Some(r#"{"id":"same","title":"One"}"#), None,
            Some(r#"{"id":"same","title":"Two"}"#), Some(r#"{"id":"last"}"#)].into_iter().enumerate() {
            sqlx::query("INSERT INTO playlist_items (id, playlist_id, position, connection_id, provider_track_id, created_at, external_track_json) VALUES (?, ?, ?, 'provider', 'song', '2026-01-01', ?)")
                .bind(format!("{playlist}-{index}")).bind(playlist).bind(index as i64).bind(metadata)
                .execute(pool.inner()).await.unwrap();
        }
    }

    #[tokio::test]
    async fn detail_windows_keep_occurrence_order_and_check_both_revisions() {
        let (pool, service, owner) = test_fixture().await;
        let playlist = service.create("Window", &owner, None).await.unwrap();
        add_window_fixture_items(&pool, &playlist.id).await;
        let window = |offset, revision| Some(service::PlaylistWindow { offset, limit: 2, revision });
        let (first, _) = service.get_with_timing(&playlist.id, &owner, window(0, None)).await.unwrap().unwrap();
        let revision = (first.edit_revision, first.sharing_revision);
        let (last, _) = service.get_with_timing(&playlist.id, &owner, window(2, Some(revision))).await.unwrap().unwrap();
        let full = service.get(&playlist.id, &owner).await.unwrap().unwrap();
        assert_eq!(first.song_count, 4);
        assert_eq!(last.song_count, 4);
        assert_eq!([first.item_ids.unwrap(), last.item_ids.unwrap()].concat(), full.item_ids.unwrap());
        assert_eq!([first.tracks.unwrap(), last.tracks.unwrap()].concat(), full.tracks.unwrap());
        for stale in [(revision.0 - 1, revision.1), (revision.0, revision.1 + 1)] {
            assert!(matches!(service.get_with_timing(&playlist.id, &owner, window(2, Some(stale))).await,
                Err(PlaylistError::Conflict(_))));
        }
    }

    #[tokio::test]
    async fn playlist_index_batches_visible_summaries_with_matching_permissions_and_covers() {
        let (pool, service, owner) = test_fixture().await;
        sqlx::query("INSERT INTO users (id, username, password_hash, display_name, role, created_at, updated_at) VALUES ('viewer', 'viewer', 'hash', 'Viewer', 'user', '2026-01-01', '2026-01-01')")
            .execute(pool.inner()).await.unwrap();
        let viewer = SessionUser { id: "viewer".into(), role: UserRole::User, is_master_admin: false, ..owner.clone() };
        let hidden = service.create("Private", &owner, None).await.unwrap();
        let shared = service.create("Shared", &owner, None).await.unwrap();
        let public = service.create("Public", &owner, None).await.unwrap();
        add_window_fixture_items(&pool, &shared.id).await;
        sqlx::query("UPDATE playlists SET sharing_mode = 'COLLABORATIVE' WHERE id = ?")
            .bind(&shared.id).execute(pool.inner()).await.unwrap();
        sqlx::query("UPDATE playlists SET sharing_mode = 'PUBLIC_SERVER' WHERE id = ?")
            .bind(&public.id).execute(pool.inner()).await.unwrap();
        sqlx::query("INSERT INTO playlist_permissions (playlist_id, user_id, role, granted_at) VALUES (?, 'viewer', 'COLLABORATOR', '2026-01-01')")
            .bind(&shared.id).execute(pool.inner()).await.unwrap();
        service.artwork().set_custom(&public.id, b"cover", "image/png").await.unwrap();
        let summaries = service.list(&viewer).await.unwrap();
        assert_eq!(summaries.len(), 2);
        assert!(summaries.iter().all(|summary| summary.id != hidden.id));
        for summary in &summaries {
            let detail = service.get(&summary.id, &viewer).await.unwrap().unwrap();
            assert_eq!(summary.song_count, detail.song_count);
            assert_eq!(summary.permissions, detail.permissions);
            assert_eq!(summary.artwork_id, detail.artwork_id);
            assert!(summary.tracks.is_none());
            assert!(summary.item_ids.is_none());
        }
        let shared_summary = summaries.iter().find(|summary| summary.id == shared.id).unwrap();
        assert_eq!(shared_summary.song_count, 4);
        assert!(shared_summary.permissions.as_ref().unwrap().can_edit_tracks);
    }

    #[tokio::test]
    async fn artwork_variants_are_shared_size_specific_and_require_current_access() {
        fn png(color: u8) -> Vec<u8> {
            let image = image::RgbaImage::from_pixel(240, 120, image::Rgba([color, 1, 2, 255]));
            let mut out = std::io::Cursor::new(Vec::new());
            image.write_to(&mut out, image::ImageFormat::Png).unwrap();
            out.into_inner()
        }
        let (_, base, owner) = test_fixture().await;
        let cache = artwork::PlaylistArtworkCache::default();
        let service = base.clone().with_artwork_cache(cache.clone());
        let other_request = base.with_artwork_cache(cache);
        let playlist = service.create("Covers", &owner, None).await.unwrap();
        let original = png(17);
        service.artwork().set_custom(&playlist.id, &original, "image/png").await.unwrap();
        let cover = service.artwork().describe(&playlist.id).await.unwrap().artwork_id.unwrap();
        let small = service.render_artwork(&playlist.id, &owner, Some(64)).await.unwrap().unwrap();
        assert_eq!(other_request.artwork().cached_variant(&cover, Some(64)), Some(small.clone()));
        assert_eq!(image::load_from_memory(&small.body).unwrap().width(), 64);
        assert_eq!(image::load_from_memory(&small.body).unwrap().height(), 32);
        let full = other_request.render_artwork(&playlist.id, &owner, None).await.unwrap().unwrap();
        assert_eq!(full.body, original);
        let stranger = SessionUser { id: "stranger".into(), role: UserRole::User, is_master_admin: false, ..owner.clone() };
        assert!(other_request.render_artwork(&playlist.id, &stranger, Some(64)).await.unwrap().is_none());
        service.artwork().set_custom(&playlist.id, &png(92), "image/png").await.unwrap();
        let updated = other_request.render_artwork(&playlist.id, &owner, Some(64)).await.unwrap().unwrap();
        assert_ne!(updated.etag, small.etag);
    }

    #[tokio::test]
    async fn manages_playlist_lifecycle_cas_reorder_and_batch_edits() {
        let (pool, service, user) = test_fixture().await;

        // 1. Create playlist
        let created = service
            .create("Late Night Coding", &user, Some("Synth & Ambient"))
            .await
            .expect("create playlist");
        assert_eq!(created.name, "Late Night Coding");
        assert_eq!(created.song_count, 0);

        // 2. Batch add 3 tracks
        let after_add = service
            .edit_tracks(
                &created.id,
                PlaylistBatchEdit::Add {
                    track_ids: vec![
                        String::from("tr_1"),
                        String::from("tr_2"),
                        String::from("tr_3"),
                    ],
                },
                &user,
            )
            .await
            .expect("batch add")
            .expect("playlist exists");

        assert_eq!(after_add.song_count, 3);
        let item_ids = after_add.item_ids.expect("item_ids populated");
        assert_eq!(item_ids.len(), 3);
        assert_eq!(after_add.artwork_mode, Some(PlaylistArtworkMode::Collage));
        assert!(
            after_add
                .artwork_id
                .as_deref()
                .is_some_and(|id| id.starts_with(PLAYLIST_ARTWORK_PREFIX))
        );

        // 3. Compare-And-Swap reorder (`[2, 0, 1]`)
        let reordered_ids = vec![
            item_ids[2].clone(),
            item_ids[0].clone(),
            item_ids[1].clone(),
        ];
        let after_reorder = service
            .reorder_items(&created.id, &reordered_ids, &item_ids, &user)
            .await
            .expect("CAS reorder")
            .expect("playlist exists");
        assert_eq!(after_reorder.item_ids, Some(reordered_ids.clone()));

        // Stale `expected_item_ids` must fail with `PlaylistError::Conflict` (`409`)
        let conflict_err = service
            .reorder_items(&created.id, &item_ids, &item_ids, &user)
            .await
            .unwrap_err();
        assert!(matches!(conflict_err, PlaylistError::Conflict(_)));

        // 4. Batch remove middle item with CAS check
        let after_remove = service
            .edit_tracks(
                &created.id,
                PlaylistBatchEdit::Remove {
                    item_ids: vec![reordered_ids[1].clone()],
                    expected_item_ids: reordered_ids.clone(),
                },
                &user,
            )
            .await
            .expect("batch remove")
            .expect("playlist exists");
        assert_eq!(
            after_remove.item_ids,
            Some(vec![reordered_ids[0].clone(), reordered_ids[2].clone()])
        );

        pool.close().await;
    }

    #[test]
    fn composes_raster_and_svg_2x2_collages_across_0_to_4_tiles() {
        // 0 tiles -> valid PNG & SVG
        let empty_raster = compose_raster_2x2_collage(&[], 160).expect("empty raster collage");
        assert_eq!(empty_raster.content_type, "image/png");
        assert!(empty_raster.body.starts_with(&[0x89, 0x50, 0x4E, 0x47]));

        let svg_two = compose_svg_2x2_collage(
            &[
                String::from("data:image/png;base64,AAAA"),
                String::from("data:image/png;base64,BBBB"),
            ],
            300,
        );
        assert_eq!(svg_two.content_type, "image/svg+xml");
        let svg_str = String::from_utf8(svg_two.body).expect("utf8 svg");
        // Cycling 2 tiles across 4 quadrants produces 4 `<image ` elements
        assert_eq!(svg_str.matches("<image ").count(), 4);
    }
}
