use axum::{
    body::{Body, Bytes},
    extract::{ws::WebSocketUpgrade, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::speech_queue::{QueueError, SpeechQueue};
use crate::spirit::{handle_websocket, PairingManager, ProtocolEventEmitter};

pub const DEFAULT_PORT: u16 = 8766;
const ALLOWED_ORIGINS: [&str; 7] = [
    "http://localhost:1420",
    "http://localhost:1421",
    // 识局 Vite 开发服（见 siju/vite.config.ts）
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
];

const DOCS_HTML: &str = include_str!("../../docs/swagger.html");
const OPENAPI_YAML: &str = include_str!("../../docs/openapi.yaml");
const SWAGGER_CSS: &[u8] = include_bytes!("../../docs/vendor/swagger-ui.css");
const SWAGGER_BUNDLE: &[u8] = include_bytes!("../../docs/vendor/swagger-ui-bundle.js");
const FAVICON_32: &[u8] = include_bytes!("../../docs/vendor/favicon-32x32.png");

struct Asset {
    content_type: &'static str,
    body: &'static [u8],
}

/// Files served next to the API. Swagger UI is embedded so `/docs` works offline.
fn asset(path: &str) -> Option<Asset> {
    match path {
        "/docs" | "/docs/" => Some(Asset {
            content_type: "text/html; charset=utf-8",
            body: DOCS_HTML.as_bytes(),
        }),
        "/openapi.yaml" => Some(Asset {
            content_type: "application/yaml; charset=utf-8",
            body: OPENAPI_YAML.as_bytes(),
        }),
        "/docs/swagger-ui.css" => Some(Asset {
            content_type: "text/css; charset=utf-8",
            body: SWAGGER_CSS,
        }),
        "/docs/swagger-ui-bundle.js" => Some(Asset {
            content_type: "application/javascript; charset=utf-8",
            body: SWAGGER_BUNDLE,
        }),
        "/docs/favicon-32x32.png" => Some(Asset {
            content_type: "image/png",
            body: FAVICON_32,
        }),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Say {
    pub source: String,
    pub phase: String,
    pub text: String,
    pub mood: String,
}

pub fn parse_say(body: &str) -> Result<Say, String> {
    let say: Say = serde_json::from_str(body).map_err(|_| "bad_json".to_string())?;
    let source = say.source.trim();
    if source.is_empty() || source.chars().count() > 64 {
        return Err("bad_source".into());
    }
    if !matches!(say.phase.as_str(), "thinking" | "say" | "idle") {
        return Err("bad_phase".into());
    }
    if !matches!(say.mood.as_str(), "neutral" | "up" | "down") {
        return Err("bad_mood".into());
    }
    if say.text.chars().count() > 400 {
        return Err("bad_text".into());
    }
    Ok(Say {
        source: source.to_string(),
        phase: say.phase,
        text: say.text.trim().to_string(),
        mood: say.mood,
    })
}

pub fn listen_addr() -> String {
    let port = std::env::var("QILING_PORT")
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .filter(|port| *port != 0)
        .unwrap_or(DEFAULT_PORT);
    format!("127.0.0.1:{port}")
}

/// Read `.env` files into this process before any worker starts.
/// An existing process variable wins. Within and across files, the first
/// assignment wins.
///
/// ponytail: no interpolation and no multiline values. Switch to a dotenv
/// crate if a value needs either.
pub fn load_runtime_env() {
    let mut seen = std::collections::HashSet::new();
    for path in env_file_candidates() {
        let Ok(canon) = path.canonicalize() else {
            continue;
        };
        if !seen.insert(canon) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        load_env_text(&text);
        eprintln!("器灵读了环境变量文件 {}", path.display());
    }
}

fn env_file_candidates() -> Vec<std::path::PathBuf> {
    let mut paths = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        paths.push(cwd.join(".env"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            paths.push(dir.join(".env"));
        }
    }
    paths.push(std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.env"));
    paths
}

fn load_env_text(text: &str) {
    for (key, value) in parse_env(text) {
        if std::env::var_os(&key).is_none() {
            std::env::set_var(key, value);
        }
    }
}

fn parse_env(text: &str) -> Vec<(String, String)> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut pairs = Vec::new();
    for raw in text.lines() {
        let Some((key, value)) = parse_env_line(raw) else {
            continue;
        };
        if pairs.iter().any(|(seen, _)| seen == &key) {
            continue;
        }
        pairs.push((key, value));
    }
    pairs
}

fn parse_env_line(raw: &str) -> Option<(String, String)> {
    let line = raw.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let line = line.strip_prefix("export ").unwrap_or(line).trim_start();
    let (key, value) = line.split_once('=')?;
    let key = key.trim();
    if !is_env_key(key) {
        return None;
    }
    let value = unquote(strip_inline_comment(value.trim()));
    Some((key.to_string(), value))
}

fn is_env_key(key: &str) -> bool {
    let mut chars = key.chars();
    match chars.next() {
        Some(ch) if ch.is_ascii_alphabetic() || ch == '_' => {}
        _ => return false,
    }
    chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

fn strip_inline_comment(value: &str) -> &str {
    if value.starts_with('"') || value.starts_with('\'') {
        return value;
    }
    match value.find(" #") {
        Some(index) => value[..index].trim_end(),
        None => value,
    }
}

fn unquote(value: &str) -> String {
    let mut chars = value.chars();
    let Some(open) = chars.next() else {
        return String::new();
    };
    if (open == '"' || open == '\'') && value.ends_with(open) && value.chars().count() >= 2 {
        let open_len = open.len_utf8();
        return value[open_len..value.len() - open_len].to_string();
    }
    value.to_string()
}

#[derive(Clone)]
struct HttpState {
    app: AppHandle,
    pairing: Arc<PairingManager>,
    narrations: Arc<crate::narration::NarrationLog>,
    speech_queue: Arc<SpeechQueue>,
}

pub fn serve(
    app: AppHandle,
    pairing: Arc<PairingManager>,
    narrations: Arc<crate::narration::NarrationLog>,
    speech_queue: Arc<SpeechQueue>,
) {
    let addr = listen_addr();
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(err) => {
            eprintln!("器灵协议运行时启动失败: {err}");
            return;
        }
    };
    runtime.block_on(async move {
        let listener = match tokio::net::TcpListener::bind(&addr).await {
            Ok(listener) => listener,
            Err(err) => {
                eprintln!("器灵没听上 {addr}: {err}");
                return;
            }
        };
        let state = HttpState {
            app,
            pairing,
            narrations,
            speech_queue,
        };
        if let Err(err) = axum::serve(listener, router(state)).await {
            eprintln!("器灵本机服务退出: {err}");
        }
    });
}

fn router(state: HttpState) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::list(allowed_origin_headers()))
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers([header::CONTENT_TYPE]);

    Router::new()
        .route("/v1/health", get(health).options(options))
        .route(
            "/v1/say",
            get(method_not_allowed).post(say).options(options),
        )
        .route(
            "/v1/say/queue",
            get(method_not_allowed).post(queue_say).options(options),
        )
        .route(
            "/v1/cancel",
            get(method_not_allowed).post(cancel).options(options),
        )
        .route("/v1/connect", get(connect).options(options))
        .route("/docs", get(docs))
        .route("/docs/", get(docs))
        .route("/openapi.yaml", get(openapi))
        .route("/docs/swagger-ui.css", get(swagger_css))
        .route("/docs/swagger-ui-bundle.js", get(swagger_bundle))
        .route("/docs/favicon-32x32.png", get(favicon))
        .layer(axum::extract::DefaultBodyLimit::max(64 * 1024))
        .layer(cors)
        .with_state(state)
}

async fn health() -> Json<Value> {
    Json(json!({ "ok": true, "name": "器灵" }))
}

async fn say(State(state): State<HttpState>, headers: HeaderMap, body: Bytes) -> Response {
    let line = match parse_say_request(&headers, &body) {
        Ok(line) => line,
        Err(response) => return response,
    };
    if line.phase == "say" && !line.text.is_empty() {
        // Kept for a follow-up question like "刚才讲了什么".
        state.narrations.record(&line.source, &line.text);
    }
    if let Err(err) = state.app.emit("qiling-line", &line) {
        eprintln!("器灵台词转发失败: {err}");
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": "internal_error" })),
        )
            .into_response();
    }
    (StatusCode::OK, Json(json!({ "ok": true }))).into_response()
}

async fn queue_say(State(state): State<HttpState>, headers: HeaderMap, body: Bytes) -> Response {
    let line = match parse_say_request(&headers, &body) {
        Ok(line) => line,
        Err(response) => return response,
    };
    let line = match validate_queue_say(line) {
        Ok(line) => line,
        Err(reason) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "error": reason })),
            )
                .into_response();
        }
    };

    let (queued, position) =
        match state
            .speech_queue
            .enqueue(line.source.clone(), line.text.clone(), line.mood.clone())
        {
            Ok(queued) => queued,
            Err(QueueError::Full) => {
                return (
                    StatusCode::TOO_MANY_REQUESTS,
                    Json(json!({ "ok": false, "error": "queue_full" })),
                )
                    .into_response();
            }
            Err(error) => {
                eprintln!("器灵语音队列入队失败: {error:?}");
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "ok": false, "error": "internal_error" })),
                )
                    .into_response();
            }
        };

    if let Err(error) = state.app.emit("qiling-say-queued", ()) {
        if let Err(remove_error) = state.speech_queue.remove(queued.id) {
            eprintln!("器灵语音队列回滚失败: {remove_error:?}");
        }
        eprintln!("器灵语音队列通知失败: {error}");
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": "internal_error" })),
        )
            .into_response();
    }

    state.narrations.record(&line.source, &line.text);
    (
        StatusCode::ACCEPTED,
        Json(json!({
            "ok": true,
            "id": queued.id,
            "position": position,
        })),
    )
        .into_response()
}

fn parse_say_request(headers: &HeaderMap, body: &[u8]) -> Result<Say, Response> {
    if !request_origin_allowed(headers) {
        return Err(StatusCode::FORBIDDEN.into_response());
    }
    if !content_type_is_json(headers) {
        return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response());
    }
    let body = std::str::from_utf8(body).map_err(|_| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "bad_json" })),
        )
            .into_response()
    })?;
    parse_say(body).map_err(|reason| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": reason })),
        )
            .into_response()
    })
}

fn validate_queue_say(line: Say) -> Result<Say, &'static str> {
    if line.phase != "say" || line.text.is_empty() {
        return Err("queue_requires_say");
    }
    Ok(line)
}

async fn cancel(State(state): State<HttpState>, headers: HeaderMap) -> StatusCode {
    if !request_origin_allowed(&headers) {
        return StatusCode::FORBIDDEN;
    }
    if let Err(err) = state.app.emit("qiling-interrupt", ()) {
        eprintln!("器灵语音取消转发失败: {err}");
        return StatusCode::INTERNAL_SERVER_ERROR;
    }
    StatusCode::NO_CONTENT
}

async fn options() -> StatusCode {
    StatusCode::NO_CONTENT
}

async fn method_not_allowed() -> StatusCode {
    StatusCode::NOT_FOUND
}

async fn connect(
    State(state): State<HttpState>,
    headers: HeaderMap,
    websocket: WebSocketUpgrade,
) -> Response {
    if let Some(origin) = headers.get(header::ORIGIN) {
        if origin
            .to_str()
            .map_or(true, |origin| !allowed_origin(origin))
        {
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    let app = state.app.clone();
    let emitter: Arc<dyn ProtocolEventEmitter> = Arc::new(move |event| {
        app.emit("spirit-event", event)
            .map_err(|err| err.to_string())
    });
    websocket
        .max_message_size(64 * 1024)
        .max_frame_size(64 * 1024)
        .on_upgrade(move |socket| handle_websocket(socket, emitter, state.pairing))
        .into_response()
}

fn allowed_origin(origin: &str) -> bool {
    origin_allowed(origin, &extra_origins())
}

fn origin_allowed(origin: &str, extra: &[String]) -> bool {
    ALLOWED_ORIGINS.contains(&origin)
        || extra.iter().any(|allowed| allowed == origin)
        || local_origins().iter().any(|allowed| allowed == origin)
}

fn extra_origins() -> Vec<String> {
    std::env::var("QILING_ALLOWED_ORIGINS")
        .ok()
        .map(|raw| parse_origin_list(&raw))
        .unwrap_or_default()
}

fn parse_origin_list(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(str::trim)
        .filter(|origin| !origin.is_empty())
        .map(str::to_string)
        .collect()
}

fn allowed_origin_headers() -> Vec<HeaderValue> {
    let mut headers: Vec<HeaderValue> = ALLOWED_ORIGINS
        .into_iter()
        .map(HeaderValue::from_static)
        .collect();
    for origin in local_origins().into_iter().chain(extra_origins()) {
        if let Ok(value) = HeaderValue::try_from(origin.as_str()) {
            headers.push(value);
        }
    }
    headers
}

fn local_origins() -> [String; 2] {
    let port = listen_addr()
        .rsplit_once(':')
        .map(|(_, port)| port.to_string())
        .unwrap_or_else(|| DEFAULT_PORT.to_string());
    [
        format!("http://127.0.0.1:{port}"),
        format!("http://localhost:{port}"),
    ]
}

fn request_origin_allowed(headers: &HeaderMap) -> bool {
    match headers.get(header::ORIGIN) {
        None => true,
        Some(origin) => origin.to_str().is_ok_and(allowed_origin),
    }
}

fn content_type_is_json(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|media_type| media_type.trim().eq_ignore_ascii_case("application/json"))
}

fn asset_response(path: &str) -> Response {
    let Some(asset) = asset(path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, asset.content_type)
        .body(Body::from(asset.body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn docs() -> Response {
    asset_response("/docs")
}

async fn openapi() -> Response {
    asset_response("/openapi.yaml")
}

async fn swagger_css() -> Response {
    asset_response("/docs/swagger-ui.css")
}

async fn swagger_bundle() -> Response {
    asset_response("/docs/swagger-ui-bundle.js")
}

async fn favicon() -> Response {
    asset_response("/docs/favicon-32x32.png")
}

#[cfg(test)]
mod tests {
    use super::{
        allowed_origin, asset, content_type_is_json, listen_addr, origin_allowed, parse_env,
        parse_origin_list, parse_say, request_origin_allowed, validate_queue_say,
    };
    use axum::http::{header, HeaderMap, HeaderValue};

    #[test]
    fn cors_and_websocket_origin_allow_only_known_apps() {
        assert!(allowed_origin("http://localhost:1420"));
        assert!(allowed_origin("http://localhost:5173"));
        assert!(allowed_origin("http://tauri.localhost"));
        let port = listen_addr().rsplit_once(':').unwrap().1.to_string();
        assert!(allowed_origin(&format!("http://127.0.0.1:{port}")));
        assert!(allowed_origin(&format!("http://localhost:{port}")));
        assert!(!allowed_origin("http://localhost:9999"));
        assert!(!allowed_origin("https://example.com"));
        assert!(!allowed_origin("null"));
    }

    #[test]
    fn legacy_posts_reject_cross_origin_and_non_json_requests() {
        let mut headers = HeaderMap::new();
        assert!(request_origin_allowed(&headers));
        assert!(!content_type_is_json(&headers));

        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("https://example.com"),
        );
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
        assert!(!request_origin_allowed(&headers));
        assert!(!content_type_is_json(&headers));

        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://tauri.localhost"),
        );
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        assert!(request_origin_allowed(&headers));
        assert!(content_type_is_json(&headers));

        headers.insert(header::ORIGIN, HeaderValue::from_bytes(&[0xff]).unwrap());
        assert!(!request_origin_allowed(&headers));
    }

    #[test]
    fn docs_assets_are_embedded() {
        let docs = asset("/docs").expect("docs page");
        assert_eq!(docs.content_type, "text/html; charset=utf-8");
        let html = std::str::from_utf8(docs.body).unwrap();
        assert!(html.contains("SwaggerUIBundle"));
        assert!(html.contains("/openapi.yaml"));
        assert!(asset("/docs/").is_some());

        let spec = asset("/openapi.yaml").expect("openapi spec");
        assert_eq!(spec.content_type, "application/yaml; charset=utf-8");
        let spec = std::str::from_utf8(spec.body).unwrap();
        assert!(spec.starts_with("openapi: 3.1.0"));
        assert!(spec.contains("/v1/say"));
        assert!(spec.contains("/v1/say/queue"));
        assert!(spec.contains("bad_text"));

        assert!(asset("/docs/swagger-ui.css").unwrap().body.len() > 100_000);
        assert!(asset("/docs/swagger-ui-bundle.js").unwrap().body.len() > 1_000_000);
        assert!(asset("/docs/favicon-32x32.png").is_some());
        assert!(asset("/docs/nope").is_none());
    }

    #[test]
    fn accepts_a_finished_line() {
        let say = parse_say(r#"{"source":"siju","phase":"say","text":"红方略优。","mood":"up"}"#)
            .unwrap();
        assert_eq!(say.source, "siju");
        assert_eq!(say.phase, "say");
        assert_eq!(say.mood, "up");
        assert_eq!(say.text, "红方略优。");
    }

    #[test]
    fn rejects_a_chess_shaped_request() {
        assert!(
            parse_say(r#"{"source":"siju","phase":"narrate","text":"x","mood":"up"}"#).is_err()
        );
        assert!(parse_say(r#"{"source":" ","phase":"say","text":"x","mood":"up"}"#).is_err());
        assert!(parse_say(r#"{"source":"siju","phase":"say","text":"x","mood":"win"}"#).is_err());
        assert!(
            parse_say(r#"{"source":"siju","phase":"idle","text":"","mood":"neutral"}"#).is_ok()
        );
    }

    #[test]
    fn queued_speech_requires_a_nonempty_say_phase() {
        let line =
            parse_say(r#"{"source":"test","phase":"say","text":"排队台词","mood":"neutral"}"#)
                .unwrap();
        assert_eq!(validate_queue_say(line).unwrap().text, "排队台词");

        let thinking =
            parse_say(r#"{"source":"test","phase":"thinking","text":"稍等","mood":"neutral"}"#)
                .unwrap();
        assert_eq!(validate_queue_say(thinking), Err("queue_requires_say"));

        let empty =
            parse_say(r#"{"source":"test","phase":"say","text":"  ","mood":"neutral"}"#).unwrap();
        assert_eq!(validate_queue_say(empty), Err("queue_requires_say"));
    }

    #[test]
    fn parse_env_keeps_the_first_assignment() {
        let pairs = parse_env(
            "\u{feff}# note\n\nQILING_PORT=9001 # dev\nexport QILING_ALLOWED_ORIGINS=\"http://localhost:9, http://127.0.0.1:9\"\nQILING_PORT=1\n=bad\nnot a line\n",
        );
        assert_eq!(
            pairs,
            vec![
                ("QILING_PORT".to_string(), "9001".to_string()),
                (
                    "QILING_ALLOWED_ORIGINS".to_string(),
                    "http://localhost:9, http://127.0.0.1:9".to_string()
                ),
            ]
        );
    }

    #[test]
    fn extra_origins_append_without_replacing_the_builtin_list() {
        let extra = parse_origin_list(" http://localhost:3000, ,https://example.com ");
        assert!(origin_allowed("http://localhost:3000", &extra));
        assert!(origin_allowed("http://localhost:1420", &extra));
        assert!(origin_allowed("https://example.com", &extra));
        assert!(!origin_allowed("http://localhost:9999", &extra));
        let star = parse_origin_list("*");
        assert!(!origin_allowed("https://evil.example", &star));
    }
}
