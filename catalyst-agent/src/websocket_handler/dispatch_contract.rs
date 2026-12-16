//! Pins the inbound panel->agent dispatch contract recorded in
//! tests/shared/agent-inbound-fields.json. The typed PanelMessage migration
//! must keep every arm and every field listed there.

use serde_json::Value;
use std::collections::BTreeSet;

const INVENTORY_JSON: &str = include_str!("../../../tests/shared/agent-inbound-fields.json");
const SOURCES: [&str; 5] = [
    include_str!("mod.rs"),
    include_str!("backup.rs"),
    include_str!("console.rs"),
    include_str!("monitoring.rs"),
    include_str!("server_lifecycle.rs"),
];

fn inventory() -> serde_json::Map<String, Value> {
    let doc: Value = serde_json::from_str(INVENTORY_JSON).expect("inventory json");
    doc["messages"]
        .as_object()
        .expect("messages object")
        .clone()
}

/// Kinds the dispatcher matches. The match is exhaustive over
/// PanelMessageKind (no `_` arm), so this list is what the agent handles.
fn dispatch_arms() -> BTreeSet<String> {
    super::PanelMessageKind::ALL
        .iter()
        .map(|k| k.as_str().to_string())
        .collect()
}

#[test]
fn every_kind_round_trips_and_unknown_is_explicit() {
    for k in super::PanelMessageKind::ALL {
        assert_eq!(super::PanelMessageKind::parse(k.as_str()), *k);
    }
    assert_eq!(
        super::PanelMessageKind::parse("not_a_real_type"),
        super::PanelMessageKind::Unknown
    );
    assert_eq!(
        super::PanelMessageKind::parse(""),
        super::PanelMessageKind::Unknown
    );
}

#[test]
fn inventory_matches_dispatcher_arms() {
    let inv: BTreeSet<String> = inventory().keys().cloned().collect();
    let arms = dispatch_arms();
    let missing: Vec<_> = arms.difference(&inv).collect();
    let stale: Vec<_> = inv.difference(&arms).collect();
    assert!(
        missing.is_empty() && stale.is_empty(),
        "agent-inbound-fields.json out of sync: arms without entry {missing:?}, entries without arm {stale:?}"
    );
}

#[test]
fn every_inventory_field_is_read_by_agent() {
    let all = SOURCES.concat();
    for (ty, fields) in inventory() {
        for field in fields.as_array().expect("field list") {
            let f = field.as_str().expect("field name");
            let read =
                all.contains(&format!("[\"{f}\"]")) || all.contains(&format!(".get(\"{f}\")"));
            assert!(read, "{ty}.{f} is listed but no longer read by the agent");
        }
    }
}

#[test]
fn inventory_has_no_duplicate_fields() {
    for (ty, fields) in inventory() {
        let list: Vec<&str> = fields
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        let set: BTreeSet<&str> = list.iter().copied().collect();
        assert_eq!(set.len(), list.len(), "{ty} lists a field twice");
    }
}
