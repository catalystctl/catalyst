//! Independent supervision for long-running background subsystems.
//!
//! Every subsystem (WebSocket connection, file tunnel, SFTP server) must be
//! able to fail and restart without taking the agent process down: under
//! `Restart=always` a subsystem failure that ends `main` becomes a crash loop
//! and the node never stays online for the panel.

use std::future::Future;
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use tracing::{error, info, warn};

/// First delay before restarting a subsystem that exited or panicked.
pub const INITIAL_RESTART_BACKOFF: Duration = Duration::from_secs(1);
/// Cap for the restart backoff.
pub const MAX_RESTART_BACKOFF: Duration = Duration::from_secs(60);
/// A subsystem that ran at least this long before exiting is considered
/// healthy, so the next restart starts again from the initial backoff.
pub const HEALTHY_RUN_RESET: Duration = Duration::from_secs(60);

/// Run `make` in a loop until `shutdown` fires, restarting it after it returns
/// or panics with exponential backoff.
///
/// Each attempt is spawned as its own task so a panic inside the subsystem is
/// observed as a `JoinError` and restarted rather than killing the supervisor.
pub async fn supervise<F, Fut>(
    name: &'static str,
    shutdown: broadcast::Receiver<()>,
    make: F,
) where
    F: FnMut() -> Fut,
    Fut: Future<Output = ()> + Send + 'static,
{
    supervise_with_backoff(
        name,
        shutdown,
        make,
        INITIAL_RESTART_BACKOFF,
        MAX_RESTART_BACKOFF,
        HEALTHY_RUN_RESET,
    )
    .await;
}

/// Same as [`supervise`] with explicit backoff timings (used by tests).
pub async fn supervise_with_backoff<F, Fut>(
    name: &'static str,
    mut shutdown: broadcast::Receiver<()>,
    mut make: F,
    initial_backoff: Duration,
    max_backoff: Duration,
    healthy_run_reset: Duration,
) where
    F: FnMut() -> Fut,
    Fut: Future<Output = ()> + Send + 'static,
{
    let mut backoff = initial_backoff;
    loop {
        // `make()` may panic; run it inside catch_unwind? A closure panic here
        // would end the supervisor. Wrap the construction too.
        let fut = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| make())) {
            Ok(fut) => fut,
            Err(_) => {
                error!("Subsystem '{}' failed while starting; restarting", name);
                if sleep_or_shutdown(&mut shutdown, backoff, name).await {
                    return;
                }
                backoff = (backoff.saturating_mul(2)).min(max_backoff);
                continue;
            }
        };
        let started = Instant::now();
        let task = tokio::spawn(fut);
        tokio::pin!(task);
        let outcome = tokio::select! {
            biased;
            _ = shutdown.recv() => {
                task.abort();
                let _ = task.await;
                info!("Subsystem '{}' shut down", name);
                return;
            }
            result = &mut task => result,
        };

        match outcome {
            Ok(()) => warn!("Subsystem '{}' exited; restarting", name),
            Err(e) if e.is_panic() => error!("Subsystem '{}' panicked; restarting: {}", name, e),
            Err(e) => warn!("Subsystem '{}' was cancelled; restarting: {}", name, e),
        }

        if started.elapsed() >= healthy_run_reset {
            backoff = initial_backoff;
        }
        if sleep_or_shutdown(&mut shutdown, backoff, name).await {
            return;
        }
        backoff = backoff.saturating_mul(2).min(max_backoff);
    }
}

/// Sleep for `delay` unless shutdown arrives first. Returns `true` on shutdown.
async fn sleep_or_shutdown(
    shutdown: &mut broadcast::Receiver<()>,
    delay: Duration,
    name: &'static str,
) -> bool {
    tokio::select! {
        _ = tokio::time::sleep(delay) => false,
        _ = shutdown.recv() => {
            info!("Subsystem '{}' shut down during restart backoff", name);
            true
        }
    }
}
