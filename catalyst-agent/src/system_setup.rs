use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tokio::io::AsyncWriteExt;
use tracing::{error, info, warn};

use sha2::{Digest, Sha256};

use crate::config::CniNetworkConfig;
use crate::net_utils;
use crate::{AgentConfig, AgentError};

// ---------------------------------------------------------------------------
// Sudo helper – prompts for password once, then reuses it for all install
// commands that need elevated privileges.
// ---------------------------------------------------------------------------

static SUDO_PASSWORD: Mutex<Option<zeroize::Zeroizing<String>>> = Mutex::new(None);

/// Recover from a poisoned mutex by taking the inner value.
/// With `panic = "abort"`, a poisoned mutex would kill the entire process.
/// This pattern (from `firewall_manager.rs`) recovers the data and continues.
fn lock_sudo_password() -> std::sync::MutexGuard<'static, Option<zeroize::Zeroizing<String>>> {
    SUDO_PASSWORD
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Check whether the current process is running as root (effective UID 0).
fn is_root() -> bool {
    // SAFETY: geteuid() is a simple syscall that always succeeds.
    unsafe { libc::geteuid() == 0 }
}

/// Prompt the user for their sudo password via `/dev/tty` (so it works even
/// when stdin is redirected).  The password is stored in a global mutex so
/// subsequent calls reuse it.
fn ensure_sudo_password() -> Result<(), AgentError> {
    if is_root() {
        return Ok(());
    }

    // Fast path – already cached.
    {
        let guard = lock_sudo_password();
        if guard.is_some() {
            return Ok(());
        }
    }

    // Open /dev/tty directly so we can prompt even if stdin is a pipe.
    let mut tty = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/tty")
        .map_err(|e| {
            AgentError::PermissionDenied(format!(
                "Cannot open /dev/tty for sudo prompt: {}. \
                 Please either run the agent as root or ensure a TTY is available.",
                e
            ))
        })?;

    // First, probe whether the user has passwordless sudo.
    let probe = std::process::Command::new("sudo")
        .args(["-n", "true"])
        .status();
    if let Ok(status) = probe
        && status.success()
    {
        // Passwordless sudo works – cache an empty marker.
        let mut guard = lock_sudo_password();
        *guard = Some(zeroize::Zeroizing::new(String::new()));
        return Ok(());
    }

    let _ = tty.write_all(b"[catalyst-agent] sudo password: ");
    let _ = tty.flush();

    let mut password = String::new();
    let mut reader = BufReader::new(&tty);
    if reader.read_line(&mut password).is_err() {
        return Err(AgentError::PermissionDenied(
            "Failed to read sudo password".to_string(),
        ));
    }
    // Trim trailing newline/CR but keep everything else.
    let password = password
        .trim_end_matches('\n')
        .trim_end_matches('\r')
        .to_string();

    // Verify the password actually works.
    let mut verify = std::process::Command::new("sudo")
        .args(["-S", "-p", "", "true"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| AgentError::PermissionDenied(format!("Failed to invoke sudo: {}", e)))?;
    if let Some(mut stdin) = verify.stdin.take() {
        let _ = writeln!(stdin, "{}", password);
    }
    match verify.wait() {
        Ok(status) if status.success() => {
            let mut guard = lock_sudo_password();
            // Zeroizing<String> clears the password from memory on drop,
            // preventing it from persisting in memory/swap/core dumps.
            *guard = Some(zeroize::Zeroizing::new(password));
            Ok(())
        }
        _ => Err(AgentError::PermissionDenied(
            "sudo authentication failed – wrong password or insufficient privileges".to_string(),
        )),
    }
}

/// Return the cached sudo password, calling `ensure_sudo_password` first if
/// needed.  Returns `None` when running as root (no sudo required).
/// SEC-7: returns Zeroizing so clones are wiped on drop.
fn get_sudo_password() -> Result<Option<zeroize::Zeroizing<String>>, AgentError> {
    if is_root() {
        return Ok(None);
    }
    ensure_sudo_password()?;
    let guard = lock_sudo_password();
    Ok(guard
        .as_ref()
        .map(|z| zeroize::Zeroizing::new((**z).clone())))
}

pub struct SystemSetup;

/// Private (0700) unpredictable temporary directory under the agent data dir,
/// used for downloads that are extracted as root. Removed on drop so every
/// error path cleans up. Avoids predictable `/tmp/<fixed>` paths that a local
/// user could pre-plant as a symlink for curl to follow.
struct PrivateTempDir {
    path: PathBuf,
}

impl PrivateTempDir {
    fn create(base: &Path, prefix: &str) -> Result<Self, AgentError> {
        std::fs::create_dir_all(base).map_err(|e| {
            AgentError::IoError(format!(
                "Failed to create temp base {}: {}",
                base.display(),
                e
            ))
        })?;
        for _ in 0..8 {
            let v: u128 = rand::random();
            let path = base.join(format!(".{}-{:032x}", prefix, v));
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            match builder.create(&path) {
                Ok(()) => return Ok(Self { path }),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => {
                    return Err(AgentError::IoError(format!(
                        "Failed to create private temp dir: {}",
                        e
                    )));
                }
            }
        }
        Err(AgentError::IoError(
            "Failed to create unique private temp dir".to_string(),
        ))
    }
}

impl Drop for PrivateTempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

impl SystemSetup {
    /// Initialize the system with all required dependencies
    pub async fn initialize(config: &AgentConfig) -> Result<(), AgentError> {
        info!("🚀 Starting system initialization...");

        // 1. Detect package manager
        let pkg_manager = Self::detect_package_manager().await?;
        info!("✓ Detected package manager: {}", pkg_manager);

        // 2. Check and install containerd
        Self::ensure_container_runtime(&pkg_manager).await?;

        // 3. Ensure low-level OCI runtime is available
        Self::ensure_oci_runtime(&pkg_manager).await?;

        // 4. Ensure containerd service/socket is ready
        Self::ensure_containerd_running(config).await?;

        // 5. Ensure IP tooling is available (iproute2)
        Self::ensure_iproute(&pkg_manager).await?;

        // 6. Ensure iptables is available (port forwarding / NAT)
        Self::ensure_iptables(&pkg_manager).await?;

        // 7. Ensure CNI plugin binaries are installed
        Self::ensure_cni_plugins(&pkg_manager, config).await?;

        // 8. Setup CNI networking only (static host-local IPAM)
        Self::setup_cni_static_networking(config).await?;

        info!("✅ System initialization complete!");
        Ok(())
    }

    /// Detect the system's package manager
    async fn detect_package_manager() -> Result<String, AgentError> {
        let managers = vec![
            ("apk", "apk"),
            ("apt-get", "apt"),
            ("yum", "yum"),
            ("dnf", "dnf"),
            ("pacman", "pacman"),
            ("zypper", "zypper"),
        ];

        for (cmd, name) in managers {
            let output = tokio::process::Command::new("which")
                .arg(cmd)
                .output()
                .await
                .map_err(|e| {
                    AgentError::IoError(format!("Failed to detect package manager: {}", e))
                })?;

            if output.status.success() {
                return Ok(name.to_string());
            }
        }

        Err(AgentError::InternalError(
            "No supported package manager found".to_string(),
        ))
    }

    /// Ensure container runtime is installed
    async fn ensure_container_runtime(pkg_manager: &str) -> Result<(), AgentError> {
        let output = tokio::process::Command::new("which")
            .arg("containerd")
            .output()
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to check containerd: {}", e)))?;

        if output.status.success() {
            info!("✓ containerd already installed");
            return Ok(());
        }

        warn!("Container runtime not found, installing...");

        let containerd_installed = match pkg_manager {
            "apk" => {
                Self::run_command_allow_failure("apk", &["add", "--no-cache", "containerd"]).await
            }
            "apt" => {
                let _ = Self::run_command_allow_failure("apt-get", &["update", "-qq"]).await;
                Self::run_command_allow_failure("apt-get", &["install", "-y", "-qq", "containerd"])
                    .await
                    || Self::run_command_allow_failure(
                        "apt-get",
                        &["install", "-y", "-qq", "containerd.io"],
                    )
                    .await
            }
            "yum" | "dnf" => {
                Self::run_command_allow_failure(pkg_manager, &["install", "-y", "containerd"]).await
            }
            "pacman" => {
                Self::run_command_allow_failure("pacman", &["-S", "--noconfirm", "containerd"])
                    .await
            }
            "zypper" => {
                Self::run_command_allow_failure(
                    "zypper",
                    &["--non-interactive", "install", "containerd"],
                )
                .await
            }
            _ => {
                warn!("Automatic installation not supported for {}", pkg_manager);
                return Err(AgentError::InternalError(format!(
                    "Please install containerd manually for {}",
                    pkg_manager
                )));
            }
        };

        if !containerd_installed {
            return Err(AgentError::InternalError(
                "Failed to install containerd package".to_string(),
            ));
        }

        info!("✓ Container runtime installed");
        Ok(())
    }

    /// Ensure runc/crun runtime binary is available
    async fn ensure_oci_runtime(pkg_manager: &str) -> Result<(), AgentError> {
        let runc_output = tokio::process::Command::new("which")
            .arg("runc")
            .output()
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to check runc: {}", e)))?;
        let has_runc = runc_output.status.success();

        let crun_output = tokio::process::Command::new("which")
            .arg("crun")
            .output()
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to check crun: {}", e)))?;
        let has_crun = crun_output.status.success();

        if has_runc || has_crun {
            info!("✓ OCI runtime already installed");
            return Ok(());
        }

        warn!("OCI runtime not found, installing runc...");
        let installed = match pkg_manager {
            "apk" => Self::run_command_allow_failure("apk", &["add", "--no-cache", "runc"]).await,
            "apt" => {
                let _ = Self::run_command_allow_failure("apt-get", &["update", "-qq"]).await;
                Self::run_command_allow_failure("apt-get", &["install", "-y", "-qq", "runc"]).await
            }
            "yum" | "dnf" => {
                Self::run_command_allow_failure(pkg_manager, &["install", "-y", "runc"]).await
            }
            "pacman" => {
                Self::run_command_allow_failure("pacman", &["-S", "--noconfirm", "runc"]).await
            }
            "zypper" => {
                Self::run_command_allow_failure("zypper", &["--non-interactive", "install", "runc"])
                    .await
            }
            _ => false,
        };

        if !installed {
            return Err(AgentError::InternalError(
                "Failed to install OCI runtime (runc/crun)".to_string(),
            ));
        }

        info!("✓ OCI runtime installed");
        Ok(())
    }

    /// Ensure containerd is started and socket exists, and the current user
    /// can access the socket.
    async fn ensure_containerd_running(config: &AgentConfig) -> Result<(), AgentError> {
        let systemctl_output = tokio::process::Command::new("which")
            .arg("systemctl")
            .output()
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to check systemctl: {}", e)))?;
        let has_systemctl = systemctl_output.status.success();

        // Ensure the socket is group-accessible.
        // containerd defaults to root:root 0600 which blocks non-root users.
        if let Err(e) = Self::configure_containerd_socket_access(has_systemctl, config).await {
            warn!("Containerd socket access configuration failed: {}", e);
        }

        // If the socket already exists, skip the restart — it was likely
        // started by the deploy script or a previous boot.  Restarting
        // containerd while the agent itself is starting can cause race
        // conditions and rapid crash-loops.
        let socket_path = &config.containerd.socket_path;
        if socket_path.exists() {
            info!("✓ containerd socket already present");
        } else if has_systemctl {
            Self::run_command("systemctl", &["daemon-reload"], None).await?;
            Self::run_command("systemctl", &["restart", "containerd"], None).await?;
        } else {
            warn!("systemctl not available; containerd must be managed manually");
        }

        let mut attempts = 10;
        while attempts > 0 && !socket_path.exists() {
            attempts -= 1;
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        }

        if !socket_path.exists() {
            return Err(AgentError::InternalError(format!(
                "containerd socket is not available at {}",
                socket_path.display()
            )));
        }

        // Verify the current user can actually connect.
        if !is_root() {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            let meta = tokio::fs::metadata(socket_path).await.map_err(|e| {
                AgentError::InternalError(format!("Cannot stat containerd socket: {}", e))
            })?;
            let mode = meta.permissions().mode();
            let uid = meta.uid();
            if uid == 0 && (mode & 0o006) == 0 {
                return Err(AgentError::PermissionDenied(
                    "containerd socket is owned by root with no group/other access. \
                     Please add the agent user to the 'containerd' group and restart the agent, \
                     or run the agent as root."
                        .to_string(),
                ));
            }
        }

        info!("✓ containerd service/socket ready");
        Ok(())
    }

    /// Configure containerd so the socket is accessible by the current user.
    /// On Debian/Ubuntu the default install is root:root 0600.
    /// We create a "containerd" system group, add the user to it, and drop a
    /// systemd override so the socket is created with that group.
    /// Returns `Ok(())` on success, logs warnings on failure but does not
    /// hard-fail so that the chmod fallback in `ensure_containerd_running`
    /// can still run.
    async fn configure_containerd_socket_access(
        has_systemctl: bool,
        config: &AgentConfig,
    ) -> Result<(), AgentError> {
        if is_root() {
            return Ok(());
        }

        let username = std::env::var("USER").unwrap_or_else(|_| "unknown".to_string());

        // 1. Create the containerd system group if it doesn't exist.
        //    Note: Alpine's busybox groupadd does not support --system;
        //    we try with the flag first, then retry without it.
        let getent_output = tokio::process::Command::new("getent")
            .args(["group", "containerd"])
            .status()
            .await;
        let has_group = getent_output.map(|s| s.success()).unwrap_or(false);

        if !has_group {
            // getent may not exist on Alpine (busybox); double-check by
            // reading /etc/group directly.
            let group_exists = tokio::fs::read_to_string("/etc/group")
                .await
                .map(|contents| contents.lines().any(|line| line.starts_with("containerd:")))
                .unwrap_or(false);
            if !group_exists {
                let created =
                    Self::run_command_allow_failure("groupadd", &["--system", "containerd"]).await;
                if !created {
                    // Retry without --system (Alpine busybox compat).
                    let created_plain =
                        Self::run_command_allow_failure("groupadd", &["containerd"]).await;
                    if !created_plain {
                        warn!("Could not create containerd group (non-fatal)");
                    }
                }
            }
        }

        // 2. Add the current user to the group.
        // Validate username: must be alphanumeric + underscore/hyphen, no shell metacharacters.
        // Command::new prevents shell injection, but invalid usernames could cause
        // logical errors or pass as arguments to other programs.
        if !username
            .chars()
            .all(|c| c.is_alphanumeric() || c == '_' || c == '-')
        {
            warn!(
                "Invalid username '{}' for usermod — skipping group add",
                username
            );
        } else if let Err(e) =
            Self::run_command("usermod", &["-aG", "containerd", &username], None).await
        {
            warn!("Could not add user to containerd group (non-fatal): {}", e);
        }

        // 3. Create a systemd override so containerd creates the socket with
        //    group "containerd" and mode 0660.
        //    Skip entirely on non-systemd systems (e.g. Alpine with OpenRC).
        if has_systemctl && std::path::Path::new("/run/systemd/system").exists() {
            let override_dir = config
                .containerd
                .systemd_override_dir
                .to_string_lossy()
                .to_string();
            let override_file = format!("{}/override.conf", override_dir);

            // Only write if the override doesn't already exist.
            let exists = Path::new(&override_file).exists();
            if !exists {
                // Create the directory via sudo (needs elevated privileges).
                if let Err(e) = Self::run_command("mkdir", &["-p", &override_dir], None).await {
                    warn!(
                        "Could not create containerd override dir (non-fatal): {}",
                        e
                    );
                    return Ok(());
                }

                let socket_dir = config
                    .containerd
                    .socket_path
                    .parent()
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_else(|| "/run/containerd".to_string());
                let socket_file = config.containerd.socket_path.to_string_lossy().to_string();
                let content = format!(
                    "[Service]\n\
                    ExecStartPre=-/bin/chown root:containerd {}\n\
                    ExecStartPost=-/bin/chmod 660 {}\n",
                    socket_dir, socket_file
                );

                // Write to a user-writable temp location, then sudo-copy to
                // the protected systemd directory.
                let tmp = "/tmp/catalyst-containerd-override.tmp";
                if let Err(e) = tokio::fs::write(tmp, content).await.map_err(|e| {
                    AgentError::IoError(format!("Failed to write containerd override: {}", e))
                }) {
                    warn!(
                        "Could not write containerd override temp file (non-fatal): {}",
                        e
                    );
                    return Ok(());
                }

                if let Err(e) = Self::run_command("cp", &[tmp, &override_file], None).await {
                    warn!("Could not install containerd override (non-fatal): {}", e);
                    let _ = tokio::fs::remove_file(tmp).await;
                    return Ok(());
                }
                let _ = tokio::fs::remove_file(tmp).await;
            }
        }

        Ok(())
    }

    /// Ensure `ip` command is available
    async fn ensure_iproute(pkg_manager: &str) -> Result<(), AgentError> {
        let output = tokio::process::Command::new("which")
            .arg("ip")
            .output()
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to check ip: {}", e)))?;

        if output.status.success() {
            info!("✓ ip already installed");
            return Ok(());
        }

        warn!("ip command not found, installing iproute package...");

        match pkg_manager {
            "apk" => {
                Self::run_command("apk", &["add", "--no-cache", "iproute2"], None).await?;
            }
            "apt" => {
                Self::run_command("apt-get", &["update", "-qq"], None).await?;
                Self::run_command("apt-get", &["install", "-y", "-qq", "iproute2"], None).await?;
            }
            "yum" | "dnf" => {
                Self::run_command(pkg_manager, &["install", "-y", "iproute"], None).await?;
            }
            "pacman" => {
                Self::run_command("pacman", &["-S", "--noconfirm", "iproute2"], None).await?;
            }
            "zypper" => {
                Self::run_command(
                    "zypper",
                    &["--non-interactive", "install", "iproute2"],
                    None,
                )
                .await?;
            }
            _ => {
                warn!("Automatic installation not supported for {}", pkg_manager);
                return Err(AgentError::InternalError(format!(
                    "Please install iproute2 manually for {}",
                    pkg_manager
                )));
            }
        }

        info!("✓ ip installed");
        Ok(())
    }

    /// Ensure `iptables` is available (needed for port forwarding / NAT).
    async fn ensure_iptables(pkg_manager: &str) -> Result<(), AgentError> {
        let output = tokio::process::Command::new("which")
            .arg("iptables")
            .output()
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to check iptables: {}", e)))?;

        if output.status.success() {
            info!("✓ iptables already installed");
            return Ok(());
        }

        warn!("iptables not found, installing...");
        match pkg_manager {
            "apk" => {
                Self::run_command("apk", &["add", "--no-cache", "iptables"], None).await?;
            }
            "apt" => {
                Self::run_command("apt-get", &["update", "-qq"], None).await?;
                Self::run_command("apt-get", &["install", "-y", "-qq", "iptables"], None).await?;
            }
            "yum" | "dnf" => {
                Self::run_command(pkg_manager, &["install", "-y", "iptables"], None).await?;
            }
            "pacman" => {
                Self::run_command("pacman", &["-S", "--noconfirm", "iptables"], None).await?;
            }
            "zypper" => {
                Self::run_command(
                    "zypper",
                    &["--non-interactive", "install", "iptables"],
                    None,
                )
                .await?;
            }
            _ => {
                warn!("Automatic installation not supported for {}", pkg_manager);
                return Err(AgentError::InternalError(format!(
                    "Please install iptables manually for {}",
                    pkg_manager
                )));
            }
        }
        info!("✓ iptables installed");
        Ok(())
    }

    /// Ensure download/extract tools are available
    async fn ensure_download_tools(pkg_manager: &str) -> Result<(), AgentError> {
        let curl_output = tokio::process::Command::new("which")
            .arg("curl")
            .output()
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to check curl: {}", e)))?;
        let has_curl = curl_output.status.success();

        let tar_output = tokio::process::Command::new("which")
            .arg("tar")
            .output()
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to check tar: {}", e)))?;
        let has_tar = tar_output.status.success();

        let gzip_output = tokio::process::Command::new("which")
            .arg("gzip")
            .output()
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to check gzip: {}", e)))?;
        let has_gzip = gzip_output.status.success();

        if has_curl && has_tar && has_gzip {
            info!("✓ Download tools already installed");
            return Ok(());
        }

        warn!("Download tools missing, installing...");

        match pkg_manager {
            "apk" => {
                Self::run_command("apk", &["add", "--no-cache", "curl", "tar", "gzip"], None)
                    .await?;
            }
            "apt" => {
                Self::run_command("apt-get", &["update", "-qq"], None).await?;
                Self::run_command(
                    "apt-get",
                    &["install", "-y", "-qq", "curl", "tar", "gzip"],
                    None,
                )
                .await?;
            }
            "yum" | "dnf" => {
                Self::run_command(pkg_manager, &["install", "-y", "curl", "tar", "gzip"], None)
                    .await?;
            }
            "pacman" => {
                Self::run_command(
                    "pacman",
                    &["-S", "--noconfirm", "curl", "tar", "gzip"],
                    None,
                )
                .await?;
            }
            "zypper" => {
                Self::run_command(
                    "zypper",
                    &["--non-interactive", "install", "curl", "tar", "gzip"],
                    None,
                )
                .await?;
            }
            _ => {
                warn!("Automatic installation not supported for {}", pkg_manager);
                return Err(AgentError::InternalError(format!(
                    "Please install curl, tar, and gzip manually for {}",
                    pkg_manager
                )));
            }
        }

        info!("✓ Download tools installed");
        Ok(())
    }

    async fn sha256_file(path: &str) -> Result<String, AgentError> {
        use tokio::io::AsyncReadExt;
        let mut file = tokio::fs::File::open(path)
            .await
            .map_err(|e| AgentError::IoError(format!("Open {}: {}", path, e)))?;
        let mut hasher = Sha256::new();
        let mut buffer = [0u8; 8192];
        loop {
            let read = file
                .read(&mut buffer)
                .await
                .map_err(|e| AgentError::IoError(format!("Read {}: {}", path, e)))?;
            if read == 0 {
                break;
            }
            hasher.update(&buffer[..read]);
        }
        let result = hasher.finalize();
        let mut hex = String::with_capacity(result.len() * 2);
        for b in result.iter() {
            use std::fmt::Write;
            let _ = write!(&mut hex, "{:02x}", b);
        }
        Ok(hex)
    }

    #[cfg(test)]
    fn extract_sha256_hex(text: &str) -> Option<String> {
        for raw in text.split_whitespace() {
            let token = raw.trim_matches(|c: char| c == '=' || c == '(' || c == ')');
            if token.len() == 64 && token.chars().all(|c| c.is_ascii_hexdigit()) {
                return Some(token.to_ascii_lowercase());
            }
        }
        None
    }

    fn expected_cni_plugins_sha256(version: &str, arch: &str) -> Option<&'static str> {
        // Pinned checksums for the CNI plugins tarball. Keep in sync with the version in
        // ensure_cni_plugins().
        match (version, arch) {
            // Values are from the upstream GitHub release artifacts.
            ("v1.9.0", "amd64") => {
                Some("58c037b23b0792b91c1a464f3c5d6d2d124ea74df761911c2c5ec8c714e5432d")
            }
            ("v1.9.0", "arm64") => {
                Some("259604308a06b35957f5203771358fbb9e89d09579b65b3e50551ffefc536d63")
            }
            _ => None,
        }
    }

    /// Ensure required CNI plugin binaries are installed
    async fn ensure_cni_plugins(pkg_manager: &str, config: &AgentConfig) -> Result<(), AgentError> {
        if Self::has_required_cni_plugins_with(config) {
            info!("✓ Required CNI plugins already installed");
            return Ok(());
        }

        warn!("CNI plugins missing, installing...");
        Self::ensure_download_tools(pkg_manager).await?;

        let packaged_install = match pkg_manager {
            "apt" => {
                let _ = Self::run_command_allow_failure("apt-get", &["update", "-qq"]).await;
                Self::run_command_allow_failure(
                    "apt-get",
                    &["install", "-y", "-qq", "containernetworking-plugins"],
                )
                .await
            }
            "apk" => {
                Self::run_command_allow_failure("apk", &["add", "--no-cache", "cni-plugins"]).await
            }
            "yum" | "dnf" => {
                Self::run_command_allow_failure(
                    pkg_manager,
                    &["install", "-y", "containernetworking-plugins"],
                )
                .await
            }
            "pacman" => {
                Self::run_command_allow_failure("pacman", &["-S", "--noconfirm", "cni-plugins"])
                    .await
            }
            "zypper" => {
                Self::run_command_allow_failure(
                    "zypper",
                    &["--non-interactive", "install", "cni-plugins"],
                )
                .await
            }
            _ => false,
        };

        if packaged_install && Self::has_required_cni_plugins_with(config) {
            info!("✓ Required CNI plugins installed via package manager");
            return Ok(());
        }

        let arch = match std::env::consts::ARCH {
            "x86_64" => "amd64",
            "aarch64" => "arm64",
            other => {
                return Err(AgentError::InternalError(format!(
                    "Unsupported architecture for CNI plugin install: {}",
                    other
                )));
            }
        };
        let version = "v1.9.0";
        let url = format!(
            "https://github.com/containernetworking/plugins/releases/download/{}/cni-plugins-linux-{}-{}.tgz",
            version, arch, version
        );

        let cni_bin_dir = config.containerd.cni_bin_dir.to_string_lossy().to_string();
        tokio::fs::create_dir_all(&*cni_bin_dir)
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to create {}: {}", cni_bin_dir, e)))?;
        // Only a pinned checksum is a trust anchor; a checksum fetched from the
        // same origin as the payload proves nothing. Refuse to install an
        // unverified archive.
        let expected_sha256 = Self::expected_cni_plugins_sha256(version, arch)
            .ok_or_else(|| {
                AgentError::InstallationError(format!(
                    "No pinned CNI plugins checksum for {}/{}; refusing unpinned download",
                    version, arch
                ))
            })?
            .to_string();
        let temp_dir = PrivateTempDir::create(&config.server.data_dir, "cni-download")?;
        let archive_path = temp_dir.path.join("cni-plugins.tgz");
        let archive_path = archive_path.to_string_lossy().to_string();
        Self::run_command(
            "curl",
            &[
                "--fail",
                "--silent",
                "--show-error",
                "--location",
                "--output",
                &archive_path,
                &url,
            ],
            None,
        )
        .await?;

        // Verify download integrity before extracting as root.
        let actual_sha256 = Self::sha256_file(&archive_path).await?;
        if actual_sha256 != expected_sha256.to_ascii_lowercase() {
            return Err(AgentError::InstallationError(format!(
                "CNI plugins checksum mismatch: expected {}, got {}",
                expected_sha256, actual_sha256
            )));
        }

        Self::run_command(
            "tar",
            &["-xz", "-C", &cni_bin_dir, "-f", &archive_path],
            None,
        )
        .await?;
        drop(temp_dir);

        if !Self::has_required_cni_plugins_with(config) {
            return Err(AgentError::InternalError(
                "CNI plugins installation completed but required binaries are still missing"
                    .to_string(),
            ));
        }

        info!("✓ Required CNI plugins installed");
        Ok(())
    }

    fn has_required_cni_plugins_with(config: &AgentConfig) -> bool {
        let configured = config.containerd.cni_bin_dir.to_string_lossy().to_string();
        // Check the configured dir first, then standard fallbacks
        let mut dirs: Vec<&str> = vec![&configured];
        dirs.extend_from_slice(&["/usr/libexec/cni", "/usr/lib/cni"]);
        // We need owned strings for the first entry, so use a different approach
        Self::has_required_cni_plugins_check_paths(&[
            config.containerd.cni_bin_dir.clone(),
            PathBuf::from("/usr/libexec/cni"),
            PathBuf::from("/usr/lib/cni"),
        ])
    }

    fn has_required_cni_plugins_check_paths(dirs: &[PathBuf]) -> bool {
        // ponytail: portmap CNI plugin not used; manual iptables DNAT + explicit cleanup
        // (see cni_network.rs teardown_port_forward_rules for the matching -D deletion).
        const REQUIRED: [&str; 3] = ["bridge", "host-local", "macvlan"];

        for dir in dirs {
            let has_all = REQUIRED.iter().all(|name| dir.join(name).exists());
            if has_all {
                return true;
            }
        }
        false
    }

    /// Setup CNI networking with macvlan and host-local IPAM (static IPs).
    /// Re-detects host network parameters on every startup. If the existing
    /// CNI config differs from the currently detected network, a warning is
    /// logged but the config is NOT overwritten — overwriting a network
    /// config while containers are using it would break their connectivity.
    async fn setup_cni_static_networking(config: &AgentConfig) -> Result<(), AgentError> {
        let cni_dir = &config.containerd.cni_dir;

        // Create CNI directory if it doesn't exist
        tokio::fs::create_dir_all(cni_dir)
            .await
            .map_err(|e| AgentError::IoError(format!("Failed to create CNI dir: {}", e)))?;

        let networks = if config.networking.networks.is_empty() {
            vec![CniNetworkConfig {
                name: "mc-lan-static".to_string(),
                interface: None,
                cidr: None,
                gateway: None,
                range_start: None,
                range_end: None,
            }]
        } else {
            config.networking.networks.clone()
        };

        for network in networks {
            let cni_config_path = cni_dir.join(format!("{}.conflist", network.name));
            let existing_config = if cni_config_path.exists() {
                match tokio::fs::read_to_string(&cni_config_path).await {
                    Ok(raw) => serde_json::from_str::<serde_json::Value>(&raw).ok(),
                    Err(_) => None,
                }
            } else {
                None
            };

            let interface = if let Some(value) = network.interface {
                value
            } else {
                let detected = net_utils::detect_network_interface_sync()?;
                info!("Detected network interface: {}", detected);
                detected
            };

            let cidr = match network.cidr.as_ref() {
                Some(value) => net_utils::normalize_cidr_ipv4(value)?,
                None => net_utils::detect_interface_cidr_sync(&interface)?,
            };
            let (default_start, default_end) = net_utils::cidr_usable_range_ipv4(&cidr)?;
            let range_start = network.range_start.clone().unwrap_or(default_start);
            let range_end = network.range_end.clone().unwrap_or(default_end);
            let gateway = match network.gateway.as_ref() {
                Some(value) => value.clone(),
                None => net_utils::detect_default_gateway_sync()?,
            };

            // Build the new config JSON.
            let route_dst = if cidr.contains(':') {
                "::/0"
            } else {
                "0.0.0.0/0"
            };
            let new_config = serde_json::json!({
                "cniVersion": "1.0.0",
                "name": network.name,
                "plugins": [{
                    "type": "macvlan",
                    "master": interface,
                    "mode": "bridge",
                    "ipam": {
                        "type": "host-local",
                        "ranges": [[{
                            "subnet": cidr,
                            "rangeStart": range_start,
                            "rangeEnd": range_end,
                            "gateway": gateway
                        }]],
                        "routes": [{"dst": route_dst}]
                    }
                }]
            });

            // If a config already exists, validate it against the current
            // detected network before overwriting.
            if let Some(ref existing) = existing_config {
                let existing_iface = existing
                    .pointer("/plugins/0/master")
                    .and_then(|v| v.as_str());
                let existing_subnet = existing
                    .pointer("/plugins/0/ipam/ranges/0/0/subnet")
                    .and_then(|v| v.as_str());
                let existing_gateway = existing
                    .pointer("/plugins/0/ipam/ranges/0/0/gateway")
                    .and_then(|v| v.as_str());

                if existing_iface != Some(&interface)
                    || existing_subnet != Some(&cidr)
                    || existing_gateway != Some(&gateway)
                {
                    warn!(
                        "Host network changed for '{}' (iface: {:?}→{}, subnet: {:?}→{}, gateway: {:?}→{}). \"
                        Existing CNI config at {} was NOT overwritten to avoid breaking running containers. \"
                        Restart the agent with no running containers, or recreate the network, to apply the new configuration.",
                        network.name,
                        existing_iface, interface,
                        existing_subnet, cidr,
                        existing_gateway, gateway,
                        cni_config_path.display()
                    );
                    continue;
                }

                info!(
                    "CNI config for '{}' matches current host network — no update needed",
                    network.name
                );
                continue;
            }

            let config_str = serde_json::to_string_pretty(&new_config)?;
            tokio::fs::write(&cni_config_path, config_str)
                .await
                .map_err(|e| AgentError::IoError(format!("Failed to write CNI config: {}", e)))?;
            info!(
                "✓ Created CNI static network configuration at {}",
                cni_config_path.display()
            );
        }

        Ok(())
    }

    /// Helper to run a command and check for errors
    /// Run a command that may need elevated privileges.
    /// Automatically prefixes with `sudo -S` when not root.
    async fn run_command(cmd: &str, args: &[&str], _stdin: Option<&str>) -> Result<(), AgentError> {
        let sudo_pw = get_sudo_password()?;

        let mut command = if sudo_pw.is_some() {
            let mut c = crate::command_utils::hardened_tokio_command("sudo");
            c.args(["-S", "-p", ""]);
            c.arg(cmd);
            c.args(args);
            c
        } else {
            let mut c = crate::command_utils::hardened_tokio_command(cmd);
            c.args(args);
            c
        };

        command.stdin(std::process::Stdio::piped());

        let mut child = command
            .spawn()
            .map_err(|e| AgentError::IoError(format!("Failed to run {}: {}", cmd, e)))?;

        // Feed the sudo password via stdin before waiting.
        if let Some(ref pw) = sudo_pw
            && let Some(mut handle) = child.stdin.take()
        {
            let _ = handle
                .write_all(format!("{}\n", pw.as_str()).as_bytes())
                .await;
        }

        let output = tokio::time::timeout(
            std::time::Duration::from_secs(300),
            child.wait_with_output(),
        )
        .await
        .map_err(|_| AgentError::IoError(format!("Command {} timed out after 5 minutes", cmd)))?
        .map_err(|e| AgentError::IoError(format!("Failed to run {}: {}", cmd, e)))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            error!("Command failed: {} {}\n{}", cmd, args.join(" "), stderr);
            return Err(AgentError::IoError(format!("Command failed: {}", stderr)));
        }

        Ok(())
    }

    async fn run_command_allow_failure(cmd: &str, args: &[&str]) -> bool {
        let sudo_pw = get_sudo_password().ok().flatten();

        let mut command = if sudo_pw.is_some() {
            let mut c = crate::command_utils::hardened_tokio_command("sudo");
            c.args(["-S", "-p", ""]);
            c.arg(cmd);
            c.args(args);
            c
        } else {
            let mut c = crate::command_utils::hardened_tokio_command(cmd);
            c.args(args);
            c
        };

        command.stdin(std::process::Stdio::piped());

        let mut child = match command.spawn() {
            Ok(c) => c,
            Err(_) => return false,
        };

        if let Some(ref pw) = sudo_pw
            && let Some(mut handle) = child.stdin.take()
        {
            let _ = handle
                .write_all(format!("{}\n", pw.as_str()).as_bytes())
                .await;
        }

        match tokio::time::timeout(
            std::time::Duration::from_secs(300),
            child.wait_with_output(),
        )
        .await
        {
            Ok(Ok(output)) => output.status.success(),
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_sha256_hex_from_checksum_formats() {
        let hex = "58c037b23b0792b91c1a464f3c5d6d2d124ea74df761911c2c5ec8c714e5432d";
        assert_eq!(
            SystemSetup::extract_sha256_hex(&format!("{hex}  cni.tgz")),
            Some(hex.to_string())
        );
        assert_eq!(
            SystemSetup::extract_sha256_hex(&format!("SHA256 (cni.tgz) = {}", hex.to_uppercase())),
            Some(hex.to_string())
        );
        assert_eq!(SystemSetup::extract_sha256_hex("not a checksum"), None);
    }

    #[test]
    fn pins_expected_cni_plugin_checksums() {
        assert_eq!(
            SystemSetup::expected_cni_plugins_sha256("v1.9.0", "amd64"),
            Some("58c037b23b0792b91c1a464f3c5d6d2d124ea74df761911c2c5ec8c714e5432d")
        );
        assert_eq!(
            SystemSetup::expected_cni_plugins_sha256("v1.9.0", "arm64"),
            Some("259604308a06b35957f5203771358fbb9e89d09579b65b3e50551ffefc536d63")
        );
        assert_eq!(
            SystemSetup::expected_cni_plugins_sha256("v0.0.0", "amd64"),
            None
        );
        assert_eq!(
            SystemSetup::expected_cni_plugins_sha256("v1.9.0", "riscv64"),
            None
        );
    }

    #[test]
    fn checks_required_cni_plugins_across_directories() {
        let empty = tempfile::tempdir().unwrap();
        assert!(!SystemSetup::has_required_cni_plugins_check_paths(&[empty
            .path()
            .to_path_buf()]));

        let partial = tempfile::tempdir().unwrap();
        std::fs::write(partial.path().join("bridge"), b"").unwrap();
        std::fs::write(partial.path().join("host-local"), b"").unwrap();
        assert!(!SystemSetup::has_required_cni_plugins_check_paths(&[
            partial.path().to_path_buf()
        ]));

        let complete = tempfile::tempdir().unwrap();
        for name in ["bridge", "host-local", "macvlan"] {
            std::fs::write(complete.path().join(name), b"").unwrap();
        }
        assert!(SystemSetup::has_required_cni_plugins_check_paths(&[
            empty.path().to_path_buf(),
            complete.path().to_path_buf(),
        ]));
        assert!(SystemSetup::has_required_cni_plugins_check_paths(&[
            complete.path().to_path_buf()
        ]));
    }

    #[tokio::test]
    async fn sha256_file_hashes_file_contents() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("payload.txt");
        tokio::fs::write(&file, b"abc").await.unwrap();
        let digest = SystemSetup::sha256_file(file.to_string_lossy().as_ref())
            .await
            .unwrap();
        assert_eq!(
            digest,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}

#[cfg(test)]
mod private_temp_dir_tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn private_temp_dir_is_0700_unique_and_removed_on_drop() {
        use std::os::unix::fs::PermissionsExt;
        let base = tempfile::tempdir().unwrap();
        let path = {
            let dir = PrivateTempDir::create(base.path(), "cni-download").unwrap();
            let path = dir.path.clone();
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700, "temp dir must be private");
            assert!(path.starts_with(base.path()));
            path
        };
        assert!(!path.exists(), "temp dir must be removed on drop");
    }
}
