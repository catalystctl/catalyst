//! Backup creation, restoration, upload, and download handlers.

use super::*;

/// Temp dirs for active streaming restores: requestId -> staging dir.
/// prepare creates a CSPRNG dir; finish looks it up (never recomputes a
/// predictable name). Stays in this module so no cross-file changes needed.
static RESTORE_TMP_DIRS: std::sync::LazyLock<std::sync::Mutex<HashMap<String, PathBuf>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

fn restore_tmp_dirs_lock() -> std::sync::MutexGuard<'static, HashMap<String, PathBuf>> {
    RESTORE_TMP_DIRS.lock().unwrap_or_else(|poisoned| {
        warn!("RESTORE_TMP_DIRS mutex was poisoned; recovering inner map");
        poisoned.into_inner()
    })
}

/// Guard that deletes a temp path on drop unless disarmed (early-return safe).
struct TempGuard {
    path: Option<PathBuf>,
}

impl TempGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }
    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempGuard {
    fn drop(&mut self) {
        if let Some(p) = self.path.take() {
            let _ = std::fs::remove_file(&p);
            let _ = std::fs::remove_dir_all(&p);
        }
    }
}

/// Create an O_EXCL 0600 temp file with a >=128-bit CSPRNG suffix next to
/// `target` (same dir → same-fs rename), sync it, and return its path.
/// Replaces predictable `with_extension("...")` temp names.
/// (Test-only: production decrypt streams via `secure_temp_sibling`.)
#[cfg(test)]
async fn create_decrypt_temp(target: &Path) -> AgentResult<(tokio::fs::File, PathBuf)> {
    let dir = target
        .parent()
        .ok_or_else(|| AgentError::InvalidRequest("Invalid backup path".to_string()))?;
    tokio::fs::create_dir_all(dir).await.map_err(|e| {
        AgentError::FileSystemError(format!("Failed to create backup directory: {}", e))
    })?;
    for _ in 0..8 {
        let unique: u128 = rand::random();
        let candidate = dir.join(format!(".decrypt-{:032x}.tmp", unique));
        match tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&candidate)
            .await
        {
            Ok(f) => return Ok((f, candidate)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                return Err(AgentError::FileSystemError(format!(
                    "Failed to create decrypt temp: {}",
                    e
                )));
            }
        }
    }
    Err(AgentError::FileSystemError(
        "Failed to create unique decrypt temp after retries".to_string(),
    ))
}

/// Depth of a member's parent directory below the archive root, used to
/// resolve a link target relative to the link's own directory.
fn archive_dir_depth(member: &str) -> usize {
    Path::new(member)
        .parent()
        .map(|parent| {
            parent
                .components()
                .filter(|c| matches!(c, std::path::Component::Normal(_)))
                .count()
        })
        .unwrap_or(0)
}

/// True when a link target keeps pointing inside the archive once resolved
/// from the link's own directory (`dir_depth` levels below the root).
///
/// Server directories contain symlinks and hard links constantly — SteamCMD,
/// Proton and plugin managers create them — so they have to restore. Only a
/// target that can redirect a later extraction member outside the tree is
/// unsafe:
///
///   * a relative target that never climbs above the archive root is internal;
///   * the container mounts the server directory at `/data`, so an absolute
///     target under it is internal too (`resolve_beneath` re-roots those, and
///     the container resolves them to the server directory itself);
///   * any other absolute target, or a relative one that escapes, is refused.
fn link_target_stays_inside(dir_depth: usize, target: &str) -> bool {
    if target.is_empty() {
        return false;
    }
    if target.starts_with('/') {
        if target == crate::file_manager::CONTAINER_DATA_ROOT {
            return true;
        }
        // `/data/...` is the container's own mount root; anything else
        // absolute, or a `/data` path that climbs back out, is not internal.
        return match target.strip_prefix(&format!("{}/", crate::file_manager::CONTAINER_DATA_ROOT))
        {
            Some(rest) => normalize_relative_target(0, rest).is_some(),
            None => false,
        };
    }
    normalize_relative_target(dir_depth, target).is_some()
}

/// Walk a relative link target from `start_depth` (the link's own directory
/// depth below the archive root), returning the resulting depth. `None` when
/// it climbs above the archive root, i.e. escapes it.
fn normalize_relative_target(start_depth: usize, target: &str) -> Option<usize> {
    let mut depth = start_depth as isize;
    for component in target.split('/') {
        match component {
            "" | "." => {}
            ".." => {
                depth -= 1;
                if depth < 0 {
                    return None;
                }
            }
            _ => depth += 1,
        }
    }
    Some(depth as usize)
}

/// The path a container-absolute link target points at, relative to the server
/// directory. `None` for an absolute target outside the container root (or a
/// relative one, which the caller resolves against the link's parent).
fn container_relative_target(target: &Path) -> Option<PathBuf> {
    let text = target.to_string_lossy();
    if text == crate::file_manager::CONTAINER_DATA_ROOT {
        return Some(PathBuf::new());
    }
    let rest = text.strip_prefix(&format!("{}/", crate::file_manager::CONTAINER_DATA_ROOT))?;
    // `/data/../..` must not be re-rooted into an escaping path.
    normalize_relative_target(0, rest)?;
    Some(PathBuf::from(rest))
}

/// Canonicalize the deepest existing ancestor of `path` and re-append the
/// not-yet-existing tail. Used to resolve a custom backup root before any
/// mkdir: a symlinked root passes lexical checks but redirects every later
/// operation to the link target.
fn canonicalize_with_missing_tail(path: &Path) -> std::io::Result<PathBuf> {
    let mut ancestor = path;
    let mut tail: Vec<&std::ffi::OsStr> = Vec::new();
    loop {
        match ancestor.canonicalize() {
            Ok(canon) => {
                let mut result = canon;
                for comp in tail.iter().rev() {
                    result.push(comp);
                }
                return Ok(result);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                match (ancestor.file_name(), ancestor.parent()) {
                    (Some(name), Some(parent)) => {
                        tail.push(name);
                        ancestor = parent;
                    }
                    _ => return Err(e),
                }
            }
            Err(e) => return Err(e),
        }
    }
}

/// `tar -tv` always prints a link's target, so a listing without one is
/// malformed: refuse it rather than assume it is safe.
fn malformed_link_entry(line: &str) -> AgentError {
    AgentError::SecurityViolation(format!("Backup contains malformed link entry: {}", line))
}

/// Event the panel uses to take a server out of RESTORING as soon as a restore
/// fails. Without it the server waits out the stuck-state watchdog (15 minutes)
/// and the operator never learns the restore was refused. `None` when the
/// request carries no serverId to report against.
fn restore_failure_event(msg: &Value, error: &str) -> Option<Value> {
    let server_id = msg.get("serverId").and_then(|value| value.as_str())?;
    let mut event = json!({
        "type": "backup_restore_failed",
        "serverId": server_id,
        "error": error,
    });
    if let Some(backup_id) = msg.get("backupId").and_then(|value| value.as_str()) {
        event["backupId"] = json!(backup_id);
    }
    Some(event)
}

/// Outcome of the optional encryption step of a create-backup request.
#[derive(Debug, PartialEq, Eq)]
enum BackupEncryption {
    /// The panel sent no key: a plaintext archive is exactly what was asked for.
    NotRequested,
    /// The archive on disk is ciphertext.
    Encrypted,
    /// A key was sent and encryption failed, so the archive on disk is still
    /// plaintext. The file is kept — a failed encryption must not destroy the
    /// operator's data — but the backup must fail.
    Failed(String),
}

impl BackupEncryption {
    /// The `encrypted` flag a finished (`backup_complete`) backup carries.
    fn is_encrypted(&self) -> bool {
        matches!(self, Self::Encrypted)
    }

    /// Why this backup must be reported as failed, when it must.
    ///
    /// A key in the request means the panel asked for an encrypted archive. If
    /// that step failed, announcing `backup_complete` (even with
    /// `encrypted: false`) let the panel publish the plaintext file to S3/SFTP
    /// and record it as encrypted: a storage reader without the Catalyst key
    /// could read the server's files, and every restore then failed
    /// (GHSA-hg89-9qpg-jx76). Encryption that was never requested is not a
    /// failure and keeps reporting a plain backup.
    fn failure(&self) -> Option<&str> {
        match self {
            Self::Failed(reason) => Some(reason.as_str()),
            Self::NotRequested | Self::Encrypted => None,
        }
    }
}

/// Event the panel keys off to fail a backup outright, instead of a
/// `backup_complete` that would publish the archive. `None` when the request
/// names no server to attribute the failure to.
fn backup_failure_event(msg: &Value, backup_name: &str, error: &str) -> Option<Value> {
    let server_id = msg.get("serverId").and_then(|value| value.as_str())?;
    let mut event = json!({
        "type": "backup_failed",
        "serverId": server_id,
        "backupName": backup_name,
        "error": error,
    });
    if let Some(backup_id) = msg.get("backupId").and_then(|value| value.as_str()) {
        event["backupId"] = json!(backup_id);
    }
    Some(event)
}

/// Pre-list a backup tarball (buffered restore path): reject absolute paths,
/// `..`, link targets that escape the archive, and device/fifo/socket entries,
/// then enforce count/size/ratio caps.
///
/// Uses `-tvf`, not `-tzvf`: backups may be stored uncompressed (`.tar`) and
/// GNU tar auto-detects gzip on read, whereas `-z` forces gzip and fails with
/// "Cannot list backup archive" on a plain tar.
async fn prevalidate_backup_tarball(archive: &Path, compressed_len: u64) -> AgentResult<()> {
    let out = tokio::process::Command::new("tar")
        .args(["-tvf", &archive.to_string_lossy()])
        .output()
        .await
        .map_err(|e| AgentError::IoError(format!("Failed to list backup: {}", e)))?;
    if !out.status.success() {
        return Err(AgentError::IoError(
            "Cannot list backup archive".to_string(),
        ));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut count = 0usize;
    let mut total = 0u64;
    for line in stdout.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let flag = line.chars().next().unwrap_or('-');
        match flag {
            // Links are ordinary members here; their target is graded below.
            'l' | 'h' => {}
            'c' | 'b' | 'p' | 's' => {
                return Err(AgentError::SecurityViolation(format!(
                    "Backup contains unsafe entry type '{}': {}",
                    flag, line
                )));
            }
            '-' | 'd' => {}
            _ => {
                return Err(AgentError::SecurityViolation(format!(
                    "Backup contains unsupported entry type: {}",
                    line
                )));
            }
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 6 {
            continue;
        }
        // Symlinks print `name -> target`, hard links `name link to member`.
        let raw_name = parts[5..].join(" ");
        let (name, link_target) = match flag {
            'l' => raw_name
                .split_once(" -> ")
                .ok_or_else(|| malformed_link_entry(line))?,
            'h' => raw_name
                .split_once(" link to ")
                .ok_or_else(|| malformed_link_entry(line))?,
            _ => (raw_name.as_str(), ""),
        };
        let name = name.trim_end_matches('/');
        if name.is_empty() || name == "." {
            continue;
        }
        if !link_target.is_empty()
            && !link_target_stays_inside(archive_dir_depth(name), link_target)
        {
            return Err(AgentError::SecurityViolation(format!(
                "Backup contains link escaping the server directory: {}",
                line
            )));
        }
        let p = Path::new(name);
        if p.is_absolute()
            || p.components().any(|c| {
                matches!(
                    c,
                    std::path::Component::ParentDir
                        | std::path::Component::RootDir
                        | std::path::Component::Prefix(_)
                )
            })
        {
            return Err(AgentError::SecurityViolation(format!(
                "Backup contains escaping path: {}",
                name
            )));
        }
        total = total.saturating_add(parts[2].replace(',', "").parse().unwrap_or(0));
        count += 1;
    }
    if count > 50_000 {
        return Err(AgentError::SecurityViolation(format!(
            "Backup has too many entries ({} > 50000)",
            count
        )));
    }
    if total > 10 * 1024 * 1024 * 1024 {
        return Err(AgentError::SecurityViolation(format!(
            "Backup uncompressed size too large ({} bytes)",
            total
        )));
    }
    // Only meaningful for compressed archives: an uncompressed tar cannot
    // expand, so this can never trip on the plain `.tar` variant.
    if compressed_len > 0 && total > compressed_len.saturating_mul(100) {
        return Err(AgentError::SecurityViolation(format!(
            "Backup compression ratio too high ({} -> {} bytes)",
            compressed_len, total
        )));
    }
    Ok(())
}

/// Validate the extracted restore tree: every entry canonicalizes inside the
/// base and no symlink (dangling or not) escapes it. Links into the
/// container's own mount root (`/data/...`) count as inside — see
/// [`container_relative_target`].
async fn validate_restore_tree(dir: &Path, canonical_base: &Path) -> AgentResult<()> {
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        let mut entries = tokio::fs::read_dir(&current)
            .await
            .map_err(|e| AgentError::FileSystemError(format!("Cannot read dir: {}", e)))?;
        while let Some(entry) = entries
            .next_entry()
            .await
            .map_err(|e| AgentError::FileSystemError(format!("Error reading entry: {}", e)))?
        {
            let path = entry.path();
            let ft = entry
                .file_type()
                .await
                .map_err(|e| AgentError::FileSystemError(format!("Error reading entry: {}", e)))?;
            if ft.is_symlink() {
                let target = tokio::fs::read_link(&path)
                    .await
                    .map_err(|e| AgentError::FileSystemError(format!("Cannot read link: {}", e)))?;
                let parent = path.parent().unwrap_or(&current);
                // A link into the container's own mount root (`/data/...`) is
                // internal: the container resolves it inside the server
                // directory, and `resolve_beneath` re-roots it the same way on
                // the host. Any other absolute target is graded as written, so
                // it escapes the base and aborts the restore.
                let resolved = match container_relative_target(&target) {
                    Some(relative) => canonical_base.join(relative),
                    None => parent.join(&target),
                };
                let dangerous = match tokio::fs::canonicalize(&resolved).await {
                    Ok(c) => !c.starts_with(canonical_base),
                    Err(_) => {
                        // Dangling: lexical normalize (`..` pops) from parent.
                        let mut norm = PathBuf::new();
                        for comp in resolved.components() {
                            match comp {
                                std::path::Component::ParentDir => {
                                    norm.pop();
                                }
                                std::path::Component::CurDir => {}
                                c => norm.push(c.as_os_str()),
                            }
                        }
                        !norm.starts_with(canonical_base)
                    }
                };
                if dangerous {
                    return Err(AgentError::SecurityViolation(format!(
                        "Backup contains symlink escaping the server directory: {} -> {}",
                        path.display(),
                        target.display()
                    )));
                }
                continue;
            }
            if ft.is_dir() {
                let canon = tokio::fs::canonicalize(&path).await.map_err(|e| {
                    AgentError::FileSystemError(format!("Cannot resolve dir: {}", e))
                })?;
                if !canon.starts_with(canonical_base) {
                    return Err(AgentError::SecurityViolation(format!(
                        "Backup wrote outside the server directory: {}",
                        path.display()
                    )));
                }
                stack.push(path);
            } else if ft.is_file() {
                let canon = tokio::fs::canonicalize(&path).await.map_err(|e| {
                    AgentError::FileSystemError(format!("Cannot resolve file: {}", e))
                })?;
                if !canon.starts_with(canonical_base) {
                    return Err(AgentError::SecurityViolation(format!(
                        "Backup wrote outside the server directory: {}",
                        path.display()
                    )));
                }
            } else {
                return Err(AgentError::SecurityViolation(format!(
                    "Backup contains special file: {}",
                    path.display()
                )));
            }
        }
    }
    Ok(())
}

/// File extension for a backup archive: gzip when compressing, plain tar when
/// the panel asks for an uncompressed archive.
fn backup_archive_extension(compressed: bool) -> &'static str {
    if compressed { "tar.gz" } else { "tar" }
}

/// `tar` create flags matching [`backup_archive_extension`].
fn backup_tar_create_flag(compressed: bool) -> &'static str {
    if compressed { "-czf" } else { "-cf" }
}

impl WebSocketHandler {
    pub(crate) async fn cleanup_all_uploads(&self) {
        let sessions: Vec<BackupUploadSession> = {
            let mut uploads = self.active_uploads.write().await;
            uploads.drain().map(|(_, session)| session).collect()
        };

        for session in sessions {
            let path = session.path.clone();
            drop(session.file);
            let _ = tokio::fs::remove_file(&path).await;
        }
    }

    pub(crate) async fn cleanup_stale_uploads(&self) {
        let now = tokio::time::Instant::now();
        let sessions: Vec<BackupUploadSession> = {
            let mut uploads = self.active_uploads.write().await;
            let stale_keys: Vec<String> = uploads
                .iter()
                .filter(|(_, session)| {
                    now.duration_since(session.last_activity) > BACKUP_UPLOAD_INACTIVITY_TIMEOUT
                })
                .map(|(key, _)| key.clone())
                .collect();

            stale_keys
                .into_iter()
                .filter_map(|key| uploads.remove(&key))
                .collect()
        };

        for session in sessions {
            let path = session.path.clone();
            drop(session.file);
            let _ = tokio::fs::remove_file(&path).await;
        }
    }

    pub(crate) async fn handle_create_backup(
        &self,
        msg: &Value,
        _write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let server_id = msg["serverId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverId".to_string()))?;
        let server_uuid = msg["serverUuid"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverUuid".to_string()))?;
        let backup_name = msg["backupName"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing backupName".to_string()))?;
        // Backup names become filenames: single safe segment, no `/`, no `..`.
        shell_utils::validate_safe_path_segment(backup_name, "backupName")?;
        // One local backup pipeline at a time, including compression and
        // encryption. Different servers otherwise compete for the same disks
        // and CPU outside their game-container resource limits.
        static BACKUP_GATE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
        let _backup_permit = BACKUP_GATE
            .acquire()
            .await
            .map_err(|e| AgentError::InternalError(format!("Backup semaphore closed: {}", e)))?;
        let backup_path_override = msg["backupPath"].as_str();
        let backup_id = msg["backupId"].as_str();
        // The panel sends compressed=false to store a plain `.tar`. Absent or
        // true keeps the historical gzip behaviour.
        let compressed = msg
            .get("compressed")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);

        shell_utils::validate_safe_path_segment(server_uuid, "serverUuid")?;
        let backup_root = self.backup_root_from_msg(msg)?;
        let server_dir = self.config.server.data_dir.join(server_uuid);
        if let Some(provided) = msg["serverDir"].as_str() {
            let derived = server_dir.to_string_lossy();
            if provided != derived {
                warn!(
                    "Ignoring backend-provided serverDir for {}: '{}' (using '{}')",
                    server_uuid, provided, derived
                );
            }
        }
        let backup_path = match backup_path_override {
            Some(path) => {
                self.resolve_backup_path(server_uuid, path, true, backup_root.as_deref())
                    .await?
            }
            None => {
                let filename = format!("{}.{}", backup_name, backup_archive_extension(compressed));
                self.resolve_backup_path(server_uuid, &filename, true, backup_root.as_deref())
                    .await?
            }
        };
        let backup_dir = backup_path
            .parent()
            .map(PathBuf::from)
            .unwrap_or_else(|| self.backup_base_dir(server_uuid, backup_root.as_deref()));

        if !server_dir.exists() {
            return Err(AgentError::NotFound(format!(
                "Server directory not found: {}",
                server_dir.display()
            )));
        }

        tokio::fs::create_dir_all(&backup_dir).await?;

        info!(
            "Creating backup {} for server {} at {}",
            backup_name,
            server_id,
            backup_path.display()
        );

        // Live archives may be inconsistent; a source-tree fsync does not
        // quiesce the game. tar reads dirty pages through the page cache, so
        // forcing every source file to storage first only creates writeback
        // contention for this server and its neighbours.
        let container_id = self.resolve_container_id(server_id, server_uuid).await;
        if !container_id.is_empty() {
            match self.runtime.is_container_running(&container_id).await {
                Ok(true) => {
                    warn!(
                        "Creating backup while container {} is running — archive may be inconsistent",
                        container_id
                    );
                }
                Ok(false) => {}
                Err(e) => {
                    warn!(
                        "Could not check container running state before backup {}: {}",
                        container_id, e
                    );
                }
            }
        }

        let archive_result = tokio::process::Command::new("tar")
            .arg(backup_tar_create_flag(compressed))
            .arg(&backup_path)
            .arg("-C")
            .arg(&server_dir)
            .arg(".")
            .output()
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to run tar: {}", e)))?;

        if !archive_result.status.success() {
            let stderr = String::from_utf8_lossy(&archive_result.stderr);
            return Err(AgentError::IoError(format!(
                "Backup archive failed: {}",
                stderr
            )));
        }

        // Optionally encrypt the backup if an encryption key is provided.
        // A key in the request means the operator asked for an encrypted
        // archive; its absence means a plaintext archive is the deliverable.
        let encryption = if let Some(enc_key_b64) =
            msg.get("encryptionKey").and_then(|v| v.as_str())
        {
            // Wrap the decoded key in Zeroizing so it is cleared from memory
            // on drop, preventing persistence in memory/swap/core dumps (UF-09/14).
            let key = zeroize::Zeroizing::new(
                base64::engine::general_purpose::STANDARD
                    .decode(enc_key_b64)
                    .map_err(|e| {
                        AgentError::InvalidRequest(format!("Invalid encryption key: {}", e))
                    })?,
            );
            // SEC-M (A11-6): stream in 64 KiB chunks — never hold the whole
            // archive in RAM (whole-file read+encrypt allocates >=2x size).
            // The ciphertext is staged in an exclusive 0600 temp sibling and
            // renamed over the archive only after a full fsync. Blocking std
            // I/O runs on the blocking pool (crypto helpers are synchronous).
            let backup_path_for_task = backup_path.clone();
            let key_for_task = key.clone();
            let encrypt_result = tokio::task::spawn_blocking(move || -> Result<u64, String> {
                let mut reader = std::fs::File::open(&backup_path_for_task)
                    .map_err(|e| format!("failed to open backup: {}", e))?;
                let (mut tmp, tmp_path) =
                    backup_crypto::secure_temp_sibling(&backup_path_for_task)?;
                let total =
                    backup_crypto::encrypt_backup_streaming(&mut reader, &mut tmp, &key_for_task)
                        .map_err(|e| format!("Backup encryption failed: {}", e))?;
                tmp.sync_all()
                    .map_err(|e| format!("failed to sync staged ciphertext: {}", e))?;
                std::fs::rename(&tmp_path, &backup_path_for_task)
                    .map_err(|e| format!("failed to publish encrypted backup: {}", e))?;
                Ok(total)
            })
            .await
            .map_err(|e| AgentError::IoError(format!("encryption task failed: {}", e)))?;
            match encrypt_result {
                Ok(total) => {
                    info!(
                        "Backup {} encrypted successfully ({} bytes)",
                        backup_name, total
                    );
                    BackupEncryption::Encrypted
                }
                Err(e) => {
                    // Encryption failure should not destroy the unencrypted backup
                    warn!("Backup encryption failed for {}: {}", backup_name, e);
                    self.report_error(
                        ErrorLevel::Error,
                        "agent:backup_encrypt",
                        &format!("Backup encryption failed for {}: {}", backup_name, e),
                        None,
                        None,
                    )
                    .await;
                    BackupEncryption::Failed(e)
                }
            }
        } else {
            BackupEncryption::NotRequested
        };

        // GHSA-hg89-9qpg-jx76: the panel asked for an encrypted archive and did
        // not get one. The plaintext file stays on disk (a failed encryption
        // must not destroy the operator's data), but the job must not report
        // success — the panel would upload that file to S3/SFTP and record it
        // as encrypted. Report the failure instead and stop here.
        if let Some(reason) = encryption.failure() {
            self.report_backup_failure(
                msg,
                backup_name,
                &format!("Backup encryption failed for {}: {}", backup_name, reason),
            )
            .await;
            return Ok(());
        }

        let encrypted = encryption.is_encrypted();

        // Compute checksum on the FINAL on-disk file (after encryption if applicable)
        let mut file = tokio::fs::File::open(&backup_path).await?;
        let mut hasher = Sha256::new();
        let mut buffer = [0u8; 8192];
        loop {
            let read = file.read(&mut buffer).await?;
            if read == 0 {
                break;
            }
            hasher.update(&buffer[..read]);
        }
        let checksum = hasher
            .finalize()
            .iter()
            .map(|b| format!("{:02x}", b))
            .collect::<String>();

        let final_metadata = tokio::fs::metadata(&backup_path).await?;
        let final_size_mb = final_metadata.len() as f64 / (1024.0 * 1024.0);

        let event = json!({
            "type": "backup_complete",
            "serverId": server_id,
            "backupName": backup_name,
            "backupPath": backup_path.to_string_lossy(),
            "sizeMb": final_size_mb,
            "checksum": checksum,
            "backupId": backup_id,
            "encrypted": encrypted,
            "timestamp": crate::clock::now_millis(),
        });

        // P1-27: completion must survive a disconnect — send now or replay.
        self.send_or_buffer_event(&event.to_string()).await?;

        Ok(())
    }

    pub(crate) async fn handle_restore_backup(
        &self,
        msg: &Value,
        _write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let server_id = msg["serverId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverId".to_string()))?;
        let backup_path = msg["backupPath"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing backupPath".to_string()))?;
        let server_uuid = msg
            .get("serverUuid")
            .and_then(|value| value.as_str())
            .unwrap_or(server_id);

        shell_utils::validate_safe_path_segment(server_uuid, "serverUuid")?;
        let backup_root = self.backup_root_from_msg(msg)?;
        let server_dir = self.config.server.data_dir.join(server_uuid);
        if let Some(provided) = msg["serverDir"].as_str() {
            let derived = server_dir.to_string_lossy();
            if provided != derived {
                warn!(
                    "Ignoring backend-provided serverDir for {}: '{}' (using '{}')",
                    server_uuid, provided, derived
                );
            }
        }
        let backup_file = self
            .resolve_backup_path(server_uuid, backup_path, false, backup_root.as_deref())
            .await?;

        if !backup_file.exists() {
            return Err(AgentError::NotFound(format!(
                "Backup file not found: {}",
                backup_file.display()
            )));
        }

        // Determine the actual file to extract from (may be decrypted to a temp file).
        // SEC-H-07: the decrypted plaintext goes to an O_EXCL 0600 CSPRNG temp
        // next to the backup (never a predictable `.tar.gz.decrypting` name),
        // fsynced, with a Drop guard so early returns clean it up.
        let actual_backup_file: PathBuf;
        let mut cleanup_temp: Option<TempGuard> = None;
        if let Some(enc_key_b64) = msg.get("encryptionKey").and_then(|v| v.as_str()) {
            // Wrap the decoded key in Zeroizing so it is cleared from memory
            // on drop, preventing persistence in memory/swap/core dumps (UF-09/14).
            let key = zeroize::Zeroizing::new(
                base64::engine::general_purpose::STANDARD
                    .decode(enc_key_b64)
                    .map_err(|e| {
                        AgentError::InvalidRequest(format!("Invalid encryption key: {}", e))
                    })?,
            );
            // SEC-M (A11-6): stream in 64 KiB chunks — never hold the whole
            // archive or its plaintext in RAM (decrypt+write allocates >=2x).
            // Blocking std I/O on the blocking pool; the O_EXCL 0600 temp and
            // TempGuard cleanup semantics are unchanged.
            let backup_file_for_task = backup_file.clone();
            let key_for_task = key.clone();
            let decrypt_result = tokio::task::spawn_blocking(move || -> Result<PathBuf, String> {
                let mut reader = std::fs::File::open(&backup_file_for_task)
                    .map_err(|e| format!("failed to open backup: {}", e))?;
                let (mut tmp, tmp_path) =
                    backup_crypto::secure_temp_sibling(&backup_file_for_task)?;
                backup_crypto::decrypt_backup_streaming(&mut reader, &mut tmp, &key_for_task)
                    .map_err(|e| format!("Backup decryption failed: {}", e))?;
                tmp.sync_all()
                    .map_err(|e| format!("failed to sync decrypt temp: {}", e))?;
                drop(tmp);
                Ok(tmp_path)
            })
            .await
            .map_err(|e| AgentError::IoError(format!("decryption task failed: {}", e)))?
            .map_err(|e| AgentError::InvalidRequest(format!("Backup decryption failed: {}", e)))?;
            let guard = TempGuard::new(decrypt_result.clone());
            info!("Backup decrypted successfully for restore");
            actual_backup_file = decrypt_result;
            cleanup_temp = Some(guard);
        } else {
            actual_backup_file = backup_file.clone();
        }
        // Optional checksum verification when the panel supplies one.
        if let Some(expected) = msg.get("checksum").and_then(|v| v.as_str()) {
            let mut file = tokio::fs::File::open(&actual_backup_file).await?;
            let mut hasher = Sha256::new();
            let mut buffer = [0u8; 8192];
            loop {
                let read = file.read(&mut buffer).await?;
                if read == 0 {
                    break;
                }
                hasher.update(&buffer[..read]);
            }
            let actual = hasher
                .finalize()
                .iter()
                .map(|b| format!("{:02x}", b))
                .collect::<String>();
            if actual != expected.to_lowercase() {
                return Err(AgentError::SecurityViolation(format!(
                    "Backup checksum mismatch: expected {}, got {}",
                    expected, actual
                )));
            }
        }

        // Decompression bomb protection: reject oversized backup files
        const MAX_LOCAL_BACKUP_BYTES: u64 = 10 * 1024 * 1024 * 1024; // 10 GB
        let backup_metadata = tokio::fs::metadata(&actual_backup_file)
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to read backup metadata: {}", e)))?;
        if backup_metadata.len() > MAX_LOCAL_BACKUP_BYTES {
            return Err(AgentError::InvalidRequest(format!(
                "Backup file too large ({} bytes, max {} bytes)",
                backup_metadata.len(),
                MAX_LOCAL_BACKUP_BYTES
            )));
        }
        // TempGuard drops the decrypt temp on any early return below.
        // SEC-C-03: pre-list the tarball and reject absolute / `..` /
        // escaping-link / device-fifo-socket entries + count/size/ratio caps
        // BEFORE anything is written.
        prevalidate_backup_tarball(&actual_backup_file, backup_metadata.len()).await?;

        // SEC-H-13: refuse extraction when the archive cannot fit in free space.
        ensure_restore_fits(&actual_backup_file, &server_dir).await?;

        // Extract to a secure temp directory (O_EXCL CSPRNG sibling of the
        // server dir — never the predictable `{uuid}.tmp_restore` name) so
        // validation happens BEFORE any data touches the live directory.
        // A guard removes it on any early return.
        let tmp_parent = server_dir.parent().unwrap_or(&server_dir);
        let tmp_dir: PathBuf = {
            let mut created = None;
            for _ in 0..8 {
                let unique: u128 = rand::random();
                let candidate = tmp_parent.join(format!(".restore-{:032x}.tmp", unique));
                match tokio::fs::create_dir(&candidate).await {
                    Ok(()) => {
                        created = Some(candidate);
                        break;
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => {
                        return Err(AgentError::IoError(format!(
                            "Failed to create temp restore dir: {}",
                            e
                        )));
                    }
                }
            }
            created.ok_or_else(|| {
                AgentError::IoError(
                    "Failed to create unique temp restore dir after retries".to_string(),
                )
            })?
        };

        // Guard removes the temp dir on any early return below.
        let mut tmp_guard = TempGuard::new(tmp_dir.clone());

        info!(
            "Restoring backup {} for server {} into temp dir {}",
            backup_file.display(),
            server_id,
            tmp_dir.display()
        );

        // `-xf`, not `-xzf`: backups may be uncompressed (`.tar`) and GNU tar
        // auto-detects gzip on read, while `-z` forces gzip and fails on a
        // plain tar.
        let restore_result = tokio::process::Command::new("tar")
            .arg("-xf")
            .arg(&actual_backup_file)
            .arg("-C")
            .arg(&tmp_dir)
            // SECURITY: extract as agent-controlled, not archive-controlled —
            // never restore archive-supplied ownership/permissions (root tar
            // otherwise honors --same-owner and suid bits). `--anchored`
            // excludes are defense in depth; prevalidation is primary.
            // (`--no-devices` is not a GNU tar flag — device entries are
            // rejected by prevalidation + post-scan instead.)
            .arg("--no-same-owner")
            .arg("--no-same-permissions")
            .arg("--anchored")
            .arg("--exclude=../*")
            .arg("--exclude=/*")
            .output()
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to run tar: {}", e)))?;

        if !restore_result.status.success() {
            let stderr = String::from_utf8_lossy(&restore_result.stderr);
            // Guards clean up temp extraction dir + decrypt temp.
            return Err(AgentError::IoError(format!(
                "Backup restore failed: {}",
                stderr
            )));
        }

        // Decrypt temp no longer needed past successful extraction.
        drop(cleanup_temp.take());

        // Validate the whole tree (regular files escaping, not just symlinks).
        // Guard removes tmp_dir on escape.
        let canonical_tmp = tokio::fs::canonicalize(&tmp_dir)
            .await
            .map_err(|e| AgentError::FileSystemError(format!("Cannot resolve temp dir: {}", e)))?;
        validate_restore_tree(&tmp_dir, &canonical_tmp).await?;

        // Validation passed — swap restored data into place. On a systemd
        // loop-mount this copies onto the image then swaps children; it never
        // remove_dir_all + rename over the live mount.
        self.storage_manager
            .replace_directory_contents(&server_dir, &tmp_dir)
            .await?;
        // Swap consumed the temp tree (mounted: copied; unmounted: renamed).
        // Disarm so the guard does not delete the live dir after rename.
        tmp_guard.disarm();

        // Ensure restored data is owned by container user
        if let Err(e) = chown_to_container_user(&server_dir).await {
            warn!("Failed to chown restored server directory: {}", e);
        }

        let backup_id = msg["backupId"].as_str();
        let event = if let Some(id) = backup_id {
            json!({
                "type": "backup_restore_complete",
                "serverId": server_id,
                "backupPath": backup_path,
                "backupId": id,
            })
        } else {
            json!({
                "type": "backup_restore_complete",
                "serverId": server_id,
                "backupPath": backup_path,
            })
        };

        // P1-27: completion must survive a disconnect — send now or replay.
        self.send_or_buffer_event(&event.to_string()).await?;

        Ok(())
    }

    /// Best-effort: tell the panel a restore failed so it can revert the server
    /// out of RESTORING immediately (see [`restore_failure_event`]).
    pub(crate) async fn report_restore_failure(&self, msg: &Value, error: &str) {
        let event = match restore_failure_event(msg, error) {
            Some(event) => event,
            None => return,
        };
        if let Err(e) = self.send_or_buffer_event(&event.to_string()).await {
            warn!("Failed to report restore failure to the panel: {}", e);
        }
    }

    /// Best-effort: tell the panel a backup failed so the pending row is failed
    /// and the server released instead of waiting out the stuck-state watchdog
    /// (see [`backup_failure_event`]). This is the only outcome a backup whose
    /// requested encryption failed may report (GHSA-hg89-9qpg-jx76).
    pub(crate) async fn report_backup_failure(&self, msg: &Value, backup_name: &str, error: &str) {
        let event = match backup_failure_event(msg, backup_name, error) {
            Some(event) => event,
            None => return,
        };
        if let Err(e) = self.send_or_buffer_event(&event.to_string()).await {
            warn!("Failed to report backup failure to the panel: {}", e);
        }
    }

    pub(crate) async fn check_restore_symlinks(
        &self,
        dir: &std::path::Path,
        canonical_base: &std::path::Path,
        dangerous: &mut Vec<String>,
    ) -> AgentResult<()> {
        let mut stack = vec![dir.to_path_buf()];
        while let Some(current) = stack.pop() {
            let mut entries = tokio::fs::read_dir(&current)
                .await
                .map_err(|e| AgentError::FileSystemError(format!("Cannot read dir: {}", e)))?;
            while let Some(entry) = entries
                .next_entry()
                .await
                .map_err(|e| AgentError::FileSystemError(format!("Error reading entry: {}", e)))?
            {
                let path = entry.path();
                match entry.file_type().await {
                    Ok(ft) if ft.is_symlink() => {
                        if let Ok(target) = tokio::fs::read_link(&path).await {
                            let parent = path.parent().unwrap_or(&current);
                            let resolved = parent.join(&target);
                            // Dangling links must be graded lexically normalized,
                            // never Ok-by-default: `out -> ../../host` has no
                            // canonical form yet escapes the jail.
                            let is_dangerous =
                                if let Ok(canon) = tokio::fs::canonicalize(&resolved).await {
                                    !canon.starts_with(canonical_base)
                                } else {
                                    let mut norm = PathBuf::new();
                                    for comp in resolved.components() {
                                        match comp {
                                            std::path::Component::ParentDir => {
                                                norm.pop();
                                            }
                                            std::path::Component::CurDir => {}
                                            c => norm.push(c.as_os_str()),
                                        }
                                    }
                                    !norm.starts_with(canonical_base)
                                };
                            if is_dangerous {
                                dangerous.push(format!(
                                    "{} -> {}",
                                    path.display(),
                                    target.display()
                                ));
                            }
                        }
                    }
                    Ok(ft) if ft.is_dir() => {
                        stack.push(path);
                    }
                    _ => {}
                }
            }
        }
        Ok(())
    }

    pub(crate) async fn handle_delete_backup(
        &self,
        msg: &Value,
        _write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let server_id = msg["serverId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverId".to_string()))?;
        let backup_path = msg["backupPath"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing backupPath".to_string()))?;
        let server_uuid = msg
            .get("serverUuid")
            .and_then(|value| value.as_str())
            .unwrap_or(server_id);

        let backup_root = self.backup_root_from_msg(msg)?;
        let backup_file = self
            .resolve_backup_path(server_uuid, backup_path, false, backup_root.as_deref())
            .await?;
        if backup_file.exists() {
            tokio::fs::remove_file(&backup_file).await?;
        }

        let event = json!({
            "type": "backup_delete_complete",
            "serverId": server_id,
            "backupPath": backup_path,
        });

        // P1-27: completion must survive a disconnect — send now or replay.
        self.send_or_buffer_event(&event.to_string()).await?;

        Ok(())
    }

    pub(crate) async fn handle_download_backup_start(
        &self,
        msg: &Value,
        write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let request_id = msg["requestId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing requestId".to_string()))?;
        let server_id = msg["serverId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverId".to_string()))?;
        let backup_path = msg["backupPath"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing backupPath".to_string()))?;
        let server_uuid = msg
            .get("serverUuid")
            .and_then(|value| value.as_str())
            .unwrap_or(server_id);

        let backup_root = match self.backup_root_from_msg(msg) {
            Ok(r) => r,
            Err(e) => {
                let event = json!({
                    "type": "backup_download_response",
                    "requestId": request_id,
                    "serverId": server_id,
                    "success": false,
                    "error": format!("{}", e),
                });
                send_ws_with_timeout(write, Message::Text(event.to_string().into()))
                    .await
                    .map_err(|e| AgentError::NetworkError(e.to_string()))?;
                return Ok(());
            }
        };
        let backup_file = match self
            .resolve_backup_path(server_uuid, backup_path, false, backup_root.as_deref())
            .await
        {
            Ok(f) => f,
            Err(e) => {
                let event = json!({
                    "type": "backup_download_response",
                    "requestId": request_id,
                    "serverId": server_id,
                    "success": false,
                    "error": format!("{}", e),
                });
                send_ws_with_timeout(write, Message::Text(event.to_string().into()))
                    .await
                    .map_err(|e| AgentError::NetworkError(e.to_string()))?;
                return Ok(());
            }
        };
        if !backup_file.exists() {
            let event = json!({
                "type": "backup_download_response",
                "requestId": request_id,
                "serverId": server_id,
                "success": false,
                "error": "Backup file not found",
            });
            send_ws_with_timeout(write, Message::Text(event.to_string().into()))
                .await
                .map_err(|e| AgentError::NetworkError(e.to_string()))?;
            return Ok(());
        }

        let event = json!({
            "type": "backup_download_response",
            "requestId": request_id,
            "serverId": server_id,
            "success": true,
        });
        send_ws_with_timeout(write, Message::Text(event.to_string().into()))
            .await
            .map_err(|e| AgentError::NetworkError(e.to_string()))?;
        Ok(())
    }

    pub(crate) async fn handle_download_backup(
        &self,
        msg: &Value,
        write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let request_id = msg["requestId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing requestId".to_string()))?;
        let server_id = msg["serverId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverId".to_string()))?;
        let backup_path = msg["backupPath"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing backupPath".to_string()))?;
        let server_uuid = msg
            .get("serverUuid")
            .and_then(|value| value.as_str())
            .unwrap_or(server_id);

        let backup_root = match self.backup_root_from_msg(msg) {
            Ok(r) => r,
            Err(e) => {
                let event = json!({
                    "type": "backup_download_chunk",
                    "requestId": request_id,
                    "serverId": server_id,
                    "error": format!("{}", e),
                    "done": true,
                });
                send_ws_with_timeout(write, Message::Text(event.to_string().into()))
                    .await
                    .map_err(|e| AgentError::NetworkError(e.to_string()))?;
                return Ok(());
            }
        };
        let backup_file = match self
            .resolve_backup_path(server_uuid, backup_path, false, backup_root.as_deref())
            .await
        {
            Ok(f) => f,
            Err(e) => {
                let event = json!({
                    "type": "backup_download_chunk",
                    "requestId": request_id,
                    "serverId": server_id,
                    "error": format!("{}", e),
                    "done": true,
                });
                send_ws_with_timeout(write, Message::Text(event.to_string().into()))
                    .await
                    .map_err(|e| AgentError::NetworkError(e.to_string()))?;
                return Ok(());
            }
        };
        if !backup_file.exists() {
            let event = json!({
                "type": "backup_download_chunk",
                "requestId": request_id,
                "serverId": server_id,
                "error": "Backup file not found",
                "done": true,
            });
            send_ws_with_timeout(write, Message::Text(event.to_string().into()))
                .await
                .map_err(|e| AgentError::NetworkError(e.to_string()))?;
            return Ok(());
        }

        let mut file = match tokio::fs::File::open(&backup_file).await {
            Ok(file) => file,
            Err(err) => {
                let event = json!({
                    "type": "backup_download_chunk",
                    "requestId": request_id,
                    "serverId": server_id,
                    "error": format!("Failed to open backup file: {}", err),
                    "done": true,
                });
                send_ws_with_timeout(write, Message::Text(event.to_string().into()))
                    .await
                    .map_err(|e| AgentError::NetworkError(e.to_string()))?;
                return Ok(());
            }
        };
        let mut buffer = vec![0u8; 256 * 1024];
        loop {
            let read = match file.read(&mut buffer).await {
                Ok(read) => read,
                Err(err) => {
                    let event = json!({
                        "type": "backup_download_chunk",
                        "requestId": request_id,
                        "serverId": server_id,
                        "error": format!("Failed to read backup file: {}", err),
                        "done": true,
                    });
                    send_ws_with_timeout(write, Message::Text(event.to_string().into()))
                        .await
                        .map_err(|e| AgentError::NetworkError(e.to_string()))?;
                    break;
                }
            };
            if read == 0 {
                let done_event = json!({
                    "type": "backup_download_chunk",
                    "requestId": request_id,
                    "serverId": server_id,
                    "done": true,
                });
                send_ws_with_timeout(write, Message::Text(done_event.to_string().into()))
                    .await
                    .map_err(|e| AgentError::NetworkError(e.to_string()))?;
                break;
            }

            let chunk = base64::engine::general_purpose::STANDARD.encode(&buffer[..read]);
            let event = json!({
                "type": "backup_download_chunk",
                "requestId": request_id,
                "serverId": server_id,
                "data": chunk,
                "done": false,
            });
            send_ws_with_timeout(write, Message::Text(event.to_string().into()))
                .await
                .map_err(|e| AgentError::NetworkError(e.to_string()))?;
        }

        Ok(())
    }

    pub(crate) async fn handle_upload_backup_start(
        &self,
        msg: &Value,
        write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let request_id = msg["requestId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing requestId".to_string()))?;

        // UF-16: Require cryptographically random request IDs to prevent
        // session injection. The requestId is used as a lookup key, so a
        // predictable ID allows any WS connection to inject chunks into
        // any session. Enforce minimum entropy by requiring sufficient length
        // and hex-like characters.
        if request_id.len() < 32 {
            return Err(AgentError::SecurityViolation(
                "Upload requestId must be at least 32 characters to prevent session injection"
                    .to_string(),
            ));
        }
        let backup_path = msg["backupPath"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing backupPath".to_string()))?;
        let server_uuid = msg
            .get("serverUuid")
            .and_then(|value| value.as_str())
            .unwrap_or_else(|| msg["serverId"].as_str().unwrap_or("unknown"));
        let backup_root = match self.backup_root_from_msg(msg) {
            Ok(r) => r,
            Err(e) => {
                let event = json!({
                    "type": "backup_upload_response",
                    "requestId": request_id,
                    "success": false,
                    "error": format!("{}", e),
                });
                send_ws_with_timeout(write, Message::Text(event.to_string().into()))
                    .await
                    .map_err(|e| AgentError::NetworkError(e.to_string()))?;
                return Ok(());
            }
        };
        let backup_file = match self
            .resolve_backup_path(server_uuid, backup_path, true, backup_root.as_deref())
            .await
        {
            Ok(f) => f,
            Err(e) => {
                let event = json!({
                    "type": "backup_upload_response",
                    "requestId": request_id,
                    "success": false,
                    "error": format!("{}", e),
                });
                send_ws_with_timeout(write, Message::Text(event.to_string().into()))
                    .await
                    .map_err(|e| AgentError::NetworkError(e.to_string()))?;
                return Ok(());
            }
        };
        // O_EXCL 0600 create: never follow a pre-existing symlink at the
        // destination; ELOOP/AlreadyExists fails closed.
        let file = {
            match tokio::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&backup_file)
                .await
            {
                Ok(f) => f,
                Err(e) => {
                    let event = json!({
                        "type": "backup_upload_response",
                        "requestId": request_id,
                        "success": false,
                        "error": format!("Failed to create upload file: {}", e),
                    });
                    send_ws_with_timeout(write, Message::Text(event.to_string().into()))
                        .await
                        .map_err(|e| AgentError::NetworkError(e.to_string()))?;
                    return Ok(());
                }
            }
        };

        let session = BackupUploadSession {
            file,
            path: backup_file.clone(),
            bytes_written: 0,
            last_activity: tokio::time::Instant::now(),
        };

        let old_session = {
            let mut uploads = self.active_uploads.write().await;
            let old = uploads.remove(request_id);
            uploads.insert(request_id.to_string(), session);
            old
        };
        if let Some(old) = old_session {
            let path = old.path.clone();
            drop(old.file);
            let _ = tokio::fs::remove_file(&path).await;
        }

        let event = json!({
            "type": "backup_upload_response",
            "requestId": request_id,
            "success": true,
        });
        send_ws_with_timeout(write, Message::Text(event.to_string().into()))
            .await
            .map_err(|e| AgentError::NetworkError(e.to_string()))?;
        Ok(())
    }

    pub(crate) async fn handle_upload_backup_chunk(
        &self,
        msg: &Value,
        write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let request_id = msg["requestId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing requestId".to_string()))?;
        let data = msg["data"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing data".to_string()))?;
        let chunk = base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|_| AgentError::InvalidRequest("Invalid chunk data".to_string()))?;

        // Check size limit under the map lock, then write via a cloned file
        // handle OUTSIDE the lock: holding the map write-lock across the disk
        // write serialized every upload session (and the stale-upload GC /
        // disconnect cleanup) behind one slow write. Chunks of one request are
        // processed sequentially by the WS read loop, so ordering is preserved.
        let chunk_len = chunk.len() as u64;
        enum ChunkError {
            WriteFailed(String),
            UnknownRequest,
        }
        let (write_target, current_len) = {
            let uploads = self.active_uploads.read().await;
            match uploads.get(request_id) {
                Some(session) => {
                    let next_total = session.bytes_written.saturating_add(chunk_len);
                    if next_total > MAX_BACKUP_UPLOAD_BYTES {
                        return Err(AgentError::InvalidRequest(format!(
                            "Upload too large (max {} bytes)",
                            MAX_BACKUP_UPLOAD_BYTES
                        )));
                    }
                    match session.file.try_clone().await {
                        Ok(f) => (Some(f), session.bytes_written),
                        Err(e) => {
                            return Err(AgentError::IoError(format!(
                                "Failed to clone upload handle: {}",
                                e
                            )));
                        }
                    }
                }
                None => (None, 0),
            }
        };
        let write_result: Result<(), ChunkError> = match write_target {
            Some(mut f) => {
                if let Err(e) = f.write_all(&chunk).await {
                    Err(ChunkError::WriteFailed(format!("Write failed: {}", e)))
                } else {
                    let mut uploads = self.active_uploads.write().await;
                    if let Some(session) = uploads.get_mut(request_id) {
                        session.bytes_written = current_len + chunk_len;
                        session.last_activity = tokio::time::Instant::now();
                    }
                    Ok(())
                }
            }
            None => Err(ChunkError::UnknownRequest),
        };

        // On fatal errors, remove the session and clean up the file on disk.
        if let Err(ref err) = write_result {
            let path_to_clean = match err {
                ChunkError::WriteFailed(_) => {
                    let mut uploads = self.active_uploads.write().await;
                    uploads.remove(request_id).map(|s| s.path)
                }
                ChunkError::UnknownRequest => None,
            };
            if let Some(path) = path_to_clean {
                let _ = tokio::fs::remove_file(&path).await;
            }
        }

        if let Err(err) = write_result {
            let error_msg = match &err {
                ChunkError::WriteFailed(msg) => msg.as_str(),
                ChunkError::UnknownRequest => "Unknown upload request",
            };
            let event = json!({
                "type": "backup_upload_chunk_response",
                "requestId": request_id,
                "success": false,
                "error": error_msg,
            });
            send_ws_with_timeout(write, Message::Text(event.to_string().into()))
                .await
                .map_err(|e| AgentError::NetworkError(e.to_string()))?;
            return Ok(());
        }

        let event = json!({
            "type": "backup_upload_chunk_response",
            "requestId": request_id,
            "success": true,
        });
        send_ws_with_timeout(write, Message::Text(event.to_string().into()))
            .await
            .map_err(|e| AgentError::NetworkError(e.to_string()))?;
        Ok(())
    }

    pub(crate) async fn handle_upload_backup_chunk_binary(
        &self,
        request_id: &str,
        data: &[u8],
    ) -> AgentResult<()> {
        if data.is_empty() {
            return Ok(());
        }

        // Resolve full session key. Callers may pass either a full requestId
        // (length-prefixed v2 frames) or a legacy 16-byte UUID prefix.
        let resolved_id = {
            let uploads = self.active_uploads.read().await;
            resolve_backup_upload_request_id(request_id, uploads.keys().map(|k| k.as_str()))
        };

        // Check size limit under the map lock, then write via a cloned handle
        // OUTSIDE the lock (see JSON chunk path above for the rationale).
        let data_len = data.len() as u64;
        let (write_target, current_len) = {
            let uploads = self.active_uploads.read().await;
            match uploads.get(&resolved_id) {
                Some(session) => {
                    let next_total = session.bytes_written.saturating_add(data_len);
                    if next_total > MAX_BACKUP_UPLOAD_BYTES {
                        return Err(AgentError::InvalidRequest(format!(
                            "Upload too large (max {} bytes)",
                            MAX_BACKUP_UPLOAD_BYTES
                        )));
                    }
                    match session.file.try_clone().await {
                        Ok(f) => (Some(f), session.bytes_written),
                        Err(e) => {
                            return Err(AgentError::IoError(format!(
                                "Failed to clone upload handle: {}",
                                e
                            )));
                        }
                    }
                }
                None => (None, 0),
            }
        };
        let write_result: Result<(), AgentError> = match write_target {
            Some(mut f) => {
                if let Err(e) = f.write_all(data).await {
                    Err(AgentError::IoError(format!(
                        "Failed to write backup chunk: {}",
                        e
                    )))
                } else {
                    let mut uploads = self.active_uploads.write().await;
                    if let Some(session) = uploads.get_mut(&resolved_id) {
                        session.bytes_written = current_len + data_len;
                        session.last_activity = tokio::time::Instant::now();
                    }
                    Ok(())
                }
            }
            None => Err(AgentError::InvalidRequest(
                "Unknown upload request".to_string(),
            )),
        };

        // On fatal errors, remove the session and clean up the file on disk.
        if let Err(ref err) = write_result {
            let path_to_clean = {
                let mut uploads = self.active_uploads.write().await;
                uploads.remove(&resolved_id).map(|s| s.path)
            };
            if let Some(path) = path_to_clean {
                let _ = tokio::fs::remove_file(&path).await;
            }
            return Err(match err {
                AgentError::InvalidRequest(msg) => AgentError::InvalidRequest(msg.clone()),
                AgentError::IoError(msg) => AgentError::IoError(msg.clone()),
                other => AgentError::InvalidRequest(other.to_string()),
            });
        }

        write_result
    }

    pub(crate) async fn handle_upload_backup_complete(
        &self,
        msg: &Value,
        write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let request_id = msg["requestId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing requestId".to_string()))?;
        let session = {
            let mut uploads = self.active_uploads.write().await;
            uploads.remove(request_id)
        };

        let bytes_received: u64;
        if let Some(mut s) = session {
            bytes_received = s.bytes_written;
            if let Err(e) = s.file.flush().await {
                let path = s.path.clone();
                drop(s);
                let _ = tokio::fs::remove_file(&path).await;
                let event = json!({
                    "type": "backup_upload_response",
                    "requestId": request_id,
                    "success": false,
                    "error": format!("Flush failed: {}", e),
                    "bytesReceived": bytes_received,
                });
                send_ws_with_timeout(write, Message::Text(event.to_string().into()))
                    .await
                    .map_err(|e| AgentError::NetworkError(e.to_string()))?;
                return Ok(());
            }
        } else {
            let event = json!({
                "type": "backup_upload_response",
                "requestId": request_id,
                "success": false,
                "error": "Unknown upload request",
                "bytesReceived": 0u64,
            });
            send_ws_with_timeout(write, Message::Text(event.to_string().into()))
                .await
                .map_err(|e| AgentError::NetworkError(e.to_string()))?;
            return Ok(());
        }

        let event = json!({
            "type": "backup_upload_response",
            "requestId": request_id,
            "success": true,
            "bytesReceived": bytes_received,
        });
        send_ws_with_timeout(write, Message::Text(event.to_string().into()))
            .await
            .map_err(|e| AgentError::NetworkError(e.to_string()))?;
        Ok(())
    }

    /// Read and validate the optional `backupRoot` message field.
    /// Absent, null, or empty string yields `None` (default behaviour).
    /// A present non-string value is rejected.
    fn backup_root_from_msg(&self, msg: &Value) -> AgentResult<Option<PathBuf>> {
        match msg.get("backupRoot") {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) if s.is_empty() => Ok(None),
            Some(Value::String(s)) => self.validate_backup_root(s).map(Some),
            Some(_) => Err(AgentError::InvalidRequest(
                "Invalid backup root: must be a string".to_string(),
            )),
        }
    }

    /// Validate an operator-supplied backup root directory.
    ///
    /// The root must be an absolute path outside system directories and
    /// outside `data_dir` (unless it lives under `data_dir/backups`).
    pub(crate) fn validate_backup_root(&self, root: &str) -> AgentResult<PathBuf> {
        // Check for the filesystem root before stripping: "/" would
        // otherwise become "" and report the wrong reason.
        if root == "/" {
            return Err(AgentError::InvalidRequest(
                "Invalid backup root: must not be the filesystem root".to_string(),
            ));
        }
        // Strip a single trailing slash before any other check.
        let root = root.strip_suffix('/').unwrap_or(root);
        if root.is_empty() {
            return Err(AgentError::InvalidRequest(
                "Invalid backup root: empty path".to_string(),
            ));
        }
        if root.len() > 512 {
            return Err(AgentError::InvalidRequest(
                "Invalid backup root: path too long (max 512 bytes)".to_string(),
            ));
        }
        if root.contains('\0') || root.contains('\\') || root.chars().any(|c| c.is_control()) {
            return Err(AgentError::InvalidRequest(
                "Invalid backup root: contains NUL, backslash, or control characters".to_string(),
            ));
        }
        let path = Path::new(root);
        if !path.is_absolute() {
            return Err(AgentError::InvalidRequest(
                "Invalid backup root: must be an absolute path".to_string(),
            ));
        }
        // Reject `.`/`..`/empty segments (which also rejects `//`).
        // Split the raw string: `components()` normalizes `.` away and
        // collapses `//`, hiding exactly what we need to reject.
        // The path is absolute (leading `/`) and any trailing `/` is stripped,
        // so every segment after the first must be non-empty and not `.`/`..`.
        for segment in root.split('/').skip(1) {
            if segment.is_empty() {
                return Err(AgentError::InvalidRequest(
                    "Invalid backup root: contains empty segment".to_string(),
                ));
            }
            if segment == "." || segment == ".." {
                return Err(AgentError::InvalidRequest(
                    "Invalid backup root: contains '.' or '..' segment".to_string(),
                ));
            }
        }
        Self::deny_system_prefixes(root)?;
        // Deny data_dir unless the root is under data_dir/backups.
        let data_dir = self.config.server.data_dir.to_string_lossy();
        let data_dir = data_dir.strip_suffix('/').unwrap_or(&data_dir);
        let backups_dir = format!("{}/backups", data_dir);
        let under_data_dir = root == data_dir || root.starts_with(&format!("{}/", data_dir));
        let under_backups = root == backups_dir || root.starts_with(&format!("{}/", backups_dir));
        if under_data_dir && !under_backups {
            return Err(AgentError::InvalidRequest(
                "Invalid backup root: must not be under the agent data directory (except data_dir/backups)"
                    .to_string(),
            ));
        }
        Ok(PathBuf::from(root))
    }

    /// Deny system directory prefixes for a backup root string.
    fn deny_system_prefixes(root: &str) -> AgentResult<()> {
        const DENIED_PREFIXES: &[&str] = &[
            "/bin", "/boot", "/dev", "/etc", "/lib", "/lib32", "/lib64", "/proc", "/root", "/run",
            "/sbin", "/sys", "/usr",
        ];
        for prefix in DENIED_PREFIXES {
            if root == *prefix || root.starts_with(&format!("{}/", prefix)) {
                return Err(AgentError::InvalidRequest(format!(
                    "Invalid backup root: must not be under {}",
                    prefix
                )));
            }
        }
        Ok(())
    }

    /// Re-apply the system-directory deny list and the data_dir rule to a
    /// resolved (canonicalized) root path, comparing against both the literal
    /// and canonicalized data_dir / data_dir/backups. Used after resolving a
    /// custom root to catch symlinked roots that lexical validation misses.
    fn validate_resolved_backup_root(&self, resolved: &Path) -> AgentResult<()> {
        let resolved_str = resolved.to_string_lossy();
        // A root symlinked to `/` resolves here; the lexical `/` rule misses it.
        if resolved.parent().is_none() || resolved_str == "/" {
            return Err(AgentError::InvalidRequest(
                "Invalid backup root: resolves to the filesystem root".to_string(),
            ));
        }
        Self::deny_system_prefixes(&resolved_str)?;

        // Check against both literal and canonicalized data_dir.
        let data_dir_literal = self.config.server.data_dir.to_string_lossy();
        let data_dir_literal = data_dir_literal
            .strip_suffix('/')
            .unwrap_or(&data_dir_literal);
        let backups_literal = format!("{}/backups", data_dir_literal);

        let data_dir_canon = self
            .config
            .server
            .data_dir
            .canonicalize()
            .unwrap_or_else(|_| self.config.server.data_dir.clone());
        let data_dir_canon_str = data_dir_canon.to_string_lossy();
        let backups_canon = data_dir_canon.join("backups");
        let backups_canon_str = backups_canon.to_string_lossy();

        let under_data_dir = resolved_str == data_dir_literal
            || resolved_str.starts_with(&format!("{}/", data_dir_literal))
            || resolved_str == data_dir_canon_str
            || resolved_str.starts_with(&format!("{}/", data_dir_canon_str));
        let under_backups = resolved_str == backups_literal
            || resolved_str.starts_with(&format!("{}/", backups_literal))
            || resolved_str == backups_canon_str
            || resolved_str.starts_with(&format!("{}/", backups_canon_str));

        if under_data_dir && !under_backups {
            return Err(AgentError::InvalidRequest(
                "Invalid backup root: resolves under the agent data directory (except data_dir/backups)"
                    .to_string(),
            ));
        }
        Ok(())
    }

    pub(crate) fn backup_base_dir(&self, server_uuid: &str, root: Option<&Path>) -> PathBuf {
        match root {
            Some(r) => r.join(server_uuid),
            None => self
                .config
                .server
                .data_dir
                .join("backups")
                .join(server_uuid),
        }
    }

    pub(crate) async fn resolve_backup_path(
        &self,
        server_uuid: &str,
        requested_path: &str,
        allow_create: bool,
        root: Option<&Path>,
    ) -> AgentResult<PathBuf> {
        shell_utils::validate_safe_path_segment(server_uuid, "serverUuid")?;

        // Resolve a custom root canonically and re-validate BEFORE any mkdir:
        // a symlinked root (e.g. /srv/backups -> /etc) passes the lexical
        // checks but would redirect every subsequent operation.
        let mut effective_root: Option<PathBuf> = match root {
            Some(r) => {
                let resolved = canonicalize_with_missing_tail(r).map_err(|e| {
                    AgentError::InvalidRequest(format!(
                        "Invalid backup root: cannot resolve: {}",
                        e
                    ))
                })?;
                self.validate_resolved_backup_root(&resolved)?;
                Some(resolved)
            }
            None => None,
        };

        let mut base_dir = self.backup_base_dir(server_uuid, effective_root.as_deref());
        // The root rule alone misses a root that is an ancestor of data_dir
        // (e.g. root=/var/lib, uuid=catalyst gives base_dir == data_dir).
        if effective_root.is_some() {
            self.validate_resolved_backup_root(&base_dir)?;
        }

        // Reject a symlink at the per-server base dir BEFORE any mkdir beneath
        // it — but only for a custom root. With the default root (None) an
        // operator symlink at <data_dir>/backups/<uuid> must keep working.
        if effective_root.is_some()
            && base_dir
                .symlink_metadata()
                .is_ok_and(|m| m.file_type().is_symlink())
        {
            return Err(AgentError::PermissionDenied(
                "Access denied: backup directory is a symbolic link".to_string(),
            ));
        }

        if allow_create {
            if let Some(r) = effective_root.clone() {
                tokio::fs::create_dir_all(&r).await.map_err(|e| {
                    AgentError::FileSystemError(format!(
                        "Failed to create backup root directory: {}",
                        e
                    ))
                })?;
                // Re-canonicalize after mkdir and re-check (narrows TOCTOU):
                // a component may have been swapped for a symlink between
                // the first check and the mkdir.
                let canon = tokio::fs::canonicalize(&r).await.map_err(|e| {
                    AgentError::FileSystemError(format!(
                        "Failed to resolve backup root directory: {}",
                        e
                    ))
                })?;
                self.validate_resolved_backup_root(&canon)?;
                if canon != r {
                    effective_root = Some(canon);
                    base_dir = self.backup_base_dir(server_uuid, effective_root.as_deref());
                    self.validate_resolved_backup_root(&base_dir)?;
                    if base_dir
                        .symlink_metadata()
                        .is_ok_and(|m| m.file_type().is_symlink())
                    {
                        return Err(AgentError::PermissionDenied(
                            "Access denied: backup directory is a symbolic link".to_string(),
                        ));
                    }
                }
            } else {
                // The `backups` root is a fixed, non-client-controlled path; the
                // per-server dir beneath it is created through the validated
                // resolver so a planted symlink at that name cannot make this
                // mkdir escape the backups tree (create_dir_all would follow it).
                let backups_root = self.config.server.data_dir.join("backups");
                tokio::fs::create_dir_all(&backups_root)
                    .await
                    .map_err(|e| {
                        AgentError::FileSystemError(format!(
                            "Failed to create backup directory: {}",
                            e
                        ))
                    })?;
            }
            crate::file_manager::ensure_dir_beneath_async(&base_dir, "").await?;
        }

        let requested = PathBuf::from(requested_path);
        if requested
            .components()
            .any(|component| matches!(component, std::path::Component::ParentDir))
        {
            return Err(AgentError::InvalidRequest(
                "Invalid backup path".to_string(),
            ));
        }

        let normalized = if requested.is_absolute() {
            // Backend sends absolute paths (e.g. /var/lib/catalyst/backups/<uuid>/file.tar.gz)
            // but we store backups under data_dir/backups/<uuid>/. Extract just the filename.
            let filename = requested
                .file_name()
                .ok_or_else(|| AgentError::InvalidRequest("Invalid backup path".to_string()))?;
            base_dir.join(filename)
        } else {
            base_dir.join(&requested)
        };

        let parent = normalized
            .parent()
            .ok_or_else(|| AgentError::InvalidRequest("Invalid backup path".to_string()))?;
        if allow_create {
            // Validate every component of the requested sub-path *before*
            // creating it: `create_dir_all` resolves (and follows) each one
            // first, so a planted symlink could make this mkdir escape.
            let rel_parent = normalized
                .parent()
                .and_then(|p| p.strip_prefix(&base_dir).ok())
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default();
            crate::file_manager::ensure_dir_beneath_async(&base_dir, &rel_parent).await?;
        }

        let base_canon = tokio::fs::canonicalize(&base_dir)
            .await
            .map_err(|_| AgentError::FileSystemError("Backup directory missing".to_string()))?;
        let parent_canon = tokio::fs::canonicalize(&parent)
            .await
            .map_err(|_| AgentError::InvalidRequest("Invalid backup path".to_string()))?;
        if !parent_canon.starts_with(&base_canon) {
            return Err(AgentError::PermissionDenied(
                "Access denied: path outside backup directory".to_string(),
            ));
        }
        // Ancestor re-validation (TOCTOU close): no component between base
        // and parent may be a symlink or escape the base.
        {
            let mut cur = parent_canon.clone();
            loop {
                if cur == base_canon {
                    break;
                }
                match std::fs::symlink_metadata(&cur) {
                    Ok(m) if m.file_type().is_symlink() => {
                        return Err(AgentError::PermissionDenied(
                            "Access denied: backup path ancestor is a symbolic link".to_string(),
                        ));
                    }
                    Ok(_) => {
                        if let Ok(c) = cur.canonicalize()
                            && !c.starts_with(&base_canon)
                        {
                            return Err(AgentError::PermissionDenied(
                                "Access denied: path outside backup directory".to_string(),
                            ));
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => {
                        return Err(AgentError::FileSystemError(format!(
                            "Cannot stat backup ancestor: {}",
                            e
                        )));
                    }
                }
                match cur.parent() {
                    Some(p) if p != cur => cur = p.to_path_buf(),
                    _ => break,
                }
            }
        }

        let file_name = normalized
            .file_name()
            .ok_or_else(|| AgentError::InvalidRequest("Invalid backup path".to_string()))?;
        if file_name == "." || file_name == ".." {
            return Err(AgentError::InvalidRequest(
                "Invalid backup path".to_string(),
            ));
        }
        let candidate = parent_canon.join(file_name);
        // Final-component symlink rejection: a dangling link at the target
        // must fail closed (upload/create use O_EXCL; restore/open reject).
        if candidate
            .symlink_metadata()
            .is_ok_and(|m| m.file_type().is_symlink())
        {
            return Err(AgentError::PermissionDenied(
                "Access denied: backup path is a symbolic link".to_string(),
            ));
        }
        if candidate.exists() {
            let canonical = candidate
                .canonicalize()
                .map_err(|_| AgentError::InvalidRequest("Invalid backup path".to_string()))?;
            if !canonical.starts_with(&base_canon) {
                return Err(AgentError::PermissionDenied(
                    "Access denied: path outside backup directory".to_string(),
                ));
            }
            return Ok(canonical);
        }

        Ok(candidate)
    }

    pub(crate) async fn handle_start_backup_stream(
        &self,
        msg: &Value,
        write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let request_id = msg["requestId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing requestId".to_string()))?;
        let server_uuid = msg["serverUuid"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverUuid".to_string()))?;

        shell_utils::validate_safe_path_segment(server_uuid, "serverUuid")?;
        let server_dir = self.config.server.data_dir.join(server_uuid);

        if !server_dir.exists() {
            return Err(AgentError::NotFound(format!(
                "Server directory not found: {}",
                server_dir.display()
            )));
        }

        info!(
            "Starting backup stream for {} from {}",
            server_uuid,
            server_dir.display()
        );

        let mut child = tokio::process::Command::new("tar")
            .arg("-cf")
            .arg("-")
            .arg("-C")
            .arg(&server_dir)
            .arg(".")
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .map_err(|e| AgentError::IoError(format!("Failed to spawn tar: {}", e)))?;

        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| AgentError::IoError("Failed to capture tar stdout".to_string()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| AgentError::IoError("Failed to capture tar stderr".to_string()))?;

        // Read stderr in background to avoid deadlock
        let stderr_task = tokio::spawn(async move {
            let mut stderr = stderr;
            let mut buf = Vec::new();
            use tokio::io::AsyncReadExt;
            let _ = stderr.read_to_end(&mut buf).await;
            buf
        });

        // Flow-control gate: the panel pauses this stream while the target
        // node's socket buffer is backed up, so a slow-but-healthy target
        // throttles the copy instead of failing it.
        let (flow_tx, mut flow_rx) = tokio::sync::watch::channel(false);
        self.backup_flow_gates
            .write()
            .await
            .insert(request_id.to_string(), flow_tx);

        let mut buf = vec![0u8; 64 * 1024]; // 64 KB read buffer
        let mut chunk_count: u64 = 0;

        // NOTE: the sink mutex is intentionally taken per-chunk rather than held
        // across the whole stream. Holding it here used to block every
        // control-plane message (power commands, acks, heartbeats) behind an
        // entire multi-GB tar transfer.
        loop {
            // While paused the tar pipe fills and tar blocks on write — that is
            // the backpressure. Nothing is buffered inside the panel.
            loop {
                if !*flow_rx.borrow() {
                    break;
                }
                if flow_rx.changed().await.is_err() {
                    break;
                }
            }
            use tokio::io::AsyncReadExt;
            match stdout.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    chunk_count += 1;
                    let sent = {
                        let mut w = write.lock().await;
                        tokio::time::timeout(
                            WS_SEND_TIMEOUT,
                            w.send(Message::Binary(buf[..n].to_vec().into())),
                        )
                        .await
                    };
                    if !matches!(sent, Ok(Ok(()))) {
                        child.kill().await.ok();
                        self.backup_flow_gates.write().await.remove(request_id);
                        return Err(AgentError::NetworkError(
                            "Failed to send backup chunk".to_string(),
                        ));
                    }
                    // Yield occasionally so other tasks (control messages, event
                    // monitor) stay responsive during long transfers.
                    if chunk_count.is_multiple_of(16) {
                        tokio::task::yield_now().await;
                    }
                }
                Err(e) => {
                    child.kill().await.ok();
                    self.backup_flow_gates.write().await.remove(request_id);
                    return Err(AgentError::IoError(format!(
                        "Failed to read tar output: {}",
                        e
                    )));
                }
            }
        }

        self.backup_flow_gates.write().await.remove(request_id);

        let status = child
            .wait()
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to wait for tar: {}", e)))?;

        let stderr_bytes = stderr_task.await.unwrap_or_default();

        if !status.success() {
            let code = status.code().unwrap_or(-1);
            return Err(AgentError::IoError(format!(
                "tar exited with code {}: {}",
                code,
                String::from_utf8_lossy(&stderr_bytes)
            )));
        }

        info!("Backup stream complete for {}", server_uuid);

        // Send completion signal as text frame
        let event = json!({
            "type": "backup_stream_complete",
            "requestId": request_id,
            "serverId": msg["serverId"],
            "success": true,
        });
        send_ws_with_timeout(write, Message::Text(event.to_string().into()))
            .await
            .map_err(|e| AgentError::NetworkError(e.to_string()))?;
        Ok(())
    }

    /// Pause or resume an in-flight backup stream.
    ///
    /// Sent by the panel while the target node's socket buffer is backed up so
    /// a bulk copy throttles instead of being aborted.
    pub(crate) async fn handle_backup_stream_flow(&self, msg: &Value) -> AgentResult<()> {
        let request_id = msg["requestId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing requestId".to_string()))?;
        let paused = msg["paused"].as_bool().unwrap_or(false);

        let gates = self.backup_flow_gates.read().await;
        match gates.get(request_id) {
            Some(sender) => {
                // Fails only when the receiver is gone, i.e. the stream ended.
                let _ = sender.send(paused);
                info!(
                    "Backup stream {} {} by panel flow control",
                    request_id,
                    if paused { "paused" } else { "resumed" }
                );
            }
            None => {
                debug!("Flow control for unknown backup stream {}", request_id);
            }
        }
        Ok(())
    }

    pub(crate) async fn handle_prepare_restore_stream(
        &self,
        msg: &Value,
        write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let request_id = msg["requestId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing requestId".to_string()))?;
        let server_uuid = msg["serverUuid"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverUuid".to_string()))?;

        shell_utils::validate_safe_path_segment(server_uuid, "serverUuid")?;
        let server_dir = self.config.server.data_dir.join(server_uuid);

        if let Some(provided) = msg["serverDir"].as_str() {
            let derived = server_dir.to_string_lossy();
            if provided != derived {
                warn!(
                    "Ignoring backend-provided serverDir for {}: '{}' (using '{}')",
                    server_uuid, provided, derived
                );
            }
        }

        // SEC-H-13: reject a second concurrent prepare with Busy BEFORE
        // creating anything (checked first so a rejected prepare leaves no
        // staging dir or tar child behind).
        {
            let streams = self.active_restore_streams.read().await;
            if !streams.is_empty() && !streams.contains_key(request_id) {
                return Err(AgentError::InternalError(
                    "restore busy: another restore stream is active".to_string(),
                ));
            }
        }

        // Extract into a secure temp directory (O_EXCL CSPRNG sibling — never
        // the predictable `{uuid}.tmp_restore_stream` name) so validation can
        // run before live server_dir is replaced.
        let tmp_parent = server_dir.parent().unwrap_or(&server_dir);
        let tmp_dir: PathBuf = {
            let mut created = None;
            for _ in 0..8 {
                let unique: u128 = rand::random();
                let candidate = tmp_parent.join(format!(".restore-stream-{:032x}.tmp", unique));
                match tokio::fs::create_dir(&candidate).await {
                    Ok(()) => {
                        created = Some(candidate);
                        break;
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => {
                        return Err(AgentError::IoError(format!(
                            "Failed to create temp restore directory: {}",
                            e
                        )));
                    }
                }
            }
            created.ok_or_else(|| {
                AgentError::IoError(
                    "Failed to create unique temp restore dir after retries".to_string(),
                )
            })?
        };

        info!(
            "Preparing restore stream for {} into temp dir {}",
            server_uuid,
            tmp_dir.display()
        );

        // Spawn tar with stdin piped. stdin stays in the Child so
        // write_restore_stream_chunk can access it via child.stdin.as_mut().
        // SECURITY: same hardening flags as the non-streaming restore —
        // never honor archive-supplied ownership/permissions during root
        // extraction. (`--no-devices` is not a GNU tar flag; device entries
        // are rejected by the streaming pre-scan below + post-scan.)
        let child = tokio::process::Command::new("tar")
            .arg("-xf")
            .arg("-")
            .arg("-C")
            .arg(&tmp_dir)
            .arg("--no-same-owner")
            .arg("--no-same-permissions")
            .arg("--anchored")
            .arg("--exclude=../*")
            .arg("--exclude=/*")
            .stdin(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .map_err(|e| AgentError::IoError(format!("Failed to spawn tar: {}", e)))?;

        // Remember the staging dir for finish (finish must never recompute a
        // predictable name). The map is the only routing source; serverUuid
        // is stored per-requestId in the byte-counter companion.
        restore_tmp_dirs_lock().insert(request_id.to_string(), tmp_dir.clone());
        self.active_restore_streams
            .write()
            .await
            .insert(request_id.to_string(), child);

        // Initialize byte counter to track restore stream size and prevent
        // decompression bombs (UF-07).
        self.active_restore_bytes_written
            .write()
            .await
            .insert(request_id.to_string(), 0u64);

        // serverUuid companion for chunk/finish match (replaces singleton id).
        self.active_restore_request_id
            .write()
            .await
            .replace(format!("{}:{}", request_id, server_uuid));

        let event = json!({
            "type": "prepare_restore_stream_response",
            "requestId": request_id,
            "success": true,
        });
        send_ws_with_timeout(write, Message::Text(event.to_string().into()))
            .await
            .map_err(|e| AgentError::NetworkError(e.to_string()))?;
        Ok(())
    }

    pub async fn write_restore_stream_chunk(
        &self,
        request_id: &str,
        data: &[u8],
    ) -> AgentResult<()> {
        // Acquire streams lock first (lock ordering: streams before bytes_written)
        let mut streams = self.active_restore_streams.write().await;
        if let Some(child) = streams.get_mut(request_id) {
            if let Some(stdin) = child.stdin.as_mut() {
                use tokio::io::AsyncWriteExt;
                stdin.write_all(data).await.map_err(|e| {
                    AgentError::IoError(format!("Failed to write to restore stdin: {}", e))
                })?;
            }
        } else {
            return Err(AgentError::InvalidRequest(
                "No active restore stream".to_string(),
            ));
        }
        drop(streams); // Release streams lock before acquiring bytes_written

        // Track bytes written and check against size limit
        let mut counters = self.active_restore_bytes_written.write().await;
        let counter = counters.entry(request_id.to_string()).or_insert(0);
        *counter = counter.saturating_add(data.len() as u64);
        if *counter > MAX_RESTORE_STREAM_BYTES {
            // Kill the tar process — stream exceeds decompression bomb limit
            let mut streams = self.active_restore_streams.write().await;
            if let Some(mut child) = streams.remove(request_id) {
                let _ = child.kill().await;
                // Reap zombie
                let _ = child.wait().await;
            }
            return Err(AgentError::SecurityViolation(format!(
                "Restore stream exceeded maximum size ({} bytes)",
                MAX_RESTORE_STREAM_BYTES
            )));
        }
        Ok(())
    }

    pub(crate) async fn handle_finish_restore_stream(
        &self,
        msg: &Value,
        write: &Arc<tokio::sync::Mutex<WsWrite>>,
    ) -> AgentResult<()> {
        let request_id = msg["requestId"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing requestId".to_string()))?;
        let server_uuid = msg["serverUuid"]
            .as_str()
            .ok_or_else(|| AgentError::InvalidRequest("Missing serverUuid".to_string()))?;

        // SEC-H-01/13: require serverUuid match with prepare for this requestId.
        {
            let guard = self.active_restore_request_id.read().await;
            if let Some(marker) = guard.as_deref() {
                let expected = format!("{}:{}", request_id, server_uuid);
                if marker != expected {
                    return Err(AgentError::InvalidRequest(format!(
                        "serverUuid mismatch for restore {}",
                        request_id
                    )));
                }
            }
        }

        let mut child = self
            .active_restore_streams
            .write()
            .await
            .remove(request_id)
            .ok_or_else(|| AgentError::InvalidRequest("No active restore stream".to_string()))?;

        *self.active_restore_request_id.write().await = None;

        // Close stdin (drop sends EOF)
        child.stdin.take();

        let stderr = child.stderr.take();
        let stderr_task = tokio::spawn(async move {
            if let Some(mut stderr) = stderr {
                let mut buf = Vec::new();
                use tokio::io::AsyncReadExt;
                let _ = stderr.read_to_end(&mut buf).await;
                String::from_utf8_lossy(&buf).to_string()
            } else {
                String::new()
            }
        });

        let server_dir = self.config.server.data_dir.join(server_uuid);
        // Staging dir recorded at prepare time — never recompute a name.
        let tmp_dir: PathBuf = match restore_tmp_dirs_lock().remove(request_id) {
            Some(d) => d,
            None => {
                return Err(AgentError::InvalidRequest(
                    "No active restore stream".to_string(),
                ));
            }
        };
        let mut tmp_guard = TempGuard::new(tmp_dir.clone());

        let status = child
            .wait()
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to wait for restore tar: {}", e)))?;

        if !status.success() {
            let stderr_output = stderr_task.await.unwrap_or_default();
            // Guard removes temp extraction — live server_dir untouched.
            return Err(AgentError::IoError(format!(
                "Restore tar failed: {}",
                stderr_output
            )));
        }

        // Validate the whole tree (regular files escaping, not just symlinks)
        // BEFORE replacing live data. Guard removes tmp_dir on escape.
        let canonical_tmp = match tokio::fs::canonicalize(&tmp_dir).await {
            Ok(p) => p,
            Err(e) => {
                return Err(AgentError::FileSystemError(format!(
                    "Cannot resolve temp restore dir: {}",
                    e
                )));
            }
        };
        validate_restore_tree(&tmp_dir, &canonical_tmp).await?;

        // Validation passed — swap restored data into place (mount-safe).
        self.storage_manager
            .replace_directory_contents(&server_dir, &tmp_dir)
            .await?;
        // Swap consumed the staging tree; disarm so the guard does not delete
        // the live dir after rename.
        tmp_guard.disarm();

        // Clean up byte counter for this restore stream
        self.active_restore_bytes_written
            .write()
            .await
            .remove(request_id);

        if let Err(e) = chown_to_container_user(&server_dir).await {
            warn!("Failed to chown restored directory: {}", e);
        }

        info!("Restore stream complete for {}", server_uuid);

        let event = json!({
            "type": "finish_restore_stream_response",
            "requestId": request_id,
            "success": true,
        });
        send_ws_with_timeout(write, Message::Text(event.to_string().into()))
            .await
            .map_err(|e| AgentError::NetworkError(e.to_string()))?;
        Ok(())
    }
}

#[cfg(test)]
mod restore_security_tests {
    use super::{
        TempGuard, create_decrypt_temp, prevalidate_backup_tarball, validate_restore_tree,
    };
    use std::path::PathBuf;

    async fn make_tarball(files: &[(&str, &str)], links: &[(&str, &str)]) -> PathBuf {
        let work = tempfile::tempdir().unwrap();
        for (name, data) in files {
            let p = work.path().join(name);
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(&p, data.as_bytes()).unwrap();
        }
        #[cfg(unix)]
        for (name, target) in links {
            std::os::unix::fs::symlink(target, work.path().join(name)).unwrap();
        }
        let out = work.path().join("out.tar.gz");
        let mut cmd = std::process::Command::new("tar");
        cmd.arg("-czf").arg(&out).arg("-C").arg(work.path());
        for (name, _) in files {
            cmd.arg(name);
        }
        for (name, _) in links {
            cmd.arg(name);
        }
        assert!(cmd.status().unwrap().success());
        let keep = tempfile::tempdir().unwrap().keep().join("out.tar.gz");
        std::fs::create_dir_all(keep.parent().unwrap()).unwrap();
        std::fs::copy(&out, &keep).unwrap();
        keep
    }

    #[tokio::test]
    async fn prevalidate_rejects_dotdot_member() {
        let work = tempfile::tempdir().unwrap();
        let archive = work.path().join("evil.tar.gz");
        let script = format!(
            "import tarfile,io; t=tarfile.open('{}','w:gz'); d=b'x'; i=tarfile.TarInfo('../evil.txt'); i.size=len(d); t.addfile(i,io.BytesIO(d)); t.close()",
            archive.display()
        );
        let status = std::process::Command::new("python3")
            .args(["-c", &script])
            .status();
        if !status.map(|s| s.success()).unwrap_or(false) {
            return; // python3 unavailable — skip
        }
        let len = std::fs::metadata(&archive).unwrap().len();
        let err = prevalidate_backup_tarball(&archive, len)
            .await
            .expect_err(".. member must be rejected");
        assert!(err.to_string().to_lowercase().contains("escap"), "{err}");
    }

    #[tokio::test]
    async fn prevalidate_rejects_symlink_member() {
        let archive = make_tarball(&[("ok.txt", "ok")], &[("link", "/etc/shadow")]).await;
        let len = std::fs::metadata(&archive).unwrap().len();
        let err = prevalidate_backup_tarball(&archive, len)
            .await
            .expect_err("symlink member must be rejected");
        assert!(
            err.to_string().to_lowercase().contains("symlink")
                || err.to_string().to_lowercase().contains("unsafe")
                || err.to_string().to_lowercase().contains("link"),
            "{err}"
        );
    }

    #[tokio::test]
    async fn prevalidate_accepts_benign_archive() {
        let archive = make_tarball(&[("a.txt", "hello"), ("sub/b.txt", "world")], &[]).await;
        let len = std::fs::metadata(&archive).unwrap().len();
        prevalidate_backup_tarball(&archive, len)
            .await
            .expect("benign ok");
    }

    #[tokio::test]
    async fn decrypt_temp_is_o_excl_0600_unpredictable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("backup.tar.gz");
        std::fs::write(&target, b"x").unwrap();
        let (_f1, p1) = create_decrypt_temp(&target).await.unwrap();
        let (_f2, p2) = create_decrypt_temp(&target).await.unwrap();
        assert_ne!(p1, p2, "temp names must be unpredictable");
        assert!(!p1.to_string_lossy().contains("decrypting"));
        for p in [&p1, &p2] {
            let mode = std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn temp_guard_cleans_up() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("tmpfile");
        std::fs::write(&p, b"x").unwrap();
        {
            let _g = TempGuard::new(p.clone());
        }
        assert!(!p.exists(), "guard must delete on drop");
        let p2 = dir.path().join("tmpfile2");
        std::fs::write(&p2, b"x").unwrap();
        {
            let mut g = TempGuard::new(p2.clone());
            g.disarm();
        }
        assert!(p2.exists(), "disarmed guard must keep file");
    }

    #[tokio::test]
    async fn dangling_symlink_escape_detected() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("srv");
        std::fs::create_dir_all(&base).unwrap();
        // Dangling link escaping via `..` — the old grader returned Ok.
        #[cfg(unix)]
        std::os::unix::fs::symlink("../../escaped", base.join("out")).unwrap();
        let canon = base.canonicalize().unwrap();
        let err = validate_restore_tree(&base, &canon)
            .await
            .expect_err("dangling escape must fail");
        assert!(
            err.to_string().to_lowercase().contains("symlink")
                || err.to_string().to_lowercase().contains("escap"),
            "{err}"
        );
    }

    #[tokio::test]
    async fn benign_intra_jail_link_passes() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("srv");
        std::fs::create_dir_all(base.join("sub")).unwrap();
        std::fs::write(base.join("sub").join("f.txt"), b"x").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("sub/f.txt", base.join("good")).unwrap();
        let canon = base.canonicalize().unwrap();
        validate_restore_tree(&base, &canon)
            .await
            .expect("benign ok");
    }
}

/// Resolve a binary-frame request id (full UUID or legacy 16-byte prefix) to the
/// full session key used by `upload_backup_start`.
///
/// Prefer exact match, then a unique prefix/suffix relationship. Ambiguous
/// matches keep the frame id so the write path fails cleanly rather than
/// writing into an arbitrary session.
pub(crate) fn resolve_backup_upload_request_id<'a, I>(request_id: &str, session_keys: I) -> String
where
    I: IntoIterator<Item = &'a str>,
{
    let keys: Vec<&str> = session_keys.into_iter().collect();
    if keys.contains(&request_id) {
        return request_id.to_string();
    }

    let prefix_matches: Vec<&str> = keys
        .iter()
        .copied()
        .filter(|k| k.starts_with(request_id) || request_id.starts_with(k))
        .collect();

    match prefix_matches.as_slice() {
        [only] => only.to_string(),
        // Ambiguous or no match: keep the frame id so the write path fails cleanly
        // rather than writing into an arbitrary session.
        _ => request_id.to_string(),
    }
}

/// Parse a backup upload binary frame into `(request_id, payload)`.
///
/// Supported layouts:
/// 1. **Length-prefixed (v2)** — `[u16 BE id_len][id UTF-8 bytes][payload]`.
///    Used by current backends so the full UUID is present on every chunk.
/// 2. **Legacy fixed 16-byte header** — first 16 bytes are a zero-padded UTF-8
///    prefix of the requestId; remainder is payload. Kept so older panels that
///    still truncate still work when the agent can uniquely resolve the session.
///
/// Disambiguation: if the first two bytes decode as a BE length `L` such that
/// `2 + L <= frame.len()` **and** the following `L` bytes are valid UTF-8 that
/// looks like a request id (printable, no NULs), treat as v2. Otherwise fall
/// back to the legacy 16-byte header when `frame.len() > 16`.
pub(crate) fn parse_backup_binary_frame(data: &[u8]) -> Option<(String, &[u8])> {
    if data.len() >= 2 {
        let id_len = u16::from_be_bytes([data[0], data[1]]) as usize;
        // Reject empty ids and frames that claim more bytes than available.
        // Also require at least one payload byte for a meaningful chunk
        // (empty payloads are no-ops upstream anyway).
        if id_len > 0 && data.len() >= 2 + id_len {
            let id_bytes = &data[2..2 + id_len];
            if looks_like_request_id(id_bytes)
                && let Ok(id) = std::str::from_utf8(id_bytes)
            {
                return Some((id.to_string(), &data[2 + id_len..]));
            }
        }
    }

    // Legacy: fixed 16-byte zero-padded UTF-8 prefix.
    if data.len() > 16 {
        let header = String::from_utf8_lossy(&data[..16])
            .trim_end_matches('\0')
            .to_string();
        if !header.is_empty() {
            return Some((header, &data[16..]));
        }
    }

    None
}

fn looks_like_request_id(bytes: &[u8]) -> bool {
    // UUID / request ids are printable ASCII without control chars or NULs.
    // Cap at 128 to reject pathological length claims that would otherwise
    // swallow almost the entire frame as an "id".
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    bytes
        .iter()
        .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'A'..=b'F' | b'-' | b'_' ))
}

#[cfg(test)]
mod request_id_tests {
    use super::{parse_backup_binary_frame, resolve_backup_upload_request_id};

    #[test]
    fn exact_match_preferred() {
        let full = "abcdef0123456789fedcba9876543210";
        let resolved = resolve_backup_upload_request_id(full, [full, "other-session"]);
        assert_eq!(resolved, full);
    }

    #[test]
    fn resolves_16_byte_prefix_to_full_uuid() {
        let full = "abcdef0123456789-fedc-ba98-7654-3210abcd";
        let prefix = &full[..16]; // historically truncated binary header
        assert_eq!(prefix.len(), 16);
        let resolved = resolve_backup_upload_request_id(prefix, [full, "zzzzzzzzzzzzzzzz-other"]);
        assert_eq!(resolved, full);
    }

    #[test]
    fn unknown_prefix_returns_input() {
        let resolved =
            resolve_backup_upload_request_id("deadbeefdeadbeef", ["session-a", "session-b"]);
        assert_eq!(resolved, "deadbeefdeadbeef");
    }

    #[test]
    fn ambiguous_prefix_does_not_pick_arbitrarily() {
        // Two sessions share the same 8-char prefix — must not inject into either.
        let a = "abcdef01-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
        let b = "abcdef01-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
        let resolved = resolve_backup_upload_request_id("abcdef01", [a, b]);
        assert_eq!(resolved, "abcdef01");
    }

    #[test]
    fn empty_session_set_returns_input() {
        let resolved = resolve_backup_upload_request_id("abcdef0123456789", std::iter::empty());
        assert_eq!(resolved, "abcdef0123456789");
    }

    #[test]
    fn longer_frame_id_matching_session_prefix_resolves() {
        // Frame carries a longer id that starts with a shorter session key.
        let session = "abcdef0123456789";
        let frame = format!("{session}-extra-suffix");
        let resolved = resolve_backup_upload_request_id(&frame, [session]);
        assert_eq!(resolved, session);
    }

    #[test]
    fn parse_length_prefixed_full_uuid() {
        let id = "abcdef01-2345-6789-abcd-ef0123456789";
        let payload = b"TARDATA";
        let id_bytes = id.as_bytes();
        let mut frame = Vec::with_capacity(2 + id_bytes.len() + payload.len());
        let len = id_bytes.len() as u16;
        frame.extend_from_slice(&len.to_be_bytes());
        frame.extend_from_slice(id_bytes);
        frame.extend_from_slice(payload);

        let (parsed_id, parsed_payload) = parse_backup_binary_frame(&frame).expect("parse");
        assert_eq!(parsed_id, id);
        assert_eq!(parsed_payload, payload);
    }

    #[test]
    fn parse_legacy_16_byte_prefix() {
        let full = "abcdef0123456789-fedc-ba98-7654-3210abcd";
        let mut header = [0u8; 16];
        header.copy_from_slice(full.as_bytes()[..16].as_ref());
        let payload = b"LEGACY";
        let mut frame = Vec::with_capacity(16 + payload.len());
        frame.extend_from_slice(&header);
        frame.extend_from_slice(payload);

        let (parsed_id, parsed_payload) = parse_backup_binary_frame(&frame).expect("parse");
        assert_eq!(parsed_id, &full[..16]);
        assert_eq!(parsed_payload, payload);
    }

    #[test]
    fn parse_rejects_empty_frame() {
        assert!(parse_backup_binary_frame(&[]).is_none());
        assert!(parse_backup_binary_frame(&[0, 0]).is_none());
    }
}

/// SEC-H-13: refuse extraction when the archive is larger than free space on
/// the destination filesystem (conservative: archive bytes * 3 headroom for
/// decompression expansion).
pub(crate) async fn ensure_restore_fits(
    archive: &std::path::Path,
    dest_dir: &std::path::Path,
) -> AgentResult<()> {
    let meta = tokio::fs::metadata(archive)
        .await
        .map_err(|e| AgentError::IoError(format!("stat archive: {}", e)))?;
    let need = meta.len().saturating_mul(3);
    let probe = if dest_dir.exists() {
        dest_dir.to_path_buf()
    } else {
        dest_dir
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| std::path::PathBuf::from("."))
    };
    let avail = crate::FileManager::available_bytes(&probe)?;
    if need > avail {
        return Err(AgentError::FileSystemError(format!(
            "No space left on device: need ~{} bytes, {} available",
            need, avail
        )));
    }
    Ok(())
}

#[cfg(test)]
mod backup_compression_tests {
    use super::{backup_archive_extension, backup_tar_create_flag, prevalidate_backup_tarball};

    #[test]
    fn extension_follows_compression_flag() {
        assert_eq!(backup_archive_extension(true), "tar.gz");
        assert_eq!(backup_archive_extension(false), "tar");
    }

    #[test]
    fn create_flag_follows_compression_flag() {
        assert_eq!(backup_tar_create_flag(true), "-czf");
        assert_eq!(backup_tar_create_flag(false), "-cf");
    }

    /// An uncompressed archive must still pass the restore pre-scan: `tar`
    /// detects the format itself, and the ratio guard only trips when the
    /// archive is actually compressed.
    #[tokio::test]
    async fn prevalidate_accepts_uncompressed_archive() {
        let work = tempfile::tempdir().unwrap();
        // 120 == b'x': compressible content, but the archive stays uncompressed.
        std::fs::write(work.path().join("a.txt"), vec![120u8; 64 * 1024]).unwrap();
        let archive = work.path().join("plain.tar");
        let status = std::process::Command::new("tar")
            .arg("-cf")
            .arg(&archive)
            .arg("-C")
            .arg(work.path())
            .arg("a.txt")
            .status()
            .unwrap();
        assert!(status.success());
        let len = std::fs::metadata(&archive).unwrap().len();
        prevalidate_backup_tarball(&archive, len)
            .await
            .expect("uncompressed archive must pass prevalidation");
    }
}

/// End-to-end coverage for the buffered restore path
/// (`handle_restore_backup`): pre-list -> free-space check -> extract ->
/// validate -> swap. Uses a real `tar` archive so a format regression (the
/// `-z`/auto-detect change) is caught here rather than on a customer node.
#[cfg(test)]
mod restore_flow_tests {
    use super::*;
    use crate::storage_manager::StorageManager;
    use std::path::Path;

    fn write_file(path: &Path, data: &[u8]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, data).unwrap();
    }

    /// Build `backups/<uuid>/<name>` from `src` with the given tar flags.
    fn make_backup(data_dir: &Path, uuid: &str, name: &str, src: &Path, flag: &str) -> PathBuf {
        let backup_dir = data_dir.join("backups").join(uuid);
        std::fs::create_dir_all(&backup_dir).unwrap();
        let archive = backup_dir.join(name);
        let status = std::process::Command::new("tar")
            .arg(flag)
            .arg(&archive)
            .arg("-C")
            .arg(src)
            .arg(".")
            .status()
            .unwrap();
        assert!(status.success(), "tar {flag} failed");
        archive
    }

    /// The extraction + validation + swap half of `handle_restore_backup`,
    /// with the same flags and ordering as production.
    async fn restore_into(data_dir: &Path, server_dir: &Path, archive: &Path) {
        let len = std::fs::metadata(archive).unwrap().len();
        prevalidate_backup_tarball(archive, len).await.unwrap();
        ensure_restore_fits(archive, server_dir).await.unwrap();

        let tmp_dir = data_dir.join(format!(".restore-{:032x}.tmp", rand::random::<u128>()));
        std::fs::create_dir(&tmp_dir).unwrap();
        let out = std::process::Command::new("tar")
            .arg("-xf")
            .arg(archive)
            .arg("-C")
            .arg(&tmp_dir)
            .arg("--no-same-owner")
            .arg("--no-same-permissions")
            .arg("--anchored")
            .arg("--exclude=../*")
            .arg("--exclude=/*")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "tar -xf failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );

        let canonical_tmp = tmp_dir.canonicalize().unwrap();
        validate_restore_tree(&tmp_dir, &canonical_tmp)
            .await
            .unwrap();

        let storage = StorageManager::new(data_dir.to_path_buf());
        storage
            .replace_directory_contents(server_dir, &tmp_dir)
            .await
            .unwrap();
    }

    /// A compressed backup of a plain directory must restore over the live
    /// server directory.
    #[tokio::test]
    async fn compressed_backup_restores_over_live_dir() {
        let root = tempfile::tempdir().unwrap();
        let data_dir = root.path().to_path_buf();
        let uuid = "11111111-2222-3333-4444-555555555555";
        let server_dir = data_dir.join(uuid);
        write_file(&server_dir.join("stale.txt"), b"stale");
        write_file(&server_dir.join("world/level.dat"), b"old");

        let staging = data_dir.join("staging");
        write_file(&staging.join("world/level.dat"), b"restored");
        write_file(&staging.join("server.properties"), b"motd=hi");
        let archive = make_backup(&data_dir, uuid, "nightly.tar.gz", &staging, "-czf");

        restore_into(&data_dir, &server_dir, &archive).await;

        assert!(
            !server_dir.join("stale.txt").exists(),
            "stale file survived"
        );
        assert_eq!(
            std::fs::read_to_string(server_dir.join("world/level.dat")).unwrap(),
            "restored"
        );
        assert_eq!(
            std::fs::read_to_string(server_dir.join("server.properties")).unwrap(),
            "motd=hi"
        );
    }

    /// An uncompressed backup (the new `compressed=false` variant) must restore
    /// through the same path: `tar` auto-detects the format on read.
    #[tokio::test]
    async fn uncompressed_backup_restores_over_live_dir() {
        let root = tempfile::tempdir().unwrap();
        let data_dir = root.path().to_path_buf();
        let uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let server_dir = data_dir.join(uuid);
        write_file(&server_dir.join("stale.txt"), b"stale");

        let staging = data_dir.join("staging");
        write_file(&staging.join("world/level.dat"), b"restored");
        let archive = make_backup(&data_dir, uuid, "nightly.tar", &staging, "-cf");

        restore_into(&data_dir, &server_dir, &archive).await;

        assert!(
            !server_dir.join("stale.txt").exists(),
            "stale file survived"
        );
        assert_eq!(
            std::fs::read_to_string(server_dir.join("world/level.dat")).unwrap(),
            "restored"
        );
    }

    /// Game server directories routinely contain symlinks (SteamCMD, Proton,
    /// plugin folders). A backup of one must restore.
    #[tokio::test]
    async fn backup_with_relative_symlink_restores() {
        let root = tempfile::tempdir().unwrap();
        let data_dir = root.path().to_path_buf();
        let uuid = "99999999-8888-7777-6666-555555555555";
        let server_dir = data_dir.join(uuid);
        write_file(&server_dir.join("stale.txt"), b"stale");

        let staging = data_dir.join("staging");
        write_file(&staging.join("versions/1.20/server.jar"), b"jar");
        #[cfg(unix)]
        std::os::unix::fs::symlink("versions/1.20/server.jar", staging.join("server.jar")).unwrap();
        let archive = make_backup(&data_dir, uuid, "nightly.tar.gz", &staging, "-czf");

        restore_into(&data_dir, &server_dir, &archive).await;

        assert!(server_dir.join("versions/1.20/server.jar").exists());
        assert!(server_dir.join("server.jar").is_symlink());
    }
}

/// Link policy for the restore pre-list: legitimate server-directory links
/// must pass, anything that could redirect an extraction outside the tree
/// must not.
#[cfg(test)]
mod backup_link_policy_tests {
    use super::*;

    #[test]
    fn relative_link_targets_are_graded_against_the_archive_root() {
        // Depth 0 (archive root) and depth 1 (one directory down).
        assert!(link_target_stays_inside(0, "world/a.txt"));
        assert!(link_target_stays_inside(0, "./world/a.txt"));
        assert!(link_target_stays_inside(1, "../world/a.txt"));
        assert!(link_target_stays_inside(2, "../../sibling"));
        assert!(!link_target_stays_inside(0, ".."));
        assert!(!link_target_stays_inside(0, "../../etc/passwd"));
        assert!(!link_target_stays_inside(1, "../../../etc/passwd"));
        assert!(!link_target_stays_inside(0, ""));
    }

    #[test]
    fn only_the_container_root_is_an_internal_absolute_target() {
        assert!(link_target_stays_inside(0, "/data"));
        assert!(link_target_stays_inside(0, "/data/world/level.dat"));
        assert!(!link_target_stays_inside(0, "/etc/shadow"));
        assert!(!link_target_stays_inside(0, "/datax/world"));
        // A `/data` prefix must not launder an escape.
        assert!(!link_target_stays_inside(0, "/data/../../etc/passwd"));
        assert!(!link_target_stays_inside(0, "/data/../etc"));
    }

    #[test]
    fn container_relative_target_maps_only_data_paths() {
        assert_eq!(
            container_relative_target(Path::new("/data/world/x")),
            Some(PathBuf::from("world/x"))
        );
        assert_eq!(
            container_relative_target(Path::new("/data")),
            Some(PathBuf::new())
        );
        assert_eq!(container_relative_target(Path::new("/etc/shadow")), None);
        assert_eq!(
            container_relative_target(Path::new("/data/../../etc/passwd")),
            None
        );
        assert_eq!(container_relative_target(Path::new("world/x")), None);
    }
}

/// The failure event the panel keys off to leave RESTORING early.
#[cfg(test)]
mod restore_failure_event_tests {
    use super::*;

    #[test]
    fn carries_server_backup_and_reason() {
        let msg = json!({
            "serverId": "srv-1",
            "serverUuid": "uuid-1",
            "backupId": "bkp-9",
            "backupPath": "/var/lib/catalyst/backups/uuid-1/nightly.tar.gz",
        });
        let event = restore_failure_event(&msg, "Backup contains link escaping").unwrap();
        assert_eq!(event["type"], json!("backup_restore_failed"));
        assert_eq!(event["serverId"], json!("srv-1"));
        assert_eq!(event["backupId"], json!("bkp-9"));
        assert_eq!(event["error"], json!("Backup contains link escaping"));
    }

    #[test]
    fn omits_an_absent_backup_id_and_needs_a_server() {
        let msg = json!({ "serverId": "srv-1" });
        let event = restore_failure_event(&msg, "boom").unwrap();
        assert!(event.get("backupId").is_none());
        assert!(restore_failure_event(&json!({ "backupId": "b" }), "boom").is_none());
    }
}

/// A requested encryption that failed must never be reported as a finished
/// backup (GHSA-hg89-9qpg-jx76).
#[cfg(test)]
mod backup_encryption_failure_tests {
    use super::*;

    fn create_backup_request() -> Value {
        json!({
            "serverId": "srv-1",
            "serverUuid": "uuid-1",
            "backupName": "nightly",
            "backupId": "bkp-9",
            "backupPath": "/var/lib/catalyst/backups/uuid-1/nightly.tar.gz",
            "encryptionKey": "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
        })
    }

    #[test]
    fn required_encryption_failure_fails_the_backup() {
        // The panel sent a key, so the archive was supposed to be ciphertext.
        let failed = BackupEncryption::Failed("cipher init failed".to_string());
        assert_eq!(failed.failure(), Some("cipher init failed"));
        // Never announced as an encrypted archive.
        assert!(!failed.is_encrypted());
    }

    #[test]
    fn required_encryption_failure_reports_backup_failed_not_backup_complete() {
        let msg = create_backup_request();
        let event = backup_failure_event(
            &msg,
            "nightly",
            "Backup encryption failed for nightly: cipher init failed",
        )
        .expect("a create_backup request names its server");
        assert_eq!(event["type"], json!("backup_failed"));
        // The regression: no completion, so nothing is uploaded or recorded as
        // an encrypted backup.
        assert_ne!(event["type"], json!("backup_complete"));
        assert_eq!(event["serverId"], json!("srv-1"));
        assert_eq!(event["backupId"], json!("bkp-9"));
        assert_eq!(event["backupName"], json!("nightly"));
        assert!(
            event["error"]
                .as_str()
                .unwrap_or_default()
                .contains("encryption failed")
        );
        // A failure claims nothing about the archive itself.
        assert!(event.get("sizeMb").is_none());
        assert!(event.get("checksum").is_none());
        assert!(event.get("encrypted").is_none());
    }

    #[test]
    fn encryption_that_was_not_requested_still_reports_a_plain_backup() {
        // No key: a plaintext archive is the deliverable, as before.
        let not_requested = BackupEncryption::NotRequested;
        assert_eq!(not_requested.failure(), None);
        assert!(!not_requested.is_encrypted());

        // A successful encryption reports completion with `encrypted: true`.
        let encrypted = BackupEncryption::Encrypted;
        assert_eq!(encrypted.failure(), None);
        assert!(encrypted.is_encrypted());
    }

    #[test]
    fn a_failure_event_needs_a_server() {
        assert!(backup_failure_event(&json!({ "backupId": "b" }), "nightly", "boom").is_none());
    }
}

/// Restore-path coverage for the link policy: a real archive with a symlink,
/// a hard link or a container-absolute link must restore; one whose link
/// escapes must still be refused before anything is written.
#[cfg(test)]
mod backup_link_restore_tests {
    use super::*;
    use crate::storage_manager::StorageManager;
    use std::path::Path;

    fn write_file(path: &Path, data: &[u8]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, data).unwrap();
    }

    fn make_archive(src: &Path, archive: &Path, flag: &str) {
        std::fs::create_dir_all(archive.parent().unwrap()).unwrap();
        let status = std::process::Command::new("tar")
            .arg(flag)
            .arg(archive)
            .arg("-C")
            .arg(src)
            .arg(".")
            .status()
            .unwrap();
        assert!(status.success(), "tar {flag} failed");
    }

    /// Extraction + validation + swap, mirroring `handle_restore_backup`.
    async fn restore_into(data_dir: &Path, server_dir: &Path, archive: &Path) {
        let len = std::fs::metadata(archive).unwrap().len();
        prevalidate_backup_tarball(archive, len).await.unwrap();
        ensure_restore_fits(archive, server_dir).await.unwrap();

        let tmp_dir = data_dir.join(format!(".restore-{:032x}.tmp", rand::random::<u128>()));
        std::fs::create_dir(&tmp_dir).unwrap();
        let out = std::process::Command::new("tar")
            .arg("-xf")
            .arg(archive)
            .arg("-C")
            .arg(&tmp_dir)
            .arg("--no-same-owner")
            .arg("--no-same-permissions")
            .arg("--anchored")
            .arg("--exclude=../*")
            .arg("--exclude=/*")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "tar -xf failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );

        let canonical_tmp = tmp_dir.canonicalize().unwrap();
        validate_restore_tree(&tmp_dir, &canonical_tmp)
            .await
            .unwrap();

        StorageManager::new(data_dir.to_path_buf())
            .replace_directory_contents(server_dir, &tmp_dir)
            .await
            .unwrap();
    }

    fn scratch() -> (tempfile::TempDir, PathBuf, PathBuf, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let data_dir = root.path().to_path_buf();
        let staging = data_dir.join("staging");
        let server_dir = data_dir.join("11111111-2222-3333-4444-555555555555");
        (root, data_dir, staging, server_dir)
    }

    #[tokio::test]
    async fn hard_links_restore_as_regular_files() {
        let (_root, data_dir, staging, server_dir) = scratch();
        write_file(&server_dir.join("stale.txt"), b"stale");
        write_file(&staging.join("world/level.dat"), b"level");
        std::fs::hard_link(staging.join("world/level.dat"), staging.join("level.dat")).unwrap();

        let archive = data_dir.join("backups/t/nightly.tar.gz");
        make_archive(&staging, &archive, "-czf");
        restore_into(&data_dir, &server_dir, &archive).await;

        assert_eq!(
            std::fs::read_to_string(server_dir.join("level.dat")).unwrap(),
            "level"
        );
        assert_eq!(
            std::fs::read_to_string(server_dir.join("world/level.dat")).unwrap(),
            "level"
        );
    }

    /// SteamCMD/Proton write `-> /data/...` links; the container resolves them
    /// to the server directory, so restore must keep them.
    #[tokio::test]
    async fn container_absolute_links_restore() {
        let (_root, data_dir, staging, server_dir) = scratch();
        write_file(&server_dir.join("stale.txt"), b"stale");
        write_file(&staging.join("world/level.dat"), b"level");
        std::os::unix::fs::symlink("/data/world/level.dat", staging.join("level.dat")).unwrap();

        let archive = data_dir.join("backups/t/nightly.tar.gz");
        make_archive(&staging, &archive, "-czf");
        restore_into(&data_dir, &server_dir, &archive).await;

        assert_eq!(
            std::fs::read_link(server_dir.join("level.dat")).unwrap(),
            PathBuf::from("/data/world/level.dat")
        );
    }

    #[tokio::test]
    async fn escaping_symlink_is_refused() {
        let (_root, data_dir, staging, server_dir) = scratch();
        write_file(&server_dir.join("stale.txt"), b"stale");
        write_file(&staging.join("world/level.dat"), b"level");
        std::os::unix::fs::symlink("../../../../etc/passwd", staging.join("shadow")).unwrap();

        let archive = data_dir.join("backups/t/nightly.tar.gz");
        make_archive(&staging, &archive, "-czf");
        let len = std::fs::metadata(&archive).unwrap().len();
        let err = prevalidate_backup_tarball(&archive, len)
            .await
            .expect_err("escaping symlink must be refused");
        assert!(err.to_string().contains("escaping"), "{err}");
        assert!(
            server_dir.join("stale.txt").exists(),
            "live dir must be untouched"
        );
    }

    #[tokio::test]
    async fn absolute_host_symlink_is_refused() {
        let (_root, data_dir, staging, server_dir) = scratch();
        write_file(&server_dir.join("stale.txt"), b"stale");
        std::fs::create_dir_all(&staging).unwrap();
        std::os::unix::fs::symlink("/etc/shadow", staging.join("shadow")).unwrap();
        // A `/data` prefix must not launder an escape through the container root.
        std::os::unix::fs::symlink("/data/../../etc/shadow", staging.join("shadow2")).unwrap();

        let archive = data_dir.join("backups/t/nightly.tar.gz");
        make_archive(&staging, &archive, "-czf");
        let len = std::fs::metadata(&archive).unwrap().len();
        let err = prevalidate_backup_tarball(&archive, len)
            .await
            .expect_err("host-absolute symlink must be refused");
        assert!(err.to_string().contains("escaping"), "{err}");
    }

    #[tokio::test]
    async fn fifo_member_is_refused() {
        let (_root, data_dir, staging, server_dir) = scratch();
        write_file(&server_dir.join("stale.txt"), b"stale");
        write_file(&staging.join("ok.txt"), b"ok");
        let status = std::process::Command::new("mkfifo")
            .arg(staging.join("pipe"))
            .status();
        if !status.map(|s| s.success()).unwrap_or(false) {
            return; // mkfifo unavailable — skip
        }

        let archive = data_dir.join("backups/t/nightly.tar.gz");
        make_archive(&staging, &archive, "-czf");
        let len = std::fs::metadata(&archive).unwrap().len();
        let err = prevalidate_backup_tarball(&archive, len)
            .await
            .expect_err("fifo member must be refused");
        assert!(err.to_string().contains("unsafe entry type"), "{err}");
    }
}

/// Tests for the configurable backup root: validation rules and path resolution.
#[cfg(test)]
mod backup_root_tests {
    use super::*;
    use crate::config::{
        AgentConfig, AgentPathsConfig, ContainerdConfig, LoggingConfig, NetworkingConfig,
        ServerConfig, SftpConfigSection,
    };
    use crate::storage_manager::StorageManager;
    use std::sync::Arc;

    fn make_handler(data_dir: &Path) -> WebSocketHandler {
        let d = data_dir.to_path_buf();
        let config = Arc::new(AgentConfig {
            server: ServerConfig {
                backend_url: "ws://127.0.0.1:1".into(),
                node_id: "n".into(),
                api_key: "k".into(),
                hostname: "h".into(),
                data_dir: d.clone(),
                max_connections: 1,
                console_log_dir: d.join("console"),
            },
            containerd: ContainerdConfig {
                socket_path: d.join("c.sock"),
                namespace: "catalyst".into(),
                cni_dir: d.join("cni"),
                cni_bin_dir: d.join("cni-bin"),
                cni_data_dir: d.join("cni-data"),
                cni_results_dir: d.join("cni-results"),
                cni_bridge_name: "catalyst0".into(),
                cni_bridge_subnet: "10.42.0.0/16".into(),
                allow_host_network: false,
                systemd_override_dir: d.join("systemd"),
            },
            networking: NetworkingConfig::default(),
            logging: LoggingConfig {
                level: "info".into(),
                format: "text".into(),
            },
            agent: AgentPathsConfig::default(),
            sftp: SftpConfigSection::default(),
        });
        let runtime = Arc::new(
            crate::ContainerdRuntime::test_stub(crate::ContainerdRuntimeConfig {
                socket_path: config.containerd.socket_path.clone(),
                namespace: "catalyst".into(),
                dns_servers: config.networking.dns_servers.clone(),
                console_log_dir: config.server.console_log_dir.clone(),
                cni_results_dir: config.containerd.cni_results_dir.clone(),
                cni_data_dir: config.containerd.cni_data_dir.clone(),
                cni_dir: config.containerd.cni_dir.clone(),
                cni_bin_dir: config.containerd.cni_bin_dir.clone(),
                cni_bridge_name: "catalyst0".into(),
                cni_bridge_subnet: "10.42.0.0/16".into(),
                allow_host_network: false,
            })
            .expect("stub"),
        );
        WebSocketHandler::new(
            config,
            runtime,
            Arc::new(crate::FileManager::new(d.clone())),
            Arc::new(StorageManager::new(d)),
            Arc::new(tokio::sync::RwLock::new(false)),
        )
    }

    #[tokio::test]
    async fn validate_backup_root_accepts_valid_paths() {
        let dir = tempfile::tempdir().unwrap();
        let h = make_handler(dir.path());

        // Absolute path outside data_dir is fine.
        assert!(h.validate_backup_root("/mnt/backup/catalyst").is_ok());
        // Trailing slash is stripped.
        assert!(h.validate_backup_root("/mnt/backup/catalyst/").is_ok());
        // Under data_dir/backups is allowed.
        let backups = dir.path().join("backups");
        assert!(h.validate_backup_root(&backups.to_string_lossy()).is_ok());
        let backups_sub = backups.join("custom");
        assert!(
            h.validate_backup_root(&backups_sub.to_string_lossy())
                .is_ok()
        );
    }

    #[tokio::test]
    async fn validate_backup_root_trailing_slash_stripped_exactly() {
        let dir = tempfile::tempdir().unwrap();
        let h = make_handler(dir.path());
        let result = h.validate_backup_root("/mnt/backup/catalyst/").unwrap();
        assert_eq!(result, PathBuf::from("/mnt/backup/catalyst"));
    }

    #[tokio::test]
    async fn validate_backup_root_rejects_nul_and_control_chars() {
        let dir = tempfile::tempdir().unwrap();
        let h = make_handler(dir.path());
        assert!(h.validate_backup_root("/mnt/backup\0/catalyst").is_err());
        assert!(h.validate_backup_root("/mnt/backup\x01/catalyst").is_err());
        assert!(h.validate_backup_root("/mnt/backup\x7f/catalyst").is_err());
    }

    #[tokio::test]
    async fn validate_backup_root_rejects_fs_root_with_root_reason() {
        let dir = tempfile::tempdir().unwrap();
        let h = make_handler(dir.path());
        let err = h.validate_backup_root("/").unwrap_err();
        assert!(
            err.to_string().contains("filesystem root"),
            "expected filesystem-root reason, got: {}",
            err
        );
    }

    #[tokio::test]
    async fn backup_root_from_msg_table() {
        let dir = tempfile::tempdir().unwrap();
        let h = make_handler(dir.path());

        // Absent field -> None.
        assert_eq!(h.backup_root_from_msg(&json!({})).unwrap(), None);
        // Explicit null -> None.
        assert_eq!(
            h.backup_root_from_msg(&json!({"backupRoot": null}))
                .unwrap(),
            None
        );
        // Empty string -> None.
        assert_eq!(
            h.backup_root_from_msg(&json!({"backupRoot": ""})).unwrap(),
            None
        );
        // Number -> error.
        assert!(h.backup_root_from_msg(&json!({"backupRoot": 42})).is_err());
        // Bool -> error.
        assert!(
            h.backup_root_from_msg(&json!({"backupRoot": true}))
                .is_err()
        );
        // Array -> error.
        assert!(
            h.backup_root_from_msg(&json!({"backupRoot": ["/mnt/x"]}))
                .is_err()
        );
        // Object -> error.
        assert!(
            h.backup_root_from_msg(&json!({"backupRoot": {"path": "/mnt/x"}}))
                .is_err()
        );
        // Valid string -> Some.
        let valid = h
            .backup_root_from_msg(&json!({"backupRoot": "/mnt/backup/catalyst"}))
            .unwrap();
        assert_eq!(valid, Some(PathBuf::from("/mnt/backup/catalyst")));
        // Invalid string (relative) -> error.
        assert!(
            h.backup_root_from_msg(&json!({"backupRoot": "relative"}))
                .is_err()
        );
        // Non-string error message mentions "must be a string".
        let err = h
            .backup_root_from_msg(&json!({"backupRoot": 42}))
            .unwrap_err();
        assert!(err.to_string().contains("must be a string"), "got: {}", err);
    }

    #[tokio::test]
    async fn validate_backup_root_rejects_invalid_paths() {
        let dir = tempfile::tempdir().unwrap();
        let h = make_handler(dir.path());
        let data_dir = dir.path().to_string_lossy().to_string();

        // Relative path.
        assert!(h.validate_backup_root("relative/path").is_err());
        // Contains `..`.
        assert!(h.validate_backup_root("/mnt/../etc").is_err());
        // Contains `.`.
        assert!(h.validate_backup_root("/mnt/./backup").is_err());
        // Double slash (empty segment).
        assert!(h.validate_backup_root("/mnt//backup").is_err());
        // Root itself.
        assert!(h.validate_backup_root("/").is_err());
        // System directories.
        assert!(h.validate_backup_root("/etc").is_err());
        assert!(h.validate_backup_root("/etc/x").is_err());
        assert!(h.validate_backup_root("/usr").is_err());
        assert!(h.validate_backup_root("/usr/local").is_err());
        assert!(h.validate_backup_root("/bin").is_err());
        assert!(h.validate_backup_root("/proc").is_err());
        assert!(h.validate_backup_root("/sys").is_err());
        assert!(h.validate_backup_root("/dev").is_err());
        assert!(h.validate_backup_root("/root").is_err());
        assert!(h.validate_backup_root("/run").is_err());
        assert!(h.validate_backup_root("/boot").is_err());
        assert!(h.validate_backup_root("/lib").is_err());
        assert!(h.validate_backup_root("/lib32").is_err());
        assert!(h.validate_backup_root("/lib64").is_err());
        assert!(h.validate_backup_root("/sbin").is_err());
        // Under data_dir but not under data_dir/backups.
        assert!(h.validate_backup_root(&data_dir).is_err());
        let uuid_sub = dir.path().join("some-uuid");
        assert!(h.validate_backup_root(&uuid_sub.to_string_lossy()).is_err());
        // Backslash.
        assert!(h.validate_backup_root("/mnt\\backup").is_err());
        // Too long (>512 bytes).
        let long_path = format!("/{}", "a".repeat(600));
        assert!(h.validate_backup_root(&long_path).is_err());
        // Exactly 512 should pass (if it's otherwise valid).
        let ok_512 = format!("/{}", "a".repeat(511));
        assert!(h.validate_backup_root(&ok_512).is_ok());
    }

    #[tokio::test]
    async fn resolve_backup_path_with_custom_root() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let h = make_handler(&data_dir);

        let custom_root = dir.path().join("backup-disk");
        let uuid = "test-uuid-1234";
        let root_path = h
            .validate_backup_root(&custom_root.to_string_lossy())
            .unwrap();

        // Absolute panel path resolves to filename under custom root.
        let result = h
            .resolve_backup_path(
                uuid,
                "/some/absolute/path/file.tar.gz",
                true,
                Some(&root_path),
            )
            .await
            .unwrap();
        let expected = custom_root.join(uuid).join("file.tar.gz");
        assert_eq!(result, expected);
        assert!(result.parent().unwrap().exists());
    }

    #[tokio::test]
    async fn resolve_backup_path_none_uses_default() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let h = make_handler(&data_dir);

        let uuid = "test-uuid-5678";
        let result = h
            .resolve_backup_path(uuid, "file.tar.gz", true, None)
            .await
            .unwrap();
        let expected = data_dir.join("backups").join(uuid).join("file.tar.gz");
        assert_eq!(result, expected);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn resolve_backup_path_rejects_symlinked_server_dir_under_custom_root() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let h = make_handler(&data_dir);

        let custom_root = dir.path().join("backup-disk");
        std::fs::create_dir_all(&custom_root).unwrap();
        let uuid = "test-uuid-symlink";

        // Create a symlink at <root>/<uuid> pointing outside.
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, custom_root.join(uuid)).unwrap();

        let root_path = h
            .validate_backup_root(&custom_root.to_string_lossy())
            .unwrap();

        let result = h
            .resolve_backup_path(uuid, "file.tar.gz", true, Some(&root_path))
            .await;
        assert!(result.is_err(), "symlinked server dir must be rejected");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn resolve_backup_path_rejects_root_symlinked_to_data_dir() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let h = make_handler(&data_dir);

        // Symlink at custom root pointing to data_dir.
        let custom_root = dir.path().join("backup-link");
        std::os::unix::fs::symlink(&data_dir, &custom_root).unwrap();

        let root_path = h
            .validate_backup_root(&custom_root.to_string_lossy())
            .unwrap();

        let uuid = "test-uuid-datadir";
        let result = h
            .resolve_backup_path(uuid, "file.tar.gz", true, Some(&root_path))
            .await;
        assert!(
            result.is_err(),
            "root symlinked to data_dir must be rejected"
        );
        // No directory should have been created at the target.
        assert!(
            !data_dir.join(uuid).exists(),
            "no directory must be created at the symlink target"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn resolve_backup_path_rejects_root_symlinked_to_data_dir_uuid() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let h = make_handler(&data_dir);

        let uuid = "test-uuid-subdir";
        let target = data_dir.join(uuid);
        std::fs::create_dir_all(&target).unwrap();

        // Symlink at custom root pointing to data_dir/<uuid>.
        let custom_root = dir.path().join("backup-link-uuid");
        std::os::unix::fs::symlink(&target, &custom_root).unwrap();

        let root_path = h
            .validate_backup_root(&custom_root.to_string_lossy())
            .unwrap();

        let result = h
            .resolve_backup_path(uuid, "file.tar.gz", true, Some(&root_path))
            .await;
        assert!(
            result.is_err(),
            "root symlinked to data_dir/<uuid> must be rejected"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn resolve_backup_path_accepts_root_symlinked_to_data_dir_backups() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let backups_dir = data_dir.join("backups");
        std::fs::create_dir_all(&backups_dir).unwrap();
        let h = make_handler(&data_dir);

        // Symlink at custom root pointing to data_dir/backups (allowed).
        let custom_root = dir.path().join("backup-link-ok");
        std::os::unix::fs::symlink(&backups_dir, &custom_root).unwrap();

        let root_path = h
            .validate_backup_root(&custom_root.to_string_lossy())
            .unwrap();

        let uuid = "test-uuid-backups";
        let result = h
            .resolve_backup_path(uuid, "file.tar.gz", true, Some(&root_path))
            .await;
        assert!(
            result.is_ok(),
            "root symlinked to data_dir/backups must be accepted: {:?}",
            result.err()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn resolve_backup_path_none_allows_symlinked_uuid_dir() {
        // Pre-diff behaviour: with root=None, an operator symlink at
        // <data_dir>/backups/<uuid> must keep working (allow_create=false).
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let backups_dir = data_dir.join("backups");
        std::fs::create_dir_all(&backups_dir).unwrap();
        let h = make_handler(&data_dir);

        let uuid = "test-uuid-oplink";
        let real_dir = dir.path().join("real-backup-dir");
        std::fs::create_dir_all(&real_dir).unwrap();
        std::fs::write(real_dir.join("file.tar.gz"), b"data").unwrap();

        // Operator symlink at <data_dir>/backups/<uuid> -> real_dir.
        std::os::unix::fs::symlink(&real_dir, backups_dir.join(uuid)).unwrap();

        let result = h
            .resolve_backup_path(uuid, "file.tar.gz", false, None)
            .await;
        assert!(
            result.is_ok(),
            "root=None with symlinked uuid dir must resolve for allow_create=false: {:?}",
            result.err()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn resolve_backup_path_rejects_root_symlinked_to_filesystem_root() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let h = make_handler(&data_dir);

        let link = dir.path().join("to-root");
        std::os::unix::fs::symlink("/", &link).unwrap();
        let root_path = h.validate_backup_root(&link.to_string_lossy()).unwrap();

        let result = h
            .resolve_backup_path("test-uuid-root", "file.tar.gz", false, Some(&root_path))
            .await;
        assert!(result.is_err(), "root resolving to / must be rejected");
    }

    #[tokio::test]
    async fn resolve_backup_path_rejects_base_dir_equal_to_data_dir() {
        // root is an ancestor of data_dir and the uuid equals data_dir's name,
        // so <root>/<uuid> would be data_dir itself.
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let h = make_handler(&data_dir);

        let root_path = h
            .validate_backup_root(&dir.path().to_string_lossy())
            .unwrap();
        let result = h
            .resolve_backup_path("data", "agent.db", false, Some(&root_path))
            .await;
        assert!(
            result.is_err(),
            "base dir equal to data_dir must be rejected"
        );
    }
}
