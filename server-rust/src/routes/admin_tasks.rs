//! # Admin Background Tasks & Schedules HTTP/SSE Routes (`routes::admin_tasks`)
//!
//! Ports `server/src/routes/admin/tasks.ts`:
//! - `GET /api/v1/admin/tasks`
//! - `DELETE /api/v1/admin/tasks/history`
//! - `GET /api/v1/admin/tasks/:task_id/logs`
//! - `POST /api/v1/admin/tasks`
//! - `POST /api/v1/admin/tasks/:task_id/pause`
//! - `POST /api/v1/admin/tasks/:task_id/resume`
//! - `POST /api/v1/admin/tasks/:task_id/cancel`
//! - `PATCH /api/v1/admin/tasks/:task_id/priority`
//! - `GET /api/v1/admin/tasks/schedules`
//! - `PUT /api/v1/admin/tasks/schedules`
//! - `DELETE /api/v1/admin/tasks/schedules/:type`
//! - `GET /api/v1/admin/tasks/events` & `GET /api/v1/admin/tasks/stream` (SSE)

use std::collections::HashMap;
use std::time::Duration;

use crate::error::ApiJson;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::{delete, get, patch, post};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::auth::{RequireAdmin, SessionStreamGuard, events::guarded_event_stream};
use crate::error::ServerError;
use crate::tasks::{Task, TaskError, TaskEvent, TaskType};

fn map_task_error(err: TaskError) -> ServerError {
    match err {
        TaskError::NotFound => ServerError::NotFound(err.to_string()),
        TaskError::Validation(msg) => ServerError::BadRequest(msg),
        TaskError::Conflict(msg) => ServerError::Conflict(msg),
        TaskError::Cancelled => ServerError::Conflict(String::from("Cancelled")),
        TaskError::ExecutionFailed(msg) => ServerError::Internal(msg),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnqueueTaskBody {
    #[serde(rename = "type")]
    pub task_type: TaskType,
    #[serde(default)]
    pub payload: Option<Value>,
    #[serde(default)]
    pub priority: Option<i32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PatchPriorityBody {
    pub priority: i32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutScheduleBody {
    #[serde(rename = "type")]
    pub task_type: TaskType,
    #[serde(default)]
    pub payload: Option<Value>,
    pub expression: String,
}

/// Builds the router for `/api/v1/admin/tasks/*`.
pub fn admin_tasks_routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/admin/tasks",
            get(list_tasks_handler).post(enqueue_task_handler),
        )
        .route("/api/v1/admin/tasks/history", delete(clear_history_handler))
        .route(
            "/api/v1/admin/tasks/:task_id/logs",
            get(get_task_logs_handler),
        )
        .route(
            "/api/v1/admin/tasks/:task_id/pause",
            post(pause_task_handler),
        )
        .route(
            "/api/v1/admin/tasks/:task_id/resume",
            post(resume_task_handler),
        )
        .route(
            "/api/v1/admin/tasks/:task_id/cancel",
            post(cancel_task_handler),
        )
        .route(
            "/api/v1/admin/tasks/:task_id/priority",
            patch(reprioritize_task_handler),
        )
        .route(
            "/api/v1/admin/tasks/schedules",
            get(list_schedules_handler).put(put_schedule_handler),
        )
        .route(
            "/api/v1/admin/tasks/schedules/:type",
            delete(delete_schedule_handler),
        )
        .route("/api/v1/admin/tasks/events", get(stream_task_events_handler))
        .route("/api/v1/admin/tasks/stream", get(stream_task_events_handler))
}

async fn list_tasks_handler(
    State(state): State<AppState>,
    _admin: RequireAdmin,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Response, ServerError> {
    let limit = match params.get("limit") {
        Some(raw) => Some(
            raw.parse::<usize>()
                .ok()
                .filter(|&v| (1..=500).contains(&v))
                .ok_or_else(|| ServerError::BadRequest(String::from("Invalid task list options")))?,
        ),
        None => None,
    };

    let include_terminal = match params.get("includeTerminal").map(String::as_str) {
        Some("true") => true,
        Some("false") | None => false,
        Some(_) => {
            return Err(ServerError::BadRequest(String::from(
                "Invalid task list options",
            )))
        }
    };

    let tasks = state
        .tasks()
        .list(limit, include_terminal)
        .await
        .map_err(map_task_error)?;
    let public_tasks: Vec<Value> = tasks.iter().map(Task::to_public_json).collect();

    Ok((StatusCode::OK, Json(json!({ "tasks": public_tasks }))).into_response())
}

async fn clear_history_handler(
    State(state): State<AppState>,
    _admin: RequireAdmin,
) -> Result<Response, ServerError> {
    let ids = state.tasks().clear_history().await;
    Ok((StatusCode::OK, Json(json!({ "ids": ids }))).into_response())
}

async fn get_task_logs_handler(
    State(state): State<AppState>,
    _admin: RequireAdmin,
    Path(task_id): Path<String>,
) -> Result<Response, ServerError> {
    let entries = state
        .tasks()
        .diagnostics(&task_id)
        .await
        .map_err(map_task_error)?;
    Ok((StatusCode::OK, Json(json!({ "entries": entries }))).into_response())
}

async fn enqueue_task_handler(
    State(state): State<AppState>,
    admin: RequireAdmin,
    ApiJson(body): ApiJson<EnqueueTaskBody>,
) -> Result<Response, ServerError> {
    let task = state
        .tasks()
        .enqueue(
            body.task_type,
            body.payload.unwrap_or_else(|| json!({})),
            &admin.user.id,
            body.priority,
        )
        .await
        .map_err(map_task_error)?;

    Ok((
        StatusCode::ACCEPTED,
        Json(json!({ "task": task.to_public_json() })),
    )
        .into_response())
}

async fn pause_task_handler(
    State(state): State<AppState>,
    _admin: RequireAdmin,
    Path(task_id): Path<String>,
) -> Result<Response, ServerError> {
    let task = state.tasks().pause(&task_id).await.map_err(map_task_error)?;
    Ok((StatusCode::OK, Json(json!({ "task": task.to_public_json() }))).into_response())
}

async fn resume_task_handler(
    State(state): State<AppState>,
    _admin: RequireAdmin,
    Path(task_id): Path<String>,
) -> Result<Response, ServerError> {
    let task = state
        .tasks()
        .resume(&task_id)
        .await
        .map_err(map_task_error)?;
    Ok((StatusCode::OK, Json(json!({ "task": task.to_public_json() }))).into_response())
}

async fn cancel_task_handler(
    State(state): State<AppState>,
    _admin: RequireAdmin,
    Path(task_id): Path<String>,
) -> Result<Response, ServerError> {
    let task = state
        .tasks()
        .cancel(&task_id)
        .await
        .map_err(map_task_error)?;
    Ok((StatusCode::OK, Json(json!({ "task": task.to_public_json() }))).into_response())
}

async fn reprioritize_task_handler(
    State(state): State<AppState>,
    _admin: RequireAdmin,
    Path(task_id): Path<String>,
    ApiJson(body): ApiJson<PatchPriorityBody>,
) -> Result<Response, ServerError> {
    let task = state
        .tasks()
        .reprioritize(&task_id, body.priority)
        .await
        .map_err(map_task_error)?;
    Ok((StatusCode::OK, Json(json!({ "task": task.to_public_json() }))).into_response())
}

async fn list_schedules_handler(
    State(state): State<AppState>,
    _admin: RequireAdmin,
) -> Result<Response, ServerError> {
    let schedules = state.tasks().list_schedules().await;
    Ok((StatusCode::OK, Json(json!({ "schedules": schedules }))).into_response())
}

async fn put_schedule_handler(
    State(state): State<AppState>,
    admin: RequireAdmin,
    ApiJson(body): ApiJson<PutScheduleBody>,
) -> Result<Response, ServerError> {
    let schedule = state
        .tasks()
        .set_schedule(
            body.task_type,
            body.payload.unwrap_or_else(|| json!({})),
            &body.expression,
            &admin.user.id,
        )
        .await
        .map_err(map_task_error)?;

    Ok((StatusCode::CREATED, Json(json!({ "schedule": schedule }))).into_response())
}

async fn delete_schedule_handler(
    State(state): State<AppState>,
    _admin: RequireAdmin,
    Path(type_raw): Path<String>,
) -> Result<Response, ServerError> {
    let Some(task_type) = TaskType::parse(&type_raw) else {
        return Err(ServerError::BadRequest(String::from("Unknown task type")));
    };
    state.tasks().remove_schedule(task_type).await.map_err(map_task_error)?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn stream_task_events_handler(
    State(state): State<AppState>,
    admin: RequireAdmin,
) -> Result<Response, ServerError> {
    let store = state
        .session_store()
        .cloned()
        .ok_or_else(|| ServerError::ServiceUnavailable("Session store unavailable".into()))?;
    let guard = SessionStreamGuard::new(store, admin.session_id, true);
    let initial_tasks: Vec<Value> = state
        .tasks()
        .list(Some(100), true)
        .await
        .unwrap_or_default()
        .iter()
        .map(Task::to_public_json)
        .collect();
    let schedules = state.tasks().list_schedules().await;
    let metrics = state.tasks().metrics();

    let snapshot_event = Event::default().event("tasks.snapshot").data(
        json!({
            "tasks": initial_tasks,
            "schedules": schedules,
            "metrics": metrics,
        })
        .to_string(),
    );

    let stream = guarded_event_stream(guard, snapshot_event, state.tasks().subscribe(), |_, ev| {
        let sse = match ev {
            TaskEvent::State(task) => Event::default()
                .event("task.state")
                .data(json!({ "task": task.to_public_json() }).to_string()),
            TaskEvent::Progress(task) => Event::default()
                .event("task.progress")
                .data(json!({ "task": task.to_public_json() }).to_string()),
            TaskEvent::HistoryCleared(ids) => Event::default()
                .event("history.cleared")
                .data(json!({ "ids": ids }).to_string()),
        };
        Some(sse)
    });

    Ok(Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(25)))
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, header};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    use crate::auth::{SESSION_COOKIE, events::SessionEvent};
    use crate::config::AppConfig;
    use crate::db::{DbPool, run_migrations};

    async fn next_event(body: &mut Body) -> Option<String> {
        tokio::time::timeout(Duration::from_secs(3), body.frame())
            .await
            .expect("admin task event stream stalled")
            .map(|frame| String::from_utf8(frame.unwrap().into_data().unwrap().to_vec()).unwrap())
    }

    #[tokio::test]
    async fn task_feeds_close_after_demotion_or_session_revocation() {
        let pool = DbPool::connect_memory().await.unwrap();
        run_migrations(&pool, None).await.unwrap();
        sqlx::raw_sql(
            "INSERT OR IGNORE INTO roles VALUES ('admin','Admin'), ('user','Listener');
             INSERT INTO users (id,username,password_hash,display_name,role,created_at,updated_at)
             VALUES ('alice','alice','unused','Alice','admin','now','now'),
                    ('bob','bob','unused','Bob','admin','now','now');",
        )
        .execute(pool.inner())
        .await
        .unwrap();
        let state = AppState::with_database_dispatch(AppConfig::default(), pool.clone(), false)
            .await
            .unwrap();
        state.tasks().initialize_tables().await;
        let sessions = state.session_store().unwrap();
        let alice = sessions.create_session("alice", false).await.unwrap();
        let bob = sessions.create_session("bob", false).await.unwrap();
        let router = admin_tasks_routes().with_state(state.clone());
        let connect = |path: &str, session_id: &str| {
            router.clone().oneshot(
                Request::get(path)
                    .header(header::COOKIE, format!("{SESSION_COOKIE}={session_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
        };
        let alice_response = connect("/api/v1/admin/tasks/events", &alice.id)
            .await
            .unwrap();
        let pending_snapshot = connect("/api/v1/admin/tasks/events", &alice.id)
            .await
            .unwrap();
        let bob_response = connect("/api/v1/admin/tasks/stream", &bob.id)
            .await
            .unwrap();
        assert_eq!(alice_response.status(), StatusCode::OK);
        assert_eq!(pending_snapshot.status(), StatusCode::OK);
        assert_eq!(bob_response.status(), StatusCode::OK);
        let (mut alice_feed, mut bob_feed) = (alice_response.into_body(), bob_response.into_body());
        for feed in [&mut alice_feed, &mut bob_feed] {
            assert!(
                next_event(feed)
                    .await
                    .unwrap()
                    .contains("event: tasks.snapshot")
            );
        }

        sqlx::query("UPDATE users SET role = 'user' WHERE id = 'alice'")
            .execute(pool.inner())
            .await
            .unwrap();
        sessions.events().publish(SessionEvent::UserUpdated {
            user_id: "alice".into(),
        });
        state.tasks().clear_history().await;
        assert!(next_event(&mut alice_feed).await.is_none());
        assert!(next_event(&mut pending_snapshot.into_body()).await.is_none());
        assert!(
            next_event(&mut bob_feed)
                .await
                .unwrap()
                .contains("event: history.cleared")
        );

        sessions.delete_session(Some(&bob.id)).await.unwrap();
        assert!(next_event(&mut bob_feed).await.is_none());
        state.tasks().close();
    }
}
