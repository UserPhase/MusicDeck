//! # Remote Control WebSocket & Google Cast Gateway HTTP Routes (`routes::remote_cast`)
//!
//! Complete Rust port of the HTTP/WebSocket handlers in `server/src/services/RemoteControlHub.ts`
//! and `server/src/routes/cast.ts`.

use std::collections::HashMap;
use std::future::Future;
use std::net::SocketAddr;
use std::time::Duration;

use crate::error::ApiJson;
use axum::Router;
use axum::body::Body;
use axum::extract::ws::{CloseFrame, Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Query, State};
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    ACCESS_CONTROL_EXPOSE_HEADERS, CACHE_CONTROL, HOST, ORIGIN, RANGE, REFERRER_POLICY,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json};
use chrono::Utc;
use futures_util::StreamExt;
use serde::Deserialize;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::auth::events::SessionStreamWatch;
use crate::auth::{AuthenticatedUser, SessionStreamGuard, extract_session_cookie};
use crate::cast::{CastError, CastLease, CastReceiverConnectionGuard, CastTicketRequest};
use crate::catalog::{LibraryItemType, LibraryService, SourceResolver};
use crate::config::AppConfig;
use crate::error::{ApiErrorBody, ApiErrorEnvelope, ServerError};
use crate::remote::{
    REGISTRATION_TIMEOUT_MS, REMOTE_WS_PATH, RemoteClientMessage, RemoteControlHub,
    RemoteSocketState,
};
use crate::services::privacy::{PrivacyBlockCode, PrivacyCategory, PrivacyError};
use crate::state::AppState;
use crate::streaming::{proxy_upstream_stream, send_error_response};
use crate::tasks::manager::MediaStreamGuard;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CastTokenQueryOrBody {
    token: String,
}

/// Registers `/api/v1/remote` and `/api/v1/cast/*` routes.
pub fn remote_and_cast_routes() -> Router<AppState> {
    Router::new()
        .route(REMOTE_WS_PATH, get(remote_ws_or_426_handler))
        .route(
            "/api/v1/cast/ticket",
            post(create_cast_ticket_handler).delete(delete_cast_ticket_handler),
        )
        .route(
            "/api/v1/cast/stream",
            get(cast_stream_handler).options(cast_stream_options_handler),
        )
}

// ============================================================================
// `/api/v1/remote` WebSocket Upgrade & Session Loop
// ============================================================================

// Axum drops the upgrade callback if the client disconnects before upgrading.
// Keep the slot owned by that callback and then by the live socket task.
struct RemoteConnection {
    hub: RemoteControlHub,
    id: String,
}

impl Drop for RemoteConnection {
    fn drop(&mut self) {
        self.hub.disconnect_client(&self.id);
    }
}

async fn remote_ws_or_426_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    ws_opt: Option<WebSocketUpgrade>,
) -> Response {
    // Plain HTTP GET without WebSocket upgrade returns `426 Upgrade Required`
    let Some(ws) = ws_opt else {
        return send_error_response(
            StatusCode::UPGRADE_REQUIRED,
            "Use a WebSocket connection",
            "UPGRADE_REQUIRED",
        );
    };

    // Same-origin clients may use a different hostname or LAN address for this server.
    let origin = headers
        .get(ORIGIN)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let config = state.config();
    let host = headers.get(HOST).and_then(|value| value.to_str().ok());
    if !is_allowed_remote_origin(origin, host, &config.network.public_url, config.cors_origin())
        && !is_local_dev_proxy(origin, host, &config, peer.map(|Extension(ConnectInfo(addr))| addr))
    {
        return send_error_response(
            StatusCode::FORBIDDEN,
            "Remote WebSocket origin is not allowed",
            "REMOTE_ORIGIN_FORBIDDEN",
        );
    }

    let Some(session_id) = extract_session_cookie(&headers) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let Some(store) = state.session_store().cloned() else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let user = match tokio::time::timeout(REMOTE_PONG_TIMEOUT, store.get_session_user_by_id(&session_id)).await {
        Ok(Ok(Some(user))) => user,
        Ok(Ok(None)) => return StatusCode::UNAUTHORIZED.into_response(),
        Ok(Err(error)) => {
            tracing::warn!(%error, "Remote session lookup failed");
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        Err(_) => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
    };

    let now_ms = current_epoch_ms();
    let hub = state.remote_hub().clone();
    let (conn_id, rx) = match hub.connect_client(&user.id, &session_id, now_ms) {
        Ok(pair) => pair,
        Err(_) => return StatusCode::TOO_MANY_REQUESTS.into_response(),
    };

    let connection = RemoteConnection { hub, id: conn_id };
    ws.max_message_size(1024 * 1024).on_upgrade(move |socket| {
        drive_remote_websocket(socket, connection, store, user.id, session_id, rx)
    })
}

fn is_allowed_remote_origin(
    origin: &str,
    host: Option<&str>,
    public_url: &str,
    cors_origin: &str,
) -> bool {
    let Ok(parsed_origin) = Url::parse(origin) else {
        return false;
    };
    if !matches!(parsed_origin.scheme(), "http" | "https")
        || parsed_origin.path() != "/"
        || parsed_origin.query().is_some()
        || parsed_origin.fragment().is_some()
        || !parsed_origin.username().is_empty()
        || parsed_origin.password().is_some()
    {
        return false;
    }
    let public_url = Url::parse(public_url).ok();
    let cors_origin = Url::parse(cors_origin).ok();
    if [public_url.as_ref(), cors_origin.as_ref()]
        .into_iter()
        .flatten()
        .any(|allowed| allowed.origin() == parsed_origin.origin())
    {
        return true;
    }
    // Host is the authority the browser connected to. Forwarded host/proto headers
    // cannot expand the origin allowlist. Match the configured public scheme too.
    host.zip(public_url.as_ref()).is_some_and(|(host, public)| {
        public.scheme() == parsed_origin.scheme()
            && host.parse::<http::uri::Authority>().is_ok()
            && !host.contains('@')
            && Url::parse(&format!("{}://{host}", public.scheme()))
                .is_ok_and(|target| target.origin() == parsed_origin.origin())
    })
}

fn is_local_dev_proxy(
    origin: &str,
    host: Option<&str>,
    config: &AppConfig,
    peer: Option<SocketAddr>,
) -> bool {
    // CRA's proxy target in webapp/package.json is 127.0.0.1:4534.
    // On WebSocket upgrades it rewrites Host to the backend and preserves the browser's Origin.
    !config.is_production
        && config.network.host.is_loopback()
        && peer.is_some_and(|addr| addr.ip().is_loopback())
        && matches!(origin, "http://localhost:3000" | "http://127.0.0.1:3000")
        && host.is_some_and(|host| host == format!("127.0.0.1:{}", config.network.port))
}

const REMOTE_PING_INTERVAL: Duration = Duration::from_secs(15);
const REMOTE_PONG_TIMEOUT: Duration = Duration::from_secs(5);
const REMOTE_WRITE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Default)]
struct RemoteHeartbeat {
    ping_id: u64,
    deadline: Option<tokio::time::Instant>,
}

impl RemoteHeartbeat {
    fn sent_ping(&mut self, now: tokio::time::Instant) {
        self.ping_id = self.ping_id.wrapping_add(1);
        self.deadline = Some(now + REMOTE_PONG_TIMEOUT);
    }

    fn accept_pong(&mut self, data: &[u8], now: tokio::time::Instant) {
        if self.deadline.is_some_and(|deadline| now < deadline)
            && data == self.ping_id.to_be_bytes()
        {
            self.deadline = None;
        }
    }
}

async fn send_remote_frame(socket: &mut WebSocket, frame: WsMessage) -> bool {
    matches!(
        tokio::time::timeout(REMOTE_WRITE_TIMEOUT, socket.send(frame)).await,
        Ok(Ok(()))
    )
}

async fn stop_revoked_output(socket: &mut WebSocket, hub: &RemoteControlHub, user_id: &str, conn_id: &str) {
    let stopped = tokio::time::timeout(REMOTE_WRITE_TIMEOUT, async {
        if !send_remote_frame(socket, WsMessage::Text(r#"{"type":"SESSION_REVOKED"}"#.into())).await {
            return false;
        }
        while let Some(Ok(frame)) = socket.recv().await {
            match frame {
                WsMessage::Text(text) if serde_json::from_str::<serde_json::Value>(&text)
                    .is_ok_and(|value| value == serde_json::json!({ "type": "PLAYBACK_STOPPED" })) => return true,
                WsMessage::Close(_) => break,
                _ => {}
            }
        }
        false
    }).await;
    if stopped == Ok(true) {
        hub.confirm_revoked_output_stopped(user_id, conn_id);
    }
    send_remote_frame(socket, WsMessage::Close(Some(CloseFrame {
        code: 4001,
        reason: "Session revoked".into(),
    }))).await;
}

async fn drive_remote_websocket(
    mut socket: WebSocket,
    connection: RemoteConnection,
    store: crate::auth::SessionStore,
    user_id: String,
    session_id: String,
    mut outbound_rx: tokio::sync::mpsc::Receiver<std::sync::Arc<crate::remote::OutboundFrame>>,
) {
    let RemoteConnection { hub, id: conn_id } = &connection;
    let Some(mut disconnected) = hub.disconnect_signal(conn_id) else {
        return;
    };
    let Some(deadline_changed) = hub.deadline_signal(conn_id) else {
        return;
    };
    let reg_deadline = tokio::time::sleep(Duration::from_millis(REGISTRATION_TIMEOUT_MS));
    tokio::pin!(reg_deadline);
    let mut reg_checked = false;

    // The upgrade already validated the session. Let the device register before
    // the first periodic check can wait on session storage.
    let mut ping_ticker = tokio::time::interval_at(
        tokio::time::Instant::now() + REMOTE_PING_INTERVAL,
        REMOTE_PING_INTERVAL,
    );
    ping_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut heartbeat = RemoteHeartbeat::default();

    loop {
        let pong_deadline = heartbeat.deadline;
        let socket_state = *disconnected.borrow();
        if socket_state == RemoteSocketState::SessionRevoked {
            stop_revoked_output(&mut socket, hub, &user_id, conn_id).await;
            break;
        }
        if socket_state != RemoteSocketState::Open
            || pong_deadline.is_some_and(|deadline| tokio::time::Instant::now() >= deadline)
        {
            let (code, reason) = if socket_state == RemoteSocketState::Disconnected {
                (4002, "Device playback control revoked")
            } else {
                hub.disconnect_client(conn_id);
                (1011, "Device control heartbeat timed out")
            };
            send_remote_frame(
                &mut socket,
                WsMessage::Close(Some(CloseFrame {
                    code,
                    reason: reason.into(),
                })),
            )
            .await;
            break;
        }
        let operation_deadline = hub.operation_deadline(conn_id);
        tokio::select! {
            _ = disconnected.changed() => continue,
            () = deadline_changed.notified() => continue,
            () = async {
                if let Some(deadline) = pong_deadline {
                    tokio::time::sleep_until(deadline).await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => continue,
            () = async {
                if let Some(deadline) = operation_deadline {
                    tokio::time::sleep_until(deadline).await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => hub.expire_operations(conn_id, tokio::time::Instant::now()),
            () = &mut reg_deadline, if !reg_checked => {
                reg_checked = true;
                if !hub.is_registered(conn_id) {
                    send_remote_frame(&mut socket, WsMessage::Close(Some(CloseFrame {
                        code: 4000,
                        reason: "Registration timeout".into(),
                    }))).await;
                    break;
                }
            }
            _ = ping_ticker.tick() => {
                // Do not let a stalled session lookup keep an unreachable device online.
                let session = tokio::time::timeout(
                    REMOTE_PONG_TIMEOUT, store.get_session_user_by_id(&session_id)
                ).await;
                let close = match session {
                    Ok(Ok(Some(user))) if user.id == user_id => None,
                    Ok(Ok(_)) => Some((4001, "Session expired")),
                    _ => Some((1011, "Session storage temporarily unavailable")),
                };
                if let Some((code, reason)) = close {
                    if code == 4001 {
                        hub.revoke_sessions(Some(&user_id), |session| session == session_id);
                        continue;
                    }
                    hub.disconnect_client(conn_id);
                    send_remote_frame(&mut socket, WsMessage::Close(Some(CloseFrame {
                        code,
                        reason: reason.into(),
                    }))).await;
                    break;
                }
                if heartbeat.deadline.is_some() { break; }
                heartbeat.sent_ping(tokio::time::Instant::now());
                if !send_remote_frame(&mut socket, WsMessage::Ping(heartbeat.ping_id.to_be_bytes().to_vec())).await {
                    break;
                }
                if hub.supports_control_watchdog(conn_id) && !send_remote_frame(&mut socket, WsMessage::Text(
                    serde_json::json!({ "type": "REMOTE_HEARTBEAT", "server_time": current_epoch_ms() }).to_string()
                )).await {
                    break;
                }
            }
            Some(payload) = outbound_rx.recv() => {
                if let Ok(text) = payload.to_text()
                    && !send_remote_frame(&mut socket, WsMessage::Text(text.to_string())).await
                {
                    break;
                }
            }
            inbound = socket.recv() => {
                let Some(Ok(msg)) = inbound else {
                    break;
                };
                match msg {
                    WsMessage::Close(_) => break,
                    WsMessage::Ping(data) => {
                        if !send_remote_frame(&mut socket, WsMessage::Pong(data)).await { break; }
                    }
                    WsMessage::Pong(data) => heartbeat.accept_pong(&data, tokio::time::Instant::now()),
                    WsMessage::Binary(_) => {
                        if !hub.consume_rate_token(conn_id, current_epoch_ms()) {
                            send_remote_frame(&mut socket, WsMessage::Close(Some(CloseFrame {
                                code: 4008,
                                reason: "Remote command rate exceeded".into(),
                            }))).await;
                            break;
                        }
                        let err_json = r#"{"type":"ERROR","message":"Binary messages are not supported"}"#;
                        if !send_remote_frame(&mut socket, WsMessage::Text(err_json.into())).await { break; }
                    }
                    WsMessage::Text(text) => {
                        if !hub.consume_rate_token(conn_id, current_epoch_ms()) {
                            send_remote_frame(&mut socket, WsMessage::Close(Some(CloseFrame {
                                code: 4008,
                                reason: "Remote command rate exceeded".into(),
                            }))).await;
                            break;
                        }

                        let Ok(raw_val) = serde_json::from_str::<serde_json::Value>(&text) else {
                            let err_json = r#"{"type":"ERROR","message":"Malformed remote JSON"}"#;
                            if !send_remote_frame(&mut socket, WsMessage::Text(err_json.into())).await { break; }
                            continue;
                        };

                        let request_id = raw_val.get("requestId").and_then(serde_json::Value::as_str)
                            .filter(|id| !id.is_empty() && id.len() <= 160).map(str::to_owned);
                        let Ok(parsed_msg) = serde_json::from_value::<RemoteClientMessage>(raw_val) else {
                            let error = serde_json::json!({
                                "type": "ERROR", "message": "Invalid remote message", "requestId": request_id,
                            });
                            if !send_remote_frame(&mut socket, WsMessage::Text(error.to_string())).await { break; }
                            continue;
                        };

                        hub.handle_message(conn_id, parsed_msg);
                    }
                }
            }
        }
    }
}

// ============================================================================
// Google Cast Ticket & Stream Proxy Handlers (`/api/v1/cast/*`)
// ============================================================================

fn apply_cast_cors_headers(headers: &mut HeaderMap) {
    headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    headers.insert(
        ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, HEAD, OPTIONS"),
    );
    headers.insert(
        ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Range"),
    );
    headers.insert(
        ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("Content-Range, Accept-Ranges, Content-Length"),
    );
    headers.insert(
        CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
}

fn map_cast_error(err: CastError, include_cast_cors: bool) -> Response {
    let (status, code, msg) = match err {
        CastError::Validation(m) => (StatusCode::BAD_REQUEST, "VALIDATION_ERROR", m),
        CastError::Unauthorized(m) => (StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED", m),
        CastError::Forbidden(m) => (StatusCode::FORBIDDEN, "FORBIDDEN", m),
        CastError::NotFound => (
            StatusCode::NOT_FOUND,
            "NOT_FOUND",
            String::from("Library track not found"),
        ),
        CastError::FormatUnknown => (
            StatusCode::UNPROCESSABLE_ENTITY,
            "CAST_FORMAT_UNKNOWN",
            err.to_string(),
        ),
        CastError::RateLimited(m) => (StatusCode::TOO_MANY_REQUESTS, "CAST_LIMIT", m),
    };

    let mut res = (
        status,
        Json(ApiErrorEnvelope {
            error: ApiErrorBody {
                request_id: crate::error::current_request_id(),
                code: String::from(code),
                message: msg,
            },
        }),
    )
        .into_response();

    if include_cast_cors {
        apply_cast_cors_headers(res.headers_mut());
    }
    res
}

/// `POST /api/v1/cast/ticket`
async fn create_cast_ticket_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    payload_res: Result<ApiJson<CastTicketRequest>, crate::error::ApiJsonRejection>,
) -> Response {
    let privacy_permit = match state.privacy().outbound_permit(PrivacyCategory::External) {
        Ok(permit) => permit,
        Err(PrivacyError::Blocked(code)) => {
            return cast_privacy_response(code, false);
        }
        Err(error) => return ServerError::Internal(error.to_string()).into_response(),
    };

    let ApiJson(req_body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    let Some(db) = state.db().cloned() else {
        return ServerError::Internal(String::from("Database unavailable")).into_response();
    };
    let library = LibraryService::new(db, Some(state.config().music_root.clone()));

    let item_type = library
        .get_item_type(&req_body.track_id)
        .await
        .ok()
        .flatten();
    if item_type != Some(LibraryItemType::Track) {
        return map_cast_error(CastError::NotFound, false);
    }

    let resolver = SourceResolver::new(state.providers().clone(), library);
    let source_meta = if req_body.max_bit_rate.is_none() {
        resolver
            .audio_metadata(&req_body.track_id, None)
            .await
            .ok()
            .flatten()
    } else {
        None
    };

    let now_ms = Utc::now().timestamp_millis();
    match state.cast_gateway().create_ticket(
        &auth.session_id,
        &auth.user.id,
        &state.config().network.public_url,
        &req_body,
        source_meta.as_ref(),
        now_ms,
        &privacy_permit,
    ) {
        Ok(ticket) => {
            let mut res = Json(ticket).into_response();
            res.headers_mut().insert(
                CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            );
            res
        }
        Err(_) if privacy_permit.is_cancelled() => cast_revoked_response(&state, false),
        Err(err) => map_cast_error(err, false),
    }
}

/// `DELETE /api/v1/cast/ticket`
async fn delete_cast_ticket_handler(
    State(state): State<AppState>,
    auth: AuthenticatedUser,
    payload_res: Result<ApiJson<CastTokenQueryOrBody>, crate::error::ApiJsonRejection>,
) -> Response {
    let ApiJson(body) = match payload_res {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };

    match state
        .cast_gateway()
        .revoke_ticket(&body.token, &auth.session_id)
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => map_cast_error(err, false),
    }
}

/// `OPTIONS /api/v1/cast/stream`
async fn cast_stream_options_handler() -> Response {
    let mut res = StatusCode::NO_CONTENT.into_response();
    apply_cast_cors_headers(res.headers_mut());
    res
}

fn cast_privacy_response(code: PrivacyBlockCode, include_cast_cors: bool) -> Response {
    let mut res = send_error_response(StatusCode::FORBIDDEN, code.message(), code.as_str());
    if include_cast_cors {
        apply_cast_cors_headers(res.headers_mut());
    }
    res
}

fn cast_revoked_response(state: &AppState, include_cast_cors: bool) -> Response {
    if let Err(PrivacyError::Blocked(code)) = state
        .privacy()
        .assert_external_allowed(PrivacyCategory::External)
    {
        return cast_privacy_response(code, include_cast_cors);
    }

    map_cast_error(
        CastError::Unauthorized(String::from("Cast stream ticket expired or revoked")),
        include_cast_cors,
    )
}

struct CastStreamAuthorization {
    session: SessionStreamGuard,
    watch: SessionStreamWatch,
    user_id: String,
    revocation: CancellationToken,
    deadline: Instant,
}

impl CastStreamAuthorization {
    fn new(session: SessionStreamGuard, lease: &CastLease, now_ms: i64) -> Self {
        let watch = session.watch();
        let remaining_ms =
            u64::try_from(lease.expires_at_ms.saturating_sub(now_ms)).unwrap_or_default();
        Self {
            session,
            watch,
            user_id: lease.user_id.clone(),
            revocation: lease.revocation.clone(),
            deadline: Instant::now() + Duration::from_millis(remaining_ms),
        }
    }

    async fn revalidate(&self) -> bool {
        let active = tokio::select! {
            biased;
            () = wait_for_cast_revocation(&self.revocation, self.deadline) => false,
            user = self.session.current_user() => user.is_some_and(|user| user.id == self.user_id),
        };
        if !active {
            self.revocation.cancel();
        }
        active
    }

    async fn allow<F: Future>(&mut self, work: F) -> Option<F::Output> {
        tokio::pin!(work);
        loop {
            tokio::select! {
                biased;
                () = wait_for_cast_revocation(&self.revocation, self.deadline) => return None,
                () = self.watch.changed() => {
                    if !self.revalidate().await {
                        return None;
                    }
                }
                result = &mut work => return Some(result),
            }
        }
    }
}

async fn wait_for_cast_revocation(revocation: &CancellationToken, deadline: Instant) {
    tokio::select! {
        () = revocation.cancelled() => {}
        () = tokio::time::sleep_until(deadline) => revocation.cancel(),
    }
}

fn guard_cast_response(
    response: Response,
    authorization: CastStreamAuthorization,
    receiver: CastReceiverConnectionGuard,
    media: MediaStreamGuard,
) -> Response {
    response.map(|body| {
        Body::from_stream(futures_util::stream::unfold(
            Some((body.into_data_stream(), authorization, receiver, media)),
            |state| async move {
                let (mut body, mut authorization, receiver, media) = state?;
                match authorization.allow(body.next()).await {
                    Some(Some(Ok(bytes))) => {
                        Some((Ok(bytes), Some((body, authorization, receiver, media))))
                    }
                    Some(Some(Err(error))) => Some((Err(error), None)),
                    Some(None) => None,
                    None => Some((
                        Err(axum::Error::new(std::io::Error::new(
                            std::io::ErrorKind::PermissionDenied,
                            "Cast stream authorization revoked",
                        ))),
                        None,
                    )),
                }
            },
        ))
    })
}

/// `GET /api/v1/cast/stream?token=<hex>`
async fn cast_stream_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    if let Err(PrivacyError::Blocked(code)) = state
        .privacy()
        .assert_external_allowed(PrivacyCategory::External)
    {
        return cast_privacy_response(code, true);
    }

    let Some(token) = params.get("token").filter(| _| params.len() == 1) else {
        return map_cast_error(
            CastError::Unauthorized(String::from("Valid Cast stream ticket required")),
            true,
        );
    };

    let now_ms = Utc::now().timestamp_millis();
    let (lease, conn_guard) = match state.cast_gateway().acquire_receiver_stream(token, now_ms) {
        Ok(pair) => pair,
        Err(err) => return map_cast_error(err, true),
    };

    let Some(store) = state.session_store().cloned() else {
        return cast_revoked_response(&state, true);
    };
    let session = SessionStreamGuard::new(store, lease.session_id.clone(), false);
    let mut authorization = CastStreamAuthorization::new(session, &lease, now_ms);
    if !authorization.revalidate().await {
        return cast_revoked_response(&state, true);
    }

    let Some(db) = state.db().cloned() else {
        let mut res = send_error_response(
            StatusCode::BAD_GATEWAY,
            "Cast media stream failed",
            "BACKEND_ERROR",
        );
        apply_cast_cors_headers(res.headers_mut());
        return res;
    };

    let library = LibraryService::new(db, Some(state.config().music_root.clone()));
    let resolver = SourceResolver::new(state.providers().clone(), library);
    let range_hdr = headers.get(RANGE).and_then(|v| v.to_str().ok());

    let stream_key = crate::catalog::resolver::PlaybackStreamKey {
        scope: &lease.user_id,
        session: Some(token),
        track: &lease.track_id,
        preferred_source: None,
        max_bit_rate: lease.max_bit_rate,
    };
    let media_guard = state.tasks().acquire_media_stream();
    match authorization
        .allow(
            resolver.fetch_pinned_stream(
                &stream_key,
                range_hdr,
                headers
                    .get(axum::http::header::IF_RANGE)
                    .and_then(|value| value.to_str().ok()),
            ),
        )
        .await
    {
        Some(Ok(stream_result)) => {
            // The upstream lookup may have outlasted the session without a
            // session event. Recheck before committing the receiver's headers.
            if !authorization.revalidate().await {
                return cast_revoked_response(&state, true);
            }
            let mut res = proxy_upstream_stream(stream_result, None);
            apply_cast_cors_headers(res.headers_mut());
            guard_cast_response(res, authorization, conn_guard, media_guard)
        }
        Some(Err(_)) => {
            let mut res = send_error_response(
                StatusCode::BAD_GATEWAY,
                "Cast media stream failed",
                "BACKEND_ERROR",
            );
            apply_cast_cors_headers(res.headers_mut());
            res
        }
        None => cast_revoked_response(&state, true),
    }
}

fn current_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Bytes;
    use axum::http::{Request, header};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    use crate::auth::{SESSION_COOKIE, SessionStore};
    use crate::cast::{CAST_LEASE_TTL_MS, MAX_RECEIVER_CONNECTIONS_PER_LEASE};
    use crate::catalog::SourceRef;
    use crate::db::{DbPool, run_migrations};
    use crate::providers::media_fixture;
    use crate::remote::MAX_CLIENTS_PER_USER;
    use crate::services::privacy::PrivacySettings;

    async fn cast_test_state() -> AppState {
        let pool = DbPool::connect_memory().await.unwrap();
        run_migrations(&pool, None).await.unwrap();
        sqlx::raw_sql(
            "INSERT OR IGNORE INTO roles VALUES ('user','Listener');
             INSERT INTO users (id,username,password_hash,display_name,role,created_at,updated_at)
             VALUES ('listener','listener','unused','Listener','user','now','now');",
        )
        .execute(pool.inner())
        .await
        .unwrap();
        AppState::with_database_dispatch(AppConfig::default(), pool, false)
            .await
            .unwrap()
    }

    fn issue_cast_ticket(state: &AppState, session_id: &str, now_ms: i64) -> String {
        let permit = state
            .privacy()
            .outbound_permit(PrivacyCategory::External)
            .unwrap();
        state
            .cast_gateway()
            .create_ticket(
                session_id,
                "listener",
                "http://localhost:4534",
                &CastTicketRequest {
                    track_id: "md_fixture".into(),
                    max_bit_rate: Some(128),
                },
                None,
                now_ms,
                &permit,
            )
            .unwrap()
            .token
    }

    fn test_cast_response(
        state: &AppState,
        sessions: &SessionStore,
        token: &str,
        source: Body,
    ) -> Response {
        let now_ms = Utc::now().timestamp_millis();
        let (lease, receiver) = state
            .cast_gateway()
            .acquire_receiver_stream(token, now_ms)
            .unwrap();
        let session = SessionStreamGuard::new(sessions.clone(), lease.session_id.clone(), false);
        guard_cast_response(
            (
                StatusCode::PARTIAL_CONTENT,
                [("content-range", "bytes 0-5/6")],
                source,
            )
                .into_response(),
            CastStreamAuthorization::new(session, &lease, now_ms),
            receiver,
            state.tasks().acquire_media_stream(),
        )
    }

    #[tokio::test]
    async fn active_cast_body_stops_on_privacy_session_ticket_and_expiry_changes() {
        let state = cast_test_state().await;
        let sessions = state.session_store().unwrap();
        for action in ["privacy", "logout", "ticket", "expiry"] {
            let session = sessions.create_session("listener", false).await.unwrap();
            let now_ms = Utc::now().timestamp_millis();
            let issued_at = if action == "expiry" {
                now_ms - CAST_LEASE_TTL_MS + 1_000
            } else {
                now_ms
            };
            let token = issue_cast_ticket(&state, &session.id, issued_at);
            let (send, receive) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(1);
            let source = Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(receive));
            let mut body = test_cast_response(&state, sessions, &token, source).into_body();
            send.send(Ok(Bytes::from_static(b"first"))).await.unwrap();
            assert_eq!(
                body.frame().await.unwrap().unwrap().into_data().unwrap(),
                "first"
            );

            match action {
                "privacy" => {
                    state
                        .privacy()
                        .update(PrivacySettings {
                            local_only: true,
                            ..PrivacySettings::default()
                        })
                        .await
                        .unwrap();
                    state
                        .privacy()
                        .update(PrivacySettings::default())
                        .await
                        .unwrap();
                }
                "logout" => sessions.delete_session(Some(&session.id)).await.unwrap(),
                "ticket" => state
                    .cast_gateway()
                    .revoke_ticket(&token, &session.id)
                    .unwrap(),
                "expiry" => {}
                _ => unreachable!(),
            }

            let error = tokio::time::timeout(Duration::from_secs(3), body.frame())
                .await
                .expect("revocation must interrupt a pending upstream body")
                .unwrap()
                .unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains("Cast stream authorization revoked"),
                "{action}: {error}"
            );
            assert!(body.frame().await.is_none());
            assert!(send.is_closed());
            assert!(matches!(
                state
                    .cast_gateway()
                    .acquire_receiver_stream(&token, Utc::now().timestamp_millis()),
                Err(CastError::Unauthorized(_)),
            ));
        }
        state.tasks().close();
    }

    #[tokio::test]
    async fn cast_receiver_slot_is_held_until_response_drop_or_eof() {
        let state = cast_test_state().await;
        let sessions = state.session_store().unwrap();
        let session = sessions.create_session("listener", false).await.unwrap();
        let now_ms = Utc::now().timestamp_millis();
        let token = issue_cast_ticket(&state, &session.id, now_ms);
        let mut responses = (0..MAX_RECEIVER_CONNECTIONS_PER_LEASE)
            .map(|_| test_cast_response(&state, sessions, &token, Body::from("sample")))
            .collect::<Vec<_>>();
        assert!(matches!(
            state.cast_gateway().acquire_receiver_stream(&token, now_ms),
            Err(CastError::RateLimited(_)),
        ));

        drop(responses.pop().unwrap());
        let replacement = test_cast_response(&state, sessions, &token, Body::from("sample"));
        assert_eq!(replacement.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(replacement.headers()["content-range"], "bytes 0-5/6");
        let mut body = replacement.into_body();
        assert_eq!(
            body.frame().await.unwrap().unwrap().into_data().unwrap(),
            "sample"
        );
        assert!(matches!(
            state.cast_gateway().acquire_receiver_stream(&token, now_ms),
            Err(CastError::RateLimited(_)),
        ));
        assert!(body.frame().await.is_none());
        assert!(
            state
                .cast_gateway()
                .acquire_receiver_stream(&token, now_ms)
                .is_ok()
        );
        drop(responses);
        state.tasks().close();
    }

    #[tokio::test]
    async fn cast_stream_route_holds_receiver_slots_and_cancels_bodies_after_ticket_revocation() {
        let state = cast_test_state().await;
        let pool = state.db().unwrap();
        sqlx::query(
            "INSERT INTO backend_connections (id,type,name,config_json,enabled,created_at,updated_at)
             VALUES ('fixture','navidrome','Fixture','{}',1,'now','now')",
        )
        .execute(pool.inner())
        .await
        .unwrap();
        let track_id = LibraryService::new(pool.clone(), None)
            .ensure_id(
                LibraryItemType::Track,
                &SourceRef {
                    connection_id: "fixture".into(),
                    provider_item_id: "cast-track".into(),
                },
                None,
            )
            .await
            .unwrap();
        state.providers().replace_all(vec![media_fixture::provider(
            "fixture",
            |track, range, _, bitrate| {
                assert_eq!(track, "cast-track");
                assert_eq!(range, Some("bytes=0-5"));
                assert_eq!(bitrate, Some(128));
                let chunks = futures_util::stream::iter([Ok::<_, std::io::Error>(
                    Bytes::from_static(b"abc"),
                )])
                .chain(futures_util::stream::pending());
                (
                    Duration::ZERO,
                    media_fixture::response(
                        StatusCode::PARTIAL_CONTENT,
                        [
                            (header::CONTENT_TYPE, "audio/mpeg"),
                            (header::CONTENT_RANGE, "bytes 0-5/6"),
                            (header::CONTENT_LENGTH, "6"),
                        ],
                        reqwest::Body::wrap_stream(chunks),
                    ),
                )
            },
        )]);
        let session = state
            .session_store()
            .unwrap()
            .create_session("listener", false)
            .await
            .unwrap();
        let cookie = format!("{SESSION_COOKIE}={}", session.id);
        let router = remote_and_cast_routes().with_state(state.clone());
        let ticket_request = |method, body: serde_json::Value| {
            router.clone().oneshot(
                Request::builder()
                    .method(method)
                    .uri("/api/v1/cast/ticket")
                    .header(header::COOKIE, &cookie)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
        };
        let ticket = ticket_request(
            axum::http::Method::POST,
            serde_json::json!({ "trackId": track_id, "maxBitRate": 128 }),
        )
        .await
        .unwrap();
        assert_eq!(ticket.status(), StatusCode::OK);
        let ticket: serde_json::Value =
            serde_json::from_slice(&ticket.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        let token = ticket["token"].as_str().unwrap();
        let uri = format!("/api/v1/cast/stream?token={token}");
        let receive = || {
            router.clone().oneshot(
                Request::get(&uri)
                    .header(header::RANGE, "bytes=0-5")
                    .body(Body::empty())
                    .unwrap(),
            )
        };
        let mut receivers = Vec::new();
        for _ in 0..MAX_RECEIVER_CONNECTIONS_PER_LEASE {
            let response = receive().await.unwrap();
            assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
            assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes 0-5/6");
            receivers.push(response.into_body());
        }
        assert_eq!(receive().await.unwrap().status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(state.tasks().metrics().active_streams, receivers.len());
        drop(receivers.pop());
        let replacement = receive().await.unwrap();
        assert_eq!(replacement.status(), StatusCode::PARTIAL_CONTENT);
        receivers.push(replacement.into_body());

        for receiver in &mut receivers {
            let frame = receiver.frame().await.unwrap().unwrap();
            assert_eq!(frame.into_data().unwrap(), "abc");
        }
        let revoked = ticket_request(
            axum::http::Method::DELETE,
            serde_json::json!({ "token": token }),
        )
        .await
        .unwrap();
        assert_eq!(revoked.status(), StatusCode::NO_CONTENT);
        for receiver in &mut receivers {
            let error = tokio::time::timeout(Duration::from_secs(3), receiver.frame())
                .await
                .expect("Cast receiver body remained open after ticket revocation")
                .unwrap()
                .unwrap_err();
            assert!(error.to_string().contains("Cast stream authorization revoked"));
            assert!(receiver.frame().await.is_none());
        }
        assert_eq!(state.tasks().metrics().active_streams, 0);
        assert_eq!(receive().await.unwrap().status(), StatusCode::UNAUTHORIZED);
        state.tasks().close();
    }

    #[test]
    fn heartbeat_requires_the_current_pong_before_its_deadline() {
        let now = tokio::time::Instant::now();
        let mut heartbeat = RemoteHeartbeat::default();
        heartbeat.sent_ping(now);
        let first_ping = heartbeat.ping_id.to_be_bytes();
        heartbeat.accept_pong(&first_ping, now + Duration::from_secs(1));
        assert_eq!(heartbeat.deadline, None);

        let next_ping = now + REMOTE_PING_INTERVAL;
        heartbeat.sent_ping(next_ping);
        let deadline = next_ping + REMOTE_PONG_TIMEOUT;
        heartbeat.accept_pong(&first_ping, next_ping + Duration::from_secs(1));
        assert_eq!(heartbeat.deadline, Some(deadline));
        heartbeat.accept_pong(&heartbeat.ping_id.to_be_bytes(), deadline);
        assert_eq!(heartbeat.deadline, Some(deadline));
    }

    #[test]
    fn allows_the_lan_authority_and_configured_origins_without_accepting_cross_origin_requests() {
        let public = "http://musicdeck.lan:8080";
        let cors = "http://localhost:3000";
        let host = Some("192.168.2.38:8080");
        assert!(is_allowed_remote_origin(
            "http://192.168.2.38:8080",
            host,
            public,
            cors
        ));
        assert!(is_allowed_remote_origin(public, host, public, cors));
        assert!(is_allowed_remote_origin(cors, host, public, cors));
        for origin in [
            "https://192.168.2.38:8080",
            "http://192.168.2.38",
            "http://unrelated.test:8080",
            "null",
        ] {
            assert!(
                !is_allowed_remote_origin(origin, host, public, cors),
                "{origin}"
            );
        }
    }

    #[test]
    fn restricts_the_cra_origin_to_native_development_on_loopback() {
        let mut config = AppConfig::default();
        config.network.public_url = "http://localhost:8080".into();
        config.network.cors_origin = config.network.public_url.clone();
        let host = Some("127.0.0.1:4534");
        let peer = Some("127.0.0.1:52000".parse().unwrap());
        let origin = "http://localhost:3000";
        assert!(!is_allowed_remote_origin(origin, host, &config.network.public_url, config.cors_origin()));
        assert!(is_local_dev_proxy(origin, host, &config, peer));
        assert!(is_local_dev_proxy("http://127.0.0.1:3000", host, &config, peer));
        for other in ["http://localhost:3001", "https://localhost:3000", "http://localhost.evil.test:3000", "null"] {
            assert!(!is_local_dev_proxy(other, host, &config, peer), "{other}");
        }
        assert!(!is_local_dev_proxy(origin, Some("127.0.0.1:8080"), &config, peer));
        assert!(!is_local_dev_proxy(origin, host, &config, None));
        assert!(!is_local_dev_proxy(origin, host, &config, Some("192.168.1.3:52000".parse().unwrap())));
        config.is_production = true;
        assert!(!is_local_dev_proxy(origin, host, &config, peer));
        config.is_production = false;
        config.network.host = "0.0.0.0".parse().unwrap();
        assert!(!is_local_dev_proxy(origin, host, &config, peer));
    }

    #[tokio::test]
    async fn registers_authenticated_cra_and_lan_websocket_clients() {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        use tokio::net::{TcpListener, TcpStream};

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mut config = AppConfig::default();
        config.network.port = addr.port();
        config.network.public_url = "http://localhost:8080".into();
        config.network.cors_origin = config.network.public_url.clone();
        let db = crate::db::DbPool::connect_memory().await.unwrap();
        crate::db::run_migrations(&db, None).await.unwrap();
        sqlx::raw_sql(
            "INSERT INTO roles (name, description) VALUES ('user','Listener');
             INSERT INTO users (id, username, password_hash, display_name, role, created_at, updated_at)
             VALUES ('listener','listener','unused','Listener','user','now','now');",
        ).execute(db.inner()).await.unwrap();
        let state = AppState::with_database(config, db).await.unwrap();
        let session = state.session_store().unwrap().create_session("listener", true).await.unwrap();
        let app = crate::create_router(state.clone());
        let server = tokio::spawn(async move {
            axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap();
        });
        let backend_host = addr.to_string();
        let lan_host = "192.168.1.50:8080";
        for (origin, host, signed_in, expected) in [
            ("http://localhost:3000", backend_host.as_str(), true, "101"),
            ("http://127.0.0.1:3000", backend_host.as_str(), true, "101"),
            ("http://localhost:3000", backend_host.as_str(), false, "401"),
            ("http://unrelated.test:3000", backend_host.as_str(), true, "403"),
            ("http://localhost:3001", backend_host.as_str(), true, "403"),
            ("http://localhost:8080", backend_host.as_str(), true, "101"),
            ("http://192.168.1.50:8080", lan_host, true, "101"),
            ("http://192.168.1.50:8080", lan_host, false, "401"),
            ("https://tauri.localhost", lan_host, true, "403"),
        ] {
            let mut stream = TcpStream::connect(addr).await.unwrap();
            let cookie = if signed_in { format!("Cookie: {}={}\r\n", crate::auth::SESSION_COOKIE, session.id) } else { String::new() };
            let request = format!(
                "GET {REMOTE_WS_PATH} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\n{cookie}Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
            );
            stream.write_all(request.as_bytes()).await.unwrap();
            let mut stream = BufReader::new(stream);
            tokio::time::timeout(Duration::from_secs(3), async {
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                assert_eq!(line.split_whitespace().nth(1), Some(expected), "{origin} signed_in={signed_in}: {line}");
                if expected != "101" { return; }

                loop {
                    line.clear();
                    assert!(stream.read_line(&mut line).await.unwrap() > 0);
                    if line == "\r\n" { break; }
                }
                let register = serde_json::json!({
                    "type": "REGISTER", "device_id": "dev-tab", "device_name": "Local Browser",
                    "device_type": "computer", "can_receive": false, "queue_device_id": "browser-tab",
                    "live_sync": true, "command_deadlines": true, "playback_lease": true, "playbackLeaseProtocol": 1,
                    "state": {"current_track": null, "position_ms": 0, "duration_ms": 0, "playing": false, "volume": 1},
                }).to_string();
                let mask = [1, 2, 3, 4];
                let mut frame = vec![0x81, 0xfe]; // Masked text with a two-byte length.
                frame.extend(u16::try_from(register.len()).unwrap().to_be_bytes());
                frame.extend(mask);
                frame.extend(register.bytes().enumerate().map(|(i, byte)| byte ^ mask[i % 4]));
                stream.write_all(&frame).await.unwrap();

                for message_type in ["DEVICES", "INITIAL_STATE"] {
                    assert_eq!(stream.read_u8().await.unwrap(), 0x81, "expected {message_type} before any heartbeat");
                    let len = match stream.read_u8().await.unwrap() {
                        len @ 0..=125 => len as usize,
                        126 => stream.read_u16().await.unwrap() as usize,
                        len => panic!("unexpected WebSocket frame length marker: {len}"),
                    };
                    let mut payload = vec![0; len];
                    stream.read_exact(&mut payload).await.unwrap();
                    let message: serde_json::Value = serde_json::from_slice(&payload).unwrap();
                    assert_eq!(message["type"], message_type);
                    if message_type == "DEVICES" {
                        assert_eq!(message["live_state_protocol"], true);
                        assert_eq!(message["devices"][0]["device_id"], "dev-tab");
                    } else {
                        assert!(message["state"]["revision"].as_u64().is_some_and(|rev| rev > 0));
                        assert_eq!(message["state"]["track"], serde_json::Value::Null);
                        assert_eq!(message["controlTimeoutMs"], 25_000);
                    }
                }
            }).await.unwrap();
        }
        server.abort();
        state.tasks().close();
    }

    #[test]
    fn abandoned_upgrade_releases_its_connection_slot() {
        let hub = RemoteControlHub::new();
        for _ in 0..=MAX_CLIENTS_PER_USER {
            let (id, receiver) = hub.connect_client("user", "session", 0).unwrap();
            let connection = RemoteConnection {
                hub: hub.clone(),
                id,
            };
            let upgrade_callback = move |_: WebSocket| async move {
                drop(connection);
                drop(receiver);
            };
            drop(upgrade_callback);
        }
        assert!(hub.connect_client("user", "session", 0).is_ok());
    }
}
