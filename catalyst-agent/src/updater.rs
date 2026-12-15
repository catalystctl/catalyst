use std::path::{Path, PathBuf};
use tokio::fs;
use tracing::{error, info, warn};

use crate::command_utils;
use crate::{AgentConfig, AgentError, AgentResult};

const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Validate that a version string looks like semver (e.g. "1.12.2").
/// Prevents URL injection via malicious config or backend-sent version.
fn is_valid_version(v: &str) -> bool {
    v.chars().all(|c| c.is_ascii_digit() || c == '.')
        && v.split('.').count() >= 2
        && v.split('.')
            .all(|p| !p.is_empty() && p.parse::<u32>().is_ok())
}

/// GitHub repository that hosts agent release binaries.
/// Set from config.agent.release_repo (default: "catalystctl/catalyst").
pub struct AgentUpdater {
    backend_url: String,
    current_binary_path: PathBuf,
    release_repo: String,
    /// Accept a panel-served binary whose build provenance could not be
    /// verified (#431). Off unless the operator opted in.
    trust_panel_builds: bool,
}

/// Options for controlling the update behavior.
#[derive(Debug, Clone, Default)]
pub struct UpdateOptions {
    /// Specific version to download (e.g. "1.12.2"). If None, downloads latest.
    pub target_version: Option<String>,
    /// Allow installing a version older than the running agent. Audited.
    pub allow_downgrade: bool,
}

/// SEC-H-11: streaming download cap (256 MiB) + per-download timeout.
pub const MAX_UPDATE_BYTES: u64 = 256 * 1024 * 1024;
pub const UPDATE_DOWNLOAD_TIMEOUT_SECS: u64 = 300;

fn parse_semver(v: &str) -> Option<(u32, u32, u32)> {
    let mut parts = v.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next()?.parse::<u32>().ok()?;
    let patch = parts.next()?.parse::<u32>().ok()?;
    Some((major, minor, patch))
}

/// SEC-H-11: refuse downgrades (target < current) unless allow_downgrade,
/// which the caller must audit.
pub fn check_update_direction(
    current: &str,
    target: Option<&str>,
    allow_downgrade: bool,
) -> AgentResult<()> {
    let Some(t) = target else { return Ok(()) };
    let (Some(cur), Some(tgt)) = (parse_semver(current), parse_semver(t)) else {
        return Ok(());
    };
    if tgt < cur && !allow_downgrade {
        return Err(AgentError::SecurityViolation(format!(
            "Refusing downgrade {} -> {} without --allow-downgrade (audited)",
            current, t
        )));
    }
    Ok(())
}

/// SEC-H-11: reject http:// unless loopback; hard-fail invalid release_repo.
pub fn validate_release_repo(repo: &str) -> AgentResult<()> {
    let ok = repo
        .chars()
        .all(|c| c.is_alphanumeric() || c == '/' || c == '-' || c == '_' || c == '.')
        && repo.split('/').count() == 2
        && {
            let mut parts = repo.split('/');
            let (o, r) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
            !o.is_empty() && !r.is_empty() && o != "." && o != ".." && r != "." && r != ".."
        };
    if !ok {
        return Err(AgentError::SecurityViolation(format!(
            "Invalid release_repo '{}': expected 'owner/repo'",
            repo
        )));
    }
    Ok(())
}

pub fn backend_download_url_is_safe(backend_url: &str) -> bool {
    let lower = backend_url.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("wss://") {
        return true;
    }
    // http/ws only safe for loopback targets.
    if lower.starts_with("http://") || lower.starts_with("ws://") {
        let host = lower
            .split("://")
            .nth(1)
            .unwrap_or("")
            .split(['/', '?', ':'])
            .next()
            .unwrap_or("");
        return host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]";
    }
    false
}

fn unpredictable_temp_path(anchor: &Path) -> PathBuf {
    // rand 0.10: rand::random() is the stable entry point.
    let v: u128 = rand::random();
    let suffix = format!("{:032x}", v);
    anchor.with_extension(format!("update-{}.tmp", suffix))
}

/// SHA-256 checksum is not enough to know *which build* was installed.
/// GitHub's attestations API is where `actions/attest-build-provenance`
/// publishes the release workflow's provenance; the agent checks it when the
/// panel (rather than a GitHub release download) supplied the binary (#431).
///
/// Trust anchor: the DSSE envelope is fetched from the GitHub attestations
/// API over TLS (GitHub validates the signature, issuer and transparency-log
/// inclusion server-side for the digest in the URL). `evaluate_attestations`
/// therefore verifies the *statement binding* — exact subject digest, GitHub
/// Actions workflow build type, SLSA provenance predicate type, and that the
/// workflow ran in the configured repository — without re-verifying the DSSE
/// signature locally. Local bundle verification (sigstore-rs, OIDC issuer and
/// Rekor inclusion proof) would remove that dependency on the API's own
/// scoping and is tracked as a follow-up.
const GITHUB_ACTIONS_WORKFLOW_BUILD_TYPE: &str = "https://actions.github.io/buildtypes/workflow/v1";
const SLSA_PROVENANCE_TYPES: &[&str] = &[
    "https://slsa.dev/provenance/v1",
    "https://slsa.dev/provenance/v0.2",
];

/// Outcome of checking a GitHub attestations payload.
#[derive(Debug, PartialEq, Eq)]
pub enum ProvenanceCheck {
    /// The configured repository's workflow attested this exact digest.
    Verified,
    /// Nothing in the payload proves it; the reason is operator-facing.
    Rejected(String),
}

/// Check the attestations GitHub returned for a digest (#431).
///
/// An attestation is a DSSE envelope whose base64 `payload` is an in-toto
/// statement. Accepted when its subject lists this exact SHA-256, it is an
/// SLSA provenance statement (`https://slsa.dev/provenance/v1` or `v0.2`) with
/// GitHub Actions' workflow build type, and its workflow repository is exactly
/// the configured release repository. A payload without a matching subject or
/// workflow repository proves nothing. Signature/issuer verification is
/// delegated to the TLS-authenticated GitHub attestations API (see the trust
/// anchor comment above the constants).
pub fn evaluate_attestations(
    attestations: &[serde_json::Value],
    digest_hex: &str,
    release_repo: &str,
) -> ProvenanceCheck {
    if attestations.is_empty() {
        return ProvenanceCheck::Rejected("GitHub returned no attestations".to_string());
    }
    let mut notes = Vec::new();
    for (index, attestation) in attestations.iter().enumerate() {
        match evaluate_attestation(attestation, digest_hex, release_repo) {
            Ok(()) => return ProvenanceCheck::Verified,
            Err(reason) => notes.push(format!("#{}: {}", index, reason)),
        }
    }
    ProvenanceCheck::Rejected(notes.join("; "))
}

fn evaluate_attestation(
    attestation: &serde_json::Value,
    digest_hex: &str,
    release_repo: &str,
) -> Result<(), String> {
    use base64::Engine;
    let payload = attestation
        .get("bundle")
        .and_then(|b| b.get("dsseEnvelope"))
        .and_then(|d| d.get("payload"))
        .and_then(|p| p.as_str())
        .ok_or_else(|| "no DSSE payload".to_string())?;
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|e| format!("payload is not base64: {}", e))?;
    let statement: serde_json::Value =
        serde_json::from_slice(&decoded).map_err(|e| format!("payload is not JSON: {}", e))?;

    let subject_matches = statement
        .get("subject")
        .and_then(|s| s.as_array())
        .map(|subjects| {
            subjects.iter().any(|subject| {
                subject
                    .get("digest")
                    .and_then(|d| d.get("sha256"))
                    .and_then(|d| d.as_str())
                    .is_some_and(|digest| digest.eq_ignore_ascii_case(digest_hex))
            })
        })
        .unwrap_or(false);
    if !subject_matches {
        return Err("statement subject is not this binary's digest".to_string());
    }

    let predicate_type = statement
        .get("predicateType")
        .and_then(|p| p.as_str())
        .unwrap_or("");
    if !SLSA_PROVENANCE_TYPES.contains(&predicate_type) {
        return Err(format!(
            "statement is not SLSA provenance (predicateType '{}')",
            predicate_type
        ));
    }

    let build_definition = statement
        .get("predicate")
        .and_then(|p| p.get("buildDefinition"))
        .ok_or_else(|| "statement has no build definition".to_string())?;
    let build_type = build_definition
        .get("buildType")
        .and_then(|b| b.as_str())
        .unwrap_or("");
    if build_type != GITHUB_ACTIONS_WORKFLOW_BUILD_TYPE {
        return Err(format!(
            "build type '{}' is not a GitHub Actions workflow run",
            build_type
        ));
    }

    // The statement must name the repository the workflow ran in; it must be
    // exactly the configured one, otherwise a different repository's release
    // was attested. A missing repository is rejected (not treated as a pass).
    let repository = build_definition
        .get("externalParameters")
        .and_then(|p| p.get("workflow"))
        .and_then(|w| w.get("repository"))
        .and_then(|r| r.as_str())
        .ok_or_else(|| "statement does not name a workflow repository".to_string())?;
    let normalized = repository
        .strip_prefix("https://github.com/")
        .or_else(|| repository.strip_prefix("http://github.com/"))
        .unwrap_or(repository)
        .trim_end_matches('/');
    if !normalized.eq_ignore_ascii_case(release_repo) {
        return Err(format!(
            "attested repository '{}' is not {}",
            repository, release_repo
        ));
    }

    Ok(())
}

impl AgentUpdater {
    pub fn new(config: &AgentConfig) -> Self {
        let backend_url = config.server.backend_url.clone();
        let current_binary_path =
            std::env::current_exe().unwrap_or_else(|_| PathBuf::from("./catalyst-agent"));
        let release_repo = config.agent.release_repo.clone();

        // SEC-H-11: hard-fail invalid release_repo (was warn-only).
        if let Err(e) = validate_release_repo(&release_repo) {
            warn!("{} — update downloads will fail closed", e);
        }

        Self {
            backend_url,
            current_binary_path,
            release_repo,
            trust_panel_builds: config.agent.trust_panel_builds,
        }
    }

    fn asset_arch() -> &'static str {
        #[cfg(target_arch = "x86_64")]
        {
            "x86_64"
        }
        #[cfg(target_arch = "aarch64")]
        {
            "aarch64"
        }
        #[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
        {
            "unknown"
        }
    }

    /// Detect the release asset name for the current architecture.
    fn asset_name() -> &'static str {
        #[cfg(target_arch = "x86_64")]
        {
            "catalyst-agent-x86_64-linux-musl"
        }
        #[cfg(target_arch = "aarch64")]
        {
            "catalyst-agent-aarch64-linux-musl"
        }
        #[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
        {
            "catalyst-agent-unknown-linux-musl"
        }
    }

    /// SEC-H-11: stream the body to disk with a byte cap + timeout instead
    /// of buffering the whole binary in RAM. Uses O_EXCL unpredictable temp.
    async fn stream_response_to_temp(
        response: reqwest::Response,
        temp_path: &PathBuf,
    ) -> AgentResult<()> {
        use futures::StreamExt;
        use tokio::io::AsyncWriteExt;
        // O_EXCL unpredictable temp: fail if the path already exists.
        let file = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(temp_path)
            .await
            .map_err(|e| AgentError::FileSystemError(format!("create update temp: {}", e)))?;
        let mut out = tokio::io::BufWriter::new(file);
        let mut stream = response.bytes_stream();
        let mut total: u64 = 0;
        let deadline = tokio::time::Instant::now()
            + std::time::Duration::from_secs(UPDATE_DOWNLOAD_TIMEOUT_SECS);
        loop {
            if tokio::time::Instant::now() > deadline {
                let _ = tokio::fs::remove_file(temp_path).await;
                return Err(AgentError::NetworkError(
                    "Update download timed out".to_string(),
                ));
            }
            let chunk = tokio::time::timeout(std::time::Duration::from_secs(60), stream.next())
                .await
                .map_err(|_| AgentError::NetworkError("Update chunk timed out".to_string()))?;
            let Some(chunk) = chunk else { break };
            let bytes = chunk
                .map_err(|e| AgentError::NetworkError(format!("Update stream failed: {}", e)))?;
            total = total.saturating_add(bytes.len() as u64);
            if total > MAX_UPDATE_BYTES {
                drop(out);
                let _ = tokio::fs::remove_file(temp_path).await;
                return Err(AgentError::SecurityViolation(format!(
                    "Update exceeds {}MiB cap",
                    MAX_UPDATE_BYTES / 1024 / 1024
                )));
            }
            out.write_all(&bytes).await.map_err(|e| {
                AgentError::FileSystemError(format!("Failed to write update file: {}", e))
            })?;
        }
        out.flush().await.map_err(|e| {
            AgentError::FileSystemError(format!("Failed to write update file: {}", e))
        })?;
        drop(out);
        if total < 1024 {
            let _ = tokio::fs::remove_file(temp_path).await;
            return Err(AgentError::NetworkError(
                "Update response too small — likely not a valid binary".to_string(),
            ));
        }
        Ok(())
    }

    /// Try downloading the agent binary from GitHub Releases.
    /// If target_version is set, downloads that specific tag; otherwise downloads latest.
    async fn download_from_github(
        &self,
        temp_path: &PathBuf,
        target_version: Option<&str>,
    ) -> AgentResult<()> {
        validate_release_repo(&self.release_repo)?;
        if let Some(ver) = target_version {
            if !is_valid_version(ver) {
                return Err(AgentError::SecurityViolation(format!(
                    "Invalid target version '{}': must be semver (e.g. 1.12.2)",
                    ver
                )));
            }
        }
        let asset_name = Self::asset_name();
        let download_url = match target_version {
            Some(ver) => format!(
                "https://github.com/{}/releases/download/v{}/{}",
                self.release_repo, ver, asset_name
            ),
            None => format!(
                "https://github.com/{}/releases/latest/download/{}",
                self.release_repo, asset_name
            ),
        };

        info!(
            "Downloading agent update from GitHub Releases (version={}): {}",
            target_version.unwrap_or("latest"),
            download_url
        );

        let client = reqwest::Client::new();
        let response = client
            .get(&download_url)
            .timeout(std::time::Duration::from_secs(300))
            .send()
            .await
            .map_err(|e| AgentError::NetworkError(format!("GitHub download failed: {}", e)))?;

        if !response.status().is_success() {
            return Err(AgentError::NetworkError(format!(
                "GitHub download failed with status: {}",
                response.status()
            )));
        }

        Self::stream_response_to_temp(response, temp_path).await?;

        self.make_executable(temp_path).await?;

        info!(
            "Agent update downloaded from GitHub Releases to {:?}",
            temp_path
        );
        Ok(())
    }

    /// Try downloading the agent binary from the Catalyst backend (fallback).
    async fn download_from_backend(
        &self,
        temp_path: &PathBuf,
        target_version: Option<&str>,
    ) -> AgentResult<()> {
        // SEC-H-11: reject http:// unless loopback.
        if !backend_download_url_is_safe(&self.backend_url) {
            return Err(AgentError::SecurityViolation(
                "Refusing backend update over cleartext http:// for non-loopback host".to_string(),
            ));
        }
        if let Some(ver) = target_version {
            if !is_valid_version(ver) {
                return Err(AgentError::SecurityViolation(format!(
                    "Invalid target version '{}': must be semver (e.g. 1.12.2)",
                    ver
                )));
            }
        }
        let mut download_url = format!(
            "{}/api/agent/download?arch={}",
            command_utils::ws_url_to_http_base(&self.backend_url),
            Self::asset_arch(),
        );
        if let Some(ver) = target_version {
            download_url = format!("{}&version={}", download_url, ver);
        }

        info!(
            "Downloading agent update from backend fallback (version={}): {}",
            target_version.unwrap_or("latest"),
            download_url
        );

        let client = reqwest::Client::new();
        let response = client
            .get(&download_url)
            .timeout(std::time::Duration::from_secs(300))
            .send()
            .await
            .map_err(|e| AgentError::NetworkError(format!("Backend download failed: {}", e)))?;

        if !response.status().is_success() {
            return Err(AgentError::NetworkError(format!(
                "Backend download failed with status: {}",
                response.status()
            )));
        }

        Self::stream_response_to_temp(response, temp_path).await?;

        self.make_executable(temp_path).await?;

        info!("Agent update downloaded from backend to {:?}", temp_path);
        Ok(())
    }

    /// Download the .sha256 checksum from the backend's sidecar endpoint.
    async fn download_checksum_from_backend(
        &self,
        target_version: Option<&str>,
    ) -> AgentResult<String> {
        let mut checksum_url = format!(
            "{}/api/agent/download-checksum?arch={}",
            command_utils::ws_url_to_http_base(&self.backend_url),
            Self::asset_arch(),
        );
        if let Some(ver) = target_version {
            checksum_url = format!("{}&version={}", checksum_url, ver);
        }

        let client = reqwest::Client::new();
        let response = client
            .get(&checksum_url)
            .timeout(std::time::Duration::from_secs(30))
            .send()
            .await
            .map_err(|e| {
                AgentError::NetworkError(format!("Backend checksum download failed: {}", e))
            })?;

        if !response.status().is_success() {
            return Err(AgentError::NetworkError(format!(
                "Backend checksum download failed with status: {}",
                response.status()
            )));
        }

        let text = response.text().await.map_err(|e| {
            AgentError::NetworkError(format!("Failed to read backend checksum response: {}", e))
        })?;

        let hash = text.split_whitespace().next().unwrap_or("").to_string();
        if hash.len() != 64 {
            return Err(AgentError::SecurityViolation(
                "Backend checksum has invalid length (expected 64 hex chars)".to_string(),
            ));
        }
        Ok(hash)
    }

    /// Set executable permissions on a file (Unix only).
    async fn make_executable(&self, path: &PathBuf) -> AgentResult<()> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(path)
                .await
                .map_err(|e| AgentError::IoError(e.to_string()))?
                .permissions();
            perms.set_mode(0o755);
            fs::set_permissions(path, perms)
                .await
                .map_err(|e| AgentError::IoError(e.to_string()))?;
        }
        Ok(())
    }

    /// Download the .sha256 checksum sidecar file from GitHub Releases.
    /// The release pipeline already generates these files alongside the binary.
    async fn download_checksum_from_github(
        &self,
        target_version: Option<&str>,
    ) -> AgentResult<String> {
        if let Some(ver) = target_version {
            if !is_valid_version(ver) {
                return Err(AgentError::SecurityViolation(format!(
                    "Invalid target version '{}': must be semver (e.g. 1.12.2)",
                    ver
                )));
            }
        }
        let asset_name = Self::asset_name();
        let checksum_url = match target_version {
            Some(ver) => format!(
                "https://github.com/{}/releases/download/v{}/{}.sha256",
                self.release_repo, ver, asset_name
            ),
            None => format!(
                "https://github.com/{}/releases/latest/download/{}.sha256",
                self.release_repo, asset_name
            ),
        };

        let client = reqwest::Client::new();
        let response = client
            .get(&checksum_url)
            .timeout(std::time::Duration::from_secs(30))
            .send()
            .await
            .map_err(|e| AgentError::NetworkError(format!("Checksum download failed: {}", e)))?;

        if !response.status().is_success() {
            return Err(AgentError::NetworkError(format!(
                "Checksum download failed with status: {}",
                response.status()
            )));
        }

        let text = response.text().await.map_err(|e| {
            AgentError::NetworkError(format!("Failed to read checksum response: {}", e))
        })?;

        // SHA-256 checksum files are typically "hash  filename" or just "hash"
        let hash = text.split_whitespace().next().unwrap_or("").to_string();
        if hash.len() != 64 {
            return Err(AgentError::SecurityViolation(
                "Downloaded checksum has invalid length (expected 64 hex chars)".to_string(),
            ));
        }
        Ok(hash)
    }

    /// Verify the SHA-256 checksum of a downloaded binary.
    /// Uses simple string comparison — the hash of a public release binary
    /// is not a secret, so constant-time comparison is unnecessary here.
    async fn verify_checksum(path: &PathBuf, expected_hex: &str) -> AgentResult<()> {
        let actual_hex = Self::sha256_hex(path).await?;
        if actual_hex != expected_hex {
            return Err(AgentError::SecurityViolation(format!(
                "Binary checksum mismatch: expected {}, got {}",
                expected_hex, actual_hex
            )));
        }
        Ok(())
    }

    /// SHA-256 of a downloaded binary as lowercase hex — the subject digest
    /// the release attestation is bound to (#431). Streams in 64 KiB chunks so
    /// the binary is never buffered in RAM.
    async fn sha256_hex(path: &PathBuf) -> AgentResult<String> {
        use sha2::{Digest, Sha256};
        use tokio::io::AsyncReadExt;
        let mut file = fs::File::open(path).await.map_err(|e| {
            AgentError::FileSystemError(format!("Failed to open binary for digest: {}", e))
        })?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = file.read(&mut buf).await.map_err(|e| {
                AgentError::FileSystemError(format!("Failed to read binary for digest: {}", e))
            })?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        Ok(hasher
            .finalize()
            .iter()
            .map(|b| format!("{:02x}", b))
            .collect())
    }

    /// Ask GitHub whether the configured repository's release workflow
    /// attested a binary with this SHA-256 (#431).
    ///
    /// This is what turns "the panel sent bytes that match the checksum it
    /// also sent" into "the release pipeline built these bytes": the
    /// attestation is published by `actions/attest-build-provenance` and its
    /// subject digest is the binary's own hash.
    async fn verify_build_provenance(&self, sha256_hex: &str) -> AgentResult<()> {
        validate_release_repo(&self.release_repo)?;
        let url = format!(
            "https://api.github.com/repos/{}/attestations/sha256:{}",
            self.release_repo, sha256_hex
        );
        let client = reqwest::Client::new();
        let response = client
            .get(&url)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .timeout(std::time::Duration::from_secs(30))
            .send()
            .await
            .map_err(|e| AgentError::NetworkError(format!("Attestation lookup failed: {}", e)))?;
        let status = response.status();
        if status == reqwest::StatusCode::NOT_FOUND {
            return Err(AgentError::SecurityViolation(format!(
                "No build attestation for sha256:{} in {} — the panel is not serving a binary from that repository's release workflow",
                sha256_hex, self.release_repo
            )));
        }
        if !status.is_success() {
            return Err(AgentError::NetworkError(format!(
                "Attestation lookup failed with status: {}",
                status
            )));
        }
        let body: serde_json::Value = response.json().await.map_err(|e| {
            AgentError::NetworkError(format!("Failed to read attestation response: {}", e))
        })?;
        let attestations = body
            .get("attestations")
            .and_then(|a| a.as_array())
            .ok_or_else(|| {
                AgentError::NetworkError(
                    "Attestation response has no attestations array".to_string(),
                )
            })?;
        match evaluate_attestations(attestations, sha256_hex, &self.release_repo) {
            ProvenanceCheck::Verified => {
                info!(
                    "Build provenance verified for sha256:{} in {}",
                    sha256_hex, self.release_repo
                );
                Ok(())
            }
            ProvenanceCheck::Rejected(reason) => Err(AgentError::SecurityViolation(format!(
                "Build provenance verification failed for sha256:{}: {}",
                sha256_hex, reason
            ))),
        }
    }

    /// Download the agent binary, trying GitHub Releases first, then the backend.
    /// Verifies SHA-256 checksum when a sidecar .sha256 file is available.
    pub async fn download_update(&self, options: &UpdateOptions) -> AgentResult<PathBuf> {
        // SEC-H-11: enforce target>=current unless --allow-downgrade (audited).
        check_update_direction(
            CURRENT_VERSION,
            options.target_version.as_deref(),
            options.allow_downgrade,
        )?;
        if options.allow_downgrade {
            warn!(
                "Agent update with --allow-downgrade to {:?} (audit)",
                options.target_version
            );
        }
        // Place the temporary file next to the current binary so that
        // `rename` is guaranteed to be atomic (same filesystem).
        // SEC-H-11: O_EXCL unpredictable temp (no fixed "update" sibling).
        let temp_path = unpredictable_temp_path(&self.current_binary_path);

        // Priority 1: GitHub Releases (pre-built, versioned binaries)
        match self
            .download_from_github(&temp_path, options.target_version.as_deref())
            .await
        {
            Ok(()) => {
                // Verify checksum from GitHub .sha256 sidecar file.
                // The release pipeline already generates these files.
                match self
                    .download_checksum_from_github(options.target_version.as_deref())
                    .await
                {
                    Ok(expected) => {
                        if let Err(e) = Self::verify_checksum(&temp_path, &expected).await {
                            let _ = fs::remove_file(&temp_path).await;
                            warn!("GitHub binary checksum verification failed: {}", e);
                            // Fall through to backend fallback — do NOT use unverified binary
                        } else {
                            info!("GitHub update checksum verified successfully");
                            return Ok(temp_path);
                        }
                    }
                    Err(e) => {
                        // Checksums are now mandatory. A blocked checksum endpoint
                        // must not let a MITM serve a malicious agent binary.
                        // (May require sidecar .sha256 files in air-gapped setups — intended.)
                        let _ = fs::remove_file(&temp_path).await;
                        return Err(AgentError::SecurityViolation(format!(
                            "GitHub checksum download failed — refusing to use unverified binary: {}",
                            e
                        )));
                    }
                }
            }
            Err(e) => {
                warn!(
                    "GitHub Releases download failed, trying backend fallback: {}",
                    e
                );
            }
        }

        // Priority 2: Backend download (for self-hosted / air-gapped deployments)
        match self
            .download_from_backend(&temp_path, options.target_version.as_deref())
            .await
        {
            Ok(()) => {
                // Attempt checksum verification from the backend sidecar.
                match self
                    .download_checksum_from_backend(options.target_version.as_deref())
                    .await
                {
                    Ok(expected) => {
                        if let Err(e) = Self::verify_checksum(&temp_path, &expected).await {
                            let _ = fs::remove_file(&temp_path).await;
                            warn!("Backend binary checksum verification failed: {}", e);
                            return Err(e);
                        }
                        info!("Backend update checksum verified successfully");
                    }
                    Err(e) => {
                        // Checksums are now mandatory — reject the unverified binary.
                        // (May require sidecar checksum files in air-gapped setups — intended.)
                        let _ = fs::remove_file(&temp_path).await;
                        return Err(AgentError::SecurityViolation(format!(
                            "Backend checksum download failed — refusing to use unverified binary: {}",
                            e
                        )));
                    }
                }
                // #431: the checksum came from the same source as the bytes, so
                // it says nothing about who built them. Check the release
                // attestation for this exact digest before installing, unless
                // the operator declared the panel a trusted build source.
                let digest = Self::sha256_hex(&temp_path).await?;
                match self.verify_build_provenance(&digest).await {
                    Ok(()) => {}
                    Err(e) if self.trust_panel_builds => {
                        warn!(
                            "Accepting a panel-served agent build without verified provenance (agent.trust_panel_builds = true): {}",
                            e
                        );
                    }
                    Err(e) => {
                        let _ = fs::remove_file(&temp_path).await;
                        return Err(AgentError::SecurityViolation(format!(
                            "Panel-served agent binary is not verifiably built by {}: {} (set agent.trust_panel_builds = true only if this panel is meant to distribute its own builds)",
                            self.release_repo, e
                        )));
                    }
                }
                Ok(temp_path)
            }
            Err(e) => {
                error!("Backend download also failed: {}", e);
                Err(e)
            }
        }
    }

    /// Apply the update by replacing the current binary and restarting the process.
    pub async fn apply_update(&self, new_binary: PathBuf) -> AgentResult<()> {
        let backup_path = self.current_binary_path.with_extension("backup");

        info!(
            "Applying agent update: {:?} -> {:?}",
            new_binary, self.current_binary_path
        );

        // Backup current binary by hard-linking it. A hardlink is
        // instant (same filesystem) and preserves the inode so that
        // the running process can keep reading its own binary from
        // the original path even after we rename the hardlink away.
        if self.current_binary_path.exists() {
            // Remove stale backup if present.
            let _ = fs::remove_file(&backup_path).await;
            fs::hard_link(&self.current_binary_path, &backup_path)
                .await
                .map_err(|e| {
                    AgentError::FileSystemError(format!("Failed to backup current binary: {}", e))
                })?;
        }

        // Move new binary into place. This is a single atomic
        // rename on the same filesystem — if the process crashes
        // before this point the old binary is still in place; if it
        // crashes after, the new binary is ready. The hardlink
        // backup at `backup_path` still points at the old inode so
        // we can recover manually if needed.
        fs::rename(&new_binary, &self.current_binary_path)
            .await
            .map_err(|e| {
                AgentError::FileSystemError(format!("Failed to install new binary: {}", e))
            })?;

        // If rename failed, attempt to restore from backup.
        // (This branch is unreachable because the outer ? already returned,
        //  but the hardlink backup remains for manual recovery.)

        // Clean up backup — the old binary is no longer needed.
        let _ = fs::remove_file(&backup_path).await;

        info!("Agent binary updated successfully. Restarting...");

        // Collect arguments to forward to the new process.
        let args: Vec<String> = std::env::args().skip(1).collect();

        // On Unix, use exec to replace the current process cleanly.
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            let mut cmd = std::process::Command::new(&self.current_binary_path);
            cmd.args(&args)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::inherit())
                .stderr(std::process::Stdio::inherit());
            let err = cmd.exec();
            error!("Failed to exec new process: {}", err);
            Err(AgentError::InternalError(format!(
                "Failed to restart: {}",
                err
            )))
        }

        // On non-Unix, spawn a new process and exit the current one.
        #[cfg(not(unix))]
        {
            let mut cmd = tokio::process::Command::new(&self.current_binary_path);
            cmd.args(&args)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::inherit())
                .stderr(std::process::Stdio::inherit());
            let _child = cmd.spawn().map_err(|e| {
                AgentError::InternalError(format!("Failed to spawn new process: {}", e))
            })?;
            std::process::exit(0);
        }
    }

    /// Full update flow: download and apply. Uses target version if specified.
    pub async fn update(&self, options: &UpdateOptions) -> AgentResult<()> {
        // Skip update if we're already at the target version.
        if let Some(ref target) = options.target_version {
            if CURRENT_VERSION == target {
                info!(
                    "Agent is already at target version {}, skipping update",
                    target
                );
                return Ok(());
            }
            check_update_direction(CURRENT_VERSION, Some(target), options.allow_downgrade)?;
        }
        let new_binary = self.download_update(options).await?;
        self.apply_update(new_binary).await
    }

    /// Returns the current agent version.
    #[allow(dead_code)]
    pub fn current_version() -> &'static str {
        CURRENT_VERSION
    }
}

#[cfg(test)]
mod provenance_tests {
    use super::*;
    use base64::Engine;

    const DIGEST: &str = "9f2c1b7d4e5a60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9";

    /// Build a GitHub attestations payload around one in-toto statement.
    fn attestation(statement: serde_json::Value) -> serde_json::Value {
        let payload = base64::engine::general_purpose::STANDARD
            .encode(serde_json::to_vec(&statement).unwrap());
        serde_json::json!({
            "bundle": {
                "mediaType": "application/vnd.dev.sigstore.bundle.v0.3+json",
                "dsseEnvelope": {
                    "payload": payload,
                    "payloadType": "application/vnd.in-toto+json",
                    "signatures": [{"sig": "MEUCIQ", "keyid": ""}]
                }
            },
            "repository_id": 123456
        })
    }

    fn statement(digest: &str, repository: &str) -> serde_json::Value {
        serde_json::json!({
            "_type": "https://in-toto.io/Statement/v1",
            "subject": [{
                "name": "catalyst-agent-x86_64-linux-musl",
                "digest": {"sha256": digest}
            }],
            "predicateType": "https://slsa.dev/provenance/v1",
            "predicate": {
                "buildDefinition": {
                    "buildType": "https://actions.github.io/buildtypes/workflow/v1",
                    "externalParameters": {
                        "workflow": {
                            "ref": "refs/tags/v1.93.8",
                            "repository": repository,
                            "path": ".github/workflows/auto-version.yml"
                        }
                    },
                    "internalParameters": {},
                    "resolvedDependencies": []
                },
                "runDetails": {"builder": {"id": "https://github.com/actions/runner"}}
            }
        })
    }

    #[test]
    fn release_workflow_attestation_verifies() {
        // The panel mirrored a real release: GitHub holds the release
        // workflow's attestation for exactly this digest.
        let payload = vec![attestation(statement(
            DIGEST,
            "https://github.com/catalystctl/catalyst",
        ))];
        assert_eq!(
            evaluate_attestations(&payload, DIGEST, "catalystctl/catalyst"),
            ProvenanceCheck::Verified
        );
    }

    #[test]
    fn a_panel_build_without_attestation_is_rejected() {
        // The panel serves its own build: GitHub has no attestation at all.
        assert_eq!(
            evaluate_attestations(&[], DIGEST, "catalystctl/catalyst"),
            ProvenanceCheck::Rejected("GitHub returned no attestations".to_string())
        );
    }

    #[test]
    fn an_attestation_for_another_digest_is_rejected() {
        let other = "0000000000000000000000000000000000000000000000000000000000000000";
        let payload = vec![attestation(statement(
            other,
            "https://github.com/catalystctl/catalyst",
        ))];
        match evaluate_attestations(&payload, DIGEST, "catalystctl/catalyst") {
            ProvenanceCheck::Rejected(reason) => {
                assert!(reason.contains("not this binary's digest"), "{}", reason)
            }
            other => panic!("expected rejection, got {:?}", other),
        }
    }

    #[test]
    fn an_attestation_from_another_repository_is_rejected() {
        let payload = vec![attestation(statement(
            DIGEST,
            "https://github.com/someone/catalyst",
        ))];
        match evaluate_attestations(&payload, DIGEST, "catalystctl/catalyst") {
            ProvenanceCheck::Rejected(reason) => {
                assert!(reason.contains("is not catalystctl/catalyst"), "{}", reason)
            }
            other => panic!("expected rejection, got {:?}", other),
        }
    }

    #[test]
    fn a_statement_that_is_not_github_actions_provenance_is_rejected() {
        // e.g. an arbitrary cosign signature over the same digest: SLSA
        // provenance from a GitHub Actions workflow is what is required.
        let mut not_a_workflow = statement(DIGEST, "https://github.com/catalystctl/catalyst");
        not_a_workflow["predicate"]["buildDefinition"]["buildType"] =
            serde_json::json!("https://slsa.dev/provenance/buildtype/manual/v1");
        let payload = vec![attestation(not_a_workflow)];
        match evaluate_attestations(&payload, DIGEST, "catalystctl/catalyst") {
            ProvenanceCheck::Rejected(reason) => {
                assert!(reason.contains("GitHub Actions workflow"), "{}", reason)
            }
            other => panic!("expected rejection, got {:?}", other),
        }
    }

    #[test]
    fn a_malformed_payload_is_rejected_and_explained() {
        let payload = vec![serde_json::json!({
            "bundle": {"dsseEnvelope": {"payload": "not-base64!", "payloadType": "x"}}
        })];
        match evaluate_attestations(&payload, DIGEST, "catalystctl/catalyst") {
            ProvenanceCheck::Rejected(reason) => {
                assert!(reason.contains("not base64"), "{}", reason)
            }
            other => panic!("expected rejection, got {:?}", other),
        }
    }

    #[test]
    fn one_valid_attestation_among_invalid_ones_verifies() {
        let mut wrong_digest = statement("1111", "https://github.com/catalystctl/catalyst");
        wrong_digest["subject"][0]["digest"]["sha256"] = serde_json::json!("1111");
        let payload = vec![
            serde_json::json!({"bundle": {}}),
            attestation(wrong_digest),
            attestation(statement(DIGEST, "https://github.com/catalystctl/catalyst")),
        ];
        assert_eq!(
            evaluate_attestations(&payload, DIGEST, "catalystctl/catalyst"),
            ProvenanceCheck::Verified
        );
    }
}

#[cfg(test)]
mod security_hardening_tests {
    use super::*;

    #[test]
    fn downgrade_refused_without_flag() {
        assert!(check_update_direction("1.44.0", Some("1.43.0"), false).is_err());
        assert!(check_update_direction("1.44.0", Some("1.43.0"), true).is_ok());
        assert!(check_update_direction("1.44.0", Some("1.45.0"), false).is_ok());
        assert!(check_update_direction("1.44.0", None, false).is_ok());
    }

    #[test]
    fn release_repo_hard_fail() {
        assert!(validate_release_repo("catalystctl/catalyst").is_ok());
        assert!(validate_release_repo("../../etc").is_err());
        assert!(validate_release_repo("no-slash").is_err());
        assert!(validate_release_repo("a/b/c").is_err());
        assert!(validate_release_repo("").is_err());
    }

    #[test]
    fn backend_cleartext_refused_unless_loopback() {
        assert!(backend_download_url_is_safe("https://panel.example/api"));
        assert!(backend_download_url_is_safe("http://127.0.0.1:3000/api"));
        assert!(backend_download_url_is_safe("http://localhost:3000/api"));
        assert!(!backend_download_url_is_safe("http://panel.example/api"));
    }

    #[test]
    fn update_temp_paths_unpredictable() {
        let anchor = PathBuf::from("/tmp/catalyst-agent");
        let a = unpredictable_temp_path(&anchor);
        let b = unpredictable_temp_path(&anchor);
        assert_ne!(a, b);
        assert!(a.parent() == anchor.parent());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_manager::ContainerdRuntime;

    #[test]
    fn valid_version_accepted() {
        assert!(is_valid_version("1.12.2"));
        assert!(is_valid_version("1.0"));
        assert!(is_valid_version("0.0.0"));
        assert!(is_valid_version("100.200.300"));
    }

    #[test]
    fn empty_version_rejected() {
        assert!(!is_valid_version(""));
        assert!(!is_valid_version("."));
        assert!(!is_valid_version(".."));
    }

    #[test]
    fn injection_attempts_rejected() {
        assert!(!is_valid_version("../etc/passwd"));
        assert!(!is_valid_version("1.2; rm -rf /"));
        assert!(!is_valid_version("1.2 "));
        assert!(!is_valid_version(" 1.2"));
        assert!(!is_valid_version("1.2\n"));
        assert!(!is_valid_version("1.2/"));
        assert!(!is_valid_version("v1.2.3"));
        assert!(!is_valid_version("1.2-rc1"));
    }

    #[test]
    fn qualify_image_ref_tests() {
        assert_eq!(
            ContainerdRuntime::qualify_image_ref("alpine:3.19"),
            "docker.io/library/alpine:3.19"
        );
        assert_eq!(
            ContainerdRuntime::qualify_image_ref("alpine"),
            "docker.io/library/alpine:latest"
        );
        assert_eq!(
            ContainerdRuntime::qualify_image_ref("ghcr.io/org/img:tag"),
            "ghcr.io/org/img:tag"
        );
        assert_eq!(
            ContainerdRuntime::qualify_image_ref("user/repo:latest"),
            "docker.io/user/repo:latest"
        );
    }
}

#[cfg(test)]
mod attestation_binding_tests {
    use super::*;
    use base64::Engine;

    const DIGEST: &str = "9f2c1b7d4e5a60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9";

    fn attestation(statement: serde_json::Value) -> serde_json::Value {
        let payload = base64::engine::general_purpose::STANDARD
            .encode(serde_json::to_vec(&statement).unwrap());
        serde_json::json!({
            "bundle": {"dsseEnvelope": {"payload": payload}}
        })
    }

    fn statement() -> serde_json::Value {
        serde_json::json!({
            "_type": "https://in-toto.io/Statement/v1",
            "subject": [{"name": "agent", "digest": {"sha256": DIGEST}}],
            "predicateType": "https://slsa.dev/provenance/v1",
            "predicate": {
                "buildDefinition": {
                    "buildType": GITHUB_ACTIONS_WORKFLOW_BUILD_TYPE,
                    "externalParameters": {
                        "workflow": {
                            "repository": "https://github.com/catalystctl/catalyst"
                        }
                    }
                }
            }
        })
    }

    #[test]
    fn missing_workflow_repository_is_rejected() {
        let mut stmt = statement();
        stmt["predicate"]["buildDefinition"]["externalParameters"]["workflow"]
            .as_object_mut()
            .unwrap()
            .remove("repository");
        let payload = vec![attestation(stmt)];
        match evaluate_attestations(&payload, DIGEST, "catalystctl/catalyst") {
            ProvenanceCheck::Rejected(reason) => {
                assert!(
                    reason.contains("does not name a workflow repository"),
                    "{}",
                    reason
                )
            }
            other => panic!("expected rejection, got {:?}", other),
        }
    }

    #[test]
    fn lookalike_repository_suffix_is_rejected() {
        let mut stmt = statement();
        stmt["predicate"]["buildDefinition"]["externalParameters"]["workflow"]["repository"] =
            serde_json::json!("https://github.com/evil/catalystctl/catalyst");
        let payload = vec![attestation(stmt)];
        assert!(matches!(
            evaluate_attestations(&payload, DIGEST, "catalystctl/catalyst"),
            ProvenanceCheck::Rejected(_)
        ));
    }

    #[test]
    fn lookalike_build_type_and_predicate_type_are_rejected() {
        let mut stmt = statement();
        stmt["predicate"]["buildDefinition"]["buildType"] =
            serde_json::json!("https://evil.example/actions.github.io/buildtypes/workflow/v1");
        let payload = vec![attestation(stmt)];
        assert!(matches!(
            evaluate_attestations(&payload, DIGEST, "catalystctl/catalyst"),
            ProvenanceCheck::Rejected(_)
        ));

        let mut stmt = statement();
        stmt["predicateType"] = serde_json::json!("https://slsa.dev/provenance/v1/evil");
        let payload = vec![attestation(stmt)];
        assert!(matches!(
            evaluate_attestations(&payload, DIGEST, "catalystctl/catalyst"),
            ProvenanceCheck::Rejected(_)
        ));
    }

    #[tokio::test]
    async fn streaming_sha256_matches_known_digest() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("binary");
        // Larger than one 64 KiB read buffer to exercise the loop.
        let mut data = b"abc".to_vec();
        data.extend(std::iter::repeat_n(b'x', 200_000));
        tokio::fs::write(&path, &data).await.unwrap();
        let digest = AgentUpdater::sha256_hex(&path).await.unwrap();
        use sha2::{Digest, Sha256};
        let expected: String = Sha256::digest(&data)
            .iter()
            .map(|b| format!("{:02x}", b))
            .collect();
        assert_eq!(digest, expected);
        AgentUpdater::verify_checksum(&path, &expected)
            .await
            .unwrap();
        assert!(AgentUpdater::verify_checksum(&path, &"0".repeat(64))
            .await
            .is_err());
    }
}
