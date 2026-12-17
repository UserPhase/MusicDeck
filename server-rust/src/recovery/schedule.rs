use std::time::Duration;

use chrono::{DateTime, Utc};
use tokio::time::{self, MissedTickBehavior};
use tokio_util::sync::CancellationToken;

use super::RecoveryError;
use crate::AppState;

pub(crate) const DAILY_BACKUP_SETTING: &str = "recovery.backupDaily";

/// Checks the persisted daily policy immediately and once per minute until shutdown.
/// A backup already in progress finishes before the scheduler exits.
pub async fn run_daily_backups(state: AppState, shutdown: CancellationToken) {
    let mut checks = time::interval(Duration::from_secs(60));
    checks.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            biased;
            () = shutdown.cancelled() => return,
            _ = checks.tick() => {
                if let Err(error) = run_due_daily_backup(&state, Utc::now()).await {
                    tracing::warn!(%error, "Scheduled system backup failed; will retry on a later check");
                }
            }
        }
    }
}

pub(super) async fn run_due_daily_backup(
    state: &AppState,
    now: DateTime<Utc>,
) -> Result<(), RecoveryError> {
    if !state.config().database.is_persistent() {
        return Ok(());
    }
    // Use the same admission order as manual backup and restore, before the runtime gate.
    let Ok(reservation) = state.restore_state().try_acquire() else {
        return Ok(());
    };
    let _generation = state.runtime_read().await;
    if !state.runtime_ready() {
        return Ok(());
    }
    let Some(db) = state.db() else {
        return Ok(());
    };
    let daily: Option<String> =
        sqlx::query_scalar("SELECT value FROM server_settings WHERE key = ?")
            .bind(DAILY_BACKUP_SETTING)
            .fetch_optional(db.inner())
            .await
            .map_err(|error| {
                RecoveryError::new(format!("Could not read the backup policy: {error}"), 500)
            })?;
    if daily.as_deref().map(str::trim) != Some("true") {
        return Ok(());
    }

    let recovery = state.recovery_service();
    let cutoff = now - chrono::Duration::hours(24);
    let recent = recovery.list_backups().await.iter().any(|backup| {
        backup.kind == "system"
            && DateTime::parse_from_rfc3339(&backup.created_at)
                .is_ok_and(|created| created > cutoff)
    });
    if !recent {
        recovery
            .capture_archive_guarded("system", &reservation)
            .await?;
    }
    Ok(())
}
