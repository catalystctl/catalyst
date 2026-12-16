use catalyst_agent::systemd_compat;
use catalyst_agent::{AgentConfig, AgentError, AgentResult, CatalystAgent, SystemSetup};
use tokio::signal::ctrl_c;
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::broadcast;
use tracing::{error, info, warn};

/// True when the installer one-shot `--probe-openat2` flag is present.
fn has_openat2_probe_flag<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter()
        .any(|arg| arg.as_ref() == "--probe-openat2")
}

/// Extract the `--config <path>` value from CLI arguments (last one wins).
fn parse_config_path<I, S>(args: I) -> Option<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut config_path = None;
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        if arg.as_ref() == "--config" {
            config_path = args.next().map(|value| value.as_ref().to_string());
        }
    }
    config_path
}

#[tokio::main]
async fn main() -> AgentResult<()> {
    // SEC-7: umask 027 — logs/buffers/dirs default to owner-only (0600/0700
    // after enforcement) even if created before explicit chmod paths run.
    #[cfg(unix)]
    unsafe {
        libc::umask(0o027);
    }
    // Install the rustls crypto provider before any TLS connection is made.
    // Both tokio-tungstenite and reqwest pull in rustls, and with multiple
    // backends available (ring + aws-lc-rs), rustls cannot auto-select one.
    // aws-lc-rs: rustls deprecated the ring provider (no post-quantum key
    // exchange), and russh already links aws-lc-rs.
    if let Err(e) = rustls::crypto::aws_lc_rs::default_provider().install_default() {
        warn!("rustls crypto provider already installed: {:?}", e);
    }

    // `--probe-openat2` is an installer-facing one-shot: report whether
    // openat2(2) works in this process and exit. It runs before any config
    // load or logging setup so `deploy-agent.sh` can call it on a node whose
    // unit may be broken, and it exits with 0 (usable) or 1 (blocked).
    let cli_args: Vec<String> = std::env::args().skip(1).collect();
    if has_openat2_probe_flag(&cli_args) {
        let usable = systemd_compat::openat2_usable();
        if usable {
            println!("openat2: usable");
        } else {
            println!("openat2: blocked (ENOSYS; RestrictSUIDSGID or a pre-5.6 kernel)");
        }
        std::process::exit(if usable { 0 } else { 1 });
    }

    let explicit_config = parse_config_path(&cli_args);
    // An explicit --config that does not exist is an operator error; falling
    // through to env/default configs would silently run with other settings.
    if let Some(path) = explicit_config.as_deref()
        && !std::path::Path::new(path).exists()
    {
        eprintln!("Config file passed with --config does not exist: {}", path);
        std::process::exit(2);
    }
    let config_path = explicit_config.as_deref().unwrap_or("./config.toml");
    // Load config first so logging level/format can be applied.
    // Do not silently fall back to env if an explicit config file exists but is invalid.
    // Resolution order:
    //   1. Explicit --config path
    //   2. CATALYST_CONFIG_PATH env var
    //   3. ./config.toml (cwd)
    //   4. /opt/catalyst-agent/config.toml (system default)
    //   5. Pure env-var config (no file)
    let config = {
        let explicit = std::path::Path::new(config_path);
        let env_config = std::env::var("CATALYST_CONFIG_PATH").ok();
        let system = std::path::Path::new("/opt/catalyst-agent/config.toml");

        if explicit.exists() {
            info!("Loading config from explicit path: {}", config_path);
            let mut c = AgentConfig::from_file(config_path).map_err(AgentError::ConfigError)?;
            // Store the resolved path so NetworkManager can persist to it
            c.agent.config_path = std::path::PathBuf::from(config_path);
            c
        } else if let Some(ref env_path) = env_config {
            if std::path::Path::new(env_path).exists() {
                info!("Loading config from CATALYST_CONFIG_PATH: {}", env_path);
                let mut c = AgentConfig::from_file(env_path).map_err(AgentError::ConfigError)?;
                c.agent.config_path = std::path::PathBuf::from(env_path);
                c
            } else {
                AgentConfig::from_env().map_err(AgentError::ConfigError)?
            }
        } else if system.exists() {
            info!("Loading config from system default: /opt/catalyst-agent/config.toml");
            let mut c = AgentConfig::from_file("/opt/catalyst-agent/config.toml")
                .map_err(AgentError::ConfigError)?;
            c.agent.config_path = std::path::PathBuf::from("/opt/catalyst-agent/config.toml");
            c
        } else {
            AgentConfig::from_env().map_err(AgentError::ConfigError)?
        }
    };

    // SSH/SFTP packet-level debug logging must be opt-in: large file transfers
    // otherwise generate avoidable formatting and journal I/O at the default.
    let filter = format!(
        "catalyst_agent={0},russh_sftp={0},russh={0},tokio=info",
        config.logging.level
    );

    if config.logging.format == "json" {
        tracing_subscriber::fmt()
            .json()
            .with_env_filter(filter)
            .init();
    } else {
        tracing_subscriber::fmt().with_env_filter(filter).init();
    }

    info!("Catalyst Agent v{} starting", env!("CARGO_PKG_VERSION"));
    info!("Configuration loaded: {:?}", config);

    // Fedora 44 + systemd: RestrictSUIDSGID denies openat2(2) with ENOSYS,
    // which makes GNU tar archive restores fail. Repair a unit that was
    // upgraded in place before doing anything else; this may restart the
    // service once (see systemd_compat).
    let _ = systemd_compat::migrate_and_maybe_restart().await;

    // Run system initialization
    info!("Running system setup and dependency check...");
    let mut startup_error: Option<String> = None;
    if let Err(e) = SystemSetup::initialize(&config).await {
        warn!("System setup encountered issues: {}", e);
        warn!("Continuing with existing configuration...");
        // Queued onto the WS handler below and reported to the panel's System
        // Errors page as soon as the connection is up.
        startup_error = Some(format!("System setup failed: {}", e));
    }

    // Create and run agent
    let agent = CatalystAgent::new(config).await?;

    // Deliver any startup-phase error to the panel once connected.
    if let Some(err_msg) = startup_error {
        agent.ws_handler.queue_startup_error(err_msg).await;
    }

    let (shutdown_tx, shutdown_rx) = broadcast::channel(1);

    // Inject the shutdown sender into the WS handler so the restart_agent
    // command can trigger a graceful shutdown.
    agent.ws_handler.set_shutdown_tx(shutdown_tx.clone()).await;

    // Spawn SIGTERM handler
    let shutdown_tx_sigterm = shutdown_tx.clone();
    tokio::spawn(async move {
        let mut sigterm = match signal(SignalKind::terminate()) {
            Ok(s) => s,
            Err(e) => {
                error!("Failed to create SIGTERM handler: {}", e);
                return;
            }
        };
        sigterm.recv().await;
        info!("Received SIGTERM, initiating shutdown");
        let _ = shutdown_tx_sigterm.send(());
    });

    // Spawn SIGINT handler
    let shutdown_tx_sigint = shutdown_tx.clone();
    tokio::spawn(async move {
        if let Err(e) = ctrl_c().await {
            error!("Failed to wait for ctrl-c: {}", e);
            return;
        }
        info!("Received SIGINT, initiating shutdown");
        let _ = shutdown_tx_sigint.send(());
    });

    agent.run(shutdown_rx).await?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_openat2_probe_flag_anywhere_in_args() {
        assert!(has_openat2_probe_flag(["--probe-openat2"]));
        assert!(has_openat2_probe_flag([
            "--config",
            "a.toml",
            "--probe-openat2"
        ]));
        assert!(!has_openat2_probe_flag(["--config", "a.toml"]));
        assert!(!has_openat2_probe_flag(Vec::<String>::new()));
    }

    #[test]
    fn parses_config_path_flag() {
        assert_eq!(
            parse_config_path(["--config", "/etc/catalyst-agent.toml"]),
            Some("/etc/catalyst-agent.toml".to_string())
        );
        assert_eq!(parse_config_path(["--other", "x"]), None);
        assert_eq!(parse_config_path(["--config"]), None);
        assert_eq!(
            parse_config_path(["--config", "first.toml", "--config", "second.toml"]),
            Some("second.toml".to_string())
        );
    }
}
