//! Only the Loom Console may call this service. Other workloads share its network, so the
//! deployment gives it a key of its own (LOOM_CALLER_KEY) that the Console also works out.

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    http::StatusCode,
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

pub const HEADER: &str = "x-loom-caller";

/// The refusal for a request to `path`, or `None`.
pub fn refusal(path: &str, presented: &[u8], key: &[u8]) -> Option<(StatusCode, &'static str)> {
    if path == "/healthz" {
        return None;
    }
    if key.is_empty() {
        return Some((
            StatusCode::SERVICE_UNAVAILABLE,
            "This service has no LOOM_CALLER_KEY, so it cannot check its caller and does nothing. The deployment sets it.",
        ));
    }
    // Compares every byte, so the time taken does not show how much of a guess was right.
    let differs = presented.iter().zip(key).fold(presented.len() ^ key.len(), |d, (a, b)| d | usize::from(a ^ b));
    (differs != 0).then_some((StatusCode::UNAUTHORIZED, "This service answers only the Loom Console."))
}

pub fn key_from_env() -> Arc<Vec<u8>> {
    Arc::new(std::env::var("LOOM_CALLER_KEY").unwrap_or_default().trim().as_bytes().to_vec())
}

pub async fn console_only(State(key): State<Arc<Vec<u8>>>, req: Request, next: Next) -> Response {
    let presented = req.headers().get(HEADER).map(|v| v.as_bytes().to_vec()).unwrap_or_default();
    match refusal(req.uri().path(), &presented, &key) {
        None => next.run(req).await,
        Some((status, reason)) => {
            (status, Json(json!({ "ok": false, "error": reason, "code": "caller_not_verified" }))).into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(path: &str, presented: &str, key: &str) -> Option<u16> {
        refusal(path, presented.as_bytes(), key.as_bytes()).map(|(s, _)| s.as_u16())
    }

    #[test]
    fn only_the_right_key_opens_the_service() {
        assert_eq!(status("/scan", "abc", "abc"), None);
        // Each breaks if the comparison stops at the shorter value or skips a byte.
        assert_eq!(status("/scan", "abd", "abc"), Some(401));
        assert_eq!(status("/scan", "ab", "abc"), Some(401));
        assert_eq!(status("/scan", "abcd", "abc"), Some(401));
        assert_eq!(status("/scan", "", "abc"), Some(401));
        assert_eq!(status("/scan", "", ""), Some(503));
        assert_eq!(status("/healthz", "", "abc"), None);
    }
}
