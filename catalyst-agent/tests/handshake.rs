//! Integration tests for the WebSocket handshake state machine using an
//! in-process fake backend WebSocket server.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use catalyst_agent::config::{
    AgentConfig, AgentPathsConfig, ContainerdConfig, LoggingConfig, NetworkingConfig, ServerConfig,
    SftpConfigSection,
};
use catalyst_agent::websocket_handler::compute_handshake_tag;
use catalyst_agent::{
    ContainerdRuntime, ContainerdRuntimeConfig, FileManager, StorageManager, WebSocketHandler,
};
use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::RwLock;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;

type ServerWs = WebSocketStream<TcpStream>;

const NODE_ID: &str = "test-node-1";
const API_KEY: &str = "test-node-api-key-0123456789";

fn test_config(backend_url: String, data_dir: PathBuf) -> AgentConfig {
    AgentConfig {
        server: ServerConfig {
            backend_url,
            node_id: NODE_ID.to_string(),
            api_key: API_KEY.to_string(),
            hostname: "test-host".to_string(),
            data_dir: data_dir.clone(),
            max_connections: 10,
            console_log_dir: data_dir.join("console"),
        },
        containerd: ContainerdConfig {
            socket_path: data_dir.join("containerd.sock"),
            namespace: "catalyst".to_string(),
            cni_dir: data_dir.join("cni"),
            cni_bin_dir: data_dir.join("cni-bin"),
            cni_data_dir: data_dir.join("cni-data"),
            cni_results_dir: data_dir.join("cni-results"),
            cni_bridge_name: "catalyst0".to_string(),
            cni_bridge_subnet: "10.42.0.0/16".to_string(),
            allow_host_network: false,
            systemd_override_dir: data_dir.join("systemd"),
        },
        networking: NetworkingConfig::default(),
        logging: LoggingConfig {
            level: "info".to_string(),
            format: "text".to_string(),
        },
        agent: AgentPathsConfig::default(),
        sftp: SftpConfigSection::default(),
    }
}

async fn build_handler(
    backend_url: String,
    data_dir: PathBuf,
) -> (Arc<WebSocketHandler>, Arc<StorageManager>) {
    let config = Arc::new(test_config(backend_url, data_dir.clone()));
    let runtime_config = ContainerdRuntimeConfig {
        socket_path: config.containerd.socket_path.clone(),
        namespace: config.containerd.namespace.clone(),
        dns_servers: config.networking.dns_servers.clone(),
        console_log_dir: config.server.console_log_dir.clone(),
        cni_results_dir: config.containerd.cni_results_dir.clone(),
        cni_data_dir: config.containerd.cni_data_dir.clone(),
        cni_dir: config.containerd.cni_dir.clone(),
        cni_bin_dir: config.containerd.cni_bin_dir.clone(),
        cni_bridge_name: config.containerd.cni_bridge_name.clone(),
        cni_bridge_subnet: config.containerd.cni_bridge_subnet.clone(),
        allow_host_network: config.containerd.allow_host_network,
    };
    let runtime = Arc::new(ContainerdRuntime::test_stub(runtime_config).expect("stub runtime"));
    let file_manager = Arc::new(FileManager::new(data_dir.clone()));
    let storage_manager = Arc::new(StorageManager::new(data_dir));
    let backend_connected = Arc::new(RwLock::new(false));
    let handler = Arc::new(WebSocketHandler::new(
        config,
        runtime,
        file_manager,
        storage_manager.clone(),
        backend_connected,
    ));
    (handler, storage_manager)
}

async fn next_message(ws: &mut ServerWs, timeout: Duration) -> Option<Message> {
    match tokio::time::timeout(timeout, ws.next()).await {
        Ok(Some(Ok(msg))) => Some(msg),
        _ => None,
    }
}

async fn read_handshake(ws: &mut ServerWs) -> Value {
    loop {
        match next_message(ws, Duration::from_secs(3)).await {
            Some(Message::Text(text)) => {
                let value: Value = serde_json::from_str(&text).expect("handshake json");
                assert_eq!(value["type"], json!("node_handshake"));
                return value;
            }
            Some(Message::Ping(_)) | Some(Message::Pong(_)) => continue,
            other => panic!("expected node_handshake frame, got {:?}", other),
        }
    }
}

/// Wait for a text frame of the given type, skipping unrelated frames
/// (heartbeats etc). Panics on timeout.
async fn wait_for_type(ws: &mut ServerWs, ty: &str) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out waiting for frame type '{}'",
            ty
        );
        match next_message(ws, remaining).await {
            Some(Message::Text(text)) => {
                let value: Value = serde_json::from_str(&text).expect("frame json");
                if value["type"] == json!(ty) {
                    return value;
                }
            }
            Some(Message::Ping(_)) | Some(Message::Pong(_)) => continue,
            other => panic!("unexpected frame while waiting for '{}': {:?}", ty, other),
        }
    }
}

#[tokio::test]
async fn failed_handshake_disconnects_and_returns_error() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let (handler, _storage) =
        build_handler(format!("ws://{}/ws", addr), dir.path().to_path_buf()).await;

    let client = tokio::spawn({
        let handler = handler.clone();
        async move { handler.establish_connection_for_test().await }
    });

    let (stream, _) = listener.accept().await.unwrap();
    let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
    let handshake = read_handshake(&mut ws).await;
    let nonce = handshake["nonce"].as_str().expect("nonce").to_string();

    // Wrong tag for the right nonce.
    ws.send(Message::Text(
        json!({
            "type": "node_handshake_response",
            "nonce": nonce,
            "authTag": "0".repeat(64),
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    // The agent must close the socket promptly instead of staying connected
    // until the 45s idle timeout.
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return true,
                Some(Ok(Message::Text(text))) => {
                    panic!("agent streamed data after failed handshake: {}", text);
                }
                Some(Ok(_)) => continue,
            }
        }
    })
    .await
    .expect("agent did not close the connection after a failed handshake");

    let result = tokio::time::timeout(Duration::from_secs(3), client)
        .await
        .expect("connection task did not return")
        .expect("join");
    assert!(
        matches!(
            result,
            Err(catalyst_agent::AgentError::SecurityViolation(_))
        ),
        "expected SecurityViolation, got {:?}",
        result.err().map(|e| e.to_string())
    );
    assert!(
        !handler.has_live_writer().await,
        "no live writer after failed handshake"
    );
}

#[tokio::test]
async fn pre_handshake_command_frame_disconnects_without_streaming() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let (handler, storage) =
        build_handler(format!("ws://{}/ws", addr), dir.path().to_path_buf()).await;
    storage
        .append_buffered_event(r#"{"type":"buffered_should_not_send"}"#)
        .await
        .unwrap();

    let client = tokio::spawn({
        let handler = handler.clone();
        async move { handler.establish_connection_for_test().await }
    });
    let (stream, _) = listener.accept().await.unwrap();
    let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
    let _handshake = read_handshake(&mut ws).await;

    // A panel command before the nonce proof is a security violation and must
    // close the socket instead of being ignored or answered.
    ws.send(Message::Text(
        json!({"type": "start_server", "serverId": "srv1"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return true,
                Some(Ok(Message::Text(text))) => {
                    panic!(
                        "agent streamed a frame after a pre-auth violation: {}",
                        text
                    )
                }
                Some(Ok(_)) => continue,
            }
        }
    })
    .await
    .expect("agent did not close the connection after a pre-handshake frame");

    let result = tokio::time::timeout(Duration::from_secs(3), client)
        .await
        .expect("connection task did not return")
        .expect("join");
    assert!(matches!(
        result,
        Err(catalyst_agent::AgentError::SecurityViolation(_))
    ));
}

#[tokio::test]
async fn streams_and_console_are_gated_until_handshake_verified() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let (handler, storage) =
        build_handler(format!("ws://{}/ws", addr), dir.path().to_path_buf()).await;

    // Seed a buffered event that would previously be flushed pre-handshake.
    storage
        .append_buffered_event(r#"{"type":"buffered_test_event","marker":1}"#)
        .await
        .unwrap();

    let client = tokio::spawn({
        let handler = handler.clone();
        async move { handler.establish_connection_for_test().await }
    });

    let (stream, _) = listener.accept().await.unwrap();
    let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
    let handshake = read_handshake(&mut ws).await;
    let nonce = handshake["nonce"].as_str().expect("nonce").to_string();

    // Before verification: no live writer, console output not delivered, and
    // no state/console/buffered-event frame is sent to the peer.
    assert!(!handler.has_live_writer().await);
    let delivered = handler
        .emit_console_output("srv1", "stdout", "pre-auth-secret-console\n")
        .await
        .unwrap();
    assert!(!delivered, "console must not be delivered pre-handshake");
    let pre_auth = tokio::time::timeout(Duration::from_millis(400), ws.next()).await;
    assert!(
        pre_auth.is_err(),
        "agent sent a frame before handshake verification: {:?}",
        pre_auth.ok()
    );
    assert!(!handler.has_live_writer().await);

    // Now answer the handshake correctly.
    let tag = compute_handshake_tag(API_KEY, &nonce, NODE_ID);
    ws.send(Message::Text(
        json!({
            "type": "node_handshake_response",
            "nonce": nonce,
            "authTag": tag,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    // The buffered event is replayed only after verification.
    let event = wait_for_type(&mut ws, "buffered_test_event").await;
    assert_eq!(event["marker"], json!(1));

    // Console delivery and has_live_writer now work.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while !handler.has_live_writer().await && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(handler.has_live_writer().await, "writer live after verify");
    assert!(
        handler
            .emit_console_output("srv1", "stdout", "hello-console\n")
            .await
            .unwrap()
    );
    let console = wait_for_type(&mut ws, "console_output").await;
    assert_eq!(console["serverId"], json!("srv1"));
    assert!(
        console["data"]
            .as_str()
            .unwrap_or_default()
            .contains("hello-console")
    );

    // Close from the server; the agent connection attempt finishes cleanly.
    let _ = ws.close(None).await;
    let result = tokio::time::timeout(Duration::from_secs(5), client)
        .await
        .expect("connection task did not finish after close")
        .expect("join");
    assert!(result.is_ok(), "clean close should return Ok: {:?}", result);
    assert!(!handler.has_live_writer().await);
}
