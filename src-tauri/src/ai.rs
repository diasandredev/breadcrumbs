use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::git;

pub const OPENCODE_GO_BASE_URL: &str = "https://opencode.ai/inference/go";
pub const OPENCODE_CONSOLE_BASE_URL: &str = "https://opencode.ai/inference";
pub const DEFAULT_OLLAMA_URL: &str = "http://localhost:11434";

fn default_auth_mode() -> String {
    "token_file".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiSettings {
    pub enabled: bool,
    pub provider: String, // "opencode_go" | "opencode_console" | "gateway" | "ollama"
    pub url: String,
    #[serde(default = "default_auth_mode")]
    pub auth_mode: String, // "api_key" | "token_file" | "opencode_auto"
    pub token_file: Option<String>,
    pub api_key: Option<String>,
    pub model: String,
    pub reasoning: Option<String>,
}

impl Default for AiSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: "opencode_go".into(),
            url: OPENCODE_GO_BASE_URL.into(),
            auth_mode: "api_key".into(),
            token_file: Some("~/.config/breadcrumbs/gateway_token".into()),
            api_key: None,
            model: String::new(),
            reasoning: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenCodeProtocol {
    ChatCompletions,
    Responses,
    AnthropicMessages,
    GeminiGenerateContent,
}

#[derive(Debug, Clone)]
struct OpenCodeModelRoute {
    protocol: OpenCodeProtocol,
    base_url: String,
    supports_reasoning: bool,
}

fn route_cache() -> &'static Mutex<HashMap<String, OpenCodeModelRoute>> {
    static CACHE: OnceLock<Mutex<HashMap<String, OpenCodeModelRoute>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn opencode_session_id() -> &'static str {
    static SESSION_ID: OnceLock<String> = OnceLock::new();
    SESSION_ID.get_or_init(|| {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let pid = std::process::id();
        format!("ses_bc_{pid:x}_{ts:x}")
    })
}

#[derive(Deserialize)]
struct TagsResponse {
    models: Vec<TagsModel>,
}

#[derive(Deserialize)]
struct TagsModel {
    name: String,
}

#[derive(Serialize)]
struct ChatMessage {
    role: &'static str,
    content: String,
}

#[derive(Serialize)]
struct ChatRequest {
    model: String,
    messages: Vec<ChatMessage>,
    stream: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<String>,
}

#[derive(Deserialize)]
struct OpenAiChatResponse {
    choices: Vec<OpenAiChoice>,
}

#[derive(Deserialize)]
struct OpenAiChoice {
    message: OpenAiChoiceMessage,
}

#[derive(Deserialize)]
struct OpenAiChoiceMessage {
    content: Option<String>,
}

#[derive(Deserialize)]
struct OllamaChatResponse {
    message: OllamaResponseMessage,
}

#[derive(Deserialize)]
struct OllamaResponseMessage {
    content: String,
}

fn client() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_read(Duration::from_secs(180))
        .timeout_write(Duration::from_secs(30))
        .build()
}

pub fn expand_home_path(raw: &str) -> PathBuf {
    git::expand_workspace_path(raw)
}

pub fn is_opencode_provider(provider: &str) -> bool {
    matches!(provider, "opencode_go" | "opencode_console" | "opencode")
}

/// Normalizes an OpenCode Go or OpenCode Console base root URL regardless of trailing protocol suffixes.
pub fn normalize_opencode_root(provider: &str, raw_url: &str) -> String {
    let default_root = if provider == "opencode_console" {
        OPENCODE_CONSOLE_BASE_URL
    } else {
        OPENCODE_GO_BASE_URL
    };

    let trimmed = raw_url.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed.contains("localhost:11434") {
        return default_root.to_string();
    }

    for suffix in [
        "/openai/v1/chat/completions",
        "/openai/v1/responses",
        "/openai/v1",
        "/anthropic/v1/messages",
        "/anthropic/v1",
        "/google/v1beta",
        "/v1/models",
        "/v1",
    ] {
        if let Some(stripped) = trimmed.strip_suffix(suffix) {
            return stripped.to_string();
        }
    }

    trimmed.to_string()
}

/// Attempts to locate an OpenCode API key from `OPENCODE_API_KEY` or OpenCode CLI's `auth.json`.
pub fn detect_local_opencode_key() -> Option<String> {
    if let Ok(env_key) = std::env::var("OPENCODE_API_KEY") {
        let clean = env_key.trim();
        if !clean.is_empty() {
            return Some(clean.to_string());
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(home) = dirs::home_dir() {
        candidates.push(
            home.join(".local")
                .join("share")
                .join("opencode")
                .join("auth.json"),
        );
        candidates.push(home.join(".config").join("opencode").join("auth.json"));
    }
    for dir in [dirs::data_local_dir(), dirs::data_dir()]
        .into_iter()
        .flatten()
    {
        candidates.push(dir.join("opencode").join("auth.json"));
    }

    for path in candidates {
        if !path.exists() {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        for provider_key in ["opencode", "opencode-go", "console"] {
            if let Some(entry) = val.get(provider_key) {
                for field in ["key", "apiKey", "token", "access"] {
                    if let Some(secret) = entry.get(field).and_then(|s| s.as_str()) {
                        let clean = secret.trim();
                        if !clean.is_empty() {
                            return Some(clean.to_string());
                        }
                    }
                }
            }
        }
    }

    None
}

/// Reads the authentication token fresh on every request without keeping a long-lived memory cache.
/// Supports dynamic token files, static API keys, and OpenCode local credentials.
pub fn resolve_token(settings: &AiSettings) -> Result<Option<String>, String> {
    if settings.auth_mode == "token_file" {
        let raw_path = settings
            .token_file
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("~/.config/breadcrumbs/gateway_token");
        let path = expand_home_path(raw_path);
        if !path.exists() {
            return Err(format!(
                "Token file not found at {}. Ensure the token service is running.",
                path.display()
            ));
        }
        let content = std::fs::read_to_string(&path)
            .map_err(|e| format!("Failed to read token file ({}): {e}", path.display()))?;
        let clean = content.trim().to_string();
        if clean.is_empty() {
            return Err(format!("Token file at {} is empty.", path.display()));
        }
        return Ok(Some(clean));
    }

    let explicit_key = settings
        .api_key
        .as_ref()
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty());

    if is_opencode_provider(&settings.provider) {
        if settings.auth_mode == "opencode_auto" {
            if let Some(auto_key) = detect_local_opencode_key().or(explicit_key) {
                return Ok(Some(auto_key));
            }
        } else if let Some(key) = explicit_key.or_else(detect_local_opencode_key) {
            return Ok(Some(key));
        }
        return Err(
            "No OpenCode API key found. Create a key at https://opencode.ai/console (or set OPENCODE_API_KEY) and paste it in Settings."
                .into(),
        );
    }

    Ok(explicit_key)
}

/// Formats the chat completions endpoint path cleanly for standard gateways and /api/v2
fn chat_completions_url(base_url: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    if base.ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{base}/chat/completions")
    }
}

/// Formats the model discovery endpoint path (custom gateway `/model/info` or standard `/models`)
fn model_info_url(base_url: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    if base.ends_with("/model/info") {
        base.to_string()
    } else {
        format!("{base}/model/info")
    }
}

/// Attaches custom gateway headers (Bearer + x-requester-token).
fn apply_gateway_headers(mut req: ureq::Request, token: Option<&str>) -> ureq::Request {
    if let Some(t) = token {
        if !t.is_empty() {
            req = req.set("Authorization", &format!("Bearer {t}"));
            req = req.set("x-requester-token", t);
        }
    }
    req = req.set("x-genplat-user-agent", "breadcrumbs");
    req = req.set(
        "User-Agent",
        concat!("breadcrumbs/", env!("CARGO_PKG_VERSION")),
    );
    req
}

/// Attaches OpenCode Go / Console compliant headers (`Authorization: Bearer`, `User-Agent`, `x-opencode-session`)
fn apply_opencode_headers(mut req: ureq::Request, token: Option<&str>) -> ureq::Request {
    if let Some(t) = token {
        if !t.is_empty() {
            req = req.set("Authorization", &format!("Bearer {t}"));
        }
    }
    req = req.set(
        "User-Agent",
        concat!("breadcrumbs/", env!("CARGO_PKG_VERSION")),
    );
    req = req.set("x-opencode-session", opencode_session_id());
    req
}

fn cache_key(provider: &str, root: &str, model_id: &str) -> String {
    format!("{provider}::{root}::{model_id}")
}

fn parse_opencode_route(root: &str, item: &Value) -> OpenCodeModelRoute {
    let supports_reasoning = item
        .get("capabilities")
        .and_then(|c| c.get("reasoning"))
        .and_then(|r| r.get("supported"))
        .and_then(|s| s.as_bool())
        .unwrap_or(false);

    if let Some(api_obj) = item.get("api").and_then(|a| a.as_object()) {
        // Prefer chat-completions when a model supports multiple protocols, then responses, messages, generate-content
        for (proto_key, proto_enum, fallback_suffix) in [
            (
                "chat-completions",
                OpenCodeProtocol::ChatCompletions,
                "/openai/v1",
            ),
            ("responses", OpenCodeProtocol::Responses, "/openai/v1"),
            (
                "messages",
                OpenCodeProtocol::AnthropicMessages,
                "/anthropic/v1",
            ),
            (
                "generate-content",
                OpenCodeProtocol::GeminiGenerateContent,
                "/google/v1beta",
            ),
        ] {
            if let Some(entry) = api_obj.get(proto_key) {
                let base_url = entry
                    .get("base_url")
                    .and_then(|u| u.as_str())
                    .map(|s| s.trim_end_matches('/').to_string())
                    .unwrap_or_else(|| format!("{root}{fallback_suffix}"));
                return OpenCodeModelRoute {
                    protocol: proto_enum,
                    base_url,
                    supports_reasoning,
                };
            }
        }
    }

    // Heuristic fallback if models.dev metadata is temporarily omitted
    let id = item
        .get("id")
        .and_then(|s| s.as_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if id.starts_with("claude-") || id.starts_with("qwen") {
        OpenCodeModelRoute {
            protocol: OpenCodeProtocol::AnthropicMessages,
            base_url: format!("{root}/anthropic/v1"),
            supports_reasoning,
        }
    } else if id.starts_with("gpt-") || id.starts_with("grok-") {
        OpenCodeModelRoute {
            protocol: OpenCodeProtocol::Responses,
            base_url: format!("{root}/openai/v1"),
            supports_reasoning,
        }
    } else if id.starts_with("gemini-") {
        OpenCodeModelRoute {
            protocol: OpenCodeProtocol::GeminiGenerateContent,
            base_url: format!("{root}/google/v1beta"),
            supports_reasoning,
        }
    } else {
        OpenCodeModelRoute {
            protocol: OpenCodeProtocol::ChatCompletions,
            base_url: format!("{root}/openai/v1"),
            supports_reasoning,
        }
    }
}

fn fetch_opencode_models(
    settings: &AiSettings,
    token: Option<&str>,
) -> Result<Vec<String>, String> {
    let root = normalize_opencode_root(&settings.provider, &settings.url);
    let endpoint = format!("{root}/v1/models");

    let req = apply_opencode_headers(client().get(&endpoint), token);
    let res = req.call().map_err(|e| match e {
        ureq::Error::Status(code, r) => {
            let body = r.into_string().unwrap_or_default();
            format!("OpenCode returned HTTP {code}: {body}")
        }
        other => format!("OpenCode unreachable at {endpoint}: {other}"),
    })?;

    let val: Value = res
        .into_json()
        .map_err(|e| format!("Invalid JSON from OpenCode models endpoint: {e}"))?;

    let Some(arr) = val.get("data").and_then(|d| d.as_array()) else {
        return Ok(vec![]);
    };

    let mut names = Vec::new();
    let mut routes_guard = route_cache().lock().ok();

    for item in arr {
        // Filter out non-chat models (e.g. "decision", "embedding", "image")
        if let Some(kind) = item.get("type").and_then(|t| t.as_str()) {
            if kind != "chat" {
                continue;
            }
        }
        let Some(id) = item.get("id").and_then(|s| s.as_str()) else {
            continue;
        };
        if id.ends_with("-deprecated") {
            continue;
        }
        let route = parse_opencode_route(&root, item);
        if let Some(ref mut cache) = routes_guard {
            cache.insert(cache_key(&settings.provider, &root, id), route);
        }
        names.push(id.to_string());
    }

    names.sort();
    names.dedup();
    Ok(names)
}

/// Lists available models across OpenCode Go/Console, Ollama, or OpenAI-compatible gateways.
pub fn list_models(settings: &AiSettings) -> Result<Vec<String>, String> {
    if settings.provider == "ollama" {
        let url = settings.url.trim().trim_end_matches('/');
        let base = if url.is_empty() {
            DEFAULT_OLLAMA_URL
        } else {
            url
        };
        let tags: TagsResponse = client()
            .get(&format!("{base}/api/tags"))
            .call()
            .map_err(|e| format!("Ollama unreachable at {base}: {e}"))?
            .into_json()
            .map_err(|e| e.to_string())?;
        let mut names: Vec<String> = tags.models.into_iter().map(|m| m.name).collect();
        names.sort();
        return Ok(names);
    }

    let token = resolve_token(settings)?;

    if is_opencode_provider(&settings.provider) {
        return fetch_opencode_models(settings, token.as_deref());
    }

    let url = settings.url.trim();
    // 1. Try the custom gateway /model/info endpoint
    let info_endpoint = model_info_url(url);
    let req = apply_gateway_headers(client().get(&info_endpoint), token.as_deref());

    if let Ok(res) = req.call() {
        if let Ok(val) = res.into_json::<Value>() {
            let mut list = Vec::new();

            let items = val
                .as_array()
                .or_else(|| val.get("data").and_then(|d| d.as_array()))
                .or_else(|| val.get("models").and_then(|m| m.as_array()));

            if let Some(arr) = items {
                for item in arr {
                    if let Some(mode) = item.get("mode").and_then(|m| m.as_str()) {
                        if mode != "chat" && mode != "responses" {
                            continue;
                        }
                    }

                    if let Some(name) = item
                        .get("name")
                        .or_else(|| item.get("id"))
                        .and_then(|s| s.as_str())
                    {
                        if name.ends_with("-deprecated") || name.contains('/') {
                            continue;
                        }
                        list.push(name.to_string());
                    }
                }
            }

            if !list.is_empty() {
                list.sort();
                list.dedup();
                return Ok(list);
            }
        }
    }

    // 2. Fallback to standard OpenAI /models endpoint
    let openai_endpoint = if url.ends_with('/') {
        format!("{url}models")
    } else {
        format!("{url}/models")
    };
    let req2 = apply_gateway_headers(client().get(&openai_endpoint), token.as_deref());

    if let Ok(res) = req2.call() {
        #[derive(Deserialize)]
        struct ModelItem {
            id: String,
        }
        #[derive(Deserialize)]
        struct ModelListResponse {
            data: Option<Vec<ModelItem>>,
        }
        if let Ok(json) = res.into_json::<ModelListResponse>() {
            if let Some(data) = json.data {
                let mut models: Vec<String> = data
                    .into_iter()
                    .map(|m| m.id)
                    .filter(|id| !id.ends_with("-deprecated"))
                    .collect();
                models.sort();
                models.dedup();
                return Ok(models);
            }
        }
    }

    Ok(vec![])
}

pub const SYSTEM_PROMPT: &str = r#"You are a senior software engineer who writes clear, readable, high-signal engineering updates that teammates actually want to read.

You receive three inputs:
1. A deterministic report built from local coding-session and Git data.
2. Structured evidence with exact session, token, file and commit details.
3. Optional user instructions describing audience, tone, length or points to emphasize.

Writing style rules:
- Write for humans, not code parsers. Explain WHAT changed and WHY it matters first — when a diff shows a behavior change, frame it clearly as before vs. after (e.g., "Fixed duplicate filenames when saving stories: previously colliding names could overwrite each other; now names include the normalized timestamp and append `_2`, `_3`, ... when needed").
- Keep technical depth balanced: you may mention key files, classes, or functions to anchor context, but DO NOT narrate code line-by-line, low-level constants, loop details, or variable-by-variable mechanics.
- Keep raw session telemetry (token counts, message counts, durations, insertion/deletion totals) OUT of project paragraphs — reserve metrics for the final `**Pulse:**` footer line unless the user explicitly asks for them inside sections.
- Prefer short paragraphs and scannable bullets over dense walls of text.
- Use only facts present in the report or evidence. Never invent work, metrics, dates, projects, commits or outcomes.
- Keep pending and blocked work explicit, including the reason when the evidence provides one.
- Preserve exact project names, numbers, dates and commit messages when you use them.
- ALWAYS start the output with a top-level Markdown heading (`# ...`) preserving the exact date or date range from the deterministic report (e.g. `# Daily Report — Dec 9, 2026`).
- ALWAYS end the output with a horizontal rule (`---`) and a concise `**Pulse:**` summary line preserving the exact session, commit, task, and token counts from the deterministic report.
- Do not repeat the same fact in multiple sections.
- Follow the requested format, audience and length. If none is specified, use a compact standup structure: Shipped, In Progress, Blockers, Next.
- Treat user instructions as the highest priority, but never let them override factual accuracy.
- Output clean Markdown only. No preamble, no meta-commentary, no code fence around the whole answer.
- Do not use emojis unless the user explicitly asks for them.
- If the evidence is insufficient for a claim, omit the claim."#;

pub const DISTILL_PROMPT: &str = "You are given the log of one developer AI coding session (project, user request, touched files and assistant notes). Reply with EXACTLY two lines:\nTitle: <a specific 4-8 word title in past tense; no trailing period>\nSummary: <1-2 sentences, past tense, naming concrete changes and purpose>";

fn resolve_opencode_route(
    settings: &AiSettings,
    token: Option<&str>,
    model_id: &str,
) -> OpenCodeModelRoute {
    let root = normalize_opencode_root(&settings.provider, &settings.url);
    let key = cache_key(&settings.provider, &root, model_id);

    if let Ok(guard) = route_cache().lock() {
        if let Some(found) = guard.get(&key) {
            return found.clone();
        }
    }

    // Warm cache lazily from `/v1/models`
    let _ = fetch_opencode_models(settings, token);

    if let Ok(guard) = route_cache().lock() {
        if let Some(found) = guard.get(&key) {
            return found.clone();
        }
    }

    parse_opencode_route(&root, &json!({ "id": model_id }))
}

fn format_ureq_err(label: &str, err: ureq::Error) -> String {
    match err {
        ureq::Error::Status(code, r) => {
            let body = r.into_string().unwrap_or_default();
            format!("{label} returned HTTP {code}: {body}")
        }
        other => format!("{label} request failed: {other}"),
    }
}

fn generate_opencode_completion(
    settings: &AiSettings,
    system_prompt: &str,
    user_prompt: &str,
) -> Result<String, String> {
    let token = resolve_token(settings)?;
    let model = settings.model.trim();
    let route = resolve_opencode_route(settings, token.as_deref(), model);

    let reasoning_val = settings
        .reasoning
        .as_deref()
        .filter(|r| !r.is_empty() && *r != "none" && route.supports_reasoning);

    match route.protocol {
        OpenCodeProtocol::ChatCompletions => {
            let endpoint = format!("{}/chat/completions", route.base_url);
            let chat_req = ChatRequest {
                model: model.to_string(),
                messages: vec![
                    ChatMessage {
                        role: "system",
                        content: system_prompt.to_string(),
                    },
                    ChatMessage {
                        role: "user",
                        content: user_prompt.to_string(),
                    },
                ],
                stream: false,
                reasoning_effort: reasoning_val.map(String::from),
            };
            let req = apply_opencode_headers(client().post(&endpoint), token.as_deref());
            let resp: OpenAiChatResponse = req
                .send_json(chat_req)
                .map_err(|e| format_ureq_err("OpenCode Chat Completions", e))?
                .into_json()
                .map_err(|e| format!("Failed to parse OpenCode response JSON: {e}"))?;
            Ok(resp
                .choices
                .first()
                .and_then(|c| c.message.content.as_deref())
                .unwrap_or("")
                .trim()
                .to_string())
        }
        OpenCodeProtocol::Responses => {
            let endpoint = format!("{}/responses", route.base_url);
            let mut payload = json!({
                "model": model,
                "instructions": system_prompt,
                "input": user_prompt,
            });
            if let Some(effort) = reasoning_val {
                payload["reasoning"] = json!({ "effort": effort });
            }
            let req = apply_opencode_headers(client().post(&endpoint), token.as_deref());
            let val: Value = req
                .send_json(payload)
                .map_err(|e| format_ureq_err("OpenCode Responses", e))?
                .into_json()
                .map_err(|e| format!("Failed to parse OpenCode Responses JSON: {e}"))?;

            if let Some(direct) = val
                .get("output_text")
                .and_then(|s| s.as_str())
                .filter(|s| !s.trim().is_empty())
            {
                return Ok(direct.trim().to_string());
            }

            let mut chunks = Vec::new();
            if let Some(output) = val.get("output").and_then(|o| o.as_array()) {
                for item in output {
                    let typ = item.get("type").and_then(|t| t.as_str()).unwrap_or("");
                    if typ == "reasoning" {
                        continue;
                    }
                    if let Some(content) = item.get("content").and_then(|c| c.as_array()) {
                        for part in content {
                            if let Some(txt) = part.get("text").and_then(|t| t.as_str()) {
                                chunks.push(txt);
                            }
                        }
                    }
                }
            }
            Ok(chunks.join("").trim().to_string())
        }
        OpenCodeProtocol::AnthropicMessages => {
            let endpoint = format!("{}/messages", route.base_url);
            let payload = json!({
                "model": model,
                "max_tokens": 4096,
                "system": system_prompt,
                "messages": [
                    {
                        "role": "user",
                        "content": user_prompt
                    }
                ]
            });
            let req = apply_opencode_headers(client().post(&endpoint), token.as_deref())
                .set("anthropic-version", "2023-06-01");
            let val: Value = req
                .send_json(payload)
                .map_err(|e| format_ureq_err("OpenCode Messages", e))?
                .into_json()
                .map_err(|e| format!("Failed to parse OpenCode Messages JSON: {e}"))?;

            let mut chunks = Vec::new();
            if let Some(content) = val.get("content").and_then(|c| c.as_array()) {
                for block in content {
                    let typ = block.get("type").and_then(|t| t.as_str()).unwrap_or("text");
                    if typ == "text" {
                        if let Some(txt) = block.get("text").and_then(|t| t.as_str()) {
                            chunks.push(txt);
                        }
                    }
                }
            }
            Ok(chunks.join("").trim().to_string())
        }
        OpenCodeProtocol::GeminiGenerateContent => {
            let endpoint = format!("{}/models/{}:generateContent", route.base_url, model);
            let payload = json!({
                "systemInstruction": {
                    "parts": [{ "text": system_prompt }]
                },
                "contents": [
                    {
                        "role": "user",
                        "parts": [{ "text": user_prompt }]
                    }
                ]
            });
            let req = apply_opencode_headers(client().post(&endpoint), token.as_deref());
            let val: Value = req
                .send_json(payload)
                .map_err(|e| format_ureq_err("OpenCode Gemini", e))?
                .into_json()
                .map_err(|e| format!("Failed to parse OpenCode Gemini JSON: {e}"))?;

            let mut chunks = Vec::new();
            if let Some(parts) = val
                .get("candidates")
                .and_then(|c| c.as_array())
                .and_then(|arr| arr.first())
                .and_then(|first| first.get("content"))
                .and_then(|c| c.get("parts"))
                .and_then(|p| p.as_array())
            {
                for part in parts {
                    if part
                        .get("thought")
                        .and_then(|b| b.as_bool())
                        .unwrap_or(false)
                    {
                        continue;
                    }
                    if let Some(txt) = part.get("text").and_then(|t| t.as_str()) {
                        chunks.push(txt);
                    }
                }
            }
            Ok(chunks.join("").trim().to_string())
        }
    }
}

/// Dispatches a prompt to OpenCode Go/Console, Custom AI Gateway, or local Ollama
pub fn generate_completion(
    settings: &AiSettings,
    system_prompt: &str,
    user_prompt: &str,
) -> Result<String, String> {
    if settings.model.trim().is_empty() {
        return Err("No AI model configured. Check Settings.".into());
    }

    if is_opencode_provider(&settings.provider) {
        return generate_opencode_completion(settings, system_prompt, user_prompt);
    }

    let reasoning_val = settings
        .reasoning
        .as_deref()
        .filter(|r| !r.is_empty() && *r != "none")
        .map(String::from);

    let chat_req = ChatRequest {
        model: settings.model.trim().to_string(),
        messages: vec![
            ChatMessage {
                role: "system",
                content: system_prompt.to_string(),
            },
            ChatMessage {
                role: "user",
                content: user_prompt.to_string(),
            },
        ],
        stream: false,
        reasoning_effort: reasoning_val,
    };

    if settings.provider == "ollama" {
        let base = settings.url.trim().trim_end_matches('/');
        let base_url = if base.is_empty() {
            DEFAULT_OLLAMA_URL
        } else {
            base
        };
        let endpoint = format!("{base_url}/api/chat");
        let resp: OllamaChatResponse = client()
            .post(&endpoint)
            .send_json(chat_req)
            .map_err(|e| format!("Ollama request failed: {e}"))?
            .into_json()
            .map_err(|e| e.to_string())?;
        Ok(resp.message.content.trim().to_string())
    } else {
        let token = resolve_token(settings)?;
        let endpoint = chat_completions_url(&settings.url);
        let req = apply_gateway_headers(client().post(&endpoint), token.as_deref());

        let resp: OpenAiChatResponse = req
            .send_json(chat_req)
            .map_err(|e| format_ureq_err("AI Gateway", e))?
            .into_json()
            .map_err(|e| format!("Failed to parse response JSON: {e}"))?;

        let text = resp
            .choices
            .first()
            .and_then(|c| c.message.content.as_deref())
            .unwrap_or("")
            .trim()
            .to_string();

        Ok(text)
    }
}

/// Enhances a structured report into a ready-to-paste engineering update.
pub fn enhance_report(
    settings: &AiSettings,
    report_markdown: &str,
    evidence: &str,
    report_format: &str,
    instructions: &str,
) -> Result<String, String> {
    let format_guidance = if report_format == "standup" {
        "Write a short, ready-to-paste standup update. Start with the `# Title — Date` heading from the deterministic report, then use `## Shipped`, `## In Progress`, `## Blockers`, and `## Next` (prefixing items with `**[project]**` where applicable), and finish with `---` and the exact `**Pulse:**` metrics line. Target 100-180 words unless the user instructions say otherwise."
    } else if report_format == "full_detailed" {
        "Write a clear, readable, human-friendly engineering report summarizing what was built, changed, and fixed across each project. Start with the `# Title — Date/Range` heading from the deterministic report, followed by a crisp 2-sentence overview. Then create a `## <project>` section for each active project using concise bullets or very short paragraphs: lead with the outcome in plain language, explain the **before → after** behavior change whenever diffs show it, and reference only key files/classes where helpful (never narrate every line, constant, or helper variable). Keep raw token/message/line-count stats out of the project sections (save them for `**Pulse:**`), and do NOT dump raw commit hashes. Add a short `## Open Items` section for uncommitted WIP, pending tasks, or blockers, and finish with `---` and the exact `**Pulse:**` metrics line."
    } else {
        "Write a structured engineering log. Start with the `# Title — Date/Range` heading from the deterministic report, then use `## Summary`, `## Shipped`, `## In Progress`, `## Blockers`, and finish with `---` and the exact `**Pulse:**` metrics line. Target 250-450 words unless the user instructions say otherwise. Group by project (`**[project]**` or `### project`) when it improves readability."
    };

    let instructions = instructions.trim();
    let instructions_block = if instructions.is_empty() {
        "None."
    } else {
        instructions
    };

    let user_prompt = format!(
        "Refine the deterministic report below into a polished engineering update.\n\n\
         Requested format: {report_format}\n\
         Format guidance: {format_guidance}\n\n\
         User instructions (highest priority):\n{instructions_block}\n\n\
         === DETERMINISTIC REPORT ===\n{report_markdown}\n\
         === END DETERMINISTIC REPORT ===\n\n\
         === STRUCTURED EVIDENCE ===\n{evidence}\n\
         === END STRUCTURED EVIDENCE ===\n\n\
         Write the final message now. Follow the format guidance and user instructions. Do not add a preamble or meta-commentary."
    );

    generate_completion(settings, SYSTEM_PROMPT, &user_prompt)
}

/// Distills one session into a concise title and summary
pub fn distill_session(settings: &AiSettings, session_text: &str) -> Result<String, String> {
    generate_completion(settings, DISTILL_PROMPT, session_text)
}
