//! Agent error reporting types shared across the agent codebase.
//!
//! The WebSocketHandler provides the actual `report_error` method that sends
//! error data to the backend panel via the WebSocket connection.

use crate::AgentError;
use std::sync::Arc;

/// Error severity levels matching backend `systemError` levels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorLevel {
    Error,
    Warn,
    Critical,
}

impl ErrorLevel {
    pub fn as_str(&self) -> &'static str {
        match self {
            ErrorLevel::Error => "error",
            ErrorLevel::Warn => "warn",
            ErrorLevel::Critical => "critical",
        }
    }

    /// Map an `AgentError` variant to an appropriate severity level.
    pub fn from_agent_error(err: &AgentError) -> Self {
        match err {
            AgentError::SecurityViolation(_) | AgentError::PermissionDenied(_) => ErrorLevel::Warn,
            AgentError::ConfigError(_) => ErrorLevel::Critical,
            _ => ErrorLevel::Error,
        }
    }
}

/// Deduplication window in seconds.
pub const DEDUP_WINDOW_SECS: u64 = 30;
/// SEC-7: cap metadata payload size (bytes, serialized) for error reports.
pub const MAX_ERROR_METADATA_BYTES: usize = 4 * 1024;

/// SEC-7: central secret redactor for error reports. Replaces values of
/// secret-looking keys with [REDACTED], strips Authorization/Cookie headers,
/// and caps the serialized metadata size.
pub fn redact_secrets(mut value: serde_json::Value) -> serde_json::Value {
    const SECRET_KEYS: &[&str] = &[
        "api_key",
        "apikey",
        "token",
        "secret",
        "password",
        "passwd",
        "private_key",
        "privatekey",
        "auth_token",
        "webhook_secret",
        "authorization",
        "cookie",
        "set-cookie",
    ];
    fn is_secret(key: &str) -> bool {
        let lower = key.to_ascii_lowercase();
        SECRET_KEYS.iter().any(|s| lower == *s || lower.contains(s))
    }
    fn walk(v: &mut serde_json::Value) {
        match v {
            serde_json::Value::Object(map) => {
                for (k, child) in map.iter_mut() {
                    if is_secret(k) {
                        *child = serde_json::Value::String("[REDACTED]".to_string());
                    } else {
                        walk(child);
                    }
                }
            }
            serde_json::Value::Array(arr) => {
                for item in arr.iter_mut() {
                    walk(item);
                }
            }
            _ => {}
        }
    }
    walk(&mut value);

    // Cap serialized size with guaranteed-progress, bounded shrink steps.
    // The previous implementation re-navigated a dot-joined path (creating new
    // keys for keys that contain dots) and could spin forever once every leaf
    // was "[TRUNCATED]". Traversal here uses structured path steps (keys may
    // contain dots), every step strictly shrinks the document, and the loop is
    // bounded with a final fallback marker.
    const MAX_SHRINK_STEPS: usize = 128;
    const TRUNCATED: &str = "[TRUNCATED]";

    for _ in 0..MAX_SHRINK_STEPS {
        let len = serde_json::to_string(&value).map(|s| s.len()).unwrap_or(0);
        if len <= MAX_ERROR_METADATA_BYTES {
            return value;
        }
        if !shrink_metadata_once(&mut value) {
            break;
        }
    }
    let len = serde_json::to_string(&value).map(|s| s.len()).unwrap_or(0);
    if len > MAX_ERROR_METADATA_BYTES {
        value = serde_json::Value::String(TRUNCATED.to_string());
    }
    value
}

/// One guaranteed-shrinking step for metadata that exceeds the byte budget:
/// first replace over-long string leaves with a marker, then clear remaining
/// non-empty short strings, then halve the largest container. Returns false
/// only for a document with no shrinkable content (e.g. `{}` / `[]`).
fn shrink_metadata_once(value: &mut serde_json::Value) -> bool {
    const TRUNCATED: &str = "[TRUNCATED]";
    const MAX_LEAF_BYTES: usize = 256;

    fn truncate_long_strings(v: &mut serde_json::Value, changed: &mut bool) {
        match v {
            serde_json::Value::Object(map) => {
                for child in map.values_mut() {
                    truncate_long_strings(child, changed);
                }
            }
            serde_json::Value::Array(arr) => {
                for child in arr.iter_mut() {
                    truncate_long_strings(child, changed);
                }
            }
            serde_json::Value::String(s) if s.len() > MAX_LEAF_BYTES => {
                *s = TRUNCATED.to_string();
                *changed = true;
            }
            _ => {}
        }
    }

    fn clear_short_strings(v: &mut serde_json::Value, changed: &mut bool) {
        match v {
            serde_json::Value::Object(map) => {
                for child in map.values_mut() {
                    clear_short_strings(child, changed);
                }
            }
            serde_json::Value::Array(arr) => {
                for child in arr.iter_mut() {
                    clear_short_strings(child, changed);
                }
            }
            serde_json::Value::String(s) if !s.is_empty() => {
                s.clear();
                *changed = true;
            }
            _ => {}
        }
    }

    let mut changed = false;
    truncate_long_strings(value, &mut changed);
    if changed {
        return true;
    }
    let mut changed = false;
    clear_short_strings(value, &mut changed);
    if changed {
        return true;
    }

    #[derive(Clone)]
    enum Step {
        Key(String),
        Idx(usize),
    }

    fn largest_container_path(
        v: &serde_json::Value,
        path: &mut Vec<Step>,
        best: &mut Option<(Vec<Step>, usize)>,
    ) {
        match v {
            serde_json::Value::Object(map) => {
                if !map.is_empty() && best.as_ref().is_none_or(|(_, n)| map.len() > *n) {
                    *best = Some((path.clone(), map.len()));
                }
                for (k, child) in map {
                    path.push(Step::Key(k.clone()));
                    largest_container_path(child, path, best);
                    path.pop();
                }
            }
            serde_json::Value::Array(arr) => {
                if !arr.is_empty() && best.as_ref().is_none_or(|(_, n)| arr.len() > *n) {
                    *best = Some((path.clone(), arr.len()));
                }
                for (i, child) in arr.iter().enumerate() {
                    path.push(Step::Idx(i));
                    largest_container_path(child, path, best);
                    path.pop();
                }
            }
            _ => {}
        }
    }

    fn navigate_mut<'a>(
        v: &'a mut serde_json::Value,
        path: &[Step],
    ) -> Option<&'a mut serde_json::Value> {
        let mut cur = v;
        for step in path {
            cur = match step {
                Step::Key(k) => cur.as_object_mut()?.get_mut(k)?,
                Step::Idx(i) => cur.as_array_mut()?.get_mut(*i)?,
            };
        }
        Some(cur)
    }

    let mut best = None;
    let mut path = Vec::new();
    largest_container_path(value, &mut path, &mut best);
    let Some((target_path, _len)) = best else {
        return false;
    };
    let Some(target) = navigate_mut(value, &target_path) else {
        return false;
    };
    match target {
        serde_json::Value::Object(map) => {
            let remove: Vec<String> = map
                .keys()
                .enumerate()
                .filter(|(i, _)| i % 2 == 0)
                .map(|(_, k)| k.clone())
                .collect();
            for k in remove {
                map.remove(&k);
            }
            true
        }
        serde_json::Value::Array(arr) => {
            let keep = arr.len() / 2;
            arr.truncate(keep);
            true
        }
        _ => false,
    }
}

/// Sink used by layers that have no WebSocketHandler access (runtime manager,
/// file tunnel) to route errors into the panel reporting pipeline. Installed
/// by main.rs after the WebSocketHandler is constructed; implementations
/// should be cheap and non-blocking (spawn async work internally).
pub type ErrorSink =
    Arc<dyn Fn(ErrorLevel, String, String, Option<serde_json::Value>) + Send + Sync>;

#[cfg(test)]
mod security_hardening_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn redaction_strips_secrets_and_headers() {
        let v = redact_secrets(json!({
            "api_key": "secret",
            "nested": { "password": "hunter2", "ok": 1 },
            "headers": { "Authorization": "Bearer x", "Cookie": "s=1" },
        }));
        assert_eq!(v["api_key"], json!("[REDACTED]"));
        assert_eq!(v["nested"]["password"], json!("[REDACTED]"));
        assert_eq!(v["nested"]["ok"], json!(1));
        assert_eq!(v["headers"]["Authorization"], json!("[REDACTED]"));
        assert_eq!(v["headers"]["Cookie"], json!("[REDACTED]"));
    }

    #[test]
    fn redaction_caps_metadata_size() {
        let big = "x".repeat(MAX_ERROR_METADATA_BYTES * 2);
        let v = redact_secrets(json!({ "blob": big }));
        let len = serde_json::to_string(&v).unwrap().len();
        assert!(len <= MAX_ERROR_METADATA_BYTES, "len={}", len);
    }

    #[test]
    fn redaction_terminates_on_keys_containing_dots() {
        // Previously navigated `cur[part]` for "a.b", creating nested keys
        // forever and never shrinking the oversized value.
        let big = "x".repeat(MAX_ERROR_METADATA_BYTES * 3);
        let v = redact_secrets(json!({ "a.b": big, "c.d.e": "y".repeat(9000) }));
        let len = serde_json::to_string(&v).unwrap().len();
        assert!(len <= MAX_ERROR_METADATA_BYTES, "len={}", len);
    }

    #[test]
    fn redaction_terminates_on_many_small_strings() {
        // The old loop stopped making progress once every leaf became
        // "[TRUNCATED]" (which is larger than these leaves).
        let mut map = serde_json::Map::new();
        for i in 0..2000 {
            map.insert(format!("k{}", i), json!("abcdefghij"));
        }
        let v = redact_secrets(serde_json::Value::Object(map));
        let len = serde_json::to_string(&v).unwrap().len();
        assert!(len <= MAX_ERROR_METADATA_BYTES, "len={}", len);
    }

    #[test]
    fn redaction_terminates_on_nested_arrays_and_empties() {
        let nested = json!({ "items": vec!["small"; 5000], "nested": vec![json!({}); 5000] });
        let v = redact_secrets(nested);
        let len = serde_json::to_string(&v).unwrap().len();
        assert!(len <= MAX_ERROR_METADATA_BYTES, "len={}", len);
    }
}
