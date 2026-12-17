//! # Background Task Manager, Process Runner & Schedulers (`tasks`)
//!
//! Exports [`ProcessRunner`], [`DefaultProcessRunner`], [`ProcessOptions`],
//! [`ProcessExecutionResult`], [`TaskManager`], [`Task`], [`TaskType`],
//! [`TaskStatus`], [`TaskProgress`], [`TaskRunContext`], [`TaskDefinition`],
//! [`ScannerScheduler`], and the built-in task runners.

pub mod manager;
pub mod process_runner;
mod process_tree;
pub mod scheduler;

pub use manager::{
    DEFAULT_CRON_TICK_INTERVAL_MS, FiveFieldCron, MAX_LOGS_PER_TASK, MAX_TASK_PAYLOAD_BYTES,
    MAX_TERMINAL_HISTORY, MediaStreamGuard, Task, TaskDefinition, TaskError, TaskEvent,
    TaskLogEntry, TaskManager, TaskMetrics, TaskProgress, TaskProgressPatch, TaskRunContext,
    TaskSchedule, TaskStatus, TaskType, validate_five_field_cron,
};
pub use process_runner::{
    DefaultProcessRunner, MAX_CAPTURE_BYTES_PER_STREAM, MAX_PARTIAL_LINE_BYTES, ProcessError,
    ProcessExecutionResult, ProcessOptions, ProcessRunner, StreamCallback, append_bounded,
};
pub use scheduler::{
    CronValidation, LAST_SCAN_SETTING_KEY, LIBRARY_SCAN_BATCH_SIZE, LibraryScanRunner,
    NewReleaseScannerRunner, SCAN_SCHEDULE_SETTING_KEY, ScanRunRecord, ScanRunStatus, ScanTrigger,
    ScannerScheduleStatus, ScannerScheduler, SonicAnalysisRunner, SpotdlRunner,
    enqueue_release_scan, validate_scan_schedule,
};

#[cfg(test)]
mod tests {
    mod spotdl;

    use std::sync::Arc;
    use std::time::Duration;

    use chrono::{TimeZone, Utc};
    use serde_json::{Value, json};

    use super::*;
    use crate::acquisition::{
        AcquisitionCreateOptions, AcquisitionJobStatus, AcquisitionService,
        SpotifyPlaylistImportService,
    };
    use crate::auth::{UserRecord, UserRole};
    use crate::db::{DbPool, run_migrations};

    struct NoopTaskRunner;

    #[async_trait::async_trait]
    impl TaskDefinition for NoopTaskRunner {
        fn validate(&self, payload: &Value) -> bool {
            payload.is_object()
        }

        async fn run(&self, _payload: Value, context: TaskRunContext) -> Result<(), TaskError> {
            context.checkpoint().await?;
            context
                .report(TaskProgressPatch {
                    percent: Some(50.0),
                    items_processed: Some(5),
                    total_items: Some(Some(10)),
                    message: Some(Some(String::from("Halfway done"))),
                    ..TaskProgressPatch::default()
                })
                .await;
            Ok(())
        }
    }

    struct FailingProcessRunner;

    #[tokio::test]
    async fn library_index_task_fails_when_all_enabled_providers_return_503() {
        use crate::config::{JellyfinConfig, NavidromeConfig};
        use crate::providers::{BackendRegistry, JellyfinClient, NavidromeClient, RegisteredProvider};
        use axum::{Json, Router, http::StatusCode, routing::get};
        use std::sync::atomic::{AtomicBool, Ordering};

        let jellyfin_offline = Arc::new(AtomicBool::new(true));
        let jellyfin_response = jellyfin_offline.clone();
        let upstream = Router::new()
            .route(
                "/rest/getAlbumList2.view",
                get(|| async { StatusCode::SERVICE_UNAVAILABLE }),
            )
            .route(
                "/Items",
                get(move || {
                    let offline = jellyfin_response.load(Ordering::Acquire);
                    async move {
                        if offline {
                            Err(StatusCode::SERVICE_UNAVAILABLE)
                        } else {
                            Ok(Json(json!({ "Items": [], "TotalRecordCount": 0 })))
                        }
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
        let backends = BackendRegistry::new(vec![
            RegisteredProvider {
                connection_id: "nav".into(),
                provider_type: "navidrome".into(),
                name: "Navidrome".into(),
                enabled: true,
                provider: Arc::new(
                    NavidromeClient::new(NavidromeConfig {
                        url: url.clone(),
                        username: "fixture".into(),
                        password: "fixture".into(),
                    })
                    .unwrap(),
                ),
            },
            RegisteredProvider {
                connection_id: "jelly".into(),
                provider_type: "jellyfin".into(),
                name: "Jellyfin".into(),
                enabled: true,
                provider: Arc::new(
                    JellyfinClient::new(JellyfinConfig {
                        url,
                        api_key: "fixture".into(),
                    })
                    .unwrap(),
                ),
            },
        ]);
        let pool = DbPool::connect_memory().await.unwrap();
        run_migrations(&pool, None).await.unwrap();
        let manager = TaskManager::new(Some(pool.clone()));
        manager.initialize_tables().await;
        manager.register(
            TaskType::LibraryScan,
            Arc::new(LibraryScanRunner::new(Some(pool), backends)),
        );
        let run = || async {
            let task = manager
                .enqueue(TaskType::LibraryScan, json!({}), "admin", None)
                .await
                .unwrap();
            manager
                .wait_for_settlement(&task.id, Duration::from_secs(5))
                .await
                .unwrap()
        };

        let failed = run().await;
        assert_eq!(failed.state, TaskStatus::Failed);
        assert!(
            failed
                .error
                .as_deref()
                .unwrap()
                .contains("every enabled media server failed")
        );
        assert!(failed.progress.percent < 100.0);

        jellyfin_offline.store(false, Ordering::Release);
        let recovered = run().await;
        assert_eq!(recovered.state, TaskStatus::Finished);
        assert_eq!(recovered.progress.items_processed, 0);
        manager.close();
        server.abort();
    }

    #[tokio::test]
    async fn shutdown_cancels_spotdl_workers_and_leaves_them_eligible_for_restart_recovery() {
        use tokio::sync::Notify;

        struct ShutdownProbe(Arc<Notify>);
        #[async_trait::async_trait]
        impl TaskDefinition for ShutdownProbe {
            fn validate(&self, payload: &Value) -> bool {
                payload.is_object()
            }

            async fn run(&self, _: Value, context: TaskRunContext) -> Result<(), TaskError> {
                self.0.notify_one();
                context.cancel_token().cancelled().await;
                Err(TaskError::Cancelled)
            }
        }

        let db = DbPool::connect_memory().await.unwrap();
        run_migrations(&db, None).await.unwrap();
        let tasks = TaskManager::new(Some(db.clone()));
        tasks.initialize_tables().await;
        let running = Arc::new(Notify::new());
        tasks.register(
            TaskType::SpotdlDownload,
            Arc::new(ShutdownProbe(running.clone())),
        );
        let task = tasks
            .enqueue(TaskType::SpotdlDownload, json!({}), "admin", None)
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(3), running.notified())
            .await
            .unwrap();

        tasks.shutdown(Duration::from_secs(2)).await;
        assert!(!tasks.is_executing(&task.id));
        assert_eq!(
            tasks.get(&task.id).await.unwrap().state,
            TaskStatus::Processing
        );

        let restarted = TaskManager::new(Some(db));
        restarted.recover_interrupted_tasks().await;
        let recovered = restarted.get(&task.id).await.unwrap();
        assert_eq!(recovered.state, TaskStatus::Failed);
        assert_eq!(
            recovered.error.as_deref(),
            Some("Task was interrupted by a server restart")
        );
        restarted.close();
    }

    #[async_trait::async_trait]
    impl ProcessRunner for FailingProcessRunner {
        async fn run(
            &self,
            _command: &str,
            _args: &[String],
            _options: ProcessOptions,
        ) -> Result<ProcessExecutionResult, ProcessError> {
            Ok(ProcessExecutionResult {
                exit_code: Some(1),
                stdout: String::new(),
                stderr: String::from("AudioProviderError: no results found for track"),
                signal: None,
            })
        }
    }

    async fn seed_test_user(pool: &DbPool) {
        sqlx::raw_sql(
            r"
            INSERT OR IGNORE INTO roles VALUES ('user', 'Listener'), ('admin', 'Admin');
            INSERT OR IGNORE INTO users (
                id, username, password_hash, display_name, role, disabled,
                external_playback_enabled, created_at, updated_at
            )
            VALUES (
                'alice', 'alice', 'hash', 'Alice', 'user', 0,
                1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
            );
            ",
        )
        .execute(pool.inner())
        .await
        .expect("seed user alice");
    }

    #[test]
    fn validates_five_field_cron_and_bounded_stream_buffers() {
        assert!(validate_five_field_cron("30 2 * * *").is_ok());
        assert!(validate_five_field_cron("*/15 * * * 1-5").is_ok());
        assert!(validate_five_field_cron("0 0 0 * * *").is_err()); // 6 fields rejected
        assert!(validate_five_field_cron("99 * * * *").is_err());

        let cron = FiveFieldCron::parse("*/15 2 * * 1-5").expect("parse cron");
        let matching = Utc.with_ymd_and_hms(2026, 11, 6, 2, 30, 0).unwrap(); // Friday
        let non_matching = Utc.with_ymd_and_hms(2026, 11, 6, 3, 30, 0).unwrap();
        assert!(cron.matches_datetime(matching));
        assert!(!cron.matches_datetime(non_matching));
        let next = cron.next_after(matching).expect("next occurrence");
        assert_eq!(next, Utc.with_ymd_and_hms(2026, 11, 6, 2, 45, 0).unwrap());

        assert_eq!(
            validate_scan_schedule(Some("disabled")),
            CronValidation::Valid(None)
        );
        assert_eq!(
            validate_scan_schedule(Some("17 * * * *")),
            CronValidation::Valid(Some(String::from("17 * * * *")))
        );

        let sched = ScannerScheduler::new(None);
        let st = sched.apply(Some("17 * * * *"));
        assert!(st.enabled);
        assert!(st.next_run_at.is_some());

        let mut buf = b"hello ".to_vec();
        append_bounded(&mut buf, b"world!", 8);
        assert_eq!(&buf, b"o world!");
    }

    #[tokio::test]
    async fn recovers_interrupted_tasks_and_executes_queued_jobs_to_completion() {
        let pool = DbPool::connect_memory().await.expect("open memory db");
        run_migrations(&pool, None).await.expect("run migrations");

        let manager = TaskManager::new(Some(pool.clone()));
        manager.initialize_tables().await;

        // Seed an orphaned PROCESSING task from a prior server run
        sqlx::raw_sql(
            r#"
            INSERT INTO background_tasks (
                id, type, state, priority, payload_json, progress_json,
                created_by, created_at, updated_at
            )
            VALUES (
                'orphan_1', 'LIBRARY_SCAN', 'PROCESSING', 200, '{}',
                '{"percent":20,"itemsProcessed":1,"totalItems":5,"memoryBytes":1000,"message":null}',
                'admin', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
            );
            "#,
        )
        .execute(pool.inner())
        .await
        .expect("insert orphan task");

        manager.recover_interrupted_tasks().await;

        let recovered = manager.get("orphan_1").await.expect("get orphan_1");
        assert_eq!(recovered.state, TaskStatus::Failed);
        assert_eq!(
            recovered.error.as_deref(),
            Some("Task was interrupted by a server restart")
        );

        manager.register(TaskType::LibraryScan, Arc::new(NoopTaskRunner));
        let queued = manager
            .enqueue(TaskType::LibraryScan, json!({}), "admin", Some(250))
            .await
            .expect("enqueue library scan");

        let finished = manager
            .wait_for_settlement(&queued.id, Duration::from_secs(2))
            .await
            .expect("settle library scan");
        assert_eq!(finished.state, TaskStatus::Finished);
        assert_eq!(finished.progress.percent, 100.0);

        let logs = manager.diagnostics(&queued.id).await.expect("diagnostics");
        assert!(!logs.is_empty());

        manager.close();
        pool.close().await;
    }

    #[tokio::test]
    async fn a_failed_queue_select_retries_without_another_enqueue() {
        let pool = DbPool::connect_memory().await.unwrap();
        run_migrations(&pool, None).await.unwrap();
        let manager = TaskManager::new_with_dispatch(Some(pool.clone()), false);
        manager.initialize_tables().await;
        manager.register(TaskType::LibraryScan, Arc::new(NoopTaskRunner));
        let job = manager
            .enqueue(TaskType::LibraryScan, json!({}), "admin", None)
            .await
            .unwrap();
        sqlx::query("ALTER TABLE background_tasks RENAME TO unavailable_tasks")
            .execute(pool.inner())
            .await
            .unwrap();

        manager.enable_dispatch();
        tokio::time::timeout(Duration::from_secs(2), manager.pump_query_failed.notified())
            .await
            .expect("the first SELECT fails");
        sqlx::query("ALTER TABLE unavailable_tasks RENAME TO background_tasks")
            .execute(pool.inner())
            .await
            .unwrap();

        let finished = manager
            .wait_for_settlement(&job.id, Duration::from_secs(3))
            .await
            .unwrap();
        assert_eq!(finished.state, TaskStatus::Finished);
        manager.close();
    }

    #[tokio::test]
    async fn dispatch_claims_once_and_retries_failed_completion_without_rerunning() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct CountingRunner(AtomicUsize, tokio::sync::Notify);
        #[async_trait::async_trait]
        impl TaskDefinition for CountingRunner {
            fn validate(&self, payload: &Value) -> bool {
                payload.is_object()
            }
            async fn run(&self, _: Value, _: TaskRunContext) -> Result<(), TaskError> {
                self.0.fetch_add(1, Ordering::AcqRel);
                self.1.notify_one();
                Ok(())
            }
        }

        let pool = DbPool::connect_memory().await.unwrap();
        run_migrations(&pool, None).await.unwrap();
        let first = TaskManager::new_with_dispatch(Some(pool.clone()), false);
        let second = TaskManager::new_with_dispatch(Some(pool.clone()), false);
        first.initialize_tables().await;
        let runner = Arc::new(CountingRunner(
            AtomicUsize::new(0),
            tokio::sync::Notify::new(),
        ));
        first.register(TaskType::LibraryScan, runner.clone());
        second.register(TaskType::LibraryScan, runner.clone());
        let task = first
            .enqueue(TaskType::LibraryScan, json!({}), "admin", None)
            .await
            .unwrap();
        sqlx::query(
            "CREATE TRIGGER fail_finish BEFORE UPDATE ON background_tasks
                     WHEN NEW.state='FINISHED' BEGIN SELECT RAISE(ABORT, 'transient fixture'); END",
        )
        .execute(pool.inner())
        .await
        .unwrap();

        first.enable_dispatch();
        second.enable_dispatch();
        tokio::time::timeout(Duration::from_secs(2), runner.1.notified())
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(250)).await;
        assert_eq!(
            first.get(&task.id).await.unwrap().state,
            TaskStatus::Processing
        );
        assert_eq!(runner.0.load(Ordering::Acquire), 1);

        sqlx::query("DROP TRIGGER fail_finish")
            .execute(pool.inner())
            .await
            .unwrap();
        let finished = first
            .wait_for_settlement(&task.id, Duration::from_secs(3))
            .await
            .unwrap();
        assert_eq!(finished.state, TaskStatus::Finished);
        assert_eq!(runner.0.load(Ordering::Acquire), 1);
        first.close();
        second.close();
    }

    #[tokio::test]
    async fn spotdl_runner_executes_valid_acquisition_and_playlist_jobs_and_rejects_missing_ids() {
        let pool = DbPool::connect_memory().await.expect("open memory db");
        run_migrations(&pool, None).await.expect("run migrations");
        seed_test_user(&pool).await;

        let music_root = tempfile::tempdir().expect("shared music root");
        let staging = tempfile::tempdir().expect("SpotDL staging root");
        let (spotify_imports, acquisitions, navidrome, _) = spotdl::import_fixture(
            pool.clone(),
            music_root.path(),
            spotdl::NavidromeResult::Success,
        )
        .await;
        let manager = TaskManager::new(Some(pool.clone()));
        manager.initialize_tables().await;

        let runner: Arc<dyn TaskDefinition> = Arc::new(
            SpotdlRunner::with_services(
                Some(pool.clone()),
                acquisitions.clone(),
                spotify_imports.clone(),
            )
            .with_downloader(Arc::new(
                crate::acquisition::SpotDLDownloaderAdapter::with_runner(Arc::new(
                    spotdl::SuccessfulProcessRunner,
                )),
            ))
            .with_output_dir(staging.path()),
        );
        manager.register(TaskType::SpotdlDownload, Arc::clone(&runner));
        manager.register(TaskType::SpotdlImport, Arc::clone(&runner));

        // 1. Valid acquisition job executes payload and updates SQLite to completed
        let acq_job = acquisitions
            .create_job(
                AcquisitionCreateOptions {
                    user_id: String::from("alice"),
                    track_id: Some(String::from(
                        "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
                    )),
                    ..AcquisitionCreateOptions::default()
                },
                None,
            )
            .await
            .expect("create acquisition job");
        assert_eq!(acq_job.status, AcquisitionJobStatus::Queued);

        let dl_task = manager
            .enqueue(
                TaskType::SpotdlDownload,
                json!({ "kind": "acquisition", "jobId": acq_job.id }),
                "alice",
                None,
            )
            .await
            .expect("enqueue spotdl download");

        let settled_dl = manager
            .wait_for_settlement(&dl_task.id, Duration::from_secs(3))
            .await
            .expect("settle spotdl download");
        assert_eq!(settled_dl.state, TaskStatus::Finished);
        assert_eq!(settled_dl.progress.percent, 100.0);

        let completed_acq = acquisitions
            .get_job(&acq_job.id, "alice", false)
            .await
            .expect("load completed acquisition job");
        assert_eq!(completed_acq.status, AcquisitionJobStatus::Completed);
        let files = completed_acq.files.unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].provider_track_id.as_deref(), Some("nav-First"));
        let first_path = music_root.path().join(spotdl::fixture_path("First"));
        assert_eq!(
            std::fs::canonicalize(&files[0].path).unwrap(),
            std::fs::canonicalize(&first_path).unwrap()
        );
        let first_file = std::fs::read(&first_path).unwrap();
        assert_eq!(first_file.len(), 364);
        assert!(std::fs::read_dir(staging.path()).unwrap().next().is_none());

        // 2. Valid playlist import job executes payload and updates SQLite to completed
        let user_rec = UserRecord {
            id: String::from("alice"),
            username: String::from("alice"),
            display_name: String::from("Alice"),
            role: UserRole::User,
            avatar_ref: None,
            avatar_url: None,
            disabled: false,
            is_master_admin: false,
            external_search_enabled: true,
            external_playback_enabled: true,
            last_login_at: None,
            last_playback_at: None,
            created_at: String::from("2026-01-01T00:00:00Z"),
            updated_at: String::from("2026-01-01T00:00:00Z"),
        };
        let import_job = spotify_imports
            .start(
                "https://open.spotify.com/playlist/37i9dQZF1DXdLEN7aqioXM",
                &user_rec,
                None,
            )
            .await
            .expect("start playlist import");
        assert_eq!(import_job.status, "queued");

        let imp_task = manager
            .enqueue(
                TaskType::SpotdlImport,
                json!({ "kind": "playlist", "jobId": import_job.id }),
                "alice",
                None,
            )
            .await
            .expect("enqueue spotdl import");

        let settled_imp = manager
            .wait_for_settlement(&imp_task.id, Duration::from_secs(3))
            .await
            .expect("settle spotdl import");
        assert_eq!(
            settled_imp.state,
            TaskStatus::Finished,
            "{:?}",
            settled_imp.error
        );

        let completed_imp = spotify_imports
            .get(&import_job.id, "alice")
            .await
            .expect("load completed playlist import");
        assert_eq!(completed_imp.status, "completed");
        assert_eq!(completed_imp.stage, "completed");
        assert_eq!(completed_imp.imported_count, Some(3));
        assert_eq!(completed_imp.failed_count, Some(0));
        assert!(!staging.path().join(&import_job.id).exists());
        let local_playlist_id = completed_imp.playlist_id.expect("MusicDeck playlist ID");
        let playlist: (String, String) =
            sqlx::query_as("SELECT owner_user_id, source_playlist_id FROM playlists WHERE id = ?")
                .bind(&local_playlist_id)
                .fetch_one(pool.inner())
                .await
                .unwrap();
        assert_eq!(playlist, ("alice".into(), "nav-playlist".into()));
        let track_ids: Vec<String> = sqlx::query_scalar(
            "SELECT provider_track_id FROM playlist_items
             WHERE playlist_id = ? AND library_track_id IS NOT NULL ORDER BY position",
        )
        .bind(&local_playlist_id)
        .fetch_all(pool.inner())
        .await
        .unwrap();
        assert_eq!(track_ids, ["nav-Second", "nav-First", "nav-Second"]);
        for entry in completed_imp.manifest.unwrap() {
            assert_eq!(
                entry.status,
                crate::acquisition::ImportEntryStatus::Completed
            );
            let path = entry.library_path.unwrap();
            assert_eq!(path, spotdl::fixture_path(&entry.source.title));
            assert!(music_root.path().join(path).is_file());
        }
        assert_eq!(std::fs::read(&first_path).unwrap(), first_file);
        assert_eq!(
            std::fs::read_dir(first_path.parent().unwrap())
                .unwrap()
                .count(),
            2
        );
        assert!(!music_root.path().join("Spotify Imports").exists());

        let alternate = acquisitions
            .create_job(
                AcquisitionCreateOptions {
                    user_id: "alice".into(),
                    track_id: Some(format!(
                        "https://open.spotify.com/track/{}",
                        spotdl::ALTERNATE_RECORDING
                    )),
                    ..AcquisitionCreateOptions::default()
                },
                None,
            )
            .await
            .expect("create acquisition for a different recording with the same title");
        let alternate_task = manager
            .enqueue(
                TaskType::SpotdlDownload,
                json!({ "kind": "acquisition", "jobId": alternate.id }),
                "alice",
                None,
            )
            .await
            .unwrap();
        let settled = manager
            .wait_for_settlement(&alternate_task.id, Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(settled.state, TaskStatus::Finished, "{:?}", settled.error);
        let alternate = acquisitions
            .get_job(&alternate.id, "alice", false)
            .await
            .unwrap();
        assert_eq!(alternate.status, AcquisitionJobStatus::Completed);
        let alternate_files = alternate.files.unwrap();
        let alternate_path = music_root
            .path()
            .join(spotdl::fixture_path("First [Differen]"));
        assert_eq!(
            std::fs::canonicalize(&alternate_files[0].path).unwrap(),
            std::fs::canonicalize(&alternate_path).unwrap()
        );
        assert_eq!(
            alternate_files[0].provider_track_id.as_deref(),
            Some("nav-First [Differen]")
        );
        assert_eq!(std::fs::read(alternate_path).unwrap()[44], 3);
        assert_eq!(std::fs::read(&first_path).unwrap(), first_file);
        assert_eq!(
            std::fs::read_dir(first_path.parent().unwrap())
                .unwrap()
                .count(),
            3
        );
        navidrome.abort();

        // 3. Non-existent job IDs fail with TaskError::NotFound instead of marking success
        let missing_acq_task = manager
            .enqueue(
                TaskType::SpotdlDownload,
                json!({ "kind": "acquisition", "jobId": "acq_nonexistent_id" }),
                "alice",
                None,
            )
            .await
            .expect("enqueue missing acquisition task");

        let settled_missing_acq = manager
            .wait_for_settlement(&missing_acq_task.id, Duration::from_secs(2))
            .await
            .expect("settle missing acquisition task");
        assert_eq!(settled_missing_acq.state, TaskStatus::Failed);
        assert_eq!(
            settled_missing_acq.error.as_deref(),
            Some(TaskError::NotFound.to_string().as_str())
        );

        let missing_pl_task = manager
            .enqueue(
                TaskType::SpotdlImport,
                json!({ "kind": "playlist", "jobId": "spimp_nonexistent_id" }),
                "alice",
                None,
            )
            .await
            .expect("enqueue missing playlist task");

        let settled_missing_pl = manager
            .wait_for_settlement(&missing_pl_task.id, Duration::from_secs(2))
            .await
            .expect("settle missing playlist task");
        assert_eq!(settled_missing_pl.state, TaskStatus::Failed);
        assert_eq!(
            settled_missing_pl.error.as_deref(),
            Some(TaskError::NotFound.to_string().as_str())
        );

        manager.close();
        pool.close().await;
    }

    #[tokio::test]
    async fn runner_execution_errors_mark_job_and_task_failed_with_exact_error_message() {
        let pool = DbPool::connect_memory().await.expect("open memory db");
        run_migrations(&pool, None).await.expect("run migrations");
        seed_test_user(&pool).await;

        let acquisitions = AcquisitionService::new(Some(pool.clone()));
        let manager = TaskManager::new(Some(pool.clone()));
        manager.initialize_tables().await;

        let failing_runner = Arc::new(SpotdlRunner::with_runner(Arc::new(FailingProcessRunner)));
        manager.register(TaskType::SpotdlDownload, failing_runner);

        let job = acquisitions
            .create_job(
                AcquisitionCreateOptions {
                    user_id: String::from("alice"),
                    track_id: Some(String::from(
                        "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
                    )),
                    ..AcquisitionCreateOptions::default()
                },
                None,
            )
            .await
            .expect("create job");

        let task = manager
            .enqueue(
                TaskType::SpotdlDownload,
                json!({ "kind": "acquisition", "jobId": job.id }),
                "alice",
                None,
            )
            .await
            .expect("enqueue task");

        let settled = manager
            .wait_for_settlement(&task.id, Duration::from_secs(2))
            .await
            .expect("wait for failed task");
        assert_eq!(settled.state, TaskStatus::Failed);
        assert_eq!(
            settled.error.as_deref(),
            Some(
                "spotDL failed (no-match): The downloader could not match this recording to an audio source."
            )
        );

        let failed_job = acquisitions
            .get_job(&job.id, "alice", false)
            .await
            .expect("load failed acquisition job");
        assert_eq!(failed_job.status, AcquisitionJobStatus::Failed);
        assert_eq!(
            failed_job.error_message.as_deref(),
            Some(
                "spotDL failed (no-match): The downloader could not match this recording to an audio source."
            )
        );

        manager.close();
        pool.close().await;
    }

    #[tokio::test]
    async fn cron_scheduler_worker_automatically_dispatches_scheduled_tasks_and_recovers_from_clock_skew()
     {
        let pool = DbPool::connect_memory().await.expect("open memory db");
        run_migrations(&pool, None).await.expect("run migrations");

        let manager =
            TaskManager::new(Some(pool.clone())).with_cron_tick_interval(Duration::from_millis(25));
        manager.initialize_tables().await;
        manager.register(TaskType::LibraryScan, Arc::new(NoopTaskRunner));

        // 1. Active Tokio interval worker automatically triggers a due("* * * * *") schedule
        let schedule = manager
            .set_schedule(TaskType::LibraryScan, json!({}), "* * * * *", "admin")
            .await
            .expect("configure every-minute schedule");
        assert!(schedule.enabled);

        let mut scheduled_tasks = Vec::new();
        for _ in 0..40 {
            let all = manager.list(Some(50), true).await.expect("list tasks");
            if all
                .iter()
                .any(|t| t.task_type == TaskType::LibraryScan && t.state == TaskStatus::Finished)
            {
                scheduled_tasks = all;
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }

        assert_eq!(
            scheduled_tasks.len(),
            1,
            "expected cron worker to automatically enqueue and complete 1 scheduled task"
        );
        assert_eq!(scheduled_tasks[0].state, TaskStatus::Finished);

        // 2. Deterministic timestamp evaluation & backward clock skew recovery
        manager
            .remove_schedule(TaskType::LibraryScan)
            .await
            .unwrap();
        manager.clear_history().await;

        manager.register(TaskType::NewReleasesScan, Arc::new(NoopTaskRunner));
        manager
            .set_schedule(
                TaskType::NewReleasesScan,
                json!({}),
                "15 4 * * *",
                "system:cron",
            )
            .await
            .expect("set 04:15 schedule");

        let t_before = Utc.with_ymd_and_hms(2026, 11, 6, 4, 14, 0).unwrap();
        let t_due = Utc.with_ymd_and_hms(2026, 11, 6, 4, 15, 0).unwrap();
        let t_same_min = Utc.with_ymd_and_hms(2026, 11, 6, 4, 15, 45).unwrap();
        let t_skew_back = Utc.with_ymd_and_hms(2026, 11, 5, 4, 15, 0).unwrap();

        assert_eq!(manager.evaluate_schedules_at(t_before).await, 0);
        assert_eq!(manager.evaluate_schedules_at(t_due).await, 1);
        // Same minute slot must not double-enqueue
        assert_eq!(manager.evaluate_schedules_at(t_same_min).await, 0);

        // Wait for the dispatched task to settle before testing clock-skew recovery
        let tasks_after_due = manager.list(Some(50), true).await.expect("list tasks");
        for t in &tasks_after_due {
            let _ = manager
                .wait_for_settlement(&t.id, Duration::from_secs(2))
                .await;
        }

        // Backward clock skew resets future slot markers and allows the new due slot to fire
        assert_eq!(manager.evaluate_schedules_at(t_skew_back).await, 1);

        manager.close();
        pool.close().await;
    }
}
