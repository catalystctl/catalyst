//! Template-declared runtime policy (issues #391, #392, #394).
//!
//! The agent remains responsible for resource limits, filesystem ownership and
//! isolation. Optional game/runtime conveniences are declared by the template
//! under `features.runtime` instead of being inferred from the image name or
//! the presence of a JVM:
//!
//! ```json
//! {
//!   "features": {
//!     "runtime": {
//!       "directories": ["world"],
//!       "javaMemory": { "enabled": true, "xmsMb": 128, "xmsPercent": 0 },
//!       "eula": { "enabled": true },
//!       "steamcmd": { "retryOnSelfUpdate": true, "maxAttempts": 2 },
//!       "steamCompat": { "implicitDefaults": true }
//!     }
//!   }
//! }
//! ```
//!
//! Migration defaults for templates that predate `features.runtime` preserve
//! the legacy behavior for JVM memory, EULA handling and SteamCMD retries.
//! Steam compatibility defaults are also preserved unless the template opts
//! out. Paper/world-directory handling is deliberately *not* a migration
//! default: it must be declared by the template (issue #391), so a Fabric or
//! generic Java template no longer grows a `world/` directory or Paper config.

use crate::AgentResult;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tracing::warn;

pub const MAX_RUNTIME_DIRECTORIES: usize = 32;
pub const MAX_DIRECTORY_LEN: usize = 256;
pub const MAX_STEAMCMD_ATTEMPTS: u64 = 5;

pub const STEAM_COMPAT_DATA_PATH: &str = "STEAM_COMPAT_DATA_PATH";
pub const STEAM_COMPAT_CLIENT_INSTALL_PATH: &str = "STEAM_COMPAT_CLIENT_INSTALL_PATH";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JavaMemoryPolicy {
    pub enabled: bool,
    pub xms_mb: Option<u64>,
    pub xms_percent: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EulaPolicy {
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SteamcmdPolicy {
    pub retry_on_self_update: bool,
    /// Total install attempts, including the first one. `1` disables retries.
    pub max_attempts: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SteamCompatPolicy {
    /// Fill missing STEAM_COMPAT_* variables with the legacy `/data` defaults.
    /// Templates that know their own paths can set this to false (issue #392).
    pub implicit_defaults: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimePolicy {
    /// True when `features.runtime` was present. Used to distinguish an
    /// explicit template policy from the migration defaults in diagnostics.
    pub declared: bool,
    pub directories: Vec<String>,
    pub java_memory: JavaMemoryPolicy,
    pub eula: EulaPolicy,
    pub steamcmd: SteamcmdPolicy,
    pub steam_compat: SteamCompatPolicy,
}

impl Default for RuntimePolicy {
    fn default() -> Self {
        Self::legacy()
    }
}

impl RuntimePolicy {
    /// Behavior for templates that predate `features.runtime`.
    pub fn legacy() -> Self {
        Self {
            declared: false,
            directories: Vec::new(),
            java_memory: JavaMemoryPolicy {
                enabled: true,
                xms_mb: None,
                xms_percent: None,
            },
            eula: EulaPolicy { enabled: true },
            steamcmd: SteamcmdPolicy {
                retry_on_self_update: true,
                max_attempts: 2,
            },
            steam_compat: SteamCompatPolicy {
                implicit_defaults: true,
            },
        }
    }

    /// Parse `features.runtime` from the template object sent to the agent.
    /// Missing or malformed fields fall back to [`Self::legacy`] so old
    /// templates keep working.
    pub fn from_template(template: &Map<String, Value>) -> Self {
        let mut policy = Self::legacy();
        let Some(runtime) = template
            .get("features")
            .and_then(|features| features.get("runtime"))
            .and_then(Value::as_object)
        else {
            return policy;
        };
        policy.declared = true;

        if let Some(value) = runtime.get("directories") {
            policy.directories = parse_directories(value);
        }
        if let Some(value) = runtime.get("javaMemory") {
            apply_java_memory(&mut policy.java_memory, value);
        }
        if let Some(value) = runtime.get("eula") {
            apply_eula(&mut policy.eula, value);
        }
        if let Some(value) = runtime.get("steamcmd") {
            apply_steamcmd(&mut policy.steamcmd, value);
        }
        if let Some(value) = runtime.get("steamCompat") {
            apply_steam_compat(&mut policy.steam_compat, value);
        }
        policy
    }

    /// One-line operator-facing summary of the effective policy. Emitted to
    /// the server console before install/launch so the decisions the agent is
    /// about to make are visible (issue #394).
    pub fn describe(&self, java: JavaMemoryState, config_files: usize) -> String {
        let source = if self.declared {
            "template"
        } else {
            "legacy defaults"
        };
        let directories = if self.directories.is_empty() {
            "none".to_string()
        } else {
            self.directories.join(",")
        };
        let java = match java {
            JavaMemoryState::Auto => "auto".to_string(),
            JavaMemoryState::Active => "auto (active)".to_string(),
            JavaMemoryState::InactiveNotJava => "auto (inactive: not Java)".to_string(),
            JavaMemoryState::DisabledByTemplate => "off (template)".to_string(),
            JavaMemoryState::DisabledByEnvironment => {
                "off (CATALYST_JAVA_MEMORY_FIX=0)".to_string()
            }
        };
        let java = match (self.java_memory.xms_mb, self.java_memory.xms_percent) {
            (Some(mb), _) => format!("{java}, xms={mb}M"),
            (None, Some(pct)) => format!("{java}, xms={pct}%"),
            (None, None) => java,
        };
        let eula = if self.eula.enabled { "on" } else { "off" };
        let steamcmd = if self.steamcmd.retry_on_self_update {
            format!("on (max {} attempts)", self.steamcmd.max_attempts)
        } else {
            "off".to_string()
        };
        let steam_compat = if self.steam_compat.implicit_defaults {
            "on"
        } else {
            "off"
        };
        format!(
            "[Catalyst] Runtime policy ({source}): directories={directories}; config-files={config_files}; java-memory={java}; eula={eula}; steamcmd-retry={steamcmd}; steam-compat-defaults={steam_compat}"
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JavaMemoryState {
    /// The policy is enabled but no Java process was detected (install path).
    Auto,
    Active,
    InactiveNotJava,
    DisabledByTemplate,
    DisabledByEnvironment,
}

fn value_bool(value: &Value) -> Option<bool> {
    value.as_bool()
}

fn value_u64(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
}

fn apply_java_memory(policy: &mut JavaMemoryPolicy, value: &Value) {
    if let Some(enabled) = value_bool(value) {
        policy.enabled = enabled;
        return;
    }
    let Some(obj) = value.as_object() else {
        return;
    };
    if let Some(enabled) = obj.get("enabled").and_then(value_bool) {
        policy.enabled = enabled;
    }
    if let Some(mb) = obj.get("xmsMb").and_then(value_u64) {
        if mb > 0 && mb <= crate::runtime_manager::MAX_MEMORY_MB {
            policy.xms_mb = Some(mb);
        }
    }
    if let Some(pct) = obj.get("xmsPercent").and_then(value_u64) {
        if (1..=100).contains(&pct) {
            policy.xms_percent = Some(pct);
        }
    }
}

fn apply_eula(policy: &mut EulaPolicy, value: &Value) {
    if let Some(enabled) = value_bool(value) {
        policy.enabled = enabled;
    } else if let Some(enabled) = value
        .as_object()
        .and_then(|obj| obj.get("enabled"))
        .and_then(value_bool)
    {
        policy.enabled = enabled;
    }
}

fn apply_steamcmd(policy: &mut SteamcmdPolicy, value: &Value) {
    if let Some(enabled) = value_bool(value) {
        policy.retry_on_self_update = enabled;
        if !enabled {
            policy.max_attempts = 1;
        }
        return;
    }
    let Some(obj) = value.as_object() else {
        return;
    };
    if let Some(enabled) = obj.get("retryOnSelfUpdate").and_then(value_bool) {
        policy.retry_on_self_update = enabled;
    }
    if let Some(attempts) = obj.get("maxAttempts").and_then(value_u64) {
        policy.max_attempts = attempts.clamp(1, MAX_STEAMCMD_ATTEMPTS);
    }
    if !policy.retry_on_self_update {
        policy.max_attempts = 1;
    }
}

fn apply_steam_compat(policy: &mut SteamCompatPolicy, value: &Value) {
    if let Some(enabled) = value_bool(value) {
        policy.implicit_defaults = enabled;
    } else if let Some(enabled) = value
        .as_object()
        .and_then(|obj| obj.get("implicitDefaults"))
        .and_then(value_bool)
    {
        policy.implicit_defaults = enabled;
    }
}

fn parse_directories(value: &Value) -> Vec<String> {
    let raw: Vec<&str> = match value {
        Value::String(s) => vec![s.as_str()],
        Value::Array(items) => items.iter().filter_map(Value::as_str).collect(),
        _ => return Vec::new(),
    };
    let mut out = Vec::new();
    for entry in raw {
        if out.len() >= MAX_RUNTIME_DIRECTORIES {
            warn!(
                "runtime.directories exceeds {} entries; ignoring the rest",
                MAX_RUNTIME_DIRECTORIES
            );
            break;
        }
        let normalized = entry.trim().replace('\\', "/");
        if normalized.is_empty()
            || normalized.len() > MAX_DIRECTORY_LEN
            || normalized.starts_with('/')
            || normalized.contains('\0')
            || normalized.split('/').any(|part| part == "..")
        {
            warn!("Ignoring unsafe runtime directory: {:?}", entry);
            continue;
        }
        if !out.contains(&normalized) {
            out.push(normalized);
        }
    }
    out
}

/// Where an effective Steam compatibility path came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathSource {
    Missing,
    Explicit,
    Default,
}

/// Effective `STEAM_COMPAT_*` values for a Proton/SteamCMD image.
///
/// Explicit environment values always win (issue #392). Legacy defaults are
/// only filled in when the variable is missing and the template allows
/// implicit defaults (issue #394). Paths outside the container's `/data`
/// mount are preserved but never prepared on the host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SteamCompatPaths {
    pub data_path: Option<String>,
    pub client_install_path: Option<String>,
    pub data_source: PathSource,
    pub client_source: PathSource,
}

impl SteamCompatPaths {
    pub fn for_image(
        env: &HashMap<String, String>,
        image: &str,
        implicit_defaults: bool,
    ) -> Option<Self> {
        let lower = image.to_ascii_lowercase();
        if !(lower.contains("proton") || lower.contains("steamcmd")) {
            return None;
        }

        let appid_raw = env.get("SRCDS_APPID").map(String::as_str).unwrap_or("");
        // SRCDS_APPID is interpolated into a host path under the server jail;
        // only digits are valid (anything with '/' or '..' would create nested
        // directories or escape attempts). Invalid values fall back to the
        // generic Proton default.
        let appid = appid_raw.trim();
        let appid = if !appid.is_empty()
            && appid.len() <= 10
            && appid.bytes().all(|b| b.is_ascii_digit())
        {
            appid
        } else {
            if !appid.is_empty() {
                warn!("Ignoring invalid SRCDS_APPID {:?} (must be digits)", appid);
            }
            ""
        };
        let default_data = if appid.is_empty() {
            "/data/.proton".to_string()
        } else {
            format!("/data/.steam/steam/steamapps/compatdata/{}", appid)
        };
        let default_client = "/data/Steam".to_string();

        let resolve = |key: &str, default: String| -> (Option<String>, PathSource) {
            match env.get(key) {
                Some(value) if !value.trim().is_empty() => {
                    (Some(value.clone()), PathSource::Explicit)
                }
                _ if implicit_defaults => (Some(default), PathSource::Default),
                _ => (None, PathSource::Missing),
            }
        };

        let (data_path, data_source) = resolve(STEAM_COMPAT_DATA_PATH, default_data);
        let (client_install_path, client_source) =
            resolve(STEAM_COMPAT_CLIENT_INSTALL_PATH, default_client);

        Some(Self {
            data_path,
            client_install_path,
            data_source,
            client_source,
        })
    }

    /// Write the effective paths into the launch environment. Explicit values
    /// are preserved; defaults are only inserted when the plan has one.
    pub fn apply_to_env(&self, env: &mut HashMap<String, String>) {
        if let Some(path) = &self.data_path {
            env.insert(STEAM_COMPAT_DATA_PATH.to_string(), path.clone());
        }
        if let Some(path) = &self.client_install_path {
            env.insert(STEAM_COMPAT_CLIENT_INSTALL_PATH.to_string(), path.clone());
        }
    }

    /// Effective paths that should be prepared, with a human label.
    pub fn effective_paths(&self) -> Vec<(&'static str, &str)> {
        let mut out = Vec::new();
        if let Some(path) = self.data_path.as_deref() {
            out.push(("compat data", path));
        }
        if let Some(path) = self.client_install_path.as_deref() {
            out.push(("Steam client", path));
        }
        out
    }
}

/// Map a container path under `/data` to a path relative to the server dir.
/// Returns `None` for paths outside the data mount or containing traversal.
pub fn container_data_relative(path: &str) -> Option<&str> {
    if path.contains('\0') {
        return None;
    }
    if path == "/data" {
        return Some("");
    }
    let rest = path.strip_prefix("/data/")?;
    // A trailing slash is valid in a container path; it does not change the
    // directory to prepare.
    let rest = rest.trim_end_matches('/');
    if rest.is_empty() {
        return Some("");
    }
    if rest
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return None;
    }
    Some(rest)
}

/// Create the host directory for a container `/data/...` path, keeping the
/// existing jail/symlink containment. Returns `Ok(None)` for the data root.
pub fn ensure_container_dir(
    server_dir: &Path,
    container_path: &str,
) -> AgentResult<Option<PathBuf>> {
    match container_data_relative(container_path) {
        Some("") => Ok(None),
        Some(relative) => crate::file_manager::ensure_dir_beneath(server_dir, relative).map(Some),
        None => Err(crate::AgentError::PermissionDenied(format!(
            "Refusing to prepare Steam path outside the server data directory: {}",
            container_path
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn template_with_runtime(runtime: Value) -> Map<String, Value> {
        let mut template = Map::new();
        template.insert("features".to_string(), json!({ "runtime": runtime }));
        template
    }

    fn fabric_template() -> Map<String, Value> {
        let mut template = Map::new();
        template.insert(
            "features".to_string(),
            json!({
                "pterodactylConfigFiles": {
                    "server.properties": {
                        "parser": "properties",
                        "find": {
                            "server-ip": "0.0.0.0",
                            "server-port": "{{server.build.default.port}}"
                        }
                    }
                }
            }),
        );
        template
    }

    #[test]
    fn missing_runtime_uses_legacy_migration_defaults() {
        let policy = RuntimePolicy::from_template(&Map::new());
        assert!(!policy.declared);
        assert!(policy.directories.is_empty());
        assert!(policy.java_memory.enabled);
        assert!(policy.eula.enabled);
        assert!(policy.steamcmd.retry_on_self_update);
        assert_eq!(policy.steamcmd.max_attempts, 2);
        assert!(policy.steam_compat.implicit_defaults);
    }

    #[test]
    fn template_policy_overrides_each_legacy_default() {
        let policy = RuntimePolicy::from_template(&template_with_runtime(json!({
            "directories": ["world", "config"],
            "javaMemory": { "enabled": false, "xmsMb": 512 },
            "eula": false,
            "steamcmd": { "retryOnSelfUpdate": false },
            "steamCompat": { "implicitDefaults": false }
        })));
        assert!(policy.declared);
        assert_eq!(policy.directories, vec!["world", "config"]);
        assert!(!policy.java_memory.enabled);
        assert_eq!(policy.java_memory.xms_mb, Some(512));
        assert!(!policy.eula.enabled);
        assert!(!policy.steamcmd.retry_on_self_update);
        assert_eq!(policy.steamcmd.max_attempts, 1);
        assert!(!policy.steam_compat.implicit_defaults);
    }

    #[test]
    fn unsafe_directories_are_rejected() {
        let policy = RuntimePolicy::from_template(&template_with_runtime(json!({
            "directories": ["world", "../escape", "/absolute", "a/../../b", "ok/nested", "world"]
        })));
        assert_eq!(policy.directories, vec!["world", "ok/nested"]);
    }

    #[test]
    fn fabric_and_generic_java_get_no_implicit_paper_policy() {
        let generic_java = {
            let mut template = Map::new();
            template.insert(
                "features".to_string(),
                json!({ "pterodactylConfigFiles": {} }),
            );
            template
        };
        for template in [fabric_template(), generic_java] {
            let policy = RuntimePolicy::from_template(&template);
            assert!(policy.directories.is_empty(), "no implicit world/");
            let specs = crate::config_parser::specs_from_template(&template);
            assert!(
                specs
                    .iter()
                    .all(|spec| spec.file_name != "config/paper-global.yml"),
                "no implicit Paper config"
            );
        }
    }

    #[test]
    fn paper_template_opts_into_world_directory_and_config() {
        let mut template = Map::new();
        template.insert(
            "features".to_string(),
            json!({
                "runtime": { "directories": ["world"] },
                "pterodactylConfigFiles": {
                    "config/paper-global.yml": {
                        "parser": "yaml",
                        "find": {
                            "disk-space.check-early": false,
                            "disk-space.exit": false
                        }
                    }
                }
            }),
        );
        let policy = RuntimePolicy::from_template(&template);
        assert_eq!(policy.directories, vec!["world"]);
        let specs = crate::config_parser::specs_from_template(&template);
        assert_eq!(specs.len(), 1);
        assert_eq!(specs[0].file_name, "config/paper-global.yml");
        assert_eq!(specs[0].replacements.len(), 2);
    }

    #[test]
    fn steam_paths_preserve_explicit_values() {
        let mut env = HashMap::new();
        env.insert(
            STEAM_COMPAT_DATA_PATH.to_string(),
            "/data/custom/compat".to_string(),
        );
        env.insert(
            STEAM_COMPAT_CLIENT_INSTALL_PATH.to_string(),
            "/data/custom/steam".to_string(),
        );
        let plan = SteamCompatPaths::for_image(&env, "ghcr.io/example/proton:latest", true)
            .expect("proton image");
        assert_eq!(plan.data_path.as_deref(), Some("/data/custom/compat"));
        assert_eq!(
            plan.client_install_path.as_deref(),
            Some("/data/custom/steam")
        );
        assert_eq!(plan.data_source, PathSource::Explicit);
        assert_eq!(plan.client_source, PathSource::Explicit);
        // Applying the plan must not replace either explicit value.
        plan.apply_to_env(&mut env);
        assert_eq!(
            env.get(STEAM_COMPAT_DATA_PATH).map(String::as_str),
            Some("/data/custom/compat")
        );
        assert_eq!(
            env.get(STEAM_COMPAT_CLIENT_INSTALL_PATH)
                .map(String::as_str),
            Some("/data/custom/steam")
        );
        assert_eq!(
            container_data_relative(plan.data_path.as_deref().unwrap()),
            Some("custom/compat")
        );
        assert_eq!(
            container_data_relative(plan.client_install_path.as_deref().unwrap()),
            Some("custom/steam")
        );
    }

    #[test]
    fn steam_paths_default_only_when_missing_and_allowed() {
        let mut env = HashMap::new();
        env.insert("SRCDS_APPID".to_string(), "730".to_string());
        let plan = SteamCompatPaths::for_image(&env, "steamcmd/steamcmd", true).unwrap();
        assert_eq!(
            plan.data_path.as_deref(),
            Some("/data/.steam/steam/steamapps/compatdata/730")
        );
        assert_eq!(plan.client_install_path.as_deref(), Some("/data/Steam"));
        assert_eq!(plan.data_source, PathSource::Default);
        assert_eq!(plan.client_source, PathSource::Default);

        let plan = SteamCompatPaths::for_image(&env, "steamcmd/steamcmd", false).unwrap();
        assert_eq!(plan.data_path, None);
        assert_eq!(plan.client_install_path, None);
        assert_eq!(plan.data_source, PathSource::Missing);
        assert_eq!(plan.client_source, PathSource::Missing);
    }

    #[test]
    fn steam_paths_ignore_non_steam_images() {
        let mut env = HashMap::new();
        env.insert(
            STEAM_COMPAT_DATA_PATH.to_string(),
            "/data/custom".to_string(),
        );
        assert!(SteamCompatPaths::for_image(&env, "eclipse-temurin:21-jre", true).is_none());
    }

    #[test]
    fn steam_paths_outside_data_are_preserved_but_not_prepared() {
        let mut env = HashMap::new();
        env.insert(
            STEAM_COMPAT_DATA_PATH.to_string(),
            "/tmp/compat".to_string(),
        );
        let plan = SteamCompatPaths::for_image(&env, "proton", true).unwrap();
        assert_eq!(plan.data_path.as_deref(), Some("/tmp/compat"));
        assert_eq!(container_data_relative("/tmp/compat"), None);
        assert_eq!(container_data_relative("/data/../escape"), None);
        assert_eq!(container_data_relative("/data/./escape"), None);
        assert_eq!(container_data_relative("/data/a//b"), None);
        assert_eq!(
            container_data_relative("/data/ok/nested"),
            Some("ok/nested")
        );
        assert_eq!(
            container_data_relative("/data/ok/nested/"),
            Some("ok/nested")
        );
        assert_eq!(container_data_relative("/data"), Some(""));
        assert_eq!(container_data_relative("/data/"), Some(""));
        assert_eq!(container_data_relative("/database/nope"), None);
    }

    #[test]
    fn ensure_container_dir_creates_inside_jail_and_rejects_escape() {
        let dir = tempfile::tempdir().unwrap();
        let created = ensure_container_dir(dir.path(), "/data/custom/compat")
            .unwrap()
            .expect("created");
        assert!(created.is_dir());
        assert!(created.starts_with(dir.path()));
        assert!(ensure_container_dir(dir.path(), "/data").unwrap().is_none());
        assert!(ensure_container_dir(dir.path(), "/data/../escape").is_err());
        assert!(ensure_container_dir(dir.path(), "/tmp/escape").is_err());
    }

    #[test]
    fn description_reports_source_and_effective_choices() {
        let legacy = RuntimePolicy::from_template(&Map::new());
        let line = legacy.describe(JavaMemoryState::Auto, 1);
        assert!(line.contains("legacy defaults"), "{line}");
        assert!(line.contains("directories=none"), "{line}");
        assert!(line.contains("eula=on"), "{line}");
        assert!(
            line.contains("steamcmd-retry=on (max 2 attempts)"),
            "{line}"
        );
        assert!(line.contains("steam-compat-defaults=on"), "{line}");

        let declared = RuntimePolicy::from_template(&template_with_runtime(json!({
            "directories": ["world"],
            "javaMemory": { "enabled": false },
            "eula": false,
            "steamcmd": false,
            "steamCompat": false
        })));
        let line = declared.describe(JavaMemoryState::DisabledByTemplate, 2);
        assert!(line.contains("template"), "{line}");
        assert!(line.contains("directories=world"), "{line}");
        assert!(line.contains("java-memory=off (template)"), "{line}");
        assert!(line.contains("eula=off"), "{line}");
        assert!(line.contains("steamcmd-retry=off"), "{line}");
        assert!(line.contains("steam-compat-defaults=off"), "{line}");
    }

    #[test]
    fn invalid_srcds_appid_falls_back_to_generic_proton_default() {
        let mut env = HashMap::new();
        env.insert("SRCDS_APPID".to_string(), "../../etc".to_string());
        let paths = SteamCompatPaths::for_image(&env, "ghcr.io/ptero-eggs/proton:latest", true)
            .expect("proton image");
        assert_eq!(
            paths.data_path.as_deref(),
            Some("/data/.proton"),
            "non-digit appid must not be interpolated into a path"
        );
        env.insert("SRCDS_APPID".to_string(), "730".to_string());
        let paths = SteamCompatPaths::for_image(&env, "ghcr.io/ptero-eggs/proton:latest", true)
            .expect("proton image");
        assert_eq!(
            paths.data_path.as_deref(),
            Some("/data/.steam/steam/steamapps/compatdata/730")
        );
    }

    /// The profile the panel records on a template created without a runtime
    /// policy (issue #433). It is stored explicitly, so it must select exactly
    /// the behavior `RuntimePolicy::legacy()` applies for older templates —
    /// the backend, agent and panel all read this one file.
    const NEW_TEMPLATE_FIXTURE: &str =
        include_str!("../../tests/shared/runtime-policy-legacy-defaults.json");

    #[test]
    fn new_template_fixture_selects_the_legacy_behavior_explicitly() {
        let template: Map<String, Value> =
            serde_json::from_str(NEW_TEMPLATE_FIXTURE).expect("fixture parses");
        let policy = RuntimePolicy::from_template(&template);
        let legacy = RuntimePolicy::legacy();

        assert!(policy.declared, "the fixture records a declared policy");
        assert_eq!(policy.directories, legacy.directories);
        assert_eq!(policy.java_memory, legacy.java_memory);
        assert_eq!(policy.eula, legacy.eula);
        assert_eq!(policy.steamcmd, legacy.steamcmd);
        assert_eq!(policy.steam_compat, legacy.steam_compat);

        // Same choices, but the operator now sees that the template declared them.
        let line = policy.describe(JavaMemoryState::Auto, 0);
        assert!(line.contains("Runtime policy (template)"), "{line}");
        assert!(line.contains("java-memory=auto"), "{line}");
        assert!(line.contains("eula=on"), "{line}");
        assert!(
            line.contains("steamcmd-retry=on (max 2 attempts)"),
            "{line}"
        );
        assert!(line.contains("steam-compat-defaults=on"), "{line}");
    }
}
