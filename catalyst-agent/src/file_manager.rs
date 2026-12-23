//! File system operations for the agent: reads, writes, SFTP paths and archive
//! extraction.
//!
//! Permission semantics for extraction (GHSA-vj8c-vrm8-492r): a decompress
//! normalises the modes of the entries it produced — Modrinth packs record
//! entries as mode 000, which would otherwise extract unreadable — and nothing
//! else. Files and directories that already existed in the destination keep
//! their modes, so extracting an archive into a populated directory can never
//! widen an owner-only (0600/0700) file or directory. setuid/setgid/sticky are
//! stripped from everything the extraction writes. A same-name file that an
//! archive entry replaces takes the extracted mode: its content is now the
//! archive's, so no pre-existing data is exposed. Archives never contribute
//! symlinks.

use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::fs;
use tokio::io::AsyncWriteExt;
use tracing::{debug, info, warn};

use crate::{AgentError, AgentResult};

/// Archive hardening caps (SEC-C-03).
pub(crate) const MAX_ARCHIVE_MEMBERS: usize = 50_000;
pub(crate) const MAX_ARCHIVE_TOTAL_BYTES: u64 = 10 * 1024 * 1024 * 1024; // 10 GiB uncompressed
pub(crate) const MAX_ARCHIVE_RATIO: u64 = 100; // uncompressed may not exceed 100x compressed

/// Mode for an agent-written file with no existing counterpart to preserve:
/// owner read/write, everyone else read. Executable bits are never added
/// implicitly — callers that need them pass an explicit mode.
pub const DEFAULT_WRITTEN_FILE_MODE: u32 = 0o644;

/// Permission bits that must never end up on server data: setuid, setgid and
/// sticky allow a container-controlled file to escalate privilege.
const FORBIDDEN_MODE_BITS: u32 = 0o7000;

/// Prefix for extraction staging directories created directly under the agent
/// data directory (outside every tenant server directory).
const EXTRACTION_STAGING_PREFIX: &str = ".catalyst-extract-";

/// A uniquely named extraction staging directory.
///
/// SECURITY (GHSA-f4r4-4fv2-3w3w): archives are unpacked here, never into the
/// caller-selected destination. The directory is removed on drop, so every
/// failure path cleans up only the staging tree and can never recursively
/// delete a destination that already held data.
struct ExtractionStagingDir {
    path: PathBuf,
}

impl ExtractionStagingDir {
    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for ExtractionStagingDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// Mode to give a file the agent just wrote, applied after the temp→
/// destination rename.
///
/// Every agent write goes through an O_EXCL temp created 0600 (SECURITY: no
/// readable window while bytes are in flight), and `rename(2)` carries that
/// mode onto the destination. Left alone, *every* agent-written file would
/// land 0600, so a replaced or re-uploaded game binary or script loses its
/// execute bit and the container dies with exit 126 "Permission denied".
///
/// Precedence: an explicit caller-supplied mode, then the mode of the file
/// being replaced (re-uploading `hlds_run` keeps 0755), then
/// [`DEFAULT_WRITTEN_FILE_MODE`]. setuid/setgid/sticky are always stripped.
pub fn resolve_written_file_mode(existing: Option<u32>, explicit: Option<u32>) -> u32 {
    explicit
        .or(existing)
        .map(|mode| mode & !FORBIDDEN_MODE_BITS)
        .unwrap_or(DEFAULT_WRITTEN_FILE_MODE)
}

/// Mode of the regular file at `path`, or `None` when nothing is there.
///
/// Uses `symlink_metadata` so a symlink planted at the destination
/// contributes nothing: the rename replaces the link itself, never its
/// target, and preserving a link's mode would be meaningless.
pub async fn existing_file_mode(path: &Path) -> Option<u32> {
    match fs::symlink_metadata(path).await {
        Ok(meta) if meta.is_file() => Some(meta.permissions().mode() & 0o7777),
        _ => None,
    }
}

/// Apply `mode` to `path`, logging instead of failing: the write has already
/// succeeded, and a chmod error must not report the operation as lost.
pub async fn apply_file_mode(path: &Path, mode: u32) {
    if let Err(e) = fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).await {
        warn!("Failed to set mode {:o} on {:?}: {}", mode, path, e);
    }
}

/// Open `path` as a directory descriptor without following a symlink at the
/// final component (`O_NOFOLLOW|O_DIRECTORY`).
fn open_dir_nofollow(path: &Path) -> std::io::Result<OwnedFd> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: `c` is a NUL-terminated path.
    let fd = unsafe {
        libc::open(
            c.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `fd` is a fresh descriptor we own.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

/// Open `name` as a directory relative to `dir`, never following a symlink.
fn open_dir_at(dir: &OwnedFd, name: &str) -> std::io::Result<OwnedFd> {
    let c = std::ffi::CString::new(name)
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: `c` is a NUL-terminated single path component.
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            c.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `fd` is a fresh descriptor we own.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

/// Open an already-resolved directory beneath `jail`, refusing a symlink at
/// every component (`O_NOFOLLOW|O_DIRECTORY`).
fn open_dir_tree_nofollow(jail: &Path, resolved: &Path) -> AgentResult<OwnedFd> {
    let jail = jail.canonicalize().unwrap_or_else(|_| jail.to_path_buf());
    let rel = resolved.strip_prefix(&jail).map_err(|_| {
        AgentError::PermissionDenied("Access denied: path outside data directory".to_string())
    })?;
    let mut fd = open_dir_nofollow(&jail)
        .map_err(|e| AgentError::FileSystemError(format!("Cannot open server directory: {e}")))?;
    for comp in rel.components() {
        match comp {
            std::path::Component::Normal(seg) => {
                let seg = seg.to_string_lossy();
                fd = open_dir_at(&fd, &seg).map_err(|e| {
                    AgentError::PermissionDenied(format!(
                        "Access denied: '{}' is not a directory ({e})",
                        seg
                    ))
                })?;
            }
            std::path::Component::CurDir => {}
            _ => {
                return Err(AgentError::PermissionDenied(
                    "Access denied: path outside data directory".to_string(),
                ));
            }
        }
    }
    Ok(fd)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EntryKind {
    File,
    Dir,
    Symlink,
    Other,
}

/// Inspect `name` inside `dir` without following a final symlink.
fn entry_kind_at(dir: &OwnedFd, name: &str) -> std::io::Result<Option<EntryKind>> {
    let c = std::ffi::CString::new(name)
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: `c` is a NUL-terminated single path component and `st` is a
    // valid out-parameter for fstatat.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        libc::fstatat(
            dir.as_raw_fd(),
            c.as_ptr(),
            &mut st,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc != 0 {
        let e = std::io::Error::last_os_error();
        return if e.raw_os_error() == Some(libc::ENOENT) {
            Ok(None)
        } else {
            Err(e)
        };
    }
    Ok(Some(match st.st_mode & libc::S_IFMT {
        libc::S_IFREG => EntryKind::File,
        libc::S_IFDIR => EntryKind::Dir,
        libc::S_IFLNK => EntryKind::Symlink,
        _ => EntryKind::Other,
    }))
}

/// Permission bits recorded on `name` inside `dir`, with setuid/setgid/sticky
/// stripped; `None` when nothing is there.
///
/// Descriptor-relative and `AT_SYMLINK_NOFOLLOW`, like [`entry_kind_at`]: the
/// staging tree is handed to the container user before the merge, so a
/// path-based stat could be redirected by a same-name swap.
fn entry_permissions_at(dir: &OwnedFd, name: &str) -> std::io::Result<Option<u32>> {
    let c = std::ffi::CString::new(name)
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: `c` is a NUL-terminated single path component and `st` is a
    // valid out-parameter for fstatat.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        libc::fstatat(
            dir.as_raw_fd(),
            c.as_ptr(),
            &mut st,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc != 0 {
        let e = std::io::Error::last_os_error();
        return if e.raw_os_error() == Some(libc::ENOENT) {
            Ok(None)
        } else {
            Err(e)
        };
    }
    Ok(Some((st.st_mode as u32) & 0o7777 & !FORBIDDEN_MODE_BITS))
}

/// Apply `mode` to the directory `dir` refers to.
///
/// `fchmod` on the pinned descriptor rather than a path: the merge resolved
/// the destination by walking descriptors, and a path-based chmod could be
/// redirected by a component swapped for a symlink afterwards.
fn chmod_dir_fd(dir: &OwnedFd, mode: u32) -> std::io::Result<()> {
    let mode = mode & 0o7777 & !FORBIDDEN_MODE_BITS;
    // SAFETY: `dir` is a live directory descriptor.
    let rc = unsafe { libc::fchmod(dir.as_raw_fd(), mode as libc::mode_t) };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Normalised mode for the staged entry `name`, falling back to the
/// default for the entry's kind when it cannot be stat'ed.
///
/// `is_dir` also picks the fallback: `extracted_entry_mode(true, 0)` is a
/// traversable directory, `extracted_entry_mode(false, 0)` is a readable file.
fn extracted_mode_at(dir: &OwnedFd, name: &str, is_dir: bool) -> u32 {
    entry_permissions_at(dir, name)
        .ok()
        .flatten()
        .map(|recorded| extracted_entry_mode(is_dir, recorded))
        .unwrap_or_else(|| extracted_entry_mode(is_dir, 0))
}

fn mkdir_at(dir: &OwnedFd, name: &str, mode: u32) -> std::io::Result<()> {
    let c = std::ffi::CString::new(name)
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: `c` is a NUL-terminated single path component.
    let rc = unsafe { libc::mkdirat(dir.as_raw_fd(), c.as_ptr(), mode as libc::mode_t) };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Remove a non-directory entry relative to `dir`. Never removes directories:
/// `unlinkat(2)` without `AT_REMOVEDIR` fails with EISDIR on one.
fn unlink_at(dir: &OwnedFd, name: &str) -> std::io::Result<()> {
    let c = std::ffi::CString::new(name)
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: `c` is a NUL-terminated single path component.
    let rc = unsafe { libc::unlinkat(dir.as_raw_fd(), c.as_ptr(), 0) };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// `renameat2(RENAME_NOREPLACE)`: fails with EEXIST instead of replacing `to`.
fn rename_noreplace_at(
    from_dir: &OwnedFd,
    from: &str,
    to_dir: &OwnedFd,
    to: &str,
) -> std::io::Result<()> {
    let from = std::ffi::CString::new(from)
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    let to =
        std::ffi::CString::new(to).map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // Raw syscall: musl has no `renameat2` wrapper, so the libc symbol does
    // not link for the musl release targets.
    // SAFETY: both names are NUL-terminated single path components and both
    // descriptors are live directories.
    let rc = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            from_dir.as_raw_fd(),
            from.as_ptr(),
            to_dir.as_raw_fd(),
            to.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

fn rename_at(from_dir: &OwnedFd, from: &str, to_dir: &OwnedFd, to: &str) -> std::io::Result<()> {
    let from = std::ffi::CString::new(from)
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    let to =
        std::ffi::CString::new(to).map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: both names are NUL-terminated single components and both
    // descriptors are live directories.
    let rc = unsafe {
        libc::renameat(
            from_dir.as_raw_fd(),
            from.as_ptr(),
            to_dir.as_raw_fd(),
            to.as_ptr(),
        )
    };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Inspect `name` inside `dir` without following a final symlink, returning
/// the raw `stat` (type, size, mode).
fn entry_stat_at(dir: &OwnedFd, name: &str) -> std::io::Result<Option<libc::stat>> {
    let c = std::ffi::CString::new(name)
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: `c` is a NUL-terminated single path component and `st` is a
    // valid out-parameter for fstatat.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        libc::fstatat(
            dir.as_raw_fd(),
            c.as_ptr(),
            &mut st,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc != 0 {
        let e = std::io::Error::last_os_error();
        return if e.raw_os_error() == Some(libc::ENOENT) {
            Ok(None)
        } else {
            Err(e)
        };
    }
    Ok(Some(st))
}

/// Exclusively create `name` inside `dir` (`O_CREAT|O_EXCL|O_NOFOLLOW`) with
/// `mode`, returning the open write-only file.
fn create_file_at(dir: &OwnedFd, name: &str, mode: u32) -> std::io::Result<std::fs::File> {
    let c = std::ffi::CString::new(name)
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: `c` is a NUL-terminated single path component.
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            c.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            mode as libc::mode_t,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `fd` is a fresh descriptor we own.
    Ok(unsafe { std::fs::File::from_raw_fd(fd) })
}

/// Read the target of the symlink `name` inside `dir` without following it.
fn read_link_at(dir: &OwnedFd, name: &str) -> std::io::Result<PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    let c = std::ffi::CString::new(name)
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    let mut buf = vec![0u8; libc::PATH_MAX as usize];
    loop {
        // SAFETY: `c` is a NUL-terminated name and `buf` is writable.
        let n = unsafe {
            libc::readlinkat(
                dir.as_raw_fd(),
                c.as_ptr(),
                buf.as_mut_ptr() as *mut libc::c_char,
                buf.len(),
            )
        };
        if n < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let n = n as usize;
        if n < buf.len() {
            buf.truncate(n);
            return Ok(PathBuf::from(std::ffi::OsString::from_vec(buf)));
        }
        if buf.len() >= 64 * 1024 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "Symbolic link target too long",
            ));
        }
        let next = buf.len() * 2;
        buf.resize(next, 0);
    }
}

/// Create the symlink `name` inside `dir` pointing at the verbatim `target`.
fn symlink_at(dir: &OwnedFd, name: &str, target: &Path) -> std::io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let name = std::ffi::CString::new(name)
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    let target = std::ffi::CString::new(target.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: both strings are NUL-terminated and `dir` is a live directory
    // descriptor.
    let rc = unsafe { libc::symlinkat(target.as_ptr(), dir.as_raw_fd(), name.as_ptr()) };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Open `name` inside `dir` read-only without following a final symlink.
fn open_file_at(dir: &OwnedFd, name: &str) -> std::io::Result<std::fs::File> {
    let c = std::ffi::CString::new(name)
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: `c` is a NUL-terminated single path component.
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            c.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `fd` is a fresh descriptor we own.
    Ok(unsafe { std::fs::File::from_raw_fd(fd) })
}

/// Exclusively create a 0600 temp file with an unpredictable name inside
/// `dir`, returning the open file and its name.
fn create_temp_at(dir: &OwnedFd) -> std::io::Result<(std::fs::File, String)> {
    for _ in 0..8 {
        let unique: u128 = rand::random();
        let name = format!(".catalyst-merge-{:032x}", unique);
        let c = std::ffi::CString::new(name.as_str())
            .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
        // SAFETY: `c` is a NUL-terminated single path component.
        let fd = unsafe {
            libc::openat(
                dir.as_raw_fd(),
                c.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600u32,
            )
        };
        if fd < 0 {
            let e = std::io::Error::last_os_error();
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                continue;
            }
            return Err(e);
        }
        // SAFETY: `fd` is a fresh descriptor we own.
        let file = unsafe { std::fs::File::from_raw_fd(fd) };
        return Ok((file, name));
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "failed to create unique merge temp file",
    ))
}

/// Copy a staged regular file into `dest_dir` via an exclusive temp file and
/// an atomic rename. Used when `renameat` cannot cross a filesystem boundary.
///
/// `mode` is the staging file's mode (already normalised and free of
/// setuid/setgid/sticky). It is applied to the temp file before the rename
/// because a copy does not inherit the source's permissions the way
/// `renameat(2)` does — without it a cross-filesystem merge would publish 0600
/// files and the extracted archive would be unreadable
/// (GHSA-vj8c-vrm8-492r).
fn copy_regular_file_at(
    src_dir: &OwnedFd,
    src_name: &str,
    dest_dir: &OwnedFd,
    dest_name: &str,
    mode: u32,
) -> AgentResult<()> {
    use std::os::unix::fs::MetadataExt;

    let mut src = open_file_at(src_dir, src_name).map_err(|e| {
        AgentError::FileSystemError(format!("Cannot open staged file '{}': {}", src_name, e))
    })?;
    let meta = src.metadata().map_err(|e| {
        AgentError::FileSystemError(format!("Cannot stat staged file '{}': {}", src_name, e))
    })?;
    if !meta.is_file() {
        return Err(AgentError::SecurityViolation(format!(
            "Staged entry is not a regular file: {}",
            src_name
        )));
    }

    let (mut tmp, tmp_name) = create_temp_at(dest_dir).map_err(|e| {
        AgentError::FileSystemError(format!("Cannot create merge temp file: {}", e))
    })?;
    let copied = (|| -> std::io::Result<()> {
        std::io::copy(&mut src, &mut tmp)?;
        tmp.set_permissions(std::fs::Permissions::from_mode(
            mode & 0o7777 & !FORBIDDEN_MODE_BITS,
        ))?;
        // Best-effort ownership handoff; the post-merge chown_tree covers it
        // when not running as root.
        let _ = unsafe { libc::fchown(tmp.as_raw_fd(), meta.uid(), meta.gid()) };
        tmp.sync_all()?;
        Ok(())
    })();
    drop(tmp);
    if let Err(e) = copied {
        let _ = unlink_at(dest_dir, &tmp_name);
        return Err(AgentError::FileSystemError(format!(
            "Failed to copy staged file '{}': {}",
            src_name, e
        )));
    }
    if let Err(e) = rename_at(dest_dir, &tmp_name, dest_dir, dest_name) {
        let _ = unlink_at(dest_dir, &tmp_name);
        return Err(AgentError::FileSystemError(format!(
            "Failed to publish merged file '{}': {}",
            dest_name, e
        )));
    }
    Ok(())
}

/// Deepest directory nesting a copy descends into. Each level keeps two
/// descriptors open, so this also bounds descriptor use.
const MAX_COPY_DEPTH: usize = 128;

/// Hardening caps and running totals for a recursive copy. Mirrors the archive
/// caps so a copy cannot be used to exhaust the agent's time or disk.
#[derive(Default)]
struct CopyBudget {
    entries: usize,
    total_bytes: u64,
}

impl CopyBudget {
    fn count_entry(&mut self) -> AgentResult<()> {
        self.entries += 1;
        if self.entries > MAX_ARCHIVE_MEMBERS {
            return Err(AgentError::InvalidRequest(format!(
                "Copy source has too many entries ({} > {})",
                self.entries, MAX_ARCHIVE_MEMBERS
            )));
        }
        Ok(())
    }

    fn count_bytes(&mut self, bytes: u64) -> AgentResult<()> {
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        if self.total_bytes > MAX_ARCHIVE_TOTAL_BYTES {
            return Err(AgentError::InvalidRequest(format!(
                "Copy source too large ({} bytes > {} bytes)",
                self.total_bytes, MAX_ARCHIVE_TOTAL_BYTES
            )));
        }
        Ok(())
    }
}

fn copy_too_deep() -> AgentError {
    AgentError::InvalidRequest(format!(
        "Copy source is nested too deeply (more than {MAX_COPY_DEPTH} levels)"
    ))
}

/// Permission bits a copied entry gets: the source's, minus setuid/setgid/sticky.
fn copy_entry_mode(st: &libc::stat) -> u32 {
    st.st_mode & 0o7777 & !FORBIDDEN_MODE_BITS
}

/// `(st_dev, st_ino)` of an open descriptor.
fn fd_identity(fd: &impl AsRawFd) -> std::io::Result<(libc::dev_t, libc::ino_t)> {
    // SAFETY: `st` is a valid out-parameter and the descriptor is live.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd.as_raw_fd(), &mut st) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok((st.st_dev, st.st_ino))
}

/// Names in the directory open as `dir` (without `.`/`..`), read through a
/// duplicate of the pinned descriptor so no path is ever re-resolved.
fn list_dir_names_at(dir: &OwnedFd) -> AgentResult<Vec<String>> {
    let read_err =
        |e: std::io::Error| AgentError::FileSystemError(format!("Failed to read directory: {e}"));
    // SAFETY: F_DUPFD_CLOEXEC returns a fresh descriptor; fdopendir takes it over.
    let dup = unsafe { libc::fcntl(dir.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 0) };
    if dup < 0 {
        return Err(read_err(std::io::Error::last_os_error()));
    }
    // SAFETY: `dup` is a live descriptor we own.
    let dirp = unsafe { libc::fdopendir(dup) };
    if dirp.is_null() {
        let e = std::io::Error::last_os_error();
        // SAFETY: fdopendir failed, so `dup` is still ours to close.
        unsafe { libc::close(dup) };
        return Err(read_err(e));
    }
    // The duplicate shares its offset with `dir`; start from the beginning.
    // SAFETY: `dirp` is a live directory stream.
    unsafe { libc::rewinddir(dirp) };
    let mut names = Vec::new();
    let result = loop {
        // SAFETY: errno is thread-local; clearing it tells end-of-stream from an error.
        unsafe { *libc::__errno_location() = 0 };
        // SAFETY: `dirp` is a live directory stream.
        let ent = unsafe { libc::readdir(dirp) };
        if ent.is_null() {
            let e = std::io::Error::last_os_error();
            break match e.raw_os_error() {
                Some(0) | None => Ok(()),
                Some(_) => Err(read_err(e)),
            };
        }
        // SAFETY: `d_name` of a returned entry is NUL-terminated.
        let name = unsafe { std::ffi::CStr::from_ptr((*ent).d_name.as_ptr()) };
        let bytes = name.to_bytes();
        if bytes == b"." || bytes == b".." {
            continue;
        }
        match std::str::from_utf8(bytes) {
            Ok(s) => names.push(s.to_owned()),
            Err(_) => {
                break Err(AgentError::FileSystemError(
                    "Source contains a file name that is not valid UTF-8".to_string(),
                ));
            }
        }
    };
    // SAFETY: `dirp` is live and closed exactly once (this also closes `dup`).
    unsafe { libc::closedir(dirp) };
    result.map(|()| names)
}

/// Stat `name` inside a source directory without following it. An entry that
/// was listed but is gone now fails the copy rather than being skipped.
fn stat_source_entry(dir: &OwnedFd, name: &str) -> AgentResult<libc::stat> {
    match entry_stat_at(dir, name) {
        Ok(Some(st)) => Ok(st),
        Ok(None) => Err(AgentError::FileSystemError(format!(
            "Source entry '{name}' changed during the copy"
        ))),
        Err(e) => Err(AgentError::FileSystemError(format!(
            "Cannot inspect source entry '{name}': {e}"
        ))),
    }
}

/// Open the regular file `name` inside `dir` for reading, never following a
/// symlink, and return it with its size. `O_NONBLOCK` keeps a FIFO swapped in
/// after the stat from hanging the open; anything but a regular file is refused.
fn open_regular_at(dir: &OwnedFd, name: &str) -> std::io::Result<(std::fs::File, u64)> {
    let c = std::ffi::CString::new(name)
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: `c` is a NUL-terminated single path component.
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            c.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `fd` is a fresh descriptor we own.
    let file = unsafe { std::fs::File::from_raw_fd(fd) };
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "not a regular file",
        ));
    }
    Ok((file, meta.len()))
}

/// Remove the empty directory `name` inside `dir`.
fn rmdir_at(dir: &OwnedFd, name: &str) -> std::io::Result<()> {
    let c = std::ffi::CString::new(name)
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: `c` is a NUL-terminated single path component.
    let rc = unsafe { libc::unlinkat(dir.as_raw_fd(), c.as_ptr(), libc::AT_REMOVEDIR) };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Copy at most `size` bytes (the size measured when `src` was opened, so a
/// file growing mid-copy cannot exceed the budget) and set `mode`.
fn fill_copy(
    src: &mut std::fs::File,
    dest: &mut std::fs::File,
    size: u64,
    mode: u32,
    name: &str,
) -> AgentResult<()> {
    let mut limited = std::io::Read::take(src, size);
    std::io::copy(&mut limited, dest)
        .map_err(|e| AgentError::FileSystemError(format!("Failed to copy file '{name}': {e}")))?;
    dest.set_permissions(std::fs::Permissions::from_mode(mode))
        .map_err(|e| AgentError::FileSystemError(format!("Failed to set mode on '{name}': {e}")))?;
    Ok(())
}

/// Count the entries and bytes under the pinned directory `root`, through
/// descriptors only and without following symlinks.
fn measure_tree_at(root: &OwnedFd, budget: &mut CopyBudget) -> AgentResult<()> {
    let first = root
        .try_clone()
        .map_err(|e| AgentError::FileSystemError(format!("Cannot open source directory: {e}")))?;
    let names = list_dir_names_at(&first)?;
    let mut stack: Vec<(OwnedFd, Vec<String>, usize)> = vec![(first, names, 0)];
    loop {
        let depth = stack.len();
        let Some((dir, names, next)) = stack.last_mut() else {
            break;
        };
        let Some(name) = names.get(*next).cloned() else {
            stack.pop();
            continue;
        };
        *next += 1;
        let st = stat_source_entry(dir, &name)?;
        match st.st_mode & libc::S_IFMT {
            libc::S_IFDIR => {
                budget.count_entry()?;
                if depth >= MAX_COPY_DEPTH {
                    return Err(copy_too_deep());
                }
                let child = open_dir_at(dir, &name).map_err(|e| {
                    AgentError::FileSystemError(format!(
                        "Cannot open source directory '{name}': {e}"
                    ))
                })?;
                let child_names = list_dir_names_at(&child)?;
                stack.push((child, child_names, 0));
            }
            libc::S_IFREG => {
                budget.count_entry()?;
                budget.count_bytes(st.st_size.max(0) as u64)?;
            }
            libc::S_IFLNK => budget.count_entry()?,
            // Sockets, FIFOs and device nodes are skipped.
            _ => {}
        }
    }
    Ok(())
}

struct CopyFrame {
    src: OwnedFd,
    dest: OwnedFd,
    names: Vec<String>,
    next: usize,
    mode: u32,
}

/// Copy the contents of the pinned directory `src_root` into `dest_root`
/// iteratively. Every read and every create is relative to a descriptor
/// (`O_NOFOLLOW`, `O_EXCL`, `mkdirat`, `symlinkat`), so neither a symlink
/// swapped into the source nor one planted in the destination can redirect the
/// copy outside the jail. Directory modes are applied after their contents.
fn copy_tree_at(
    src_root: OwnedFd,
    dest_root: OwnedFd,
    root_mode: u32,
    budget: &mut CopyBudget,
) -> AgentResult<()> {
    let names = list_dir_names_at(&src_root)?;
    let mut stack = vec![CopyFrame {
        src: src_root,
        dest: dest_root,
        names,
        next: 0,
        mode: root_mode,
    }];
    loop {
        let depth = stack.len();
        let Some(frame) = stack.last_mut() else {
            break;
        };
        let Some(name) = frame.names.get(frame.next).cloned() else {
            if let Some(done) = stack.pop() {
                chmod_dir_fd(&done.dest, done.mode).map_err(|e| {
                    AgentError::FileSystemError(format!("Failed to set directory mode: {e}"))
                })?;
            }
            continue;
        };
        frame.next += 1;
        let st = stat_source_entry(&frame.src, &name)?;
        let mode = copy_entry_mode(&st);
        match st.st_mode & libc::S_IFMT {
            libc::S_IFDIR => {
                budget.count_entry()?;
                if depth >= MAX_COPY_DEPTH {
                    return Err(copy_too_deep());
                }
                let child_src = open_dir_at(&frame.src, &name).map_err(|e| {
                    AgentError::FileSystemError(format!(
                        "Cannot open source directory '{name}': {e}"
                    ))
                })?;
                mkdir_at(&frame.dest, &name, 0o700).map_err(|e| {
                    AgentError::FileSystemError(format!(
                        "Failed to create destination dir '{name}': {e}"
                    ))
                })?;
                let child_dest = open_dir_at(&frame.dest, &name).map_err(|e| {
                    AgentError::FileSystemError(format!(
                        "Cannot open destination dir '{name}': {e}"
                    ))
                })?;
                let child_names = list_dir_names_at(&child_src)?;
                stack.push(CopyFrame {
                    src: child_src,
                    dest: child_dest,
                    names: child_names,
                    next: 0,
                    mode,
                });
            }
            libc::S_IFREG => {
                budget.count_entry()?;
                let (mut src, size) = open_regular_at(&frame.src, &name).map_err(|e| {
                    AgentError::FileSystemError(format!("Cannot open source file '{name}': {e}"))
                })?;
                budget.count_bytes(size)?;
                let mut dest = create_file_at(&frame.dest, &name, 0o600).map_err(|e| {
                    AgentError::FileSystemError(format!(
                        "Failed to create destination file '{name}': {e}"
                    ))
                })?;
                fill_copy(&mut src, &mut dest, size, mode, &name)?;
            }
            libc::S_IFLNK => {
                budget.count_entry()?;
                let target = read_link_at(&frame.src, &name).map_err(|e| {
                    AgentError::FileSystemError(format!("Cannot read source symlink '{name}': {e}"))
                })?;
                symlink_at(&frame.dest, &name, &target).map_err(|e| {
                    AgentError::FileSystemError(format!(
                        "Failed to create destination symlink '{name}': {e}"
                    ))
                })?;
            }
            // Sockets, FIFOs and device nodes are skipped.
            _ => {}
        }
    }
    Ok(())
}

/// Copy the pinned source entry into `dest_name` inside `dest_parent`,
/// recording in `created` the identity of the destination root once this copy
/// has created it.
fn copy_root_at(
    src_parent: &OwnedFd,
    src_name: &str,
    src_dir: Option<OwnedFd>,
    st: &libc::stat,
    dest_parent: &OwnedFd,
    dest_name: &str,
    created: &mut Option<(libc::dev_t, libc::ino_t)>,
) -> AgentResult<()> {
    let mode = copy_entry_mode(st);
    let mut budget = CopyBudget::default();
    budget.count_entry()?;
    match st.st_mode & libc::S_IFMT {
        libc::S_IFDIR => {
            let src_dir = src_dir.ok_or_else(|| {
                AgentError::InternalError("Source directory is not open".to_string())
            })?;
            mkdir_at(dest_parent, dest_name, 0o700).map_err(|e| {
                AgentError::FileSystemError(format!("Failed to create destination directory: {e}"))
            })?;
            *created = entry_stat_at(dest_parent, dest_name)
                .ok()
                .flatten()
                .map(|s| (s.st_dev, s.st_ino));
            let dest_dir = open_dir_at(dest_parent, dest_name).map_err(|e| {
                AgentError::FileSystemError(format!("Cannot open destination directory: {e}"))
            })?;
            copy_tree_at(src_dir, dest_dir, mode, &mut budget)
        }
        libc::S_IFREG => {
            let (mut src, size) = open_regular_at(src_parent, src_name).map_err(|e| {
                AgentError::FileSystemError(format!("Cannot open source file: {e}"))
            })?;
            budget.count_bytes(size)?;
            let mut dest = create_file_at(dest_parent, dest_name, 0o600).map_err(|e| {
                AgentError::FileSystemError(format!("Failed to create destination file: {e}"))
            })?;
            *created = fd_identity(&dest).ok();
            fill_copy(&mut src, &mut dest, size, mode, src_name)
        }
        libc::S_IFLNK => {
            // `resolve_beneath` follows a final symlink, so a top-level link
            // only gets here if it was swapped in after resolution. It is still
            // recreated verbatim, never followed.
            let target = read_link_at(src_parent, src_name).map_err(|e| {
                AgentError::FileSystemError(format!("Cannot read source symlink: {e}"))
            })?;
            symlink_at(dest_parent, dest_name, &target).map_err(|e| {
                AgentError::FileSystemError(format!("Failed to create destination symlink: {e}"))
            })?;
            Ok(())
        }
        _ => Err(AgentError::InvalidRequest(
            "Cannot copy a special file".to_string(),
        )),
    }
}

/// Best-effort removal of the contents of a partially copied directory,
/// relative to descriptors only.
fn remove_dir_contents_at(dir: &OwnedFd, depth: usize) {
    if depth > MAX_COPY_DEPTH {
        return;
    }
    let Ok(names) = list_dir_names_at(dir) else {
        return;
    };
    for name in names {
        match entry_stat_at(dir, &name) {
            Ok(Some(st)) if st.st_mode & libc::S_IFMT == libc::S_IFDIR => {
                if let Ok(child) = open_dir_at(dir, &name) {
                    remove_dir_contents_at(&child, depth + 1);
                }
                let _ = rmdir_at(dir, &name);
            }
            Ok(Some(_)) => {
                let _ = unlink_at(dir, &name);
            }
            _ => {}
        }
    }
}

/// Remove `name` inside `parent` after a failed copy, but only when it is
/// still the entry this copy created (same device and inode): something put
/// there by anyone else is left alone.
fn remove_created_at(parent: &OwnedFd, name: &str, id: (libc::dev_t, libc::ino_t)) {
    let Ok(Some(st)) = entry_stat_at(parent, name) else {
        return;
    };
    if (st.st_dev, st.st_ino) != id {
        return;
    }
    if st.st_mode & libc::S_IFMT == libc::S_IFDIR {
        if let Ok(dir) = open_dir_at(parent, name) {
            remove_dir_contents_at(&dir, 0);
        }
        let _ = rmdir_at(parent, name);
    } else {
        let _ = unlink_at(parent, name);
    }
}

/// Blocking half of [`FileManager::copy_path`]. Pins the source by descriptor
/// from the jail down (refusing a symlink at every component), measures it,
/// checks free space, then copies relative to the pinned destination parent.
fn copy_path_blocking(jail: &Path, from: &Path, to: &Path) -> AgentResult<()> {
    let (src_parent, src_name) = open_parent_beneath(jail, from)?;
    let st = match entry_stat_at(&src_parent, &src_name) {
        Ok(Some(st)) => st,
        Ok(None) => {
            return Err(AgentError::FileSystemError(
                "Source path does not exist".to_string(),
            ));
        }
        Err(e) => {
            return Err(AgentError::FileSystemError(format!(
                "Cannot access source path: {e}"
            )));
        }
    };
    let kind = st.st_mode & libc::S_IFMT;
    let src_dir = if kind == libc::S_IFDIR {
        Some(open_dir_at(&src_parent, &src_name).map_err(|e| {
            AgentError::FileSystemError(format!("Cannot open source directory: {e}"))
        })?)
    } else {
        None
    };

    let mut measured = CopyBudget::default();
    measured.count_entry()?;
    match kind {
        libc::S_IFDIR => {
            if let Some(dir) = &src_dir {
                measure_tree_at(dir, &mut measured)?;
            }
        }
        libc::S_IFREG => measured.count_bytes(st.st_size.max(0) as u64)?,
        libc::S_IFLNK => {}
        _ => {
            return Err(AgentError::InvalidRequest(
                "Cannot copy a special file".to_string(),
            ));
        }
    }

    let dest_parent = to
        .parent()
        .ok_or_else(|| AgentError::InvalidRequest("Invalid destination path".to_string()))?;
    let available = FileManager::available_bytes(dest_parent)?;
    if measured.total_bytes > available {
        return Err(AgentError::FileSystemError(format!(
            "No space left on device: need {} more bytes, {available} available",
            measured.total_bytes
        )));
    }

    let (parent_fd, dest_name) = open_parent_beneath(jail, to)?;
    let mut created = None;
    if let Err(e) = copy_root_at(
        &src_parent,
        &src_name,
        src_dir,
        &st,
        &parent_fd,
        &dest_name,
        &mut created,
    ) {
        if let Some(id) = created {
            remove_created_at(&parent_fd, &dest_name, id);
        }
        return Err(e);
    }
    Ok(())
}

/// Ensure `name` inside `dest_dir` is a real directory (never a symlink) and
/// return a pinned descriptor for it. A same-name non-directory entry is
/// replaced; an existing directory is merged into, preserving its contents
/// *and its mode* (GHSA-vj8c-vrm8-492r: a 0700 destination directory must stay
/// 0700 when an unrelated archive is extracted into it).
///
/// A directory created here is stamped with `mode` — the mode normalised onto
/// the corresponding staged directory — so a newly extracted directory is
/// traversable instead of the 0700 it would get from `mkdir`.
fn ensure_merge_dir_at(dest_dir: &OwnedFd, name: &str, mode: u32) -> AgentResult<OwnedFd> {
    let existed = match entry_kind_at(dest_dir, name) {
        Ok(Some(EntryKind::Dir)) => true,
        Ok(Some(_)) => {
            unlink_at(dest_dir, name).map_err(|e| {
                AgentError::FileSystemError(format!(
                    "Failed to replace non-directory '{}': {}",
                    name, e
                ))
            })?;
            mkdir_at(dest_dir, name, 0o700).map_err(|e| {
                AgentError::FileSystemError(format!("Failed to create dir '{}': {}", name, e))
            })?;
            false
        }
        Ok(None) => {
            mkdir_at(dest_dir, name, 0o700).map_err(|e| {
                AgentError::FileSystemError(format!("Failed to create dir '{}': {}", name, e))
            })?;
            false
        }
        Err(e) => {
            return Err(AgentError::FileSystemError(format!(
                "Cannot inspect destination '{}': {}",
                name, e
            )));
        }
    };
    let child = open_dir_at(dest_dir, name).map_err(|e| {
        AgentError::FileSystemError(format!("Cannot open destination dir '{}': {}", name, e))
    })?;
    // Only a directory this call created takes the extracted mode; an existing
    // one keeps whatever mode it already had (0700 must stay 0700).
    if !existed && let Err(e) = chmod_dir_fd(&child, mode) {
        // Not fatal: an unprivileged agent cannot chmod a directory the
        // container user owns, and the post-merge chown covers ownership.
        warn!("Failed to set mode {:o} on new dir '{}': {}", mode, name, e);
    }
    Ok(child)
}

/// An exclusively-created temp file, held together with the *pinned directory
/// descriptor* it lives in.
///
/// SECURITY (TOCTOU): the temp file is created relative to a directory
/// descriptor obtained by walking every component of the destination path from
/// the jail root with `O_NOFOLLOW|O_DIRECTORY`, and it is renamed onto its
/// destination with `renameat(2)` relative to that same descriptor. A
/// container that swaps a component for a symlink *after* validation therefore
/// fails the walk (ELOOP) instead of redirecting the write, which closes the
/// check-to-use window on the write path.
pub struct TempFile {
    file: tokio::fs::File,
    dir: OwnedFd,
    /// Temp name inside `dir` (unlinked on drop).
    name: String,
    /// Destination name inside `dir`.
    dest: String,
    /// Absolute destination path (logging / ownership handoff).
    path: PathBuf,
}

impl TempFile {
    pub fn path(&self) -> &Path {
        &self.path
    }
    /// Absolute path of the temp file itself (diagnostics only).
    pub fn temp_path(&self) -> PathBuf {
        match self.path.parent() {
            Some(p) => p.join(&self.name),
            None => PathBuf::from(&self.name),
        }
    }
    /// NOTE: `tokio::fs::File` returns `Ready(Ok(n))` once the bytes are
    /// *buffered*, not once they are written, so this resolving is not by
    /// itself proof that the data has landed — [`Self::persist`] drains and
    /// fsyncs before the rename for exactly that reason.
    pub async fn write_all(&mut self, buf: &[u8]) -> std::io::Result<()> {
        tokio::io::AsyncWriteExt::write_all(&mut self.file, buf).await
    }
    pub async fn sync_all(&mut self) -> std::io::Result<()> {
        tokio::fs::File::sync_all(&self.file).await
    }
    /// Atomically replace the destination entry with the temp file, relative to
    /// the pinned directory descriptor. `rename(2)` semantics: an existing
    /// (even symlink) destination entry is replaced, never followed.
    ///
    /// Drains the write buffer and fsyncs first: `tokio::fs::File` reports a
    /// write as complete as soon as the bytes are buffered, so a rename issued
    /// straight after `write_all` could publish a file whose contents have not
    /// landed yet (observed as a zero-length config rewrite).
    pub async fn persist(&mut self) -> std::io::Result<()> {
        self.file.sync_all().await?;
        let from = std::ffi::CString::new(self.name.as_str())
            .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
        let to = std::ffi::CString::new(self.dest.as_str())
            .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
        // SAFETY: both names are NUL-terminated single components and `dir` is
        // a live directory descriptor.
        let rc = unsafe {
            libc::renameat(
                self.dir.as_raw_fd(),
                from.as_ptr(),
                self.dir.as_raw_fd(),
                to.as_ptr(),
            )
        };
        if rc != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        // Best-effort: if the caller never persisted us (task cancelled, early
        // error return), remove the temp file so cancelled writes don't litter
        // the server directory. Relative to the pinned descriptor, so it can
        // never remove anything outside that directory.
        if let Ok(c) = std::ffi::CString::new(self.name.as_str()) {
            // SAFETY: `c` is a NUL-terminated name inside `dir`.
            unsafe {
                libc::unlinkat(self.dir.as_raw_fd(), c.as_ptr(), 0);
            }
        }
    }
}

/// Open a file without following a trailing symlink (O_NOFOLLOW).
/// `write=true` opens write-only (existing file, no create/truncate);
/// `write=false` opens read-only. Symlink targets fail with ELOOP.
pub(crate) fn open_no_follow(path: &Path, write: bool) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut opts = std::fs::OpenOptions::new();
    if write {
        opts.write(true);
    } else {
        opts.read(true);
    }
    opts.custom_flags(libc::O_NOFOLLOW);
    opts.open(path)
}

/// Canonical base for a server jail (trust anchor for ancestor checks).
fn jail_base_sync(data_dir: &Path, server_id: &str) -> Result<PathBuf, AgentError> {
    let server_base = data_dir.join(server_id);
    if let Ok(p) = server_base.canonicalize() {
        return Ok(p);
    }
    let data_canon = data_dir.canonicalize().map_err(|_| {
        AgentError::FileSystemError(format!("Data directory does not exist: {:?}", data_dir))
    })?;
    let resolved = data_canon.join(server_id);
    if !resolved.starts_with(&data_canon) {
        return Err(AgentError::PermissionDenied(
            "Server ID escapes data directory".to_string(),
        ));
    }
    Ok(resolved)
}

/// In-container mount root. Every game container gets its host server
/// directory bind-mounted at `/data` (`runtime_manager/image_and_spec.rs`), and
/// `HOME`/`SERVER_DIR` inside the container are `/data`. Symlinks SteamCMD,
/// Proton and game installers create are therefore frequently *absolute* under
/// `/data`; on the host those must be re-rooted into the server's jail instead
/// of refused.
pub(crate) const CONTAINER_DATA_ROOT: &str = "/data";

/// Maximum symlink hops while resolving one path (cycle guard).
const MAX_SYMLINK_HOPS: usize = 40;

/// Lexical containment: `p` is `jail` or lives under it. Component-wise, so
/// `/a/bc` is correctly *not* considered to be under `/a/b`.
fn path_within(jail: &Path, p: &Path) -> bool {
    p == jail || p.starts_with(jail)
}

/// Split a path string into traversal components, dropping empty and `.`.
fn path_components(s: &str) -> Vec<String> {
    s.split('/')
        .filter(|c| !c.is_empty() && *c != ".")
        .map(str::to_string)
        .collect()
}

/// Resolve `requested` inside the server `jail`, following symlinks, and return
/// the host path iff every hop stays inside the jail.
///
/// Policy: symlinks *inside* the server directory are legitimate — SteamCMD,
/// Proton, pnpm and `node_modules` all create them, and a subuser expects to be
/// able to read and write through them. Only links that leave the jail are
/// refused. Concretely:
///
/// * `..` is resolved against the jail and must not escape it;
/// * a **relative** symlink target continues from the link's own parent;
/// * an **absolute** symlink target under `/data` is remapped to the jail (the
///   container's view of its own directory);
/// * any other absolute target, or a symlink cycle, is refused.
///
/// When `create` is true, missing *intermediate* directories are created one
/// component at a time with `mkdir(2)` — which fails `EEXIST` on an existing
/// entry, including a symlink, so it can never be raced into following a
/// planted link — and only *after* that component has been validated. This is
/// why `create_dir_all` must never appear on a request path: it traverses (and
/// follows) every component before any check can run.
pub(crate) fn resolve_beneath(jail: &Path, requested: &str, create: bool) -> AgentResult<PathBuf> {
    let jail: PathBuf = jail.canonicalize().unwrap_or_else(|_| jail.to_path_buf());

    if create {
        // The jail itself (`data_dir/<uuid>`) is not a path component, so make
        // sure it exists before creating anything beneath it. `mkdir` is
        // EEXIST-safe and never traverses an existing entry.
        match std::fs::create_dir(&jail) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => {
                return Err(AgentError::FileSystemError(format!(
                    "Failed to create server directory: {}",
                    e
                )));
            }
        }
    }

    let mut queue: std::collections::VecDeque<String> =
        path_components(requested).into_iter().collect();
    let mut cur = jail.clone();
    let mut hops = 0usize;

    while let Some(comp) = queue.pop_front() {
        if comp == ".." {
            cur.pop();
            if !path_within(&jail, &cur) {
                return Err(AgentError::PermissionDenied(
                    "Access denied: path outside data directory".to_string(),
                ));
            }
            continue;
        }

        let cand = cur.join(&comp);
        match std::fs::symlink_metadata(&cand) {
            Ok(meta) if meta.file_type().is_symlink() => {
                hops += 1;
                if hops > MAX_SYMLINK_HOPS {
                    return Err(AgentError::PermissionDenied(
                        "Access denied: symbolic link loop".to_string(),
                    ));
                }
                let target = std::fs::read_link(&cand).map_err(|e| {
                    AgentError::FileSystemError(format!("Cannot read symbolic link: {}", e))
                })?;
                let mut expanded: std::collections::VecDeque<String> = if target.is_absolute() {
                    let t = target.to_string_lossy();
                    if t == CONTAINER_DATA_ROOT
                        || t.starts_with(&format!("{}/", CONTAINER_DATA_ROOT))
                    {
                        cur = jail.clone();
                        let rest = t
                            .strip_prefix(CONTAINER_DATA_ROOT)
                            .unwrap_or("")
                            .trim_start_matches('/');
                        path_components(rest).into_iter().collect()
                    } else {
                        return Err(AgentError::PermissionDenied(format!(
                            "Access denied: symbolic link leaves the server directory: {}",
                            cand.display()
                        )));
                    }
                } else {
                    cur = cand.parent().map(Path::to_path_buf).unwrap_or(cur);
                    path_components(&target.to_string_lossy())
                        .into_iter()
                        .collect()
                };
                expanded.extend(queue.drain(..));
                queue = expanded;
                continue;
            }
            Ok(_) => {
                cur = cand;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // Only an *intermediate* component is auto-created; the final
                // component is left to the caller (O_EXCL temp + rename, or an
                // explicit mkdir), so a dangling final symlink is never
                // silently materialised.
                if !queue.is_empty() {
                    if !create {
                        return Err(AgentError::FileSystemError(format!(
                            "Cannot access path: {}",
                            cand.display()
                        )));
                    }
                    std::fs::create_dir(&cand).map_err(|e| {
                        AgentError::FileSystemError(format!("Failed to create dir: {}", e))
                    })?;
                }
                cur = cand;
            }
            Err(e) => {
                return Err(AgentError::FileSystemError(format!(
                    "Cannot access path: {}",
                    e
                )));
            }
        }

        if !path_within(&jail, &cur) {
            return Err(AgentError::PermissionDenied(
                "Access denied: path outside data directory".to_string(),
            ));
        }
    }

    Ok(cur)
}

/// Resolve a path inside `jail` and create it as a directory (plus any missing
/// parents), validating every component *before* its `mkdir`. Idempotent: an
/// existing directory is not an error. Returns the resolved host path.
pub(crate) fn ensure_dir_beneath(jail: &Path, requested: &str) -> AgentResult<PathBuf> {
    let target = resolve_beneath(jail, requested, true)?;
    match std::fs::create_dir(&target) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => {
            return Err(AgentError::FileSystemError(format!(
                "Failed to create dir: {}",
                e
            )));
        }
    }
    Ok(target)
}

/// Async wrapper for [`ensure_dir_beneath`] (runs on the blocking pool).
pub async fn ensure_dir_beneath_async(jail: &Path, requested: &str) -> AgentResult<PathBuf> {
    let jail = jail.to_path_buf();
    let requested = requested.to_string();
    tokio::task::spawn_blocking(move || ensure_dir_beneath(&jail, &requested))
        .await
        .map_err(|e| AgentError::InternalError(format!("Directory task failed: {}", e)))?
}

/// Open the directory that will hold `resolved` — a path already resolved by
/// [`resolve_beneath`] and therefore symlink-free *at resolution time* — by
/// walking every component from `jail` with `O_NOFOLLOW|O_DIRECTORY`.
///
/// SECURITY (TOCTOU): because the walk is descriptor-relative, a component
/// swapped for a symlink after validation fails here (ELOOP) instead of being
/// followed by the subsequent write. Returns the pinned directory descriptor
/// and the destination's final component name.
fn open_parent_beneath(jail: &Path, resolved: &Path) -> AgentResult<(OwnedFd, String)> {
    let jail = jail.canonicalize().unwrap_or_else(|_| jail.to_path_buf());
    let rel = resolved.strip_prefix(&jail).map_err(|_| {
        AgentError::PermissionDenied("Access denied: path outside data directory".to_string())
    })?;
    let dest = rel
        .file_name()
        .ok_or_else(|| AgentError::InvalidRequest("Invalid target path".to_string()))?
        .to_string_lossy()
        .into_owned();

    let mut fd = open_dir_nofollow(&jail)
        .map_err(|e| AgentError::FileSystemError(format!("Cannot open server directory: {e}")))?;
    for comp in rel.parent().unwrap_or(Path::new("")).components() {
        match comp {
            std::path::Component::Normal(seg) => {
                let seg = seg.to_string_lossy().into_owned();
                fd = open_dir_at(&fd, &seg).map_err(|e| {
                    AgentError::PermissionDenied(format!(
                        "Access denied: '{}' is not a directory ({e})",
                        seg
                    ))
                })?;
            }
            _ => {
                return Err(AgentError::PermissionDenied(
                    "Access denied: path outside data directory".to_string(),
                ));
            }
        }
    }
    Ok((fd, dest))
}

/// Whether a zip-format archive (which `unzip` can read) is named by `path`.
///
/// `.mrpack`/`.mr` are the Modrinth modpack containers: a zip with a
/// `modrinth.index.json` inside. `.jar` is deliberately absent — jars are
/// installed as files, never unpacked into a server directory.
fn is_zip_archive_name(path: &str) -> bool {
    let lower = path.to_lowercase();
    lower.ends_with(".zip") || lower.ends_with(".mrpack") || lower.ends_with(".mr")
}

/// Mode an extracted entry must end up with, given the bits the archive
/// recorded.
///
/// `unzip` restores the permission bits recorded in the archive; the tar branch
/// avoids that with `--no-same-permissions`, but `unzip` has no equivalent
/// flag. Modrinth packs routinely record entries as mode 000, so without this
/// every extracted file lands unreadable and the installed pack cannot be
/// read back or used by the container. Directories always gain the execute bit
/// (a mode-000 directory cannot even be traversed), archive-declared execute
/// bits are preserved so bundled scripts still run, and setuid/setgid/sticky
/// are stripped, matching [`resolve_written_file_mode`].
///
/// This is the policy for entries the extraction *produced*. It is never
/// applied to a file or directory that merely already lived in the
/// destination (GHSA-vj8c-vrm8-492r).
fn extracted_entry_mode(is_dir: bool, recorded: u32) -> u32 {
    let recorded = recorded & 0o7777;
    let mode = if is_dir {
        // A mode-000 directory cannot even be traversed, so always grant owner
        // rwx *and* group/other r-x. (`| 0o500` would only ever touch the owner
        // bits — 0o500 is the owner's r-x — leaving a mode-000 directory at
        // 0700 and unreadable to the container user.)
        (recorded & 0o777) | 0o755
    } else if recorded & 0o111 != 0 {
        // Bundled scripts keep their execute bits.
        0o755
    } else {
        DEFAULT_WRITTEN_FILE_MODE
    };
    mode & !FORBIDDEN_MODE_BITS
}

/// Give every entry in the freshly extracted staging tree a usable mode.
///
/// Only ever called on the staging directory, which by definition holds
/// nothing but what the archive produced, and before the merge, so the merged
/// destination inherits exactly these modes through `renameat` (mode-preserving)
/// or [`copy_regular_file_at`] (explicitly mode-copying). See
/// [`extracted_entry_mode`] for the policy.
async fn normalize_extracted_modes(root: &Path) -> std::io::Result<()> {
    let mut stack = vec![root.to_path_buf()];
    while let Some(current) = stack.pop() {
        let meta = match fs::symlink_metadata(&current).await {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        // Symlinks carry no meaningful mode and chmod would follow them.
        if meta.file_type().is_symlink() {
            continue;
        }

        let recorded = meta.permissions().mode() & 0o7777;
        let mode = extracted_entry_mode(meta.is_dir(), recorded);

        if mode != recorded {
            let _ = fs::set_permissions(&current, std::fs::Permissions::from_mode(mode)).await;
        }

        if meta.is_dir()
            && let Ok(mut entries) = fs::read_dir(&current).await
        {
            while let Ok(Some(entry)) = entries.next_entry().await {
                stack.push(entry.path());
            }
        }
    }
    Ok(())
}

/// Reject one archive member name before extraction (SEC-C-03).
fn reject_archive_member_name(name: &str) -> AgentResult<()> {
    if name.is_empty() || name.contains('\0') {
        return Err(AgentError::SecurityViolation(
            "Archive contains invalid entry name".to_string(),
        ));
    }
    let p = Path::new(name);
    if p.is_absolute() {
        return Err(AgentError::SecurityViolation(format!(
            "Archive contains absolute path: {}",
            name
        )));
    }
    for c in p.components() {
        match c {
            std::path::Component::ParentDir => {
                return Err(AgentError::SecurityViolation(format!(
                    "Archive contains '..' path: {}",
                    name
                )));
            }
            std::path::Component::Prefix(_) | std::path::Component::RootDir => {
                return Err(AgentError::SecurityViolation(format!(
                    "Archive contains absolute path: {}",
                    name
                )));
            }
            _ => {}
        }
    }
    Ok(())
}

/// Enforce member-count / total-size / compression-ratio caps.
fn enforce_archive_caps(
    member_count: usize,
    total_uncompressed: u64,
    compressed_len: u64,
) -> AgentResult<()> {
    if member_count > MAX_ARCHIVE_MEMBERS {
        return Err(AgentError::SecurityViolation(format!(
            "Archive has too many entries ({} > {})",
            member_count, MAX_ARCHIVE_MEMBERS
        )));
    }
    if total_uncompressed > MAX_ARCHIVE_TOTAL_BYTES {
        return Err(AgentError::SecurityViolation(format!(
            "Archive uncompressed size too large ({} bytes)",
            total_uncompressed
        )));
    }
    if compressed_len > 0 && total_uncompressed > compressed_len.saturating_mul(MAX_ARCHIVE_RATIO) {
        return Err(AgentError::SecurityViolation(format!(
            "Archive compression ratio too high ({} -> {} bytes)",
            compressed_len, total_uncompressed
        )));
    }
    Ok(())
}

/// Pre-list a zip archive and reject dangerous members before extraction.
/// Uses `unzip -Z -v` (verbose listing includes type flags) plus a fallback
/// parse; any symlink / absolute / `..` / device-looking entry is rejected.
async fn prevalidate_zip_archive(archive: &Path, compressed_len: u64) -> AgentResult<()> {
    let out = tokio::process::Command::new("unzip")
        .args(["-Z", "-v", &archive.to_string_lossy()])
        .output()
        .await
        .map_err(|e| AgentError::FileSystemError(format!("unzip -Z failed: {}", e)))?;
    if !out.status.success() {
        return Err(AgentError::FileSystemError(
            "Cannot list zip archive".to_string(),
        ));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut count = 0usize;
    let mut total = 0u64;
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("Archive:")
            || trimmed.starts_with("Zip file size:")
            || trimmed.contains("file(s),")
            || trimmed.starts_with("Length")
            || trimmed.starts_with("----")
        {
            continue;
        }
        let parts: Vec<&str> = trimmed.split_whitespace().collect();
        if parts.len() < 8 {
            continue;
        }
        // `unzip -Z -v` columns: Length Method Size Ratio Date Time CRC Name...
        // Name is the last field; type char is embedded in the long form.
        let name = parts[parts.len() - 1];
        if name.is_empty() || name == "." {
            continue;
        }
        reject_archive_member_name(name)?;
        // Symlink entries show as `... Symbolic link ... -> target` or carry
        // a trailing `-> target` marker in verbose output.
        if line.contains("symbolic link") || line.contains(" -> ") {
            return Err(AgentError::SecurityViolation(format!(
                "Archive contains symlink entry: {}",
                name
            )));
        }
        let len: u64 = parts[0].replace(',', "").parse().unwrap_or(0);
        total = total.saturating_add(len);
        count += 1;
    }
    // Fallback: short listing when verbose parse yields nothing (empty names).
    if count == 0 {
        let out = tokio::process::Command::new("unzip")
            .args(["-Z", "-1", &archive.to_string_lossy()])
            .output()
            .await
            .map_err(|e| AgentError::FileSystemError(format!("unzip -Z failed: {}", e)))?;
        if out.status.success() {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for line in stdout.lines() {
                let name = line.trim().trim_end_matches('/');
                if name.is_empty() || name == "." {
                    continue;
                }
                reject_archive_member_name(name)?;
                count += 1;
            }
        }
    }
    enforce_archive_caps(count, total, compressed_len)
}

/// Pre-list a tar archive and reject dangerous members before extraction.
/// Rejects absolute paths, `..`, symlinks/hardlinks, char/block/fifo/device
/// entries; enforces count / size / ratio caps.
///
/// Uses `-tvf`, not `-tzvf`: archives may be stored uncompressed (`.tar`) or
/// with a non-gzip filter (`.tar.xz`), and GNU tar auto-detects the filter on a
/// seekable archive, whereas `-z` forces gzip and fails with "not in gzip
/// format" on anything else. The extractor must use the same auto-detecting
/// flag so a prevalidated archive is never rejected at extraction time.
async fn prevalidate_tar_archive(archive: &Path, compressed_len: u64) -> AgentResult<()> {
    let out = tokio::process::Command::new("tar")
        .args(["-tvf", &archive.to_string_lossy()])
        .output()
        .await
        .map_err(|e| AgentError::FileSystemError(format!("tar -t failed: {}", e)))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(AgentError::FileSystemError(format!(
            "Cannot list tar archive: {}",
            stderr
        )));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut count = 0usize;
    let mut total = 0u64;
    for line in stdout.lines() {
        if line.trim().is_empty() {
            continue;
        }
        // GNU tar -tvf: `TYPE... owner/group SIZE DATE TIME NAME [-> target]`
        let flag = line.chars().next().unwrap_or('-');
        match flag {
            // Reject symlink, hardlink, char, block, fifo entries outright.
            'l' | 'h' | 'c' | 'b' | 'p' => {
                return Err(AgentError::SecurityViolation(format!(
                    "Archive contains unsafe entry type '{}': {}",
                    flag, line
                )));
            }
            '-' | 'd' => {}
            _ => {
                // Unknown type flag (socket `s`, etc.) — reject closed.
                return Err(AgentError::SecurityViolation(format!(
                    "Archive contains unsupported entry type: {}",
                    line
                )));
            }
        }
        // `-> target` markers must never appear for regular entries.
        if line.contains(" -> ") {
            return Err(AgentError::SecurityViolation(format!(
                "Archive contains link entry: {}",
                line
            )));
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 6 {
            continue;
        }
        // NOTE: do NOT use parse_tar_list_line here — it silently skips
        // `..` names (fine for listing, fatal for validation).
        let size: u64 = parts[2].replace(',', "").parse().unwrap_or(0);
        let name = parts[5..].join(" ");
        let name = name.trim_end_matches('/');
        if name.is_empty() || name == "." {
            continue;
        }
        reject_archive_member_name(name)?;
        total = total.saturating_add(size);
        count += 1;
    }
    enforce_archive_caps(count, total, compressed_len)
}

/// Default matches the panel `fileTunnelMaxUploadMb` default (500MB).
/// Overridden at runtime from the panel via handshake / file_upload_limit.
pub const DEFAULT_MAX_FILE_SIZE: u64 = 500 * 1024 * 1024;

pub struct FileManager {
    data_dir: PathBuf,
    max_file_size: AtomicU64,
}

impl FileManager {
    pub fn new(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            max_file_size: AtomicU64::new(DEFAULT_MAX_FILE_SIZE),
        }
    }

    /// The canonical jail root for a server, with the same server-id hardening
    /// as [`Self::resolve_path`].
    pub(crate) fn jail_base(&self, server_id: &str) -> AgentResult<PathBuf> {
        Self::validate_server_id(server_id)?;
        jail_base_sync(&self.data_dir, server_id)
    }

    /// SECURITY: create an unpredictable, exclusively-created (O_EXCL, 0600)
    /// temp file for `target`, with `target`'s parent directory pinned by a
    /// descriptor-relative walk from the server jail root.
    ///
    /// O_EXCL fails on ANY pre-existing directory entry, including a dangling
    /// symlink planted by the container, so a root write can never traverse a
    /// container-controlled name; the descriptor walk additionally means no
    /// *intermediate* component can be swapped for a symlink in between (the
    /// walk fails with ELOOP instead). The suffix is 128 bits from a CSPRNG
    /// plus retries on collision.
    pub(crate) async fn secure_temp_for(
        &self,
        server_id: &str,
        target: &Path,
    ) -> AgentResult<TempFile> {
        let jail = self.jail_base(server_id)?;
        Self::open_exclusive_temp_beneath(&jail, target).await
    }

    /// [`Self::secure_temp_for`] for callers that already hold the jail root.
    pub(crate) async fn open_exclusive_temp_beneath(
        jail: &Path,
        target: &Path,
    ) -> AgentResult<TempFile> {
        let (dir, dest) = open_parent_beneath(jail, target)?;
        // Sanitize the stem so a malicious target name cannot inject path
        // separators into the temp name (defense in depth; target is already
        // jail-resolved, but temp names must never contain `/`).
        let stem: String = dest
            .chars()
            .map(|c| {
                if c == '/' || c == '\\' || c == '\0' {
                    '_'
                } else {
                    c
                }
            })
            .take(64)
            .collect();
        // Retry on the (astronomically unlikely) name collision.
        for _ in 0..8 {
            let unique: u128 = rand::random();
            let name = format!(".catalyst-tmp-{}-{:032x}", stem, unique);
            let c = std::ffi::CString::new(name.as_str())
                .map_err(|_| AgentError::InvalidRequest("Invalid target path".to_string()))?;
            // SAFETY: `c` is a NUL-terminated single component and `dir` is a
            // live directory descriptor.
            let fd = unsafe {
                libc::openat(
                    dir.as_raw_fd(),
                    c.as_ptr(),
                    libc::O_WRONLY
                        | libc::O_CREAT
                        | libc::O_EXCL
                        | libc::O_NOFOLLOW
                        | libc::O_CLOEXEC,
                    0o600u32,
                )
            };
            if fd < 0 {
                let e = std::io::Error::last_os_error();
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    continue;
                }
                return Err(AgentError::FileSystemError(format!(
                    "Failed to create temp file: {}",
                    e
                )));
            }
            // SAFETY: `fd` is a fresh descriptor we own.
            let std_file = unsafe { std::fs::File::from_raw_fd(fd) };
            return Ok(TempFile {
                file: tokio::fs::File::from_std(std_file),
                dir,
                name,
                dest,
                path: target.to_path_buf(),
            });
        }
        Err(AgentError::FileSystemError(
            "Failed to create unique temp file after retries".to_string(),
        ))
    }

    /// SECURITY: exclusive-create (O_EXCL) a 0600 file at `path`. Unlike
    /// `File::create`, this refuses to follow a pre-existing symlink planted
    /// at the destination (root writes must never traverse container-planted
    /// names).
    async fn create_exclusive_file(path: &Path) -> AgentResult<tokio::fs::File> {
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
            .await
            .map_err(|e| {
                AgentError::FileSystemError(format!(
                    "Failed to create file (refusing to follow existing entries): {}",
                    e
                ))
            })
    }

    /// SECURITY: stream `response` into an unpredictable O_EXCL temp file in
    /// the target's directory and return it. The caller must hold the TempFile
    /// until it has renamed it onto the target: rename(2) REPLACES a symlink
    /// at the destination rather than following it, the temp name itself can
    /// never be pre-planted by the container (exclusive creation), and the
    /// Drop guard deletes the temp file if the caller bails out early.
    pub async fn write_stream_to_exclusive_temp(
        &self,
        server_id: &str,
        target: &str,
        mut response: reqwest::Response,
    ) -> AgentResult<TempFile> {
        let full_path = self.resolve_path_creating_async(server_id, target).await?;
        let mut temp = self.secure_temp_for(server_id, &full_path).await?;
        let mut total: u64 = 0;
        let mut write_err: Option<AgentError> = None;
        while write_err.is_none() {
            let chunk = match response.chunk().await {
                Ok(Some(c)) => c,
                Ok(None) => break,
                Err(e) => {
                    write_err = Some(AgentError::FileSystemError(format!(
                        "Failed to read upload chunk: {}",
                        e
                    )));
                    break;
                }
            };
            total += chunk.len() as u64;
            if total > self.max_file_size() {
                write_err = Some(AgentError::FileSystemError(format!(
                    "File too large: exceeds {}MB",
                    self.max_file_size() / 1024 / 1024
                )));
                break;
            }
            if let Err(e) = temp.write_all(&chunk).await {
                write_err = Some(AgentError::FileSystemError(format!(
                    "Failed to write upload chunk: {}",
                    e
                )));
            }
        }
        if let Some(err) = write_err {
            // Dropping the TempFile unlinks the temp file (relative to the
            // pinned directory descriptor).
            return Err(err);
        }
        if let Err(e) = temp.sync_all().await {
            return Err(AgentError::FileSystemError(format!(
                "Failed to sync uploaded file: {}",
                e
            )));
        }
        // Hand ownership to the caller; dropping it here would trigger the
        // Drop guard and delete the just-written file before the rename.
        Ok(temp)
    }

    pub fn max_file_size(&self) -> u64 {
        self.max_file_size.load(Ordering::Relaxed)
    }

    /// The agent data directory. Server directories live at
    /// `{data_dir}/{server_uuid}`; ownership fixups use this as the boundary
    /// below which everything is handed to the container user.
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// Apply the panel-wide upload cap. Zero is ignored.
    pub fn set_max_file_size(&self, bytes: u64) {
        if bytes == 0 {
            return;
        }
        self.max_file_size.store(bytes, Ordering::Relaxed);
        info!(
            max_upload_bytes = bytes,
            max_upload_mb = bytes / 1024 / 1024,
            "Applied panel file upload limit"
        );
    }

    /// Free bytes on the filesystem that backs `path` (loop image or host dir).
    pub fn available_bytes(path: &Path) -> AgentResult<u64> {
        let probe = if path.exists() {
            path
        } else {
            path.parent().filter(|p| p.exists()).unwrap_or(path)
        };
        let stat = nix::sys::statvfs::statvfs(probe).map_err(|e| {
            AgentError::FileSystemError(format!("statvfs failed for {}: {e}", probe.display()))
        })?;
        Ok((stat.blocks_available() as u64).saturating_mul(stat.fragment_size() as u64))
    }

    /// Extra bytes a write at `offset` of `write_len` would grow `path` by.
    pub fn write_growth_bytes(current_len: u64, offset: u64, write_len: u64) -> u64 {
        offset.saturating_add(write_len).saturating_sub(current_len)
    }

    /// Reject a write that would grow the file past free space on its filesystem.
    pub async fn ensure_write_fits(
        &self,
        path: &Path,
        offset: u64,
        write_len: u64,
    ) -> AgentResult<()> {
        let current = match fs::metadata(path).await {
            Ok(m) => m.len(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
            Err(e) => {
                return Err(AgentError::FileSystemError(format!(
                    "Cannot access file: {e}"
                )));
            }
        };
        let extra = Self::write_growth_bytes(current, offset, write_len);
        if extra == 0 {
            return Ok(());
        }
        let avail = Self::available_bytes(path)?;
        if extra > avail {
            return Err(AgentError::FileSystemError(format!(
                "No space left on device: need {extra} more bytes, {avail} available"
            )));
        }
        Ok(())
    }

    /// Validate and resolve a path within the container's data directory.
    ///
    /// Symlinks are followed; any link that stays inside the server jail is
    /// allowed (SteamCMD, Proton and pnpm trees rely on this), and only links
    /// that leave the jail are refused. See [`resolve_beneath`].
    pub fn resolve_path(&self, server_id: &str, requested_path: &str) -> AgentResult<PathBuf> {
        Self::resolve_path_in(&self.data_dir, server_id, requested_path, false)
    }

    fn resolve_path_in(
        data_dir: &Path,
        server_id: &str,
        requested_path: &str,
        create: bool,
    ) -> AgentResult<PathBuf> {
        // Reject ids that are empty, traversal segments, or contain path
        // separators / NUL. `""` and `"."` would resolve to the entire data
        // directory and `".."` to its parent — all three must never be usable
        // as a server root, even though the panel normally sends cuids.
        Self::validate_server_id(server_id)?;
        let jail = jail_base_sync(data_dir, server_id)?;
        resolve_beneath(&jail, requested_path, create)
    }

    /// Offload path resolution to the blocking pool: it performs several
    /// synchronous filesystem syscalls (`symlink_metadata`/`read_link`/`mkdir`
    /// per path component) that must not block a Tokio worker thread.
    pub async fn resolve_path_async(
        &self,
        server_id: &str,
        requested_path: &str,
    ) -> AgentResult<PathBuf> {
        self.resolve_path_in_async(server_id, requested_path, false)
            .await
    }

    async fn resolve_path_in_async(
        &self,
        server_id: &str,
        requested_path: &str,
        create: bool,
    ) -> AgentResult<PathBuf> {
        let data_dir = self.data_dir.clone();
        let server_id = server_id.to_string();
        let requested_path = requested_path.to_string();
        tokio::task::spawn_blocking(move || {
            Self::resolve_path_in(&data_dir, &server_id, &requested_path, create)
        })
        .await
        .map_err(|e| AgentError::InternalError(format!("Path resolution task failed: {}", e)))?
    }

    /// Like [`Self::resolve_path`], but create any missing *intermediate*
    /// directories on the way — each validated before its `mkdir`, never a
    /// blind `create_dir_all`. The final component is left to the caller.
    pub fn resolve_path_creating(
        &self,
        server_id: &str,
        requested_path: &str,
    ) -> AgentResult<PathBuf> {
        Self::resolve_path_in(&self.data_dir, server_id, requested_path, true)
    }

    /// Async variant of [`Self::resolve_path_creating`] (blocking pool).
    pub async fn resolve_path_creating_async(
        &self,
        server_id: &str,
        requested_path: &str,
    ) -> AgentResult<PathBuf> {
        self.resolve_path_in_async(server_id, requested_path, true)
            .await
    }

    /// Resolve a server id for filesystem use with the same hardening as
    /// `resolve_path`: no empty/traversal/separator ids. Shared by callers
    /// that only need the root and never a nested path.
    pub(crate) fn validate_server_id(server_id: &str) -> AgentResult<()> {
        if server_id.is_empty()
            || server_id == "."
            || server_id == ".."
            || server_id.contains('/')
            || server_id.contains('\\')
            || server_id.contains('\0')
            || server_id.trim().is_empty()
        {
            return Err(AgentError::InvalidRequest("Invalid server id".to_string()));
        }
        Ok(())
    }

    /// Resolve a path and create its parent directories. Used by install-url
    /// and the SFTP write path. Each intermediate directory is validated
    /// before its `mkdir` — never a blind `create_dir_all`.
    pub async fn resolve_and_ensure_parent(
        &self,
        server_id: &str,
        path: &str,
    ) -> AgentResult<std::path::PathBuf> {
        self.resolve_path_creating_async(server_id, path).await
    }

    pub async fn read_file(&self, server_id: &str, path: &str) -> AgentResult<Vec<u8>> {
        let full_path = self.resolve_path_async(server_id, path).await?;

        debug!("Reading file: {:?}", full_path);

        // Check file size limit
        let metadata = fs::metadata(&full_path)
            .await
            .map_err(|e| AgentError::FileSystemError(format!("Cannot access file: {}", e)))?;

        let max = self.max_file_size();
        if metadata.len() > max {
            return Err(AgentError::FileSystemError(format!(
                "File too large: {} > {}MB",
                metadata.len(),
                max / 1024 / 1024
            )));
        }

        let content = fs::read(&full_path)
            .await
            .map_err(|e| AgentError::FileSystemError(format!("Failed to read file: {}", e)))?;

        info!(
            "File read successfully: {:?} ({} bytes)",
            full_path,
            content.len()
        );

        Ok(content)
    }

    /// Verify a path exists and is within the server root without loading content.
    pub async fn file_exists(&self, server_id: &str, path: &str) -> AgentResult<bool> {
        let full_path = self.resolve_path_async(server_id, path).await?;
        match fs::metadata(&full_path).await {
            Ok(_) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(AgentError::FileSystemError(format!(
                "Cannot access file: {}",
                e
            ))),
        }
    }

    pub async fn write_file(&self, server_id: &str, path: &str, data: &str) -> AgentResult<()> {
        let full_path = self.resolve_path_creating_async(server_id, path).await?;

        debug!("Writing file: {:?}", full_path);

        // Check size limit before writing
        let max = self.max_file_size();
        if data.len() as u64 > max {
            return Err(AgentError::FileSystemError(format!(
                "File too large: {} > {}MB",
                data.len(),
                max / 1024 / 1024
            )));
        }

        // SECURITY: never write through a predictable ".tmp" sibling name.
        // The server directory is writable by the container user (uid 1000),
        // who can plant `config.tmp -> /etc/cron.d/x` as a symlink; a root
        // fs::write through that name is an arbitrary host write. Create an
        // unpredictable, exclusively-created (O_EXCL) temp file instead —
        // O_EXCL fails on any pre-existing entry, including dangling symlinks.
        let existing_mode = existing_file_mode(&full_path).await;
        let mut temp = self.secure_temp_for(server_id, &full_path).await?;
        let write_result: AgentResult<()> = async {
            temp.write_all(data.as_bytes())
                .await
                .map_err(|e| AgentError::FileSystemError(format!("Failed to write file: {}", e)))?;
            temp.sync_all()
                .await
                .map_err(|e| AgentError::FileSystemError(format!("Failed to sync file: {}", e)))?;
            Ok(())
        }
        .await;
        write_result?;
        // renameat(2) within the pinned directory: the destination name can
        // never have been swapped for a symlink since it was resolved.
        if let Err(e) = temp.persist().await {
            return Err(AgentError::FileSystemError(format!(
                "Failed to rename temp file: {}",
                e
            )));
        }
        drop(temp);

        // The agent runs as root; hand the new file (and any created parents)
        // to the container user so the server process can modify it (#237).
        crate::ownership::ensure_container_owned(&self.data_dir, &full_path).await;

        apply_file_mode(&full_path, resolve_written_file_mode(existing_mode, None)).await;

        info!("File written successfully: {:?}", full_path);

        Ok(())
    }

    pub async fn delete_file(&self, server_id: &str, path: &str) -> AgentResult<()> {
        let full_path = self.resolve_path_async(server_id, path).await?;

        debug!("Deleting file: {:?}", full_path);

        let meta = fs::symlink_metadata(&full_path).await?;
        if meta.is_dir() && !meta.file_type().is_symlink() {
            fs::remove_dir_all(&full_path)
                .await
                .map_err(|e| AgentError::FileSystemError(format!("Failed to delete: {}", e)))?;
        } else {
            fs::remove_file(&full_path).await.map_err(|e| {
                AgentError::FileSystemError(format!("Failed to delete file: {}", e))
            })?;
        }

        info!("Deleted successfully: {:?}", full_path);

        Ok(())
    }

    pub async fn rename_file(&self, server_id: &str, from: &str, to: &str) -> AgentResult<()> {
        let from_path = self.resolve_path_async(server_id, from).await?;
        let to_path = self.resolve_path_creating_async(server_id, to).await?;

        debug!("Renaming {:?} -> {:?}", from_path, to_path);

        fs::rename(&from_path, &to_path)
            .await
            .map_err(|e| AgentError::FileSystemError(format!("Failed to rename: {}", e)))?;

        // Rename preserves ownership: if the source was root-owned (legacy
        // files from #237), re-hand the destination to the container user.
        crate::ownership::ensure_container_owned(&self.data_dir, &to_path).await;

        info!("Renamed successfully: {:?} -> {:?}", from_path, to_path);

        Ok(())
    }

    /// Rename like [`Self::rename_file`] but never replace an existing
    /// destination (`renameat2` with `RENAME_NOREPLACE`, relative to pinned
    /// parent descriptors). Used by the panel, whose cut/paste and rename must
    /// not silently overwrite a file it may not have seen yet.
    pub async fn rename_file_noreplace(
        &self,
        server_id: &str,
        from: &str,
        to: &str,
    ) -> AgentResult<()> {
        let from_path = self.resolve_path_async(server_id, from).await?;
        let to_path = self.resolve_path_creating_async(server_id, to).await?;
        let jail = jail_base_sync(&self.data_dir, server_id)?;

        debug!("Renaming (no replace) {:?} -> {:?}", from_path, to_path);

        let (from_task, to_task) = (from_path.clone(), to_path.clone());
        tokio::task::spawn_blocking(move || -> AgentResult<()> {
            let (from_dir, from_name) = open_parent_beneath(&jail, &from_task)?;
            let (to_dir, to_name) = open_parent_beneath(&jail, &to_task)?;
            match rename_noreplace_at(&from_dir, &from_name, &to_dir, &to_name) {
                Ok(()) => Ok(()),
                Err(e) if e.raw_os_error() == Some(libc::EEXIST) => Err(
                    AgentError::InvalidRequest("Destination already exists".to_string()),
                ),
                Err(e) => Err(AgentError::FileSystemError(format!(
                    "Failed to rename: {e}"
                ))),
            }
        })
        .await
        .map_err(|e| AgentError::InternalError(format!("Rename task failed: {e}")))??;

        crate::ownership::ensure_container_owned(&self.data_dir, &to_path).await;

        info!("Renamed successfully: {:?} -> {:?}", from_path, to_path);

        Ok(())
    }

    /// Recursively copy `from` to `to` inside a server's data directory.
    ///
    /// The destination must not already exist, may not be the source itself or
    /// a descendant of it, and is created relative to a pinned parent
    /// descriptor so no symlink can redirect a write outside the jail. Symlinks
    /// in the source are recreated verbatim, never followed.
    pub async fn copy_path(&self, server_id: &str, from: &str, to: &str) -> AgentResult<()> {
        let from_path = self.resolve_path_async(server_id, from).await?;
        let to_path = self.resolve_path_creating_async(server_id, to).await?;

        debug!("Copying {:?} -> {:?}", from_path, to_path);

        if to_path == from_path || to_path.starts_with(&from_path) {
            return Err(AgentError::InvalidRequest(
                "Cannot copy a path into itself or a descendant of itself".to_string(),
            ));
        }

        match std::fs::symlink_metadata(&to_path) {
            Ok(_) => {
                return Err(AgentError::InvalidRequest(
                    "Destination already exists".to_string(),
                ));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(AgentError::FileSystemError(format!(
                    "Cannot access destination: {e}"
                )));
            }
        }

        let jail = jail_base_sync(&self.data_dir, server_id)?;
        let from_for_task = from_path.clone();
        let to_for_task = to_path.clone();
        tokio::task::spawn_blocking(move || {
            copy_path_blocking(&jail, &from_for_task, &to_for_task)
        })
        .await
        .map_err(|e| AgentError::InternalError(format!("Copy task failed: {}", e)))??;

        // Hand the copied tree (and any parent directories created for it) to
        // the container user (#237).
        crate::ownership::ensure_container_owned(&self.data_dir, &to_path).await;
        if let Err(e) = crate::ownership::chown_tree(&to_path).await {
            warn!("Failed to hand copied tree to the container user: {}", e);
        }

        info!("Copied successfully: {:?} -> {:?}", from_path, to_path);

        Ok(())
    }

    pub async fn list_dir(&self, server_id: &str, path: &str) -> AgentResult<Vec<FileEntry>> {
        let full_path = self.resolve_path_async(server_id, path).await?;

        debug!("Listing directory: {:?}", full_path);

        // Auto-create the server root so the file explorer works immediately
        // after server create / before first install (Wings also ensures the
        // data directory exists before SFTP/file ops).
        if path == "/" || path.is_empty() || path == "." {
            // The root is a single component directly inside data_dir, so a
            // plain mkdir suffices: it fails EEXIST on an existing entry
            // (including a symlink) and never traverses one.
            match fs::create_dir(&full_path).await {
                Ok(()) => {
                    // Fresh server root: hand it to the container user (#237).
                    crate::ownership::ensure_container_owned(&self.data_dir, &full_path).await;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => {
                    // Not fatal if it is a mount point we can still read.
                    debug!("mkdir for list root {:?}: {}", full_path, e);
                }
            }
        }

        let mut entries = Vec::new();
        let mut dir = fs::read_dir(&full_path).await.map_err(|e| {
            AgentError::FileSystemError(format!("Failed to read dir {}: {}", path, e))
        })?;

        while let Some(entry) = dir
            .next_entry()
            .await
            .map_err(|e| AgentError::FileSystemError(format!("Error reading dir entry: {}", e)))?
        {
            let name = entry.file_name().to_string_lossy().to_string();

            // Prefer symlink_metadata so a broken symlink (common after partial
            // installs / SteamCMD self-updates) does not fail the entire listing.
            let meta = match entry.metadata().await {
                Ok(m) => m,
                Err(_) => match fs::symlink_metadata(entry.path()).await {
                    Ok(m) => m,
                    Err(e) => {
                        warn!(
                            "Skipping unreadable entry {:?} in {:?}: {}",
                            name, full_path, e
                        );
                        continue;
                    }
                },
            };

            let file_type = meta.file_type();
            let is_dir = file_type.is_dir();
            // Report symlinks to directories as directories when the target is
            // resolvable; otherwise treat as a file entry so the UI can show it.
            let is_dir = if file_type.is_symlink() && !is_dir {
                fs::metadata(entry.path())
                    .await
                    .map(|m| m.is_dir())
                    .unwrap_or(false)
            } else {
                is_dir
            };

            entries.push(FileEntry {
                name,
                is_dir,
                size: if is_dir { 0 } else { meta.len() },
                modified: meta
                    .modified()
                    .ok()
                    .and_then(|t| {
                        t.duration_since(std::time::UNIX_EPOCH)
                            .ok()
                            .map(|d| d.as_secs())
                    })
                    .unwrap_or(0),
                mode: meta.permissions().mode(),
            });
        }

        // Deterministic ordering: directories first, then name.
        entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
        });

        info!(
            "Directory listed: {:?} ({} entries)",
            full_path,
            entries.len()
        );

        Ok(entries)
    }

    /// Create a file or directory at the given path.
    pub async fn create_entry(
        &self,
        server_id: &str,
        path: &str,
        is_directory: bool,
        content: &str,
    ) -> AgentResult<()> {
        let full_path = self.resolve_path_creating_async(server_id, path).await?;
        debug!("Creating entry: {:?} (dir={})", full_path, is_directory);

        if is_directory {
            // Create the directory itself. `mkdir(2)` fails EEXIST on an
            // existing entry (including a symlink), so it can never be raced
            // into following a planted link.
            match fs::create_dir(&full_path).await {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => {
                    return Err(AgentError::FileSystemError(format!(
                        "Failed to create dir: {}",
                        e
                    )));
                }
            }
        } else {
            // Same O_EXCL temp+rename path as write_file: never fs::write
            // through a container-plantable name.
            let max = self.max_file_size();
            if content.len() as u64 > max {
                return Err(AgentError::FileSystemError(format!(
                    "File too large: {} > {}MB",
                    content.len(),
                    max / 1024 / 1024
                )));
            }
            let existing_mode = existing_file_mode(&full_path).await;
            let mut temp = self.secure_temp_for(server_id, &full_path).await?;
            let write_result: AgentResult<()> = async {
                temp.write_all(content.as_bytes()).await.map_err(|e| {
                    AgentError::FileSystemError(format!("Failed to create file: {}", e))
                })?;
                temp.sync_all().await.map_err(|e| {
                    AgentError::FileSystemError(format!("Failed to sync file: {}", e))
                })?;
                Ok(())
            }
            .await;
            write_result?;
            if let Err(e) = temp.persist().await {
                return Err(AgentError::FileSystemError(format!(
                    "Failed to rename temp file: {}",
                    e
                )));
            }
            drop(temp);
            apply_file_mode(&full_path, resolve_written_file_mode(existing_mode, None)).await;
        }

        // Hand the new entry (and created parents) to the container user (#237).
        crate::ownership::ensure_container_owned(&self.data_dir, &full_path).await;

        info!("Entry created: {:?}", full_path);
        Ok(())
    }

    /// Write raw bytes to a file (for uploads).
    pub async fn write_file_bytes(
        &self,
        server_id: &str,
        path: &str,
        data: &[u8],
    ) -> AgentResult<()> {
        let full_path = self.resolve_path_creating_async(server_id, path).await?;
        debug!(
            "Writing bytes to file: {:?} ({} bytes)",
            full_path,
            data.len()
        );

        let max = self.max_file_size();
        if data.len() as u64 > max {
            return Err(AgentError::FileSystemError(format!(
                "File too large: {} > {}MB",
                data.len(),
                max / 1024 / 1024
            )));
        }

        // SECURITY: see write_file — O_EXCL unpredictable temp name, never a
        // container-plantable ".tmp" sibling.
        let existing_mode = existing_file_mode(&full_path).await;
        let mut temp = self.secure_temp_for(server_id, &full_path).await?;
        let write_result: AgentResult<()> = async {
            temp.write_all(data)
                .await
                .map_err(|e| AgentError::FileSystemError(format!("Failed to write file: {}", e)))?;
            temp.sync_all()
                .await
                .map_err(|e| AgentError::FileSystemError(format!("Failed to sync file: {}", e)))?;
            Ok(())
        }
        .await;
        write_result?;
        if let Err(e) = temp.persist().await {
            return Err(AgentError::FileSystemError(format!(
                "Failed to rename temp file: {}",
                e
            )));
        }
        drop(temp);

        // Hand the uploaded file (and created parents) to the container user (#237).
        crate::ownership::ensure_container_owned(&self.data_dir, &full_path).await;

        apply_file_mode(&full_path, resolve_written_file_mode(existing_mode, None)).await;

        info!("File bytes written: {:?} ({} bytes)", full_path, data.len());
        Ok(())
    }

    /// Stream response body directly to a file.
    pub async fn write_file_stream(
        &self,
        server_id: &str,
        path: &str,
        mut response: reqwest::Response,
    ) -> AgentResult<()> {
        let full_path = self.resolve_path_creating_async(server_id, path).await?;
        debug!("Streaming to file: {:?}", full_path);

        let mut file = match Self::create_exclusive_file(&full_path).await {
            Ok(f) => f,
            Err(e) => {
                return Err(e);
            }
        };

        let mut total: u64 = 0;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| AgentError::FileSystemError(format!("Failed to read chunk: {}", e)))?
        {
            total += chunk.len() as u64;
            if total > self.max_file_size() {
                let _ = fs::remove_file(&full_path).await;
                return Err(AgentError::FileSystemError(format!(
                    "File too large: exceeds {}MB",
                    self.max_file_size() / 1024 / 1024
                )));
            }
            file.write_all(&chunk).await.map_err(|e| {
                AgentError::FileSystemError(format!("Failed to write chunk: {}", e))
            })?;
        }

        info!("File stream written: {:?} ({} bytes)", full_path, total);

        // Created 0600 by create_exclusive_file; restore a usable mode (the
        // file cannot have existed before, so there is nothing to preserve).
        apply_file_mode(&full_path, resolve_written_file_mode(None, None)).await;

        // Hand the streamed file (and created parents) to the container user (#237).
        crate::ownership::ensure_container_owned(&self.data_dir, &full_path).await;

        Ok(())
    }

    /// Set file permissions (chmod).
    /// Masks out setuid (0o4000), setgid (0o2000), and sticky (0o1000) bits
    /// to prevent privilege escalation via file permissions on server data.
    pub async fn set_permissions(&self, server_id: &str, path: &str, mode: u32) -> AgentResult<()> {
        let full_path = self.resolve_path_async(server_id, path).await?;

        // Strip dangerous permission bits that could allow privilege escalation.
        // setuid allows executing as the file owner (potentially root),
        // setgid allows executing as the file group, and sticky bit on
        // regular files has no useful purpose for game servers.
        let safe_mode = mode & !0o7000;
        if safe_mode != mode {
            warn!(
                "Stripped dangerous permission bits from {:o} -> {:o}",
                mode, safe_mode
            );
        }

        debug!("Setting permissions on {:?} to {:o}", full_path, safe_mode);

        use std::os::unix::fs::PermissionsExt;
        let permissions = std::fs::Permissions::from_mode(safe_mode);
        fs::set_permissions(&full_path, permissions)
            .await
            .map_err(|e| AgentError::FileSystemError(format!("Failed to chmod: {}", e)))?;

        info!("Permissions set: {:?} -> {:o}", full_path, safe_mode);
        Ok(())
    }

    /// Create a directory within a server's data directory.
    /// Unlike other operations, this creates the server base dir if it doesn't exist.
    pub async fn mkdir(&self, server_id: &str, path: &str) -> AgentResult<()> {
        let resolved = self.resolve_path_creating_async(server_id, path).await?;
        match fs::create_dir(&resolved).await {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => {
                return Err(AgentError::FileSystemError(format!(
                    "Failed to create dir: {}",
                    e
                )));
            }
        }
        // Hand the new directory (and created parents) to the container user (#237).
        crate::ownership::ensure_container_owned(&self.data_dir, &resolved).await;
        info!("Directory created: {:?}", resolved);
        Ok(())
    }

    /// Compress files into an archive (tar.gz or zip).
    pub async fn compress_files(
        &self,
        server_id: &str,
        archive_path: &str,
        source_paths: &[String],
    ) -> AgentResult<()> {
        let archive_full = self
            .resolve_path_creating_async(server_id, archive_path)
            .await?;
        let server_base = self.data_dir.join(server_id);
        let canonical_base = server_base
            .canonicalize()
            .map_err(|_| AgentError::PermissionDenied("Server directory missing".to_string()))?;

        debug!("Compressing to {:?}", archive_full);

        // Resolve each source path relative to server base
        let mut relative_paths = Vec::new();
        for src in source_paths {
            let resolved = self.resolve_path_async(server_id, src).await?;
            let rel = resolved
                .strip_prefix(&canonical_base)
                .map_err(|_| AgentError::PermissionDenied("Path outside server dir".to_string()))?;
            relative_paths.push(rel.to_string_lossy().to_string());
        }

        let archive_lower = archive_path.to_lowercase();
        if archive_lower.ends_with(".zip") {
            let output = tokio::process::Command::new("zip")
                // Prevent option-injection from user-controlled file/archive names.
                // `--` forces zip to treat subsequent args as positional paths.
                .args(["-r", "--", &archive_full.to_string_lossy()])
                .args(&relative_paths)
                .current_dir(&canonical_base)
                .output()
                .await
                .map_err(|e| AgentError::FileSystemError(format!("zip failed: {}", e)))?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr);
                return Err(AgentError::FileSystemError(format!(
                    "zip error: {}",
                    stderr
                )));
            }
        } else {
            let output = tokio::process::Command::new("tar")
                .args([
                    "-czf",
                    &archive_full.to_string_lossy(),
                    "-C",
                    &canonical_base.to_string_lossy(),
                ])
                // Prevent option-injection from user-controlled filenames.
                .arg("--")
                .args(&relative_paths)
                .output()
                .await
                .map_err(|e| AgentError::FileSystemError(format!("tar failed: {}", e)))?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr);
                return Err(AgentError::FileSystemError(format!(
                    "tar error: {}",
                    stderr
                )));
            }
        }

        info!("Archive created: {:?}", archive_full);
        Ok(())
    }

    /// Create a uniquely named staging directory directly under the agent data
    /// dir, outside every tenant server directory.
    async fn create_extraction_staging_dir(&self) -> AgentResult<ExtractionStagingDir> {
        for _ in 0..8 {
            let unique: u128 = rand::random();
            let path = self
                .data_dir
                .join(format!("{EXTRACTION_STAGING_PREFIX}{unique:032x}"));
            let mut builder = std::fs::DirBuilder::new();
            builder.mode(0o700);
            match builder.create(&path) {
                Ok(()) => return Ok(ExtractionStagingDir { path }),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => {
                    return Err(AgentError::FileSystemError(format!(
                        "Failed to create extraction staging dir: {}",
                        e
                    )));
                }
            }
        }
        Err(AgentError::FileSystemError(
            "Failed to create unique extraction staging dir".to_string(),
        ))
    }

    /// Decompress an archive to a target directory.
    ///
    /// SEC-C-03: pre-list members and reject absolute / `..` / symlink /
    /// hardlink / device entries plus count/size/ratio caps BEFORE extraction,
    /// then post-scan the extracted tree for regular files escaping the
    /// extraction root (not just symlinks).
    ///
    /// SECURITY (GHSA-f4r4-4fv2-3w3w): extraction never happens in the
    /// caller-selected target. The archive is unpacked into a unique staging
    /// directory under the agent data dir and validated there; only then is
    /// the target created/resolved and the staged regular files/directories
    /// merged into it. A failed extraction removes only the staging directory
    /// and can never destroy pre-existing data in the target.
    pub async fn decompress_to(
        &self,
        server_id: &str,
        archive_path: &str,
        target_path: &str,
    ) -> AgentResult<()> {
        Self::validate_server_id(server_id)?;
        let canonical_base = jail_base_sync(&self.data_dir, server_id)?;
        let archive_full = self.resolve_path_async(server_id, archive_path).await?;

        debug!("Decompressing {:?} for server {}", archive_full, server_id);

        // Open the archive O_NOFOLLOW so a planted symlink is rejected.
        open_no_follow(&archive_full, false).map_err(|e| {
            if e.raw_os_error() == Some(libc::ELOOP) {
                AgentError::PermissionDenied(
                    "Access denied: archive is a symbolic link".to_string(),
                )
            } else {
                AgentError::FileSystemError(format!("Cannot open archive: {}", e))
            }
        })?;
        let compressed_len = std::fs::metadata(&archive_full)
            .map(|m| m.len())
            .unwrap_or(0);

        // Pre-list and reject dangerous members before anything is written.
        let is_zip = is_zip_archive_name(archive_path);
        if is_zip {
            prevalidate_zip_archive(&archive_full, compressed_len).await?;
        } else {
            prevalidate_tar_archive(&archive_full, compressed_len).await?;
        }

        // Extract outside every tenant server directory. The guard removes the
        // staging tree on every return path (success or failure), so a failed
        // extraction can only ever delete its own staging directory.
        let staging = self.create_extraction_staging_dir().await?;
        let staging_path = staging.path().to_path_buf();

        if is_zip {
            // unzip has no type-exclusion flags: pass `--` anchored excludes
            // for absolute/`..` names as defense in depth (prevalidation is
            // the primary control).
            let output = tokio::process::Command::new("unzip")
                .arg("-o")
                .arg("-K")
                .arg(&archive_full)
                .arg("-x")
                .arg("--")
                .arg("/*")
                .arg("../*")
                .arg("-d")
                .arg(&staging_path)
                .output()
                .await
                .map_err(|e| AgentError::FileSystemError(format!("unzip failed: {}", e)))?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr);
                // unzip exits 11 when every entry is skipped by -x excludes;
                // that means the archive was all-escape payload — fail closed.
                return Err(AgentError::SecurityViolation(format!(
                    "Archive rejected during extraction: {}",
                    stderr
                )));
            }
        } else {
            // `-xf`, not `-xzf`: GNU tar auto-detects the compression filter
            // on a seekable archive, so uncompressed (`.tar`) and non-gzip
            // (`.tar.xz`, `.tar.bz2`) archives extract too. This must match the
            // `-tvf` prevalidation above and the backup restore path in
            // websocket_handler/backup.rs — forcing `-z` here made a
            // prevalidated uncompressed archive fail with "not in gzip format".
            let output = tokio::process::Command::new("tar")
                .arg("-xf")
                .arg(&archive_full)
                .arg("-C")
                .arg(&staging_path)
                // SECURITY: never honor archive-supplied ownership or
                // permission bits during root extraction.
                .arg("--no-same-owner")
                .arg("--no-same-permissions")
                // Anchored excludes are defense in depth; prevalidation
                // above is the primary control.
                .arg("--anchored")
                .arg("--exclude=/*")
                .arg("--exclude=../*")
                .output()
                .await
                .map_err(|e| AgentError::FileSystemError(format!("tar extract failed: {}", e)))?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr);
                return Err(AgentError::FileSystemError(format!(
                    "tar error: {}",
                    stderr
                )));
            }
        }

        // Make the staged tree traversable before validation/merge. unzip
        // restores archive modes (Modrinth packs ship mode 000); tar already
        // used --no-same-permissions.
        //
        // This staging-only pass is the *only* permission normalisation: the
        // staging tree contains nothing but what the archive produced, so
        // applying it here and letting the merge carry the modes into the
        // destination gives extracted entries a usable mode without ever
        // touching a file that already existed there
        // (GHSA-vj8c-vrm8-492r).
        if let Err(e) = normalize_extracted_modes(&staging_path).await {
            warn!("Failed to normalize staged archive modes: {}", e);
        }

        // Post-scan the staged tree: reject any entry escaping the staging
        // root and any special file. Nothing has touched the target yet.
        let staging_base = staging_path.canonicalize().map_err(|e| {
            AgentError::FileSystemError(format!("Cannot resolve staging dir: {}", e))
        })?;
        self.validate_extracted_tree(&staging_path, &staging_base)
            .await?;

        // Extraction runs as root: hand the staged tree to the container user
        // before moving it into the server directory (#237).
        if let Err(e) = crate::ownership::chown_tree(&staging_path).await {
            warn!("Failed to hand staged archive to the container user: {}", e);
        }

        // Only now create/resolve the caller-selected target, then merge the
        // validated regular files/directories into it. Existing unrelated
        // entries survive; same-name files are replaced.
        let target_full = self
            .resolve_path_creating_async(server_id, target_path)
            .await?;
        let target_was_created = match std::fs::create_dir(&target_full) {
            Ok(()) => true,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => false,
            Err(e) => {
                return Err(AgentError::FileSystemError(format!(
                    "Failed to create target directory: {}",
                    e
                )));
            }
        };
        let target_meta = std::fs::symlink_metadata(&target_full).map_err(|e| {
            AgentError::FileSystemError(format!("Cannot access target directory: {}", e))
        })?;
        if !target_meta.is_dir() || target_meta.file_type().is_symlink() {
            return Err(AgentError::FileSystemError(
                "Target path is not a directory".to_string(),
            ));
        }
        // A destination this call created is an extracted entry like any other,
        // so the merge gives it the same traversable mode (`mkdir` only gave it
        // `0777 & !umask`, which is 0750 under a tight umask). A destination
        // that already existed keeps its own mode.
        let new_root_mode = target_was_created.then(|| extracted_entry_mode(true, 0));

        debug!(
            "Merging staged archive {:?} into {:?}",
            staging_path, target_full
        );
        self.merge_staged_tree(&staging_path, &target_full, &canonical_base, new_root_mode)?;

        // Extraction runs as root: hand the merged tree to the container user
        // (#237). This also covers files copied across filesystems.
        //
        // The `chown_tree` walk visits the whole destination because ownership
        // repair legitimately covers pre-existing game data; unlike a mode pass
        // it never changes a permission bit, so it cannot widen an owner-only
        // file.
        if let Err(e) = crate::ownership::chown_tree(&target_full).await {
            warn!(
                "Failed to hand extracted archive to the container user: {}",
                e
            );
        }

        // SECURITY (GHSA-vj8c-vrm8-492r): no permission pass runs over
        // `target_full`. The destination may already hold game data —
        // including owner-only files — and rewriting modes for the whole tree
        // turned a 0600 file into 0644 the moment an unrelated archive was
        // extracted into the same folder. Every extracted entry was already
        // normalised in the staging tree above, and the merge carries those
        // modes across (`renameat` preserves the mode; the `EXDEV` copy sets it
        // explicitly), so entries the archive produced still end up readable
        // while pre-existing entries keep their modes untouched.

        info!(
            "Archive decompressed: {:?} -> {:?}",
            archive_full, target_full
        );
        Ok(())
    }

    /// Merge a validated staging tree into `target` (both absolute). `jail` is
    /// the canonical server directory used to pin the destination walk.
    ///
    /// `new_root_mode` is applied to the destination itself when — and only
    /// when — this extraction created it. It runs on the pinned descriptor, so
    /// a component swapped for a symlink afterwards cannot redirect the chmod.
    fn merge_staged_tree(
        &self,
        staging: &Path,
        target: &Path,
        jail: &Path,
        new_root_mode: Option<u32>,
    ) -> AgentResult<()> {
        let staging_fd = open_dir_nofollow(staging)
            .map_err(|e| AgentError::FileSystemError(format!("Cannot open staging dir: {}", e)))?;
        let target_fd = open_dir_tree_nofollow(jail, target)?;
        if let Some(mode) = new_root_mode
            && let Err(e) = chmod_dir_fd(&target_fd, mode)
        {
            warn!("Failed to set mode {:o} on destination: {}", mode, e);
        }
        self.merge_staged_dir(staging, &staging_fd, &target_fd)
    }

    /// Recursively merge one staging directory into a pinned destination
    /// directory descriptor. Only regular files and directories are copied;
    /// symlinks are skipped and special files are rejected.
    ///
    /// Modes: the staging tree has already been normalised
    /// ([`normalize_extracted_modes`]), and this merge carries those modes onto
    /// the extracted entries without ever rewriting a mode the destination
    /// already had (GHSA-vj8c-vrm8-492r):
    ///
    /// - a file moved by `renameat(2)` keeps its staging mode;
    /// - a file copied across a filesystem boundary (`EXDEV`) gets the staging
    ///   mode applied explicitly by [`copy_regular_file_at`];
    /// - a directory created by this merge takes the staged directory's mode;
    /// - a directory that already existed keeps its own mode.
    fn merge_staged_dir(
        &self,
        staging_path: &Path,
        staging_fd: &OwnedFd,
        dest_fd: &OwnedFd,
    ) -> AgentResult<()> {
        let entries = std::fs::read_dir(staging_path)
            .map_err(|e| AgentError::FileSystemError(format!("Cannot read staging dir: {}", e)))?;
        for entry in entries {
            let entry = entry.map_err(|e| {
                AgentError::FileSystemError(format!("Error reading staging dir: {}", e))
            })?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let file_type = entry.file_type().map_err(|e| {
                AgentError::FileSystemError(format!("Error reading staged entry: {}", e))
            })?;

            if file_type.is_symlink() {
                // Never propagate links from the archive.
                continue;
            }

            if file_type.is_dir() {
                // The extracted directory's mode: owner rwx plus at least
                // group/other r-x, so the container can always traverse it.
                let dir_mode = extracted_mode_at(staging_fd, &name, true);
                let child_dest = ensure_merge_dir_at(dest_fd, &name, dir_mode)?;
                let child_staging = open_dir_at(staging_fd, &name).map_err(|e| {
                    AgentError::FileSystemError(format!(
                        "Cannot open staged directory '{}': {}",
                        name, e
                    ))
                })?;
                self.merge_staged_dir(&entry.path(), &child_staging, &child_dest)?;
            } else if file_type.is_file() {
                // The staged file's normalised mode. `renameat` carries it onto
                // the destination by itself; the cross-filesystem copy cannot,
                // so it applies the mode explicitly.
                let file_mode = extracted_mode_at(staging_fd, &name, false);
                match rename_at(staging_fd, &name, dest_fd, &name) {
                    Ok(()) => {}
                    Err(e) if e.raw_os_error() == Some(libc::EXDEV) => {
                        copy_regular_file_at(staging_fd, &name, dest_fd, &name, file_mode)?;
                    }
                    Err(e) => {
                        return Err(AgentError::FileSystemError(format!(
                            "Failed to merge '{}': {}",
                            name, e
                        )));
                    }
                }
            } else {
                return Err(AgentError::SecurityViolation(format!(
                    "Archive contains special file: {}",
                    entry.path().display()
                )));
            }
        }
        Ok(())
    }

    /// Validate that no extracted entries escape `canonical_base` (the
    /// extraction root): every regular file/dir must canonicalize inside it,
    /// and every symlink (dangling or not) must lexically normalize inside it.
    async fn validate_extracted_tree(
        &self,
        extract_dir: &std::path::Path,
        canonical_base: &std::path::Path,
    ) -> AgentResult<()> {
        let mut dangerous = Vec::new();
        self.check_symlinks_recursive(extract_dir, canonical_base, &mut dangerous)
            .await?;
        if !dangerous.is_empty() {
            for (path, target) in &dangerous {
                warn!(
                    "Dangerous symlink detected in extracted archive: {} -> {}",
                    path.display(),
                    target.display()
                );
            }
            return Err(AgentError::SecurityViolation(format!(
                "Archive contains {} symlink(s) that escape the extraction directory. \
                 Extraction aborted and staging data removed for security.",
                dangerous.len()
            )));
        }
        // Regular files / dirs escaping via `..` members that tar/unzip may
        // have written outside the jail.
        let mut stack = vec![extract_dir.to_path_buf()];
        while let Some(current) = stack.pop() {
            let canon = current.canonicalize().map_err(|e| {
                AgentError::FileSystemError(format!("Cannot resolve extracted path: {}", e))
            })?;
            if !canon.starts_with(canonical_base) {
                return Err(AgentError::SecurityViolation(format!(
                    "Archive wrote outside the extraction directory: {}",
                    current.display()
                )));
            }
            let mut entries = match fs::read_dir(&current).await {
                Ok(e) => e,
                Err(_) => continue,
            };
            while let Some(entry) = entries
                .next_entry()
                .await
                .map_err(|e| AgentError::FileSystemError(format!("Error reading dir: {}", e)))?
            {
                let ft = entry.file_type().await.map_err(|e| {
                    AgentError::FileSystemError(format!("Error reading entry: {}", e))
                })?;
                if ft.is_symlink() {
                    continue; // checked above
                }
                if ft.is_dir() {
                    stack.push(entry.path());
                } else if ft.is_file() {
                    let canon = entry.path().canonicalize().map_err(|e| {
                        AgentError::FileSystemError(format!("Cannot resolve extracted file: {}", e))
                    })?;
                    if !canon.starts_with(canonical_base) {
                        return Err(AgentError::SecurityViolation(format!(
                            "Archive wrote outside the extraction directory: {}",
                            entry.path().display()
                        )));
                    }
                } else {
                    // Sockets, devices, fifos must never survive extraction.
                    return Err(AgentError::SecurityViolation(format!(
                        "Archive contains special file: {}",
                        entry.path().display()
                    )));
                }
            }
        }
        Ok(())
    }

    /// Recursively check for symlinks that escape the base directory.
    async fn check_symlinks_recursive(
        &self,
        dir: &std::path::Path,
        canonical_base: &std::path::Path,
        dangerous_symlinks: &mut Vec<(PathBuf, PathBuf)>,
    ) -> AgentResult<()> {
        let mut stack = vec![dir.to_path_buf()];
        while let Some(current) = stack.pop() {
            let mut entries = match fs::read_dir(&current).await {
                Ok(e) => e,
                Err(e) => {
                    debug!("Cannot read directory {:?}: {}", current, e);
                    continue;
                }
            };

            while let Some(entry) = entries
                .next_entry()
                .await
                .map_err(|e| AgentError::FileSystemError(format!("Error reading dir: {}", e)))?
            {
                let path = entry.path();

                match entry.file_type().await {
                    Ok(ft) if ft.is_symlink() => {
                        if let Ok(target) = std::fs::read_link(&path) {
                            let parent = path.parent().unwrap_or(&current);
                            let resolved = parent.join(&target);
                            // Dangling links are graded lexically normalized
                            // (`..` pops), never Ok-by-default.
                            let is_dangerous = if let Ok(canon_target) = resolved.canonicalize() {
                                !canon_target.starts_with(canonical_base)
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
                                dangerous_symlinks.push((path, target));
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

    /// List contents of an archive without extracting.
    pub async fn list_archive_contents(
        &self,
        server_id: &str,
        archive_path: &str,
    ) -> AgentResult<Vec<ArchiveEntry>> {
        let archive_full = self.resolve_path_async(server_id, archive_path).await?;
        debug!("Listing archive contents: {:?}", archive_full);
        // O_NOFOLLOW: a planted symlink must not be followed for listing.
        open_no_follow(&archive_full, false).map_err(|e| {
            if e.raw_os_error() == Some(libc::ELOOP) {
                AgentError::PermissionDenied(
                    "Access denied: archive is a symbolic link".to_string(),
                )
            } else {
                AgentError::FileSystemError(format!("Cannot open archive: {}", e))
            }
        })?;

        let archive_lower = archive_path.to_lowercase();
        let mut entries = Vec::new();

        if is_zip_archive_name(archive_path) {
            let output = tokio::process::Command::new("unzip")
                .args(["-Z", "-l", &archive_full.to_string_lossy()])
                .output()
                .await
                .map_err(|e| AgentError::FileSystemError(format!("unzip -Z failed: {}", e)))?;
            let stdout = String::from_utf8_lossy(&output.stdout);
            for line in stdout.lines() {
                // Skip header and summary lines
                if line.is_empty()
                    || line.starts_with("Archive:")
                    || line.starts_with("Zip file size:")
                    || line.contains("files,")
                {
                    continue;
                }
                // zipinfo -Z -l format: perms version os size type csize method date time name
                // Example: -rw-r--r--  2.0 unx        5 b-        5 stor 26-Feb-11 20:33 test-arch/file.txt
                let parts: Vec<&str> = line
                    .split(char::is_whitespace)
                    .filter(|s| !s.is_empty())
                    .collect();
                // Need at least: perms, version, os, size, type, csize, method, date, time, name = 10 fields
                if parts.len() < 10 {
                    continue;
                }
                let is_dir = parts[0].starts_with('d') || parts[9].ends_with('/');
                let name = parts[9].trim_end_matches('/').to_string();
                if name.is_empty() || name == "." || name.starts_with("..") {
                    continue;
                }
                let size: u64 = parts[3].parse().unwrap_or(0);
                entries.push(ArchiveEntry {
                    name,
                    size,
                    is_dir,
                    modified: None,
                });
            }
        } else if archive_lower.ends_with(".tar")
            || archive_lower.ends_with(".tar.gz")
            || archive_lower.ends_with(".tgz")
            || archive_lower.ends_with(".tar.xz")
            || archive_lower.ends_with(".txz")
            || archive_lower.ends_with(".tar.bz2")
            || archive_lower.ends_with(".tbz2")
            || archive_lower.ends_with(".tar.zst")
            || archive_lower.ends_with(".tzst")
        {
            // `-tvf`, not `-tzvf`: GNU tar auto-detects the compression
            // filter on a seekable archive, so uncompressed `.tar` and
            // non-gzip containers (`.tar.xz`, `.tar.bz2`) list correctly.
            // Forcing `-z` failed on them while `decompress_to` (which uses
            // `-xf`) accepted the same archive.
            let output = tokio::process::Command::new("tar")
                .args(["-tvf", &archive_full.to_string_lossy()])
                .output()
                .await
                .map_err(|e| AgentError::FileSystemError(format!("tar -t failed: {}", e)))?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr);
                return Err(AgentError::FileSystemError(format!(
                    "Cannot list tar archive: {}",
                    stderr
                )));
            }
            let stdout = String::from_utf8_lossy(&output.stdout);
            for line in stdout.lines() {
                if let Some(entry) = parse_tar_list_line(line) {
                    entries.push(entry);
                }
            }
        } else {
            return Err(AgentError::InvalidRequest(
                "Unsupported archive type".to_string(),
            ));
        }

        info!(
            "Archive contents listed: {:?} ({} entries)",
            archive_full,
            entries.len()
        );
        Ok(entries)
    }
}

#[derive(serde::Serialize, serde::Deserialize, Debug)]
pub struct FileEntry {
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u64,
    pub mode: u32,
}

#[derive(serde::Serialize, serde::Deserialize, Debug)]
pub struct ArchiveEntry {
    pub name: String,
    pub size: u64,
    pub is_dir: bool,
    pub modified: Option<String>,
}

/// Parse one `tar -tzvf` line. GNU tar pads the size column with spaces;
/// `splitn(N, whitespace)` treats those as empty fields and drops the name.
fn parse_tar_list_line(line: &str) -> Option<ArchiveEntry> {
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() < 6 {
        return None;
    }
    let name = parts[5..].join(" ");
    let name = name.trim_end_matches('/').to_string();
    if name.is_empty() || name == "." || name.starts_with("..") {
        return None;
    }
    Some(ArchiveEntry {
        name,
        size: parts[2].parse().unwrap_or(0),
        is_dir: parts[0].starts_with('d') || parts.last().is_some_and(|n| n.ends_with('/')),
        modified: Some(format!("{}T{}:00Z", parts[3], parts[4])),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_fm() -> FileManager {
        let dir = std::env::temp_dir().join(format!("catalyst-fm-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        FileManager::new(dir)
    }

    /// Build `srv/<name>` holding `hello.txt` and `sub/world.txt` with the
    /// given tar creation flag (`-cf`, `-czf`, `-cJf`, ...). Returns false when
    /// the host tar cannot produce that format.
    fn build_tar(srv: &std::path::Path, name: &str, flag: &str) -> bool {
        let work = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(work.path().join("sub")).unwrap();
        std::fs::write(work.path().join("hello.txt"), b"hello").unwrap();
        std::fs::write(work.path().join("sub/world.txt"), b"world").unwrap();
        let archive = srv.join(name).to_string_lossy().to_string();
        let dir = work.path().to_string_lossy().to_string();
        std::process::Command::new("tar")
            .args([flag, &archive, "-C", &dir, "."])
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    fn assert_restored(srv: &std::path::Path, archive: &str) {
        assert_eq!(
            std::fs::read(srv.join("out/hello.txt")).unwrap(),
            b"hello",
            "{archive}: hello.txt must be restored"
        );
        assert_eq!(
            std::fs::read(srv.join("out/sub/world.txt")).unwrap(),
            b"world",
            "{archive}: sub/world.txt must be restored"
        );
    }

    /// Write a one-entry stored zip whose local and central headers declare a
    /// deliberately wrong CRC. `unzip -Z -v` lists it (prevalidation passes)
    /// but extraction fails the CRC check, making it a deterministic
    /// "valid archive fails during extraction" fixture.
    fn write_zip_with_bad_crc(path: &std::path::Path, name: &str, data: &[u8]) {
        fn u16_le(buf: &mut Vec<u8>, v: u16) {
            buf.extend_from_slice(&v.to_le_bytes());
        }
        fn u32_le(buf: &mut Vec<u8>, v: u32) {
            buf.extend_from_slice(&v.to_le_bytes());
        }

        // CRC-32 (IEEE), computed here so the fixture needs no extra dependency.
        fn crc32(data: &[u8]) -> u32 {
            let mut crc = 0xFFFF_FFFFu32;
            for &byte in data {
                crc ^= byte as u32;
                for _ in 0..8 {
                    let mask = (crc & 1).wrapping_neg();
                    crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
                }
            }
            !crc
        }

        // Deliberately declare a CRC that cannot match the payload.
        let crc = crc32(data) ^ 0xFFFF_FFFF;
        let name = name.as_bytes();
        let mut local = Vec::new();
        u32_le(&mut local, 0x0403_4b50);
        u16_le(&mut local, 20); // version needed
        u16_le(&mut local, 0); // flags
        u16_le(&mut local, 0); // method: stored
        u16_le(&mut local, 0); // mod time
        u16_le(&mut local, 0); // mod date
        u32_le(&mut local, crc);
        u32_le(&mut local, data.len() as u32);
        u32_le(&mut local, data.len() as u32);
        u16_le(&mut local, name.len() as u16);
        u16_le(&mut local, 0); // extra len
        local.extend_from_slice(name);
        local.extend_from_slice(data);

        let mut central = Vec::new();
        u32_le(&mut central, 0x0201_4b50);
        u16_le(&mut central, 20); // version made by
        u16_le(&mut central, 20); // version needed
        u16_le(&mut central, 0); // flags
        u16_le(&mut central, 0); // method
        u16_le(&mut central, 0); // mod time
        u16_le(&mut central, 0); // mod date
        u32_le(&mut central, crc);
        u32_le(&mut central, data.len() as u32);
        u32_le(&mut central, data.len() as u32);
        u16_le(&mut central, name.len() as u16);
        u16_le(&mut central, 0); // extra len
        u16_le(&mut central, 0); // comment len
        u16_le(&mut central, 0); // disk
        u16_le(&mut central, 0); // internal attrs
        u32_le(&mut central, 0); // external attrs
        u32_le(&mut central, 0); // local header offset
        central.extend_from_slice(name);

        let mut zip = local;
        let cd_offset = zip.len() as u32;
        zip.extend_from_slice(&central);
        let cd_size = central.len() as u32;
        u32_le(&mut zip, 0x0605_4b50);
        u16_le(&mut zip, 0); // disk
        u16_le(&mut zip, 0); // central dir disk
        u16_le(&mut zip, 1); // entries on this disk
        u16_le(&mut zip, 1); // total entries
        u32_le(&mut zip, cd_size);
        u32_le(&mut zip, cd_offset);
        u16_le(&mut zip, 0); // comment len
        std::fs::write(path, zip).unwrap();
    }

    /// Write a stored zip whose entries declare `mode` in their external
    /// attributes, exactly like a Modrinth pack built by a tool that forgets
    /// to record permissions. `unzip` honours those bits, so an entry written
    /// here with mode 000 extracts unreadable unless the agent normalises it.
    ///
    /// `entries` is `(name, data, recorded_mode)`; a name ending in `/` is a
    /// directory entry (data is ignored).
    fn write_zip_with_modes(path: &std::path::Path, entries: &[(&str, &[u8], u32)]) {
        fn u16_le(buf: &mut Vec<u8>, v: u16) {
            buf.extend_from_slice(&v.to_le_bytes());
        }
        fn u32_le(buf: &mut Vec<u8>, v: u32) {
            buf.extend_from_slice(&v.to_le_bytes());
        }
        fn crc32(data: &[u8]) -> u32 {
            let mut crc = 0xFFFF_FFFFu32;
            for &byte in data {
                crc ^= byte as u32;
                for _ in 0..8 {
                    let mask = (crc & 1).wrapping_neg();
                    crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
                }
            }
            !crc
        }

        let mut body = Vec::new();
        let mut central = Vec::new();
        for (name, data, mode) in entries {
            let is_dir = name.ends_with('/');
            let payload: &[u8] = if is_dir { b"" } else { data };
            let crc = crc32(payload);
            let name = name.as_bytes();
            // Unix external attributes: mode in the high 16 bits, plus the
            // MS-DOS directory bit for directories.
            let mut external_attrs = (mode & 0o7777) << 16;
            if is_dir {
                external_attrs |= 0x10;
            }
            let offset = body.len() as u32;

            u32_le(&mut body, 0x0403_4b50);
            u16_le(&mut body, 20); // version needed
            u16_le(&mut body, 0); // flags
            u16_le(&mut body, 0); // method: stored
            u16_le(&mut body, 0); // mod time
            u16_le(&mut body, 0x21); // mod date (1980-01-01)
            u32_le(&mut body, crc);
            u32_le(&mut body, payload.len() as u32);
            u32_le(&mut body, payload.len() as u32);
            u16_le(&mut body, name.len() as u16);
            u16_le(&mut body, 0); // extra len
            body.extend_from_slice(name);
            body.extend_from_slice(payload);

            u32_le(&mut central, 0x0201_4b50);
            u16_le(&mut central, (3 << 8) | 20); // made by: Unix, v2.0
            u16_le(&mut central, 20); // version needed
            u16_le(&mut central, 0); // flags
            u16_le(&mut central, 0); // method
            u16_le(&mut central, 0); // mod time
            u16_le(&mut central, 0x21); // mod date
            u32_le(&mut central, crc);
            u32_le(&mut central, payload.len() as u32);
            u32_le(&mut central, payload.len() as u32);
            u16_le(&mut central, name.len() as u16);
            u16_le(&mut central, 0); // extra len
            u16_le(&mut central, 0); // comment len
            u16_le(&mut central, 0); // disk
            u16_le(&mut central, 0); // internal attrs
            u32_le(&mut central, external_attrs);
            u32_le(&mut central, offset);
            central.extend_from_slice(name);
        }

        let mut zip = body;
        let cd_offset = zip.len() as u32;
        let count = entries.len() as u16;
        zip.extend_from_slice(&central);
        let cd_size = central.len() as u32;
        u32_le(&mut zip, 0x0605_4b50);
        u16_le(&mut zip, 0); // disk
        u16_le(&mut zip, 0); // central dir disk
        u16_le(&mut zip, count); // entries on this disk
        u16_le(&mut zip, count); // total entries
        u32_le(&mut zip, cd_size);
        u32_le(&mut zip, cd_offset);
        u16_le(&mut zip, 0); // comment len
        std::fs::write(path, zip).unwrap();
    }

    fn staging_leftovers(fm: &FileManager) -> Vec<String> {
        std::fs::read_dir(&fm.data_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(EXTRACTION_STAGING_PREFIX))
            .collect()
    }

    #[test]
    fn rejects_parent_dir_traversal() {
        let fm = make_fm();
        let result = fm.resolve_path("srv1", "../../../etc/passwd");
        assert!(result.is_err(), "'..' traversal must be rejected");
    }

    #[test]
    fn rejects_absolute_escape() {
        let fm = make_fm();
        let result = fm.resolve_path("srv1", "/etc/passwd");
        // Absolute paths are re-rooted under the server dir, so /etc/passwd
        // becomes <data_dir>/srv1/etc/passwd — but let's verify it stays inside.
        match result {
            Ok(p) => {
                let base = fm.data_dir.join("srv1");
                assert!(
                    p.starts_with(&base),
                    "absolute path must be confined to server dir"
                );
            }
            Err(_) => { /* acceptable: some impls reject absolutes */ }
        }
    }

    #[test]
    fn archive_member_names_rejected() {
        assert!(reject_archive_member_name("../evil.sh").is_err());
        assert!(reject_archive_member_name("/abs/path").is_err());
        assert!(reject_archive_member_name("a/../../b").is_err());
        assert!(reject_archive_member_name("ok/sub/file.txt").is_ok());
        assert!(reject_archive_member_name("plain.txt").is_ok());
    }

    #[test]
    fn archive_caps_enforced() {
        assert!(enforce_archive_caps(MAX_ARCHIVE_MEMBERS + 1, 10, 100).is_err());
        assert!(enforce_archive_caps(10, MAX_ARCHIVE_TOTAL_BYTES + 1, 100).is_err());
        // 100x ratio: 101 bytes out of 1 byte compressed is over.
        assert!(enforce_archive_caps(10, 101, 1).is_err());
        assert!(enforce_archive_caps(10, 100, 1).is_ok());
    }

    #[test]
    fn open_no_follow_rejects_symlink() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("real.txt");
        std::fs::write(&target, b"x").unwrap();
        let link = dir.path().join("link.txt");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let err = open_no_follow(&link, false).expect_err("symlink must fail");
        assert_eq!(err.raw_os_error(), Some(libc::ELOOP));
        assert!(open_no_follow(&target, false).is_ok());
    }

    fn jail_tmp() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let jail = dir.path().join("srv");
        std::fs::create_dir_all(&jail).unwrap();
        (dir, jail)
    }

    #[test]
    fn resolve_beneath_allows_internal_symlinks() {
        let (_d, jail) = jail_tmp();
        std::fs::create_dir_all(jail.join("real")).unwrap();
        std::fs::write(jail.join("real/target.txt"), b"T").unwrap();
        std::os::unix::fs::symlink("real/target.txt", jail.join("f")).unwrap();
        std::os::unix::fs::symlink("real", jail.join("d")).unwrap();

        assert_eq!(
            resolve_beneath(&jail, "f", false).unwrap(),
            jail.join("real/target.txt")
        );
        assert_eq!(
            resolve_beneath(&jail, "d/target.txt", false).unwrap(),
            jail.join("real/target.txt")
        );
        // Nested create *through* an internal dir symlink stays inside.
        let c = resolve_beneath(&jail, "d/sub/new.txt", true).unwrap();
        assert!(c.starts_with(jail.canonicalize().unwrap()));
        assert!(jail.join("real/sub").is_dir());
    }

    #[test]
    fn resolve_beneath_remaps_container_absolute_symlinks() {
        // SteamCMD/Proton create `-> /data/...` links; on the host the
        // container's /data is the jail, so they must be re-rooted, not refused.
        let (_d, jail) = jail_tmp();
        std::fs::create_dir_all(jail.join("real")).unwrap();
        std::fs::write(jail.join("real/target.txt"), b"T").unwrap();
        std::os::unix::fs::symlink("/data/real/target.txt", jail.join("abs")).unwrap();
        std::os::unix::fs::symlink("/data/real", jail.join("absdir")).unwrap();

        assert_eq!(
            resolve_beneath(&jail, "abs", false).unwrap(),
            jail.join("real/target.txt")
        );
        let c = resolve_beneath(&jail, "absdir/new.txt", true).unwrap();
        assert!(c.starts_with(jail.canonicalize().unwrap()));
    }

    #[test]
    fn resolve_beneath_blocks_escapes() {
        let (_d, jail) = jail_tmp();
        std::os::unix::fs::symlink("/etc/hostname", jail.join("abs")).unwrap();
        std::os::unix::fs::symlink("../../../etc/hostname", jail.join("rel")).unwrap();
        std::os::unix::fs::symlink("loop_b", jail.join("loop_a")).unwrap();
        std::os::unix::fs::symlink("loop_a", jail.join("loop_b")).unwrap();

        assert!(resolve_beneath(&jail, "abs", false).is_err());
        assert!(resolve_beneath(&jail, "rel", false).is_err());
        assert!(resolve_beneath(&jail, "loop_a", false).is_err());
        assert!(resolve_beneath(&jail, "../../../etc/passwd", false).is_err());
        assert!(resolve_beneath(&jail, "a/../../escape", false).is_err());
    }

    #[test]
    fn resolve_beneath_never_creates_outside_the_jail() {
        // Regression for the residual mkdir escape: a nested create through an
        // escaping symlink must fail AND leave no directory outside the jail.
        let dir = tempfile::tempdir().unwrap();
        let jail = dir.path().join("srv");
        std::fs::create_dir_all(&jail).unwrap();
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, jail.join("out")).unwrap();

        let r = resolve_beneath(&jail, "out/newdir/x.txt", true);
        assert!(r.is_err(), "escape must be refused");
        assert!(
            !outside.join("newdir").exists(),
            "must not create directories outside the jail"
        );
    }

    #[tokio::test]
    async fn exclusive_temp_rejects_a_swapped_intermediate_component() {
        // Closes the TOCTOU window: the path resolved cleanly, then the
        // container replaces an intermediate directory with a symlink before
        // the write. The descriptor walk must fail (ELOOP) instead of
        // redirecting the write outside the jail.
        let dir = tempfile::tempdir().unwrap();
        let jail = dir.path().join("srv");
        std::fs::create_dir_all(jail.join("a")).unwrap();
        let resolved = resolve_beneath(&jail, "a/x.bin", true).unwrap();

        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::remove_dir(jail.join("a")).unwrap();
        std::os::unix::fs::symlink(&outside, jail.join("a")).unwrap();

        let r = FileManager::open_exclusive_temp_beneath(&jail, &resolved).await;
        assert!(
            r.is_err(),
            "swapped component must be refused, not followed"
        );
        assert_eq!(
            std::fs::read_dir(&outside).unwrap().count(),
            0,
            "nothing may be created outside the jail"
        );
    }

    #[tokio::test]
    async fn exclusive_temp_refuses_escaping_parent_symlink() {
        let dir = tempfile::tempdir().unwrap();
        let jail = dir.path().join("srv");
        std::fs::create_dir_all(&jail).unwrap();
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, jail.join("out")).unwrap();

        let target = jail.join("out").join("x.bin");
        let r = FileManager::open_exclusive_temp_beneath(&jail, &target).await;
        assert!(r.is_err(), "escaping parent symlink must be refused");
        assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn persist_replaces_the_destination_entry_without_following_it() {
        // renameat(2) relative to the pinned directory replaces whatever entry
        // sits at the destination, so even a planted symlink is not followed.
        let dir = tempfile::tempdir().unwrap();
        let jail = dir.path().join("srv");
        std::fs::create_dir_all(&jail).unwrap();
        let loot = dir.path().join("loot.txt");
        std::fs::write(&loot, b"ORIGINAL").unwrap();
        std::os::unix::fs::symlink(&loot, jail.join("target.bin")).unwrap();

        let target = jail.join("target.bin");
        let mut temp = FileManager::open_exclusive_temp_beneath(&jail, &target)
            .await
            .expect("temp creation must succeed");
        temp.write_all(b"new").await.unwrap();
        temp.sync_all().await.unwrap();
        temp.persist().await.unwrap();
        drop(temp);

        assert_eq!(
            std::fs::read(&loot).unwrap(),
            b"ORIGINAL",
            "the symlink target must not be written through"
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"new");
        assert!(
            !std::fs::symlink_metadata(&target)
                .unwrap()
                .file_type()
                .is_symlink()
        );
    }
    #[tokio::test]
    async fn tar_slip_members_rejected_before_extract() {
        // GNU tar strips `../` at creation (with a warning), so craft the
        // malicious tarball via python tarfile (no sanitization).
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        let archive = srv.join("evil.tar.gz");
        let script = format!(
            "import tarfile,io; t=tarfile.open('{}','w:gz'); d=b'evil'; i=tarfile.TarInfo('../evil.txt'); i.size=len(d); t.addfile(i,io.BytesIO(d)); t.close()",
            archive.display()
        );
        let status = std::process::Command::new("python3")
            .args(["-c", &script])
            .status();
        if !status.map(|s| s.success()).unwrap_or(false) {
            return; // python3 unavailable — skip
        }
        let err = fm
            .decompress_to("srv1", "evil.tar.gz", "out")
            .await
            .expect_err("tar-slip must be rejected");
        assert!(
            err.to_string().contains("..")
                || err.to_string().to_lowercase().contains("escap")
                || err.to_string().to_lowercase().contains("violation"),
            "{err}"
        );
    }

    #[tokio::test]
    async fn mrpack_is_listed_and_extracted_as_zip() {
        // `.mrpack` is a zip with a modrinth.index.json; it must go through the
        // zip path, not be handed to tar.
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        let archive = srv.join("pack.mrpack");
        let script = format!(
            "import zipfile; z=zipfile.ZipFile('{}','w'); z.writestr('modrinth.index.json','{{\"formatVersion\":1,\"files\":[]}}'); z.writestr('overrides/config/x.toml','a=1'); z.close()",
            archive.display()
        );
        let status = std::process::Command::new("python3")
            .args(["-c", &script])
            .status();
        if !status.map(|s| s.success()).unwrap_or(false) {
            return; // python3 unavailable — skip
        }

        let entries = fm
            .list_archive_contents("srv1", "pack.mrpack")
            .await
            .expect(".mrpack must list through the zip path");
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert!(names.contains(&"modrinth.index.json"), "{names:?}");
        assert!(names.contains(&"overrides/config/x.toml"), "{names:?}");

        fm.decompress_to("srv1", "pack.mrpack", "out")
            .await
            .expect(".mrpack must extract through the zip path");
        assert_eq!(
            std::fs::read(srv.join("out/overrides/config/x.toml")).unwrap(),
            b"a=1"
        );
    }

    #[tokio::test]
    async fn tar_variants_list_and_extract() {
        // A `.tar` / `.tar.xz` used to list only with `-z`, so listing failed
        // while `decompress_to` (auto-detecting `-xf`) succeeded. Both must work
        // for every container the panel advertises.
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        std::fs::write(srv.join("a.txt"), b"hello").unwrap();

        for (flag, ext) in [("-cf", "tar"), ("-cJf", "tar.xz"), ("-cjf", "tar.bz2")] {
            let name = format!("pack.{ext}");
            let status = std::process::Command::new("tar")
                .current_dir(&srv)
                .arg(flag)
                .arg(&name)
                .arg("a.txt")
                .status();
            if !status.map(|s| s.success()).unwrap_or(false) {
                continue; // this tar build cannot produce the filter — skip
            }

            let entries = fm
                .list_archive_contents("srv1", &name)
                .await
                .unwrap_or_else(|e| panic!("{name} must list: {e}"));
            assert!(
                entries.iter().any(|entry| entry.name == "a.txt"),
                "{name}: {entries:?}"
            );

            let out = format!("out-{ext}");
            std::fs::create_dir_all(srv.join(&out)).unwrap();
            fm.decompress_to("srv1", &name, &out)
                .await
                .unwrap_or_else(|e| panic!("{name} must extract: {e}"));
            assert_eq!(
                std::fs::read(srv.join(&out).join("a.txt")).unwrap(),
                b"hello"
            );
        }
    }

    #[tokio::test]
    async fn zip_entries_stored_mode_zero_are_extracted_readable() {
        // Real Modrinth packs record entries as mode 000. unzip restores that,
        // which made every extracted file unreadable: the pack "installed" and
        // then could not be read back by the agent or the container.
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        let archive = srv.join("zero.mrpack");
        let script = format!(
            "import zipfile; z=zipfile.ZipFile('{}','w'); \
             i=zipfile.ZipInfo('modrinth.index.json'); i.external_attr=0; \
             z.writestr(i,'{{\"formatVersion\":1,\"files\":[]}}'); \
             d=zipfile.ZipInfo('overrides/'); d.external_attr=0x10; \
             z.writestr(d,''); \
             f=zipfile.ZipInfo('overrides/config.toml'); f.external_attr=0; \
             z.writestr(f,'a=1'); \
             z.close()",
            archive.display()
        );
        let status = std::process::Command::new("python3")
            .args(["-c", &script])
            .status();
        if !status.map(|s| s.success()).unwrap_or(false) {
            return; // python3 unavailable — skip
        }

        std::fs::create_dir_all(srv.join("out")).unwrap();
        fm.decompress_to("srv1", "zero.mrpack", "out")
            .await
            .expect("mode-000 archive must still extract");

        use std::os::unix::fs::PermissionsExt;
        for relative in ["out/modrinth.index.json", "out/overrides/config.toml"] {
            let path = srv.join(relative);
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert!(
                mode & 0o400 != 0,
                "{relative} must be readable by its owner, got {mode:o}"
            );
        }
        // The manifest must be readable through the agent's own path resolution.
        let body = std::fs::read_to_string(srv.join("out/modrinth.index.json"))
            .expect("extracted manifest must be readable");
        assert!(body.contains("formatVersion"));
    }

    #[tokio::test]
    async fn zip_absolute_member_rejected_before_extract() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        // Craft a zip with an absolute name via python (zip CLI strips them).
        let archive = srv.join("evil.zip");
        let script = format!(
            "import zipfile; zipfile.ZipFile('{}','w').writestr('/abs.txt', b'x')",
            archive.display()
        );
        let status = std::process::Command::new("python3")
            .args(["-c", &script])
            .status();
        if !status.map(|s| s.success()).unwrap_or(false) {
            return; // python3 unavailable — skip
        }
        let err = fm
            .decompress_to("srv1", "evil.zip", "out")
            .await
            .expect_err("absolute zip member must be rejected");
        assert!(
            err.to_string().to_lowercase().contains("absolute")
                || err.to_string().to_lowercase().contains("violation"),
            "{err}"
        );
    }

    #[tokio::test]
    async fn tar_symlink_member_rejected_before_extract() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        let work = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("/etc/shadow", work.path().join("link")).unwrap();
        let archive = srv.join("link.tar.gz");
        let status = std::process::Command::new("tar")
            .arg("-czf")
            .arg(&archive)
            .arg("-C")
            .arg(work.path())
            .arg("link")
            .status()
            .unwrap();
        assert!(status.success());
        let err = fm
            .decompress_to("srv1", "link.tar.gz", "out")
            .await
            .expect_err("symlink member must be rejected");
        assert!(
            err.to_string().to_lowercase().contains("symlink")
                || err.to_string().to_lowercase().contains("link")
                || err.to_string().to_lowercase().contains("violation"),
            "{err}"
        );
    }

    #[tokio::test]
    async fn gzip_tar_archive_restores() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        assert!(build_tar(&srv, "backup.tar.gz", "-czf"), "tar -czf failed");
        // decompress_to extracts into an existing target (the panel creates it).
        std::fs::create_dir_all(srv.join("out")).unwrap();
        fm.decompress_to("srv1", "backup.tar.gz", "out")
            .await
            .unwrap();
        assert_restored(&srv, "backup.tar.gz");
    }

    #[tokio::test]
    async fn failed_extraction_preserves_preexisting_target() {
        // GHSA-f4r4-4fv2-3w3w: a valid archive that fails mid-extraction must
        // never remove the caller's pre-existing target contents.
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        let out = srv.join("out");
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(out.join("keep.txt"), b"precious").unwrap();

        let archive = srv.join("broken.zip");
        write_zip_with_bad_crc(&archive, "new.txt", b"new data");

        let err = fm
            .decompress_to("srv1", "broken.zip", "out")
            .await
            .expect_err("CRC-broken archive must fail during extraction");
        assert!(
            err.to_string().to_lowercase().contains("extraction")
                || err.to_string().to_lowercase().contains("crc"),
            "{err}"
        );

        assert_eq!(
            std::fs::read(out.join("keep.txt")).unwrap(),
            b"precious",
            "pre-existing target data must survive a failed extraction"
        );
        assert!(
            !out.join("new.txt").exists(),
            "failed extraction must not publish archive entries"
        );
        assert!(
            staging_leftovers(&fm).is_empty(),
            "staging dir must be removed: {:?}",
            staging_leftovers(&fm)
        );
    }

    #[tokio::test]
    async fn failed_extraction_does_not_create_the_target() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        let archive = srv.join("broken.zip");
        write_zip_with_bad_crc(&archive, "new.txt", b"new data");

        fm.decompress_to("srv1", "broken.zip", "fresh-target")
            .await
            .expect_err("CRC-broken archive must fail during extraction");

        assert!(
            !srv.join("fresh-target").exists(),
            "the caller's target must not be created before extraction succeeds"
        );
        assert!(staging_leftovers(&fm).is_empty());
    }

    #[tokio::test]
    async fn successful_extraction_merges_into_populated_target() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        let out = srv.join("out");
        std::fs::create_dir_all(out.join("nested")).unwrap();
        std::fs::write(out.join("keep.txt"), b"keep").unwrap();
        std::fs::write(out.join("nested/keep.txt"), b"nested-keep").unwrap();
        std::fs::write(out.join("same.txt"), b"old").unwrap();

        let work = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(work.path().join("nested")).unwrap();
        std::fs::write(work.path().join("new.txt"), b"new").unwrap();
        std::fs::write(work.path().join("nested/new.txt"), b"nested-new").unwrap();
        std::fs::write(work.path().join("same.txt"), b"replacement").unwrap();
        let archive = srv.join("pack.tar.gz");
        let status = std::process::Command::new("tar")
            .arg("-czf")
            .arg(&archive)
            .arg("-C")
            .arg(work.path())
            .arg(".")
            .status()
            .unwrap();
        assert!(status.success(), "tar -czf failed");

        fm.decompress_to("srv1", "pack.tar.gz", "out")
            .await
            .expect("extraction into a populated target must succeed");

        assert_eq!(std::fs::read(out.join("keep.txt")).unwrap(), b"keep");
        assert_eq!(
            std::fs::read(out.join("nested/keep.txt")).unwrap(),
            b"nested-keep"
        );
        assert_eq!(std::fs::read(out.join("new.txt")).unwrap(), b"new");
        assert_eq!(
            std::fs::read(out.join("nested/new.txt")).unwrap(),
            b"nested-new"
        );
        assert_eq!(
            std::fs::read(out.join("same.txt")).unwrap(),
            b"replacement",
            "archive files must overwrite same-name files"
        );
        assert!(
            staging_leftovers(&fm).is_empty(),
            "staging dir must be removed: {:?}",
            staging_leftovers(&fm)
        );
    }

    #[test]
    fn merge_skips_symlinks_and_preserves_unrelated_files() {
        let fm = make_fm();
        let staging = fm.data_dir.join("staging-test");
        let jail = fm.data_dir.join("srv1");
        let target = jail.join("out");
        std::fs::create_dir_all(&staging).unwrap();
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(staging.join("real.txt"), b"real").unwrap();
        std::fs::write(target.join("keep.txt"), b"keep").unwrap();
        let outside = fm.data_dir.join("outside.txt");
        std::fs::write(&outside, b"outside").unwrap();
        std::os::unix::fs::symlink(&outside, staging.join("link.txt")).unwrap();
        // A same-name destination symlink must be replaced, not followed.
        std::os::unix::fs::symlink(&outside, target.join("real.txt")).unwrap();

        let staging_fd = open_dir_nofollow(&staging).unwrap();
        let target_fd = open_dir_tree_nofollow(&jail, &target).unwrap();
        fm.merge_staged_dir(&staging, &staging_fd, &target_fd)
            .unwrap();

        assert_eq!(std::fs::read(target.join("real.txt")).unwrap(), b"real");
        assert_eq!(std::fs::read(target.join("keep.txt")).unwrap(), b"keep");
        assert!(
            !target.join("link.txt").exists(),
            "symlinks must never be copied out of staging"
        );
        assert_eq!(
            std::fs::read(&outside).unwrap(),
            b"outside",
            "a destination symlink must be replaced, not written through"
        );
    }

    #[tokio::test]
    async fn uncompressed_tar_archive_restores() {
        // Regression: prevalidation used `-tzvf` and extraction `-xzf`, so a
        // prevalidated plain `.tar` backup was rejected at extraction with
        // "not in gzip format" even though `tar -tvf` had accepted it.
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        assert!(build_tar(&srv, "backup.tar", "-cf"), "tar -cf failed");
        std::fs::create_dir_all(srv.join("out")).unwrap();
        fm.decompress_to("srv1", "backup.tar", "out").await.unwrap();
        assert_restored(&srv, "backup.tar");
    }

    #[tokio::test]
    async fn xz_tar_archive_restores() {
        // A non-gzip filter must work too: the prevalidator auto-detects, so
        // the extractor has to as well.
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        if !build_tar(&srv, "backup.tar.xz", "-cJf") {
            return; // host tar has no xz filter — skip
        }
        std::fs::create_dir_all(srv.join("out")).unwrap();
        fm.decompress_to("srv1", "backup.tar.xz", "out")
            .await
            .unwrap();
        assert_restored(&srv, "backup.tar.xz");
    }

    #[tokio::test]
    async fn planted_tmp_symlink_is_not_followed_on_write() {
        // SECURITY regression (F-1): a container user (uid 1000) can create
        // <server>/config.tmp as a symlink to a host path. write_file must
        // NEVER write through that name — it now uses an unpredictable
        // O_EXCL temp and rename(2), which replaces symlinks instead of
        // following them.
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();

        let outside =
            std::env::temp_dir().join(format!("catalyst-fm-outside-{}", uuid::Uuid::new_v4()));
        std::fs::write(&outside, b"ORIGINAL").unwrap();

        // Target file does not exist yet; plant the classic .tmp symlink.
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, srv.join("config.tmp")).unwrap();

        fm.write_file("srv1", "config", "new content")
            .await
            .expect("write must succeed");

        // The planted symlink target must be untouched.
        let after = std::fs::read(&outside).unwrap();
        assert_eq!(
            after, b"ORIGINAL",
            "planted .tmp symlink target must not be written"
        );
        // The real file must contain the new content.
        let written = std::fs::read(srv.join("config")).unwrap();
        assert_eq!(written, b"new content");
        // No temp leftovers: the pre-planted config.tmp symlink is consumed
        // by rename(2) (replaced, not followed), so no other *.tmp entries
        // may appear.
        let leftovers: Vec<_> = std::fs::read_dir(&srv)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                let name = e.file_name().to_string_lossy().to_string();
                name.contains(".tmp") && name != "config.tmp"
            })
            .collect();
        assert!(leftovers.is_empty(), "temp leftovers: {:?}", leftovers);
        // The planted symlink is the attacker's own artifact — the agent must
        // not consume or write through it. It must still be a symlink
        // (untouched), and the outside file unchanged (asserted above).
        #[cfg(unix)]
        {
            let meta = std::fs::symlink_metadata(srv.join("config.tmp")).unwrap();
            assert!(
                meta.file_type().is_symlink(),
                "planted symlink must remain untouched"
            );
        }
        let _ = std::fs::remove_file(&outside);
    }

    #[tokio::test]
    async fn planted_dangling_symlink_at_target_is_rejected() {
        // The final-component symlink check: writes INTO a dangling symlink
        // planted by the container must be rejected outright.
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("/etc/cron.d/catalyst-pwn", srv.join("payload")).unwrap();
        let result = fm.write_file("srv1", "payload", "evil").await;
        assert!(result.is_err(), "write through dangling symlink must fail");
        assert!(!std::path::Path::new("/etc/cron.d/catalyst-pwn").exists());
    }

    #[tokio::test]
    async fn secure_temp_sibling_rejects_preplanted_name() {
        // create_secure_temp_sibling must fail (not follow) when a name
        // collision with an existing symlink occurs — after retries.
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        let target = srv.join("data.bin");
        // The helper uses unpredictable names, so a pre-planted collision is
        // improbable; the property we can assert directly is that creation
        // succeeds and yields a 0600 file whose path did not exist before.
        let mut tmp = FileManager::open_exclusive_temp_beneath(&srv, &target)
            .await
            .expect("temp creation must succeed");
        use std::os::unix::fs::PermissionsExt;
        // The temp name is unpredictable; check the mode of the only entry the
        // helper created inside the directory.
        let temp_entry = std::fs::read_dir(&srv)
            .unwrap()
            .filter_map(|e| e.ok())
            .find(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with(".catalyst-tmp-")
            })
            .expect("temp file must exist before persist");
        let mode = temp_entry.metadata().unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "temp file must be 0600");
        // Writing through the TempFile works and is durable at its path.
        tmp.write_all(b"abc").await.unwrap();
        tmp.sync_all().await.unwrap();
        tmp.persist().await.unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"abc");
        drop(tmp);
    }

    #[test]
    fn rejects_server_id_with_slash() {
        let fm = make_fm();
        let result = fm.resolve_path("evil/../other", "file.txt");
        assert!(result.is_err(), "server_id with '/' must be rejected");
    }

    #[test]
    fn rejects_nested_dotdot_segments() {
        let fm = make_fm();
        // Even mixed with legitimate segments, ParentDir must be rejected before join.
        assert!(
            fm.resolve_path("srv1", "world/../../../etc/passwd")
                .is_err()
        );
        assert!(fm.resolve_path("srv1", "./../secret").is_err());
    }

    #[test]
    fn accepts_simple_relative_path_under_server() {
        let fm = make_fm();
        // Base dir may not exist yet; resolve_path still returns a logical path under data_dir.
        let result = fm.resolve_path("srv1", "server.properties");
        assert!(
            result.is_ok(),
            "simple relative path should resolve: {:?}",
            result.err()
        );
        let p = result.unwrap();
        assert!(p.ends_with("srv1/server.properties") || p.ends_with("srv1\\server.properties"));
    }

    #[test]
    fn resolves_server_root_before_dir_exists() {
        let fm = make_fm();
        // Critical file-explorer path: list "/" on a brand-new server whose
        // data directory has not been created yet must NOT fail with
        // "path outside data directory".
        let root = fm.resolve_path("new-server", "/");
        assert!(
            root.is_ok(),
            "root path must resolve before server dir exists: {:?}",
            root.err()
        );
        let p = root.unwrap();
        assert!(p.ends_with("new-server") || p.ends_with("new-server/"));

        let empty = fm.resolve_path("new-server", "");
        assert!(empty.is_ok(), "empty path should also resolve to root");
    }

    #[tokio::test]
    async fn list_dir_creates_root_and_skips_broken_symlinks() {
        let fm = make_fm();
        let server = "srv-list";
        // Root does not exist yet — list_dir should create it and return empty.
        let entries = fm.list_dir(server, "/").await.expect("list root");
        assert!(entries.is_empty());

        let root = fm.data_dir.join(server);
        std::fs::write(root.join("a.txt"), b"hi").unwrap();
        std::fs::create_dir(root.join("world")).unwrap();
        // Broken symlink must not fail the entire listing.
        std::os::unix::fs::symlink(root.join("missing-target"), root.join("broken-link")).unwrap();

        let entries = fm
            .list_dir(server, "/")
            .await
            .expect("list with mixed entries");
        let names: Vec<_> = entries.iter().map(|e| e.name.as_str()).collect();
        assert!(names.contains(&"a.txt"));
        assert!(names.contains(&"world"));
        assert!(names.contains(&"broken-link"));
        // Directories first
        assert!(entries[0].is_dir, "directories should sort first");
    }

    #[test]
    fn parses_gnu_tar_tzvf_padded_size() {
        let line = "-rw-r--r-- root/root         1 2026-08-12 21:58 lab-explorer/note-renamed.txt";
        let entry = parse_tar_list_line(line).expect("line should parse");
        assert_eq!(entry.name, "lab-explorer/note-renamed.txt");
        assert_eq!(entry.size, 1);
        assert!(!entry.is_dir);
    }

    #[test]
    fn parses_gnu_tar_tzvf_directory() {
        let line = "drwxr-xr-x root/root         0 2026-08-12 21:58 lab-explorer/";
        let entry = parse_tar_list_line(line).expect("dir should parse");
        assert_eq!(entry.name, "lab-explorer");
        assert!(entry.is_dir);
    }

    #[tokio::test]
    async fn write_file_bytes_respects_runtime_limit() {
        let fm = make_fm();
        fm.set_max_file_size(8);
        let err = fm
            .write_file_bytes("srv1", "big.bin", b"0123456789")
            .await
            .expect_err("over-limit write must fail");
        assert!(
            err.to_string().to_lowercase().contains("too large"),
            "{err}"
        );
        fm.set_max_file_size(32);
        fm.write_file_bytes("srv1", "ok.bin", b"0123456789")
            .await
            .expect("under-limit write must succeed");
        assert_eq!(fm.max_file_size(), 32);
    }

    fn mode_of(path: &Path) -> u32 {
        std::fs::symlink_metadata(path)
            .unwrap()
            .permissions()
            .mode()
            & 0o7777
    }

    #[test]
    fn written_file_mode_prefers_explicit_then_existing_then_default() {
        assert_eq!(resolve_written_file_mode(Some(0o755), Some(0o600)), 0o600);
        assert_eq!(resolve_written_file_mode(Some(0o755), None), 0o755);
        assert_eq!(resolve_written_file_mode(None, None), 0o644);
        assert_eq!(DEFAULT_WRITTEN_FILE_MODE, 0o644);
    }

    #[test]
    fn written_file_mode_strips_setuid_setgid_and_sticky() {
        assert_eq!(resolve_written_file_mode(None, Some(0o4755)), 0o755);
        assert_eq!(resolve_written_file_mode(None, Some(0o2755)), 0o755);
        assert_eq!(resolve_written_file_mode(None, Some(0o1755)), 0o755);
        assert_eq!(resolve_written_file_mode(Some(0o6755), None), 0o755);
    }

    #[tokio::test]
    async fn overwriting_a_file_preserves_its_execute_bit() {
        // Regression: agent writes go through a 0600 temp + rename(2), and the
        // rename carried 0600 onto the destination. Every rewritten or
        // re-uploaded game binary/script lost its execute bit, so the container
        // died with exit 126 "Permission denied".
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        let binary = srv.join("hlds_run");
        std::fs::write(&binary, b"#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();

        fm.write_file("srv1", "hlds_run", "#!/bin/sh\necho restarted\n")
            .await
            .expect("overwrite must succeed");

        assert_eq!(
            mode_of(&binary),
            0o755,
            "execute bit must survive a rewrite"
        );
    }

    #[tokio::test]
    async fn overwriting_preserves_a_tight_existing_mode() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        let secret = srv.join("token.env");
        std::fs::write(&secret, b"a").unwrap();
        std::fs::set_permissions(&secret, std::fs::Permissions::from_mode(0o600)).unwrap();

        fm.write_file("srv1", "token.env", "b").await.unwrap();

        assert_eq!(mode_of(&secret), 0o600, "a tight mode must not be widened");
    }

    #[tokio::test]
    async fn new_files_get_a_readable_non_executable_mode() {
        let fm = make_fm();
        fm.write_file("srv1", "server.cfg", "hostname x")
            .await
            .unwrap();
        fm.write_file_bytes("srv1", "blob.bin", b"bytes")
            .await
            .unwrap();
        fm.create_entry("srv1", "notes.txt", false, "hi")
            .await
            .unwrap();

        for name in ["server.cfg", "blob.bin", "notes.txt"] {
            let path = fm.data_dir.join("srv1").join(name);
            assert_eq!(mode_of(&path), 0o644, "{name} must be readable, not 0600");
        }
    }

    #[test]
    fn set_max_file_size_ignores_zero() {
        let fm = make_fm();
        let before = fm.max_file_size();
        fm.set_max_file_size(0);
        assert_eq!(fm.max_file_size(), before);
    }

    #[test]
    fn write_growth_only_counts_extension() {
        assert_eq!(FileManager::write_growth_bytes(100, 0, 50), 0);
        assert_eq!(FileManager::write_growth_bytes(100, 90, 20), 10);
        assert_eq!(FileManager::write_growth_bytes(0, 0, 25), 25);
    }

    #[tokio::test]
    async fn ensure_write_fits_rejects_more_than_free_space() {
        let fm = make_fm();
        let path = fm.resolve_path("srv1", "huge.bin").unwrap();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        // Use a write size that can never fit regardless of small statvfs
        // races between the two available_bytes() probes (~free-space jitter).
        let avail = FileManager::available_bytes(path.parent().unwrap()).unwrap();
        let huge = avail.saturating_add(1024 * 1024 * 1024);
        let err = fm
            .ensure_write_fits(&path, 0, huge)
            .await
            .expect_err("over-capacity write must fail");
        assert!(err.to_string().to_lowercase().contains("no space"), "{err}");
    }

    #[test]
    fn server_id_validation_rejects_traversal_forms() {
        // The whole point: these must never become a filesystem root.
        for bad in [
            "", ".", "..", "  ", "/", "\\", "a/b", "a\\b", "a\0b", "/etc",
        ] {
            assert!(
                FileManager::validate_server_id(bad).is_err(),
                "{bad:?} must be rejected"
            );
        }
        // Normal cuid-style ids pass.
        assert!(FileManager::validate_server_id("cmsnp4saw000bjcpdae71zasg").is_ok());
        assert!(FileManager::validate_server_id("server-with-dashes_and_underscores.1").is_ok());
    }

    #[test]
    fn resolve_path_rejects_traversal_server_ids() {
        let fm = make_fm();
        // ".." as server id would otherwise resolve to the data dir's parent.
        let err = fm
            .resolve_path("..", "world.txt")
            .expect_err(".. server id must fail");
        assert!(err.to_string().contains("Invalid server id"), "{err}");
        let err = fm
            .resolve_path("", "world.txt")
            .expect_err("empty server id must fail");
        assert!(err.to_string().contains("Invalid server id"), "{err}");
    }

    /// Serve `body` once over loopback HTTP so tests can obtain a real
    /// streaming reqwest::Response without extra dev-dependencies.
    async fn serve_one_body(body: &'static [u8]) -> (String, tokio::task::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::task::spawn_blocking(move || {
            let (stream, _) = listener.accept().expect("no inbound connection");
            use std::io::{Read, Write};
            let mut stream = stream;
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf); // discard the request head
            stream
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    )
                    .as_bytes(),
                )
                .unwrap();
            stream.write_all(body).unwrap();
        });
        (format!("http://127.0.0.1:{port}/"), handle)
    }

    #[tokio::test]
    async fn uploaded_stream_survives_until_caller_renames() {
        // Regression: write_stream_to_exclusive_temp used to return only the
        // temp path; the TempFile's Drop guard then deleted the just-written
        // file, so the caller's rename failed with ENOENT and every upload
        // died with "No such file or directory (os error 2)".
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();

        let (url, server) = serve_one_body(b"uploaded-bytes").await;
        let resp = reqwest::get(&url).await.expect("mock upload fetch");
        let mut temp = fm
            .write_stream_to_exclusive_temp("srv1", "maps/file.bsp", resp)
            .await
            .expect("stream write should succeed");
        server.await.unwrap();

        // The temp file must still exist while the caller holds the handle.
        let dest = fm.resolve_path("srv1", "maps/file.bsp").unwrap();
        assert_eq!(temp.path(), dest.as_path());
        assert!(
            srv.join("maps").read_dir().unwrap().any(|e| e
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".catalyst-tmp-")),
            "temp file deleted before caller persist"
        );

        temp.persist().await.unwrap();
        drop(temp);
        assert_eq!(std::fs::read(&dest).unwrap(), b"uploaded-bytes");
    }

    // ---- GHSA-vj8c-vrm8-492r: extraction must not widen pre-existing modes --

    /// Regression: extraction used to run a mode-normalisation walk over the
    /// WHOLE destination after merging. Any owner-only file already sitting
    /// there was rewritten to 0644, so extracting an unrelated archive into a
    /// populated folder silently published its secrets to every local user.
    #[tokio::test]
    async fn extraction_keeps_preexisting_owner_only_file_private() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        let out = srv.join("out");
        std::fs::create_dir_all(&out).unwrap();
        let secret = out.join("token.env");
        std::fs::write(&secret, b"DB_PASSWORD=hunter2").unwrap();
        std::fs::set_permissions(&secret, std::fs::Permissions::from_mode(0o600)).unwrap();

        let archive = srv.join("pack.zip");
        write_zip_with_modes(&archive, &[("unrelated.txt", b"nothing secret", 0o644)]);
        fm.decompress_to("srv1", "pack.zip", "out")
            .await
            .expect("extraction into a populated target must succeed");

        assert_eq!(
            mode_of(&secret),
            0o600,
            "extraction must not widen a pre-existing owner-only file"
        );
        assert_eq!(
            std::fs::read(&secret).unwrap(),
            b"DB_PASSWORD=hunter2",
            "pre-existing content must be untouched"
        );
        assert_eq!(
            std::fs::read(out.join("unrelated.txt")).unwrap(),
            b"nothing secret"
        );
    }

    /// The same guarantee for a directory: a 0700 directory already in the
    /// destination keeps 0700 instead of being relaxed to 0755.
    #[tokio::test]
    async fn extraction_keeps_preexisting_owner_only_directory_private() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        let out = srv.join("out");
        let private = out.join("private");
        std::fs::create_dir_all(&private).unwrap();
        let key = private.join("key.pem");
        std::fs::write(&key, b"-----BEGIN").unwrap();
        std::fs::set_permissions(&key, std::fs::Permissions::from_mode(0o640)).unwrap();
        std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o700)).unwrap();

        let archive = srv.join("pack.zip");
        write_zip_with_modes(&archive, &[("world.txt", b"world", 0o644)]);
        fm.decompress_to("srv1", "pack.zip", "out")
            .await
            .expect("extraction must succeed");

        assert_eq!(
            mode_of(&private),
            0o700,
            "extraction must not widen a pre-existing owner-only directory"
        );
        assert_eq!(
            mode_of(&key),
            0o640,
            "a file below a pre-existing directory keeps its own mode"
        );
    }

    /// The Modrinth case the normalisation exists for: entries recorded as mode
    /// 000 must still land readable (0644), and a recorded execute bit must
    /// still land executable (0755).
    #[tokio::test]
    async fn extraction_still_normalizes_mode_zero_entries() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        let archive = srv.join("modrinth-pack.zip");
        write_zip_with_modes(
            &archive,
            &[
                ("mods/", b"", 0o000),
                ("mods/example.jar", b"jar bytes", 0o000),
                ("start.sh", b"#!/bin/sh\n", 0o755),
                ("mode000.sh", b"#!/bin/sh\n", 0o000),
            ],
        );

        fm.decompress_to("srv1", "modrinth-pack.zip", "server")
            .await
            .expect("mode-000 archive must extract successfully");

        let server = srv.join("server");
        assert_eq!(
            mode_of(&server.join("mods/example.jar")),
            0o644,
            "a mode-000 regular file must extract readable"
        );
        assert_eq!(
            std::fs::read(server.join("mods/example.jar")).unwrap(),
            b"jar bytes"
        );
        assert_eq!(
            mode_of(&server.join("start.sh")),
            0o755,
            "a recorded execute bit must survive normalisation"
        );
        assert_eq!(
            mode_of(&server.join("mode000.sh")),
            0o644,
            "a mode-000 file with no execute bit must not become executable"
        );
    }

    /// A directory the extraction created must stay traversable (0755), even
    /// when the archive recorded it as mode 000.
    #[tokio::test]
    async fn extraction_leaves_extracted_directories_traversable() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        let archive = srv.join("pack.zip");
        write_zip_with_modes(
            &archive,
            &[
                ("mods/", b"", 0o000),
                ("mods/nested/", b"", 0o000),
                ("mods/nested/mod.jar", b"mod", 0o000),
            ],
        );

        fm.decompress_to("srv1", "pack.zip", "server")
            .await
            .expect("extraction must succeed");

        let server = srv.join("server");
        for dir in [server.join("mods"), server.join("mods/nested")] {
            let mode = mode_of(&dir);
            assert_eq!(
                mode,
                0o755,
                "{} must be traversable: {mode:o}",
                dir.display()
            );
            // Traversability in practice, not just in the bit pattern.
            assert!(
                std::fs::read_dir(&dir).is_ok(),
                "{} must be listable",
                dir.display()
            );
        }
        assert_eq!(
            std::fs::read(server.join("mods/nested/mod.jar")).unwrap(),
            b"mod"
        );
    }

    /// The `EXDEV` fallback is what runs on a cross-filesystem server mount, so
    /// it must carry the staged mode across too. `renameat` cannot be forced to
    /// return `EXDEV` on one filesystem, so this exercises
    /// `copy_regular_file_at` directly with the mode the merge would pass.
    #[test]
    fn cross_filesystem_copy_preserves_the_staged_mode() {
        let fm = make_fm();
        let staging = fm.data_dir.join("staging-exdev");
        let target = fm.data_dir.join("target-exdev");
        std::fs::create_dir_all(&staging).unwrap();
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(staging.join("readable.txt"), b"readable").unwrap();
        std::fs::write(staging.join("bundle.sh"), b"#!/bin/sh\n").unwrap();
        std::fs::write(target.join("keep.txt"), b"keep").unwrap();
        std::fs::set_permissions(
            target.join("keep.txt"),
            std::fs::Permissions::from_mode(0o600),
        )
        .unwrap();

        // Staged modes as normalize_extracted_modes leaves them: 0644 for a
        // plain file, 0755 for a script.
        std::fs::set_permissions(
            staging.join("readable.txt"),
            std::fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        std::fs::set_permissions(
            staging.join("bundle.sh"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();

        let staging_fd = open_dir_nofollow(&staging).unwrap();
        let target_fd = open_dir_nofollow(&target).unwrap();
        copy_regular_file_at(
            &staging_fd,
            "readable.txt",
            &target_fd,
            "readable.txt",
            extracted_mode_at(&staging_fd, "readable.txt", false),
        )
        .unwrap();
        copy_regular_file_at(
            &staging_fd,
            "bundle.sh",
            &target_fd,
            "bundle.sh",
            extracted_mode_at(&staging_fd, "bundle.sh", false),
        )
        .unwrap();

        assert_eq!(
            mode_of(&target.join("readable.txt")),
            0o644,
            "the EXDEV copy must publish the staged mode, not the 0600 temp mode"
        );
        assert_eq!(
            std::fs::read(target.join("readable.txt")).unwrap(),
            b"readable"
        );
        assert_eq!(
            mode_of(&target.join("bundle.sh")),
            0o755,
            "the EXDEV copy must keep the staged execute bit"
        );
        assert_eq!(
            mode_of(&target.join("keep.txt")),
            0o600,
            "a cross-filesystem copy must not touch unrelated destination files"
        );
        // No merge temp files left behind.
        let leftovers: Vec<_> = std::fs::read_dir(&target)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with(".catalyst-merge-")
            })
            .collect();
        assert!(leftovers.is_empty(), "temp leftovers: {leftovers:?}");
    }

    /// A same-name file replaced by an archive entry takes the extracted mode:
    /// its content is now the archive's, so nothing pre-existing is exposed and
    /// a stale 0600 must not keep the new content unreadable.
    ///
    /// The directory it lives in keeps its own mode, which is the boundary of
    /// this guarantee.
    #[tokio::test]
    async fn extraction_replacing_a_file_applies_the_extracted_mode() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        let out = srv.join("out");
        std::fs::create_dir_all(&out).unwrap();
        let replaced = out.join("server.properties");
        std::fs::write(&replaced, b"old").unwrap();
        std::fs::set_permissions(&replaced, std::fs::Permissions::from_mode(0o600)).unwrap();

        let archive = srv.join("pack.zip");
        write_zip_with_modes(&archive, &[("server.properties", b"new", 0o000)]);
        fm.decompress_to("srv1", "pack.zip", "out")
            .await
            .expect("extraction must succeed");

        assert_eq!(std::fs::read(&replaced).unwrap(), b"new");
        assert_eq!(
            mode_of(&replaced),
            0o644,
            "replaced content is archive content, so it takes the extracted mode"
        );
    }

    /// A destination directory created for an extracted directory must be
    /// traversable rather than the 0700 `mkdir` would leave, and a staged file
    /// must land with the mode the staging tree gave it (the merge relies on
    /// `renameat` carrying the mode across).
    ///
    /// setuid/setgid stripping is asserted on the pure policy function
    /// (`extracted_entry_mode_policy`) instead: this test tree lives under
    /// `/tmp`, which is often mounted `nosuid`, so the bits cannot even be set
    /// — unlike the real server data directory.
    #[test]
    fn merge_applies_the_staged_mode_and_keeps_dirs_traversable() {
        let fm = make_fm();
        let staging = fm.data_dir.join("staging-modes");
        let target = fm.data_dir.join("target-modes");
        std::fs::create_dir_all(staging.join("mods")).unwrap();
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(staging.join("elevate.sh"), b"#!/bin/sh\n").unwrap();
        std::fs::write(staging.join("mods/mod.jar"), b"mod").unwrap();
        std::fs::set_permissions(
            staging.join("elevate.sh"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        std::fs::set_permissions(staging.join("mods"), std::fs::Permissions::from_mode(0o700))
            .unwrap();

        let staging_fd = open_dir_nofollow(&staging).unwrap();
        let target_fd = open_dir_nofollow(&target).unwrap();
        fm.merge_staged_dir(&staging, &staging_fd, &target_fd)
            .unwrap();

        assert_eq!(
            mode_of(&target.join("elevate.sh")),
            0o755,
            "the merge must carry the staged execute bit across"
        );
        assert_eq!(
            mode_of(&target.join("mods")),
            0o755,
            "a directory created for an extracted directory must be traversable"
        );
        assert_eq!(std::fs::read(target.join("mods/mod.jar")).unwrap(), b"mod");
    }

    /// A destination directory the caller already had keeps its own mode: the
    /// extraction must not relax a 0700 install directory, and a directory it
    /// created itself is left traversable.
    #[tokio::test]
    async fn extraction_keeps_the_destination_root_mode() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        let out = srv.join("out");
        std::fs::create_dir_all(&out).unwrap();
        std::fs::set_permissions(&out, std::fs::Permissions::from_mode(0o700)).unwrap();

        let archive = srv.join("pack.zip");
        write_zip_with_modes(&archive, &[("world.txt", b"world", 0o000)]);
        fm.decompress_to("srv1", "pack.zip", "out")
            .await
            .expect("extraction must succeed");
        assert_eq!(
            mode_of(&out),
            0o700,
            "an existing destination root keeps its mode"
        );

        // A destination the extraction created is traversable for the
        // container user, not merely for the agent.
        fm.decompress_to("srv1", "pack.zip", "fresh").await.unwrap();
        assert_eq!(
            mode_of(&srv.join("fresh")),
            0o755,
            "a destination the extraction created must be traversable"
        );
    }

    #[test]
    fn extracted_entry_mode_policy() {
        // Regular files: readable, never executable unless recorded so.
        assert_eq!(extracted_entry_mode(false, 0o000), 0o644);
        assert_eq!(extracted_entry_mode(false, 0o600), 0o644);
        assert_eq!(extracted_entry_mode(false, 0o644), 0o644);
        // Recorded execute bits mean a script.
        assert_eq!(extracted_entry_mode(false, 0o755), 0o755);
        assert_eq!(extracted_entry_mode(false, 0o700), 0o755);
        // Directories are always traversable by owner and by group/other.
        assert_eq!(extracted_entry_mode(true, 0o000), 0o755);
        assert_eq!(extracted_entry_mode(true, 0o700), 0o755);
        assert_eq!(extracted_entry_mode(true, 0o644), 0o755);
        // A wider recorded directory mode is kept.
        assert_eq!(extracted_entry_mode(true, 0o777), 0o777);
        // No privilege bits ever.
        assert_eq!(extracted_entry_mode(false, 0o4755), 0o755);
        assert_eq!(extracted_entry_mode(false, 0o2755), 0o755);
        assert_eq!(extracted_entry_mode(true, 0o1777), 0o777);
        assert_eq!(extracted_entry_mode(true, 0o4777), 0o777);
    }

    #[tokio::test]
    async fn copy_path_copies_a_single_file_and_preserves_mode() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        std::fs::write(srv.join("source.txt"), b"hello copy").unwrap();
        std::fs::set_permissions(
            srv.join("source.txt"),
            std::fs::Permissions::from_mode(0o750),
        )
        .unwrap();

        fm.copy_path("srv1", "source.txt", "copied.txt")
            .await
            .expect("file copy must succeed");

        assert_eq!(
            std::fs::read(srv.join("copied.txt")).unwrap(),
            b"hello copy"
        );
        assert_eq!(
            std::fs::read(srv.join("source.txt")).unwrap(),
            b"hello copy",
            "the source must stay intact"
        );
        assert_eq!(mode_of(&srv.join("copied.txt")), 0o750);
    }

    #[tokio::test]
    async fn copy_path_copies_nested_directory_tree() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        let src = srv.join("world");
        std::fs::create_dir_all(src.join("region/r.0.0")).unwrap();
        std::fs::write(src.join("level.dat"), b"level").unwrap();
        std::fs::write(src.join("region/r.0.0/mca"), b"chunk-data").unwrap();
        std::fs::set_permissions(src.join("region"), std::fs::Permissions::from_mode(0o700))
            .unwrap();

        fm.copy_path("srv1", "world", "backups/world-copy")
            .await
            .expect("directory copy must succeed");

        let dst = srv.join("backups/world-copy");
        assert_eq!(std::fs::read(dst.join("level.dat")).unwrap(), b"level");
        assert_eq!(
            std::fs::read(dst.join("region/r.0.0/mca")).unwrap(),
            b"chunk-data"
        );
        assert_eq!(mode_of(&dst.join("region")), 0o700);
        // Source tree untouched.
        assert_eq!(std::fs::read(src.join("level.dat")).unwrap(), b"level");
        assert_eq!(
            std::fs::read(src.join("region/r.0.0/mca")).unwrap(),
            b"chunk-data"
        );
    }

    #[tokio::test]
    async fn copy_path_rejects_existing_destination_without_overwriting() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        std::fs::write(srv.join("new.txt"), b"new-content").unwrap();
        std::fs::write(srv.join("existing.txt"), b"original").unwrap();

        let err = fm
            .copy_path("srv1", "new.txt", "existing.txt")
            .await
            .expect_err("existing destination must be rejected");
        assert!(matches!(&err, AgentError::InvalidRequest(_)), "{err}");
        assert!(
            err.to_string().contains("Destination already exists"),
            "{err}"
        );
        assert_eq!(
            std::fs::read(srv.join("existing.txt")).unwrap(),
            b"original",
            "existing destination must not be overwritten"
        );
    }

    #[tokio::test]
    async fn copy_path_rejects_directory_into_itself_or_descendant() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(srv.join("dir/sub")).unwrap();
        std::fs::write(srv.join("dir/sub/file.txt"), b"x").unwrap();

        let err = fm
            .copy_path("srv1", "dir", "dir")
            .await
            .expect_err("copying a directory onto itself must be rejected");
        assert!(matches!(&err, AgentError::InvalidRequest(_)), "{err}");

        let err = fm
            .copy_path("srv1", "dir", "dir/sub/copy")
            .await
            .expect_err("copying a directory into its descendant must be rejected");
        assert!(matches!(&err, AgentError::InvalidRequest(_)), "{err}");
        assert!(!srv.join("dir/sub/copy").exists());
    }

    #[tokio::test]
    async fn copy_path_rejects_parent_escape_in_destination() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();
        std::fs::write(srv.join("a.txt"), b"a").unwrap();

        let err = fm
            .copy_path("srv1", "a.txt", "../escape.txt")
            .await
            .expect_err("'..' escape must be rejected");
        assert!(matches!(&err, AgentError::PermissionDenied(_)), "{err}");
        assert!(!fm.data_dir.join("escape.txt").exists());
    }

    #[tokio::test]
    async fn copy_path_preserves_symlinks_without_following_them() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        let src = srv.join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("real.txt"), b"target-bytes").unwrap();
        std::os::unix::fs::symlink("real.txt", src.join("link.txt")).unwrap();
        std::fs::write(fm.data_dir.join("outside.txt"), b"outside-secret").unwrap();
        std::os::unix::fs::symlink("../outside.txt", src.join("escape")).unwrap();

        fm.copy_path("srv1", "src", "dst")
            .await
            .expect("copy with symlinks must succeed");

        let dst = srv.join("dst");
        let link_meta = std::fs::symlink_metadata(dst.join("link.txt")).unwrap();
        assert!(
            link_meta.file_type().is_symlink(),
            "symlink must be recreated as a symlink, not copied as a file"
        );
        assert_eq!(
            std::fs::read_link(dst.join("link.txt")).unwrap(),
            PathBuf::from("real.txt")
        );
        let escape_meta = std::fs::symlink_metadata(dst.join("escape")).unwrap();
        assert!(escape_meta.file_type().is_symlink());
        assert_eq!(
            std::fs::read_link(dst.join("escape")).unwrap(),
            PathBuf::from("../outside.txt"),
            "symlink target must be copied verbatim without following it"
        );
        // The regular file next to the symlink is still copied.
        assert_eq!(
            std::fs::read(dst.join("real.txt")).unwrap(),
            b"target-bytes"
        );
    }

    #[tokio::test]
    async fn copy_path_missing_source_errors() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(&srv).unwrap();

        let err = fm
            .copy_path("srv1", "missing.txt", "dest.txt")
            .await
            .expect_err("missing source must error");
        assert!(matches!(&err, AgentError::FileSystemError(_)), "{err}");
        assert!(!srv.join("dest.txt").exists());
    }

    #[tokio::test]
    async fn rename_noreplace_refuses_existing_destination() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(srv.join("sub")).unwrap();
        std::fs::write(srv.join("a.txt"), b"moving").unwrap();
        std::fs::write(srv.join("sub/a.txt"), b"keep-me").unwrap();

        let err = fm
            .rename_file_noreplace("srv1", "a.txt", "sub/a.txt")
            .await
            .expect_err("existing destination must be refused");
        assert!(
            err.to_string().contains("Destination already exists"),
            "{err}"
        );
        assert_eq!(std::fs::read(srv.join("sub/a.txt")).unwrap(), b"keep-me");
        assert_eq!(std::fs::read(srv.join("a.txt")).unwrap(), b"moving");

        fm.rename_file_noreplace("srv1", "a.txt", "sub/b.txt")
            .await
            .expect("move to a free name must succeed");
        assert!(!srv.join("a.txt").exists());
        assert_eq!(std::fs::read(srv.join("sub/b.txt")).unwrap(), b"moving");
    }

    #[tokio::test]
    async fn copy_path_rejects_too_deep_trees_and_leaves_nothing() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        let mut deep = srv.join("deep");
        for _ in 0..(MAX_COPY_DEPTH + 2) {
            deep.push("d");
        }
        std::fs::create_dir_all(&deep).unwrap();

        let err = fm
            .copy_path("srv1", "deep", "deep-copy")
            .await
            .expect_err("over-deep tree must be refused");
        assert!(matches!(&err, AgentError::InvalidRequest(_)), "{err}");
        assert!(!srv.join("deep-copy").exists());
    }

    #[tokio::test]
    async fn copy_path_skips_fifos_inside_a_directory() {
        let fm = make_fm();
        let srv = fm.data_dir.join("srv1");
        std::fs::create_dir_all(srv.join("src")).unwrap();
        std::fs::write(srv.join("src/a.txt"), b"a").unwrap();
        let fifo = std::ffi::CString::new(srv.join("src/pipe").to_str().unwrap()).unwrap();
        // SAFETY: valid NUL-terminated path.
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);

        fm.copy_path("srv1", "src", "dst")
            .await
            .expect("copy with a fifo inside must succeed");
        assert_eq!(std::fs::read(srv.join("dst/a.txt")).unwrap(), b"a");
        assert!(std::fs::symlink_metadata(srv.join("dst/pipe")).is_err());
    }
}

#[cfg(test)]
mod async_path_resolution_tests {
    use super::*;

    #[tokio::test]
    async fn async_resolution_matches_sync_and_offloads_blocking_work() {
        let dir = tempfile::tempdir().unwrap();
        let server = dir.path().join("srv1");
        std::fs::create_dir_all(server.join("dir")).unwrap();
        std::fs::write(server.join("dir/file.txt"), b"ok").unwrap();
        let fm = FileManager::new(dir.path().to_path_buf());

        let sync_path = fm.resolve_path("srv1", "dir/file.txt").unwrap();
        let async_path = fm.resolve_path_async("srv1", "dir/file.txt").await.unwrap();
        assert_eq!(sync_path, async_path);

        let created = fm
            .resolve_and_ensure_parent("srv1", "nested/deeper/out.txt")
            .await
            .unwrap();
        assert!(created.ends_with("nested/deeper/out.txt"));
        assert!(server.join("nested/deeper").is_dir());
        assert!(
            fm.resolve_path_async("srv1", "../../../etc/passwd")
                .await
                .is_err()
        );
    }
}
