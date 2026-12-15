//! Shared command execution and URL helper utilities.
//!
//! Consolidates synchronous/asynchronous command runners and URL conversion
//! helpers that were previously duplicated between `storage_manager.rs`,
//! `system_setup.rs`, and `updater.rs`.

use std::io::Read;

use crate::{AgentError, AgentResult};

/// SEC-7: environment allow-list for child processes. Children must never
/// inherit NODE_API_KEY (or other agent secrets) from the agent environment.
fn child_path() -> String {
    std::env::var("PATH").unwrap_or_else(|_| {
        "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".to_string()
    })
}

fn child_lang() -> String {
    std::env::var("LANG").unwrap_or_else(|_| "C.UTF-8".to_string())
}

/// SEC-7: build a synchronous `std::process::Command` with a cleared
/// environment (only PATH/LANG allow-listed). Centralizes the child-env
/// hardening so every subprocess the agent spawns as root gets it.
pub fn hardened_command(command: &str) -> std::process::Command {
    let mut cmd = std::process::Command::new(command);
    cmd.env_clear()
        .env("PATH", child_path())
        .env("LANG", child_lang());
    cmd
}

/// SEC-7: async counterpart of [`hardened_command`]. Also sets
/// `kill_on_drop(true)` so a command dropped by a timeout kills and reaps the
/// child instead of leaking it.
pub fn hardened_tokio_command(command: &str) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(command);
    cmd.env_clear()
        .env("PATH", child_path())
        .env("LANG", child_lang())
        .kill_on_drop(true);
    cmd
}

/// Cap on captured child output. The pipe is always drained to EOF so the
/// child can never block on a full pipe buffer, but retention is bounded.
const MAX_CAPTURE_BYTES: usize = 4 * 1024 * 1024;

fn spawn_pipe_reader<R: Read + Send + 'static>(mut pipe: R) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut out = Vec::new();
        let mut buf = [0u8; 8192];
        loop {
            match pipe.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if out.len() < MAX_CAPTURE_BYTES {
                        let take = n.min(MAX_CAPTURE_BYTES - out.len());
                        out.extend_from_slice(&buf[..take]);
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        out
    })
}

// ---------------------------------------------------------------------------
// Synchronous command execution (from storage_manager.rs)
// ---------------------------------------------------------------------------

/// Run a command synchronously with a default 600s timeout.
/// Returns an error if the command fails or times out.
pub fn run_command_sync(command: &str, args: &[&str]) -> AgentResult<()> {
    run_command_sync_with_timeout(command, args, 600)
}

/// Run a command synchronously, tolerating specific non-zero exit codes.
///
/// Some tools encode meaningful outcomes in their exit status — e2fsck
/// exits 0 when the filesystem is clean, 1 when it *corrected* errors,
/// and 2 when it corrected them and advises a reboot. Any code not in
/// `ok_codes` (including signal deaths, whose `status.code()` is None)
/// is still an error carrying the captured stderr.
pub fn run_command_sync_with_ok_codes(
    command: &str,
    args: &[&str],
    timeout_secs: u64,
    ok_codes: &[i32],
) -> AgentResult<()> {
    run_command_with_timeout(command, args, timeout_secs, false, ok_codes).map(|_| ())
}

/// Run a command synchronously with a custom timeout.
/// Returns an error if the command fails or times out.
pub fn run_command_sync_with_timeout(
    command: &str,
    args: &[&str],
    timeout_secs: u64,
) -> AgentResult<()> {
    run_command_with_timeout(command, args, timeout_secs, false, &[]).map(|_| ())
}

/// Run a command and capture stdout. stderr is included in the error on failure.
pub fn run_command_capture(command: &str, args: &[&str]) -> AgentResult<String> {
    run_command_with_timeout(command, args, 600, true, &[])
}

/// SEC-7: truncate child stderr to 2 KiB and strip control characters
/// before it reaches logs/errors (container-influenced bytes).
pub fn sanitize_child_stderr(raw: &str) -> String {
    let mut s: String = raw.chars().take(2048).collect();
    s = s
        .chars()
        .filter(|c| !c.is_control() || *c == '\n' || *c == '\t')
        .collect();
    s.trim().to_string()
}

fn run_command_with_timeout(
    command: &str,
    args: &[&str],
    timeout_secs: u64,
    capture_stdout: bool,
    ok_codes: &[i32],
) -> AgentResult<String> {
    // SEC-7: children must not inherit NODE_API_KEY (or other secrets) from
    // the agent environment. Clear all env, allow-list PATH/LANG only.
    // hidepid=2 on /proc is additionally recommended (see config.rs warning)
    // since env of the agent process itself stays visible via /proc/<pid>/environ.
    let mut child = hardened_command(command)
        .args(args)
        .stdout(if capture_stdout {
            std::process::Stdio::piped()
        } else {
            std::process::Stdio::null()
        })
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| AgentError::FileSystemError(format!("Failed to run {}: {}", command, e)))?;

    // Drain stdout/stderr concurrently *before* waiting: a child that writes
    // more than the 64 KiB pipe buffer would otherwise block in write(2) until
    // the timeout (and never exit).
    let stdout_handle = if capture_stdout {
        child.stdout.take().map(spawn_pipe_reader)
    } else {
        None
    };
    let stderr_handle = child.stderr.take().map(spawn_pipe_reader);

    let start = std::time::Instant::now();
    let timeout = std::time::Duration::from_secs(timeout_secs);

    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if start.elapsed() > timeout {
                    // Kill AND wait: without wait() the exited child stays a
                    // zombie for the lifetime of the daemon.
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(AgentError::FileSystemError(format!(
                        "{} timed out after {}s",
                        command, timeout_secs
                    )));
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(AgentError::FileSystemError(format!(
                    "Failed to wait for {}: {}",
                    command, e
                )));
            }
        }
    };

    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stdout = String::from_utf8_lossy(&stdout).into_owned();
    let stderr = String::from_utf8_lossy(&stderr).into_owned();

    let code = status.code().unwrap_or(-1);
    if status.success() || ok_codes.contains(&code) {
        return Ok(stdout);
    }
    let stderr = sanitize_child_stderr(&stderr);
    Err(AgentError::FileSystemError(if stderr.is_empty() {
        format!("{} failed with status {}", command, status)
    } else {
        format!("{} failed with status {}: {}", command, status, stderr)
    }))
}

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

/// Derive an HTTP(S) base URL from a WebSocket backend_url.
/// Converts wss://host/ws -> https://host and ws://host/ws -> http://host.
pub fn ws_url_to_http_base(ws_url: &str) -> String {
    let mut base = ws_url
        .replace("wss://", "https://")
        .replace("ws://", "http://");
    // Strip the trailing "/ws" path segment (substring match, not character-set).
    if base.ends_with("/ws") {
        base = base[..base.len() - 3].to_string();
    }
    if base.ends_with('/') {
        base = base[..base.len() - 1].to_string();
    }
    base
}

// ---------------------------------------------------------------------------
// Host mount-namespace helpers
// ---------------------------------------------------------------------------

/// True when this process shares PID 1's mount namespace.
///
/// `ProtectSystem=` / `PrivateMounts=` (the remote-agent systemd unit) give the
/// agent a private mount NS. Loop-mounts created there are invisible to
/// containerd, so install files land on the host directory while the file
/// explorer lists the empty disk image.
pub fn same_mount_namespace_as_init() -> bool {
    match (
        std::fs::read_link("/proc/self/ns/mnt"),
        std::fs::read_link("/proc/1/ns/mnt"),
    ) {
        (Ok(self_ns), Ok(init_ns)) => self_ns == init_ns,
        // If we cannot tell, assume we are in the host NS (dev / non-Linux).
        _ => true,
    }
}

/// Run `command args` in PID 1's mount namespace via `nsenter`.
///
/// When we already share that namespace this is a direct exec. On failure we
/// do **not** fall back to a local `mount` — that is what caused the
/// file-explorer / container split-brain.
pub fn run_in_host_mount_ns(command: &str, args: &[&str]) -> AgentResult<()> {
    if same_mount_namespace_as_init() {
        return run_command_sync(command, args);
    }
    let mut ns_args: Vec<&str> = Vec::with_capacity(4 + args.len());
    ns_args.extend_from_slice(&["-t", "1", "-m", "--", command]);
    ns_args.extend_from_slice(args);
    run_command_sync("nsenter", &ns_args)
}

/// Like [`run_in_host_mount_ns`] but captures stdout.
pub fn run_in_host_mount_ns_capture(command: &str, args: &[&str]) -> AgentResult<String> {
    if same_mount_namespace_as_init() {
        return run_command_capture(command, args);
    }
    let mut ns_args: Vec<&str> = Vec::with_capacity(4 + args.len());
    ns_args.extend_from_slice(&["-t", "1", "-m", "--", command]);
    ns_args.extend_from_slice(args);
    run_command_capture("nsenter", &ns_args)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ws_url_to_http_base_strips_ws_suffix() {
        assert_eq!(
            ws_url_to_http_base("wss://panel.example/ws"),
            "https://panel.example"
        );
        assert_eq!(
            ws_url_to_http_base("ws://localhost:3000/ws"),
            "http://localhost:3000"
        );
    }

    #[test]
    fn same_mount_namespace_as_init_does_not_panic() {
        // In CI / cargo test we share the host NS (or cannot read /proc/1).
        let _ = same_mount_namespace_as_init();
    }

    #[test]
    fn run_command_capture_returns_stdout() {
        let out = run_command_capture("echo", &["loop-ok"]).expect("echo");
        assert_eq!(out.trim(), "loop-ok");
    }

    #[test]
    fn run_command_capture_includes_stderr_on_failure() {
        let err = run_command_capture("sh", &["-c", "echo boom >&2; exit 7"]).unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("7"), "{msg}");
        assert!(msg.contains("boom"), "{msg}");
    }

    #[test]
    fn child_stderr_truncated_and_stripped() {
        let long = "A".repeat(5000);
        let s = sanitize_child_stderr(&format!("{}\x00\x1b[31m", long));
        assert!(s.len() <= 2048, "len={}", s.len());
        assert!(!s.contains('\x00'));
    }

    #[test]
    fn run_command_capture_drains_output_larger_than_pipe_buffer() {
        // 128 KiB >> the 64 KiB Linux pipe buffer; before the concurrent
        // drain this deadlocked until the 600s timeout.
        let out = run_command_capture("sh", &["-c", "head -c 131072 /dev/zero | tr '\\000' 'a'"])
            .expect("large output command");
        assert_eq!(out.len(), 131_072);
        assert!(out.bytes().all(|b| b == b'a'));
    }

    #[test]
    fn run_command_capture_drains_large_stderr_on_failure() {
        let err = run_command_capture(
            "sh",
            &[
                "-c",
                "head -c 131072 /dev/zero | tr '\\000' 'b' >&2; exit 3",
            ],
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("status"), "{err}");
        assert!(err.contains('3'), "{err}");
        // Stderr is drained (no deadlock) and then truncated to the 2 KiB cap.
        assert!(err.contains("bbbbbbbbbbbbbbbbbbbb"), "{err}");
        assert!(
            err.len() < 10_000,
            "stderr must be truncated, len={}",
            err.len()
        );
    }

    #[test]
    fn timed_out_child_is_killed_and_reaped() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("child.pid");
        let pid_arg = pid_file.to_string_lossy().to_string();
        let result = run_command_sync_with_timeout(
            "sh",
            &["-c", "echo $$ > \"$1\"; exec sleep 30", "sh", &pid_arg],
            1,
        );
        assert!(result.is_err(), "must time out");
        let msg = result.unwrap_err().to_string();
        assert!(msg.contains("timed out"), "{msg}");
        let pid: i32 = std::fs::read_to_string(&pid_file)
            .expect("pid file")
            .trim()
            .parse()
            .expect("pid");
        // After kill+wait the process is gone (not a zombie waiting for reap).
        assert!(
            !std::path::Path::new(&format!("/proc/{}", pid)).exists(),
            "timed out child {} was not reaped",
            pid
        );
    }

    #[test]
    fn hardened_command_clears_inherited_environment() {
        let out = run_command_capture("env", &[]).expect("env");
        let keys: Vec<&str> = out
            .lines()
            .filter_map(|l| l.split_once('=').map(|(k, _)| k))
            .collect();
        assert!(keys.contains(&"PATH"), "PATH must be allow-listed: {out}");
        assert!(keys.contains(&"LANG"), "LANG must be allow-listed: {out}");
        assert!(
            !keys.contains(&"NODE_API_KEY"),
            "secrets must not be inherited: {out}"
        );
        assert!(
            keys.len() <= 2,
            "only PATH and LANG should be present: {out}"
        );
    }
}

#[cfg(test)]
mod kill_on_drop_tests {
    use super::*;

    #[tokio::test]
    async fn hardened_tokio_command_kills_child_when_dropped_by_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("child.pid");
        let pid_arg = pid_file.to_string_lossy().to_string();
        let mut cmd = hardened_tokio_command("sh");
        cmd.args(["-c", "echo $$ > \"$1\"; exec sleep 30", "sh", &pid_arg]);
        let result =
            tokio::time::timeout(std::time::Duration::from_millis(300), cmd.output()).await;
        assert!(result.is_err(), "command must hit the timeout");
        // The future (and Child) was dropped with kill_on_drop(true).
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        loop {
            if let Ok(pid) = std::fs::read_to_string(&pid_file) {
                let pid = pid.trim().to_string();
                if !pid.is_empty() && !std::path::Path::new(&format!("/proc/{}", pid)).exists() {
                    break;
                }
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed-out child was not killed/reaped"
            );
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }
}
