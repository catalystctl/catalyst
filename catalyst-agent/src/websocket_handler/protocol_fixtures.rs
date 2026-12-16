//! Cross-language wire-contract tests for tests/shared/agent-ws-protocol.json.
//!
//! The same schema + fixtures are validated by catalyst-backend's Vitest
//! suite. Here we validate every fixture, feed real agent serializers through
//! the schema, and assert the inbound types are all match arms of the agent's
//! WebSocket dispatcher and the outbound types are produced by agent code.

use serde_json::Value;

const SCHEMA_JSON: &str = include_str!("../../../tests/shared/agent-ws-protocol.json");
const FIXTURES_JSON: &str = include_str!("../../../tests/shared/agent-ws-fixtures.json");
const DISPATCHER_SOURCE: &str = include_str!("mod.rs");
const BACKUP_SOURCE: &str = include_str!("backup.rs");
const MONITORING_SOURCE: &str = include_str!("monitoring.rs");

fn json_type(value: &Value) -> &'static str {
    if value.is_null() {
        "null"
    } else if value.is_boolean() {
        "boolean"
    } else if value.is_number() {
        "number"
    } else if value.is_string() {
        "string"
    } else if value.is_array() {
        "array"
    } else if value.is_object() {
        "object"
    } else {
        "unknown"
    }
}

fn type_matches(allowed: &str, value: &Value) -> bool {
    allowed == json_type(value)
}

fn validate_message(schema: &Value, message_type: &str, message: &Value) -> Result<(), String> {
    let spec = schema["messages"]
        .get(message_type)
        .ok_or_else(|| format!("unknown protocol message type \"{message_type}\""))?;
    let object = message
        .as_object()
        .ok_or_else(|| format!("{message_type}: message must be a JSON object"))?;

    if let Some(required) = spec["required"].as_array() {
        for field in required {
            if let Some(name) = field.as_str()
                && (!object.contains_key(name) || message[name].is_null() && name != "cpuAffinity")
            {
                return Err(format!("{message_type}: missing required field \"{name}\""));
            }
        }
    }

    if let Some(properties) = spec["properties"].as_object() {
        for (field, rule) in properties {
            let Some(value) = object.get(field) else {
                continue;
            };
            if let Some(expected) = rule.get("const") {
                if value != expected {
                    return Err(format!(
                        "{message_type}.{field}: expected const {expected}, got {value}"
                    ));
                }
                continue;
            }
            if let Some(allowed) = rule.as_str() {
                if !type_matches(allowed, value) {
                    return Err(format!(
                        "{message_type}.{field}: expected {allowed}, got {}",
                        json_type(value)
                    ));
                }
            } else if let Some(allowed_list) = rule.as_array() {
                let names: Vec<&str> = allowed_list.iter().filter_map(Value::as_str).collect();
                if !names.iter().any(|allowed| type_matches(allowed, value)) {
                    return Err(format!(
                        "{message_type}.{field}: expected {}, got {}",
                        names.join("|"),
                        json_type(value)
                    ));
                }
            }
        }
    }
    Ok(())
}

fn load_fixtures() -> (Value, Vec<Value>) {
    let schema: Value = serde_json::from_str(SCHEMA_JSON).expect("schema must be valid JSON");
    let fixtures: Value = serde_json::from_str(FIXTURES_JSON).expect("fixtures must be valid JSON");
    let list = fixtures["fixtures"]
        .as_array()
        .expect("fixtures array")
        .clone();
    (schema, list)
}

#[test]
fn shared_protocol_fixtures_validate_against_schema() {
    let (schema, fixtures) = load_fixtures();
    assert_eq!(schema["schema_version"], 1);
    assert!(!fixtures.is_empty());

    for fixture in &fixtures {
        let name = fixture["name"].as_str().unwrap_or("<unnamed>");
        let message = &fixture["message"];
        let message_type = message["type"]
            .as_str()
            .unwrap_or_else(|| panic!("{name}: fixture has no string type"));
        let spec = schema["messages"]
            .get(message_type)
            .unwrap_or_else(|| panic!("{name}: no schema for type {message_type}"));
        assert_eq!(
            fixture["direction"].as_str(),
            spec["direction"].as_str(),
            "{name}: direction mismatch"
        );
        validate_message(&schema, message_type, message)
            .unwrap_or_else(|err| panic!("{name}: {err}"));
    }
}

#[test]
fn every_schema_message_has_a_fixture_and_is_handled_by_agent() {
    let (schema, fixtures) = load_fixtures();
    let fixture_types: Vec<&str> = fixtures
        .iter()
        .filter_map(|f| f["message"]["type"].as_str())
        .collect();
    let schema_messages = schema["messages"].as_object().expect("messages object");

    for (message_type, spec) in schema_messages {
        assert!(
            fixture_types.contains(&message_type.as_str()),
            "schema message {message_type} has no fixture"
        );
        let direction = spec["direction"].as_str().unwrap_or_default();
        let marker = format!("\"{message_type}\"");
        if direction == "backend->agent" {
            // Every panel->agent command must be a match arm in the dispatcher.
            assert_ne!(
                super::PanelMessageKind::parse(message_type),
                super::PanelMessageKind::Unknown,
                "agent dispatcher does not handle {message_type}"
            );
        } else {
            // Every agent->panel event must be produced somewhere in the agent.
            let produced = DISPATCHER_SOURCE.contains(&marker)
                || BACKUP_SOURCE.contains(&marker)
                || MONITORING_SOURCE.contains(&marker);
            assert!(produced, "no agent module emits {message_type}");
        }
    }
}

#[test]
fn validator_rejects_malformed_messages() {
    let (schema, fixtures) = load_fixtures();
    let start = fixtures
        .iter()
        .find(|f| f["message"]["type"] == "start_server")
        .expect("start_server fixture")
        .clone();
    let mut broken = start["message"].clone();
    broken.as_object_mut().unwrap().remove("serverUuid");
    assert!(validate_message(&schema, "start_server", &broken).is_err());

    let mut wrong_type = start["message"].clone();
    wrong_type["allocatedMemoryMb"] = Value::String("2048".into());
    assert!(validate_message(&schema, "start_server", &wrong_type).is_err());

    assert!(validate_message(&schema, "not_a_message", &start["message"]).is_err());
}

#[test]
fn agent_serializers_match_schema_required_fields() {
    let (schema, _) = load_fixtures();

    let mut port_bindings = std::collections::HashMap::new();
    port_bindings.insert(25565u16, 25565u16);
    let state = super::ServerStateUpdate {
        ty: "server_state_update",
        serverId: "srv_contract",
        state: "running",
        timestamp: 1_700_000_000_000,
        reason: None,
        portBindings: Some(port_bindings),
        exitCode: None,
    };
    let state_json = serde_json::to_value(&state).expect("state serializes");
    validate_message(&schema, "server_state_update", &state_json).expect("state matches schema");

    let console = super::ConsoleOutput {
        ty: "console_output",
        serverId: "srv_contract",
        stream: "stdout",
        data: "Done\n",
        timestamp: 1_700_000_000_000,
    };
    let console_json = serde_json::to_value(&console).expect("console serializes");
    validate_message(&schema, "console_output", &console_json).expect("console matches schema");

    let stats = super::ResourceStats {
        ty: "resource_stats",
        serverUuid: "11111111-2222-3333-4444-555555555555",
        cpuPercent: 12.5,
        memoryUsageMb: 256,
        networkRxBytes: 10,
        networkTxBytes: 20,
        networkScope: None,
        diskIoMb: 30,
        diskReadMb: None,
        diskWriteMb: None,
        diskUsageMb: 1024,
        diskTotalMb: 20480,
        cpuThrottledUsec: None,
        cpuThrottledRatio: None,
        timestamp: 1_700_000_000_000,
    };
    let stats_json = serde_json::to_value(&stats).expect("stats serialize");
    validate_message(&schema, "resource_stats", &stats_json).expect("stats match schema");

    let eula = super::EulaRequired {
        ty: "eula_required",
        serverId: "srv_contract",
        serverUuid: "11111111-2222-3333-4444-555555555555",
        eulaText: "accept",
        serverDir: "/var/lib/catalyst/servers/test",
        timestamp: 1_700_000_000_000,
    };
    let eula_json = serde_json::to_value(&eula).expect("eula serializes");
    validate_message(&schema, "eula_required", &eula_json).expect("eula matches schema");
}
