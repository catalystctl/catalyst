//! Integration tests for background subsystem supervision.
//!
//! A supervised subsystem that returns or panics must be restarted rather than
//! bringing the agent process down; only a shutdown signal ends supervision.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use catalyst_agent::supervision::supervise_with_backoff;
use tokio::sync::broadcast;

#[tokio::test]
async fn returning_subsystem_is_restarted_and_shutdown_stops_it() {
    let (tx, rx) = broadcast::channel(4);
    let runs = Arc::new(AtomicUsize::new(0));
    let runs_clone = runs.clone();

    let handle = tokio::spawn(supervise_with_backoff(
        "test-returning",
        rx,
        move || {
            let runs = runs_clone.clone();
            async move {
                runs.fetch_add(1, Ordering::SeqCst);
            }
        },
        Duration::from_millis(10),
        Duration::from_millis(20),
        Duration::from_secs(60),
    ));

    // The subsystem returns immediately each time; it must keep being
    // restarted rather than the supervisor exiting.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while runs.load(Ordering::SeqCst) < 3 && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        runs.load(Ordering::SeqCst) >= 3,
        "subsystem must be restarted repeatedly, got {} runs",
        runs.load(Ordering::SeqCst)
    );

    let _ = tx.send(());
    let result = tokio::time::timeout(Duration::from_secs(2), handle).await;
    assert!(
        matches!(result, Ok(Ok(()))),
        "shutdown must stop the supervisor"
    );

    let count_at_shutdown = runs.load(Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        runs.load(Ordering::SeqCst),
        count_at_shutdown,
        "no restarts after shutdown"
    );
}

#[tokio::test]
async fn panicking_subsystem_is_caught_and_restarted() {
    let (tx, rx) = broadcast::channel(4);
    let runs = Arc::new(AtomicUsize::new(0));
    let runs_clone = runs.clone();

    let handle = tokio::spawn(supervise_with_backoff(
        "test-panicking",
        rx,
        move || {
            let runs = runs_clone.clone();
            async move {
                let n = runs.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    panic!("simulated subsystem panic");
                }
                // Second run stays alive until the supervisor is shut down.
                std::future::pending::<()>().await;
            }
        },
        Duration::from_millis(10),
        Duration::from_millis(20),
        Duration::from_secs(60),
    ));

    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while runs.load(Ordering::SeqCst) < 2 && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        runs.load(Ordering::SeqCst) >= 2,
        "a panic must be caught and the subsystem restarted"
    );

    let _ = tx.send(());
    let result = tokio::time::timeout(Duration::from_secs(2), handle).await;
    assert!(matches!(result, Ok(Ok(()))));
}

/// Supervision restarts panicked subsystems, which only works with unwinding.
/// `panic = "abort"` in the release profile would kill the agent on any panic.
#[test]
fn release_profile_keeps_panic_unwind() {
    let manifest = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml"))
        .expect("read Cargo.toml");
    let value: toml::Table = toml::from_str(&manifest).expect("parse Cargo.toml");
    let panic = value
        .get("profile")
        .and_then(|p| p.get("release"))
        .and_then(|r| r.get("panic"))
        .and_then(|v| v.as_str());
    assert_ne!(
        panic,
        Some("abort"),
        "release profile must not abort on panic"
    );
}
