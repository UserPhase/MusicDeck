//! # Safe External Process Runner & Bounded Stream Capture (`tasks::process_runner`)
//!
//! Ports `server/src/domain/process-runner.ts`:
//! - [`ProcessOptions`], [`ProcessExecutionResult`], [`ProcessError`], and [`ProcessRunner`] trait
//! - [`DefaultProcessRunner`]:
//!   - Spawns external binaries (`ffmpeg`, `ffprobe`, `spotdl`) strictly via argument arrays
//!     using `tokio::process::Command` (`stdin = null`, `stdout = piped`, `stderr = piped`,
//!     `kill_on_drop(true)`).
//!   - Bounds captured `stdout` and `stderr` buffers to [`MAX_CAPTURE_BYTES_PER_STREAM`] (`512 KiB`)
//!     using a rolling tail ring buffer (`append_bounded`) and partial line buffers to
//!     [`MAX_PARTIAL_LINE_BYTES`] (`64 KiB`).
//!   - Enforces execution timeouts (`timeout_ms`) and cooperative cancellation via
//!     [`tokio_util::sync::CancellationToken`] and `tokio::select!`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use crate::services::privacy::ExternalCategory;

use super::process_tree::ProcessTree;

/// Maximum bytes retained per standard stream (`512 KiB`).
pub const MAX_CAPTURE_BYTES_PER_STREAM: usize = 512 * 1024;
/// Maximum bytes retained in a partial line buffer (`64 KiB`).
pub const MAX_PARTIAL_LINE_BYTES: usize = 64 * 1024;

/// Callback invoked for each complete non-empty line or raw chunk emitted by a child process.
pub type StreamCallback = Arc<dyn Fn(&str) + Send + Sync>;

/// Execution options for [`ProcessRunner::run`].
#[derive(Clone, Default)]
pub struct ProcessOptions {
    pub privacy_category: Option<ExternalCategory>,
    pub cwd: Option<PathBuf>,
    pub env: HashMap<String, String>,
    pub timeout_ms: Option<u64>,
    pub cancel_token: Option<CancellationToken>,
    pub on_stdout_line: Option<StreamCallback>,
    pub on_stderr_line: Option<StreamCallback>,
    pub on_stdout_chunk: Option<StreamCallback>,
    pub on_stderr_chunk: Option<StreamCallback>,
}

impl std::fmt::Debug for ProcessOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProcessOptions")
            .field("privacy_category", &self.privacy_category)
            .field("cwd", &self.cwd)
            .field("timeout_ms", &self.timeout_ms)
            .finish()
    }
}

/// Completed execution outcome of a child process.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessExecutionResult {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub signal: Option<String>,
}

/// Structured error returned when a child process fails to spawn, times out, or is cancelled.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ProcessError {
    #[error("Process was cancelled")]
    Cancelled,
    #[error("Process timed out after {0}ms")]
    TimedOut(u64),
    #[error("Failed to spawn process '{command}': {reason}")]
    SpawnFailed { command: String, reason: String },
    #[error("Process I/O failure: {0}")]
    Io(String),
}

/// Appends `chunk` to `current` while capping the total buffer length to the trailing `limit` bytes.
pub fn append_bounded(current: &mut Vec<u8>, chunk: &[u8], limit: usize) {
    if chunk.len() >= limit {
        current.clear();
        current.extend_from_slice(&chunk[chunk.len() - limit..]);
        return;
    }
    let total = current.len().saturating_add(chunk.len());
    if total > limit {
        let drop_count = total - limit;
        current.drain(0..drop_count);
    }
    current.extend_from_slice(chunk);
}

fn process_stream_chunk(
    captured: &mut Vec<u8>,
    line_buf: &mut Vec<u8>,
    chunk: &[u8],
    on_chunk: Option<&StreamCallback>,
    on_line: Option<&StreamCallback>,
) {
    append_bounded(captured, chunk, MAX_CAPTURE_BYTES_PER_STREAM);
    let text = String::from_utf8_lossy(chunk);
    if let Some(cb) = on_chunk {
        cb(&text);
    }

    if let Some(cb) = on_line {
        line_buf.extend_from_slice(chunk);
        let combined = String::from_utf8_lossy(line_buf).into_owned();
        let mut parts: Vec<&str> = combined.split(['\n', '\r']).collect();
        let trailing = parts.pop().unwrap_or("");
        for line in parts {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                cb(trimmed);
            }
        }
        line_buf.clear();
        let trailing_bytes = trailing.as_bytes();
        if trailing_bytes.len() > MAX_PARTIAL_LINE_BYTES {
            line_buf.extend_from_slice(
                &trailing_bytes[trailing_bytes.len() - MAX_PARTIAL_LINE_BYTES..],
            );
        } else {
            line_buf.extend_from_slice(trailing_bytes);
        }
    }
}

/// Trait abstracting external binary execution so downloaders and media analyzers
/// can be deterministically unit-tested without spawning OS processes.
#[async_trait]
pub trait ProcessRunner: Send + Sync {
    /// Executes `command` with `args` and `options`, returning [`ProcessExecutionResult`].
    async fn run(
        &self,
        command: &str,
        args: &[String],
        options: ProcessOptions,
    ) -> Result<ProcessExecutionResult, ProcessError>;
}

/// Production [`ProcessRunner`] backed by `tokio::process::Command`.
#[derive(Debug, Clone, Default)]
pub struct DefaultProcessRunner;

impl DefaultProcessRunner {
    /// Creates a new [`DefaultProcessRunner`].
    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

#[async_trait]
impl ProcessRunner for DefaultProcessRunner {
    async fn run(
        &self,
        command: &str,
        args: &[String],
        options: ProcessOptions,
    ) -> Result<ProcessExecutionResult, ProcessError> {
        if let Some(ref token) = options.cancel_token {
            if token.is_cancelled() {
                return Err(ProcessError::Cancelled);
            }
        }

        let mut cmd = Command::new(command);
        cmd.args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        if let Some(ref cwd) = options.cwd {
            cmd.current_dir(cwd);
        }
        if !options.env.is_empty() {
            cmd.envs(&options.env);
        }

        ProcessTree::configure(&mut cmd);
        let mut child = cmd.spawn().map_err(|err| ProcessError::SpawnFailed {
            command: command.to_owned(),
            reason: err.to_string(),
        })?;

        let tree = match ProcessTree::attach(&child) {
            Ok(tree) => tree,
            Err(error) => {
                let _ = child.start_kill();
                let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                return Err(ProcessError::Io(format!(
                    "Could not isolate process tree: {error}"
                )));
            }
        };
        let mut stdout_pipe = child.stdout.take();
        let mut stderr_pipe = child.stderr.take();

        let mut stdout_data = Vec::new();
        let mut stderr_data = Vec::new();
        let mut stdout_line_buf = Vec::new();
        let mut stderr_line_buf = Vec::new();

        let cancel_token = options.cancel_token.unwrap_or_default();
        let timeout_duration = options
            .timeout_ms
            .filter(|&ms| ms > 0)
            .map(Duration::from_millis);

        let status = {
            let drive_io = async {
                let mut out_buf = [0_u8; 8192];
                let mut err_buf = [0_u8; 8192];
                let mut out_eof = stdout_pipe.is_none();
                let mut err_eof = stderr_pipe.is_none();

                while !out_eof || !err_eof {
                    tokio::select! {
                        res = async {
                            match stdout_pipe.as_mut() {
                                Some(s) => s.read(&mut out_buf).await,
                                None => Ok(0),
                            }
                        }, if !out_eof => {
                            match res {
                                Ok(0) => out_eof = true,
                                Err(err) => return Err(ProcessError::Io(err.to_string())),
                                Ok(n) => {
                                    process_stream_chunk(
                                        &mut stdout_data,
                                        &mut stdout_line_buf,
                                        &out_buf[..n],
                                        options.on_stdout_chunk.as_ref(),
                                        options.on_stdout_line.as_ref(),
                                    );
                                }
                            }
                        }
                        res = async {
                            match stderr_pipe.as_mut() {
                                Some(s) => s.read(&mut err_buf).await,
                                None => Ok(0),
                            }
                        }, if !err_eof => {
                            match res {
                                Ok(0) => err_eof = true,
                                Err(err) => return Err(ProcessError::Io(err.to_string())),
                                Ok(n) => {
                                    process_stream_chunk(
                                        &mut stderr_data,
                                        &mut stderr_line_buf,
                                        &err_buf[..n],
                                        options.on_stderr_chunk.as_ref(),
                                        options.on_stderr_line.as_ref(),
                                    );
                                }
                            }
                        }
                    }
                }

                Ok::<(), ProcessError>(())
            };
            tokio::pin!(drive_io);
            let deadline = async {
                match timeout_duration {
                    Some(duration) => tokio::time::sleep(duration).await,
                    None => std::future::pending().await,
                }
            };
            tokio::pin!(deadline);

            let mut drained = false;
            let result = tokio::select! {
                biased;
                () = cancel_token.cancelled() => Err(ProcessError::Cancelled),
                () = &mut deadline => Err(ProcessError::TimedOut(options.timeout_ms.unwrap_or(0))),
                status = child.wait() => status.map_err(|err| ProcessError::Io(err.to_string())),
                io = &mut drive_io => {
                    drained = true;
                    match io {
                        Ok(()) => tokio::select! {
                            biased;
                            () = cancel_token.cancelled() => Err(ProcessError::Cancelled),
                            () = &mut deadline => Err(ProcessError::TimedOut(options.timeout_ms.unwrap_or(0))),
                            status = child.wait() => status.map_err(|err| ProcessError::Io(err.to_string())),
                        },
                        Err(error) => Err(error),
                    }
                }
            };
            // A helper may hold a pipe after the parent exits. Terminate the whole tree
            // before draining buffered output, and bound the drain independently.
            drop(tree);
            if result.is_err() {
                let _ = child.start_kill();
                let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            }
            if !drained
                && result.is_ok()
                && let Ok(io) = tokio::time::timeout(Duration::from_secs(2), &mut drive_io).await
            {
                io?;
            }
            result?
        };

        if let Some(ref cb) = options.on_stdout_line {
            let rem = String::from_utf8_lossy(&stdout_line_buf);
            let trimmed = rem.trim();
            if !trimmed.is_empty() {
                cb(trimmed);
            }
        }
        if let Some(ref cb) = options.on_stderr_line {
            let rem = String::from_utf8_lossy(&stderr_line_buf);
            let trimmed = rem.trim();
            if !trimmed.is_empty() {
                cb(trimmed);
            }
        }

        Ok(ProcessExecutionResult {
            exit_code: status.code(),
            stdout: String::from_utf8_lossy(&stdout_data).into_owned(),
            stderr: String::from_utf8_lossy(&stderr_data).into_owned(),
            signal: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MODE: &str = "MUSICDECK_TEST_PROCESS_TREE_MODE";
    const MARKER: &str = "MUSICDECK_TEST_PROCESS_TREE_MARKER";

    fn fixture_args() -> Vec<String> {
        [
            "--exact",
            "tasks::process_runner::tests::process_fixture",
            "--nocapture",
        ]
        .map(str::to_owned)
        .to_vec()
    }

    #[test]
    #[expect(clippy::zombie_processes, reason = "The exit fixture leaves a live descendant for the runner to clean up")]
    fn process_fixture() {
        let Ok(mode) = std::env::var(MODE) else {
            return;
        };
        if mode == "flood" {
            use std::io::Write;

            let chunk = [b'x'; 8192];
            let mut stdout = std::io::stdout().lock();
            let mut stderr = std::io::stderr().lock();
            for _ in 0..=MAX_CAPTURE_BYTES_PER_STREAM / chunk.len() {
                stdout.write_all(&chunk).unwrap();
                stderr.write_all(&chunk).unwrap();
            }
            writeln!(stdout, "stdout complete").unwrap();
            writeln!(stderr, "stderr complete").unwrap();
            return;
        }
        let marker = PathBuf::from(std::env::var_os(MARKER).expect("fixture marker"));
        if mode == "descendant" {
            std::fs::write(&marker, b"started").unwrap();
            std::thread::sleep(Duration::from_secs(3));
            std::fs::write(&marker, b"survived").unwrap();
            return;
        }
        let mut descendant = std::process::Command::new(std::env::current_exe().unwrap())
            .args(fixture_args())
            .env(MODE, "descendant")
            .spawn()
            .unwrap();
        for _ in 0..200 {
            if std::fs::read(&marker).is_ok_and(|contents| contents == b"started") {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(marker.exists(), "descendant must start before parent exits");
        if mode != "exit" {
            let _ = descendant.wait();
        }
    }

    #[tokio::test]
    async fn drains_both_full_pipes_without_growing_capture_buffers() {
        let output = DefaultProcessRunner::new()
            .run(
                std::env::current_exe().unwrap().to_str().unwrap(),
                &fixture_args(),
                ProcessOptions {
                    timeout_ms: Some(8_000),
                    env: HashMap::from([(MODE.into(), "flood".into())]),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(output.exit_code, Some(0));
        assert_eq!(output.stdout.len(), MAX_CAPTURE_BYTES_PER_STREAM);
        assert_eq!(output.stderr.len(), MAX_CAPTURE_BYTES_PER_STREAM);
        assert!(output.stdout.contains("stdout complete"));
        assert!(output.stderr.ends_with("stderr complete\n"));
    }

    #[tokio::test]
    async fn cleans_up_descendants_after_parent_exit_timeout_and_cancellation() {
        let executable = std::env::current_exe().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let runner = DefaultProcessRunner::new();
        let mut markers = Vec::new();
        for (mode, timeout) in [("exit", 8_000), ("timeout", 1_500), ("cancel", 8_000)] {
            let marker = folder.path().join(mode);
            markers.push(marker.clone());
            let token = CancellationToken::new();
            let args = fixture_args();
            let work = runner.run(
                executable.to_str().unwrap(),
                &args,
                ProcessOptions {
                    timeout_ms: Some(timeout),
                    cancel_token: Some(token.clone()),
                    env: HashMap::from([
                        (MODE.into(), mode.into()),
                        (MARKER.into(), marker.to_string_lossy().into_owned()),
                    ]),
                    ..Default::default()
                },
            );
            let cancel = async {
                if mode != "cancel" {
                    return;
                }
                tokio::time::timeout(Duration::from_secs(3), async {
                    while !std::fs::read(&marker).is_ok_and(|contents| contents == b"started") {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                })
                .await
                .expect("descendant started");
                token.cancel();
            };
            let (result, ()) = tokio::join!(work, cancel);
            assert_eq!(std::fs::read(&marker).unwrap(), b"started", "{mode}");
            match mode {
                "exit" => assert_eq!(result.unwrap().exit_code, Some(0)),
                "timeout" => assert_eq!(result.unwrap_err(), ProcessError::TimedOut(timeout)),
                _ => assert_eq!(result.unwrap_err(), ProcessError::Cancelled),
            }
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
        for marker in markers {
            assert_eq!(std::fs::read(marker).unwrap(), b"started");
        }
    }
}
