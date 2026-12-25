use std::collections::HashSet;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::DateTime;
use rusqlite::Connection;
use serde_json::Value;

use crate::db;
use crate::models::SyncStats;
use crate::openbot;

const LAST_SYNC_KEY: &str = "pi_last_sync_ms";

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Resolves Pi coding agent's sessions directory (`~/.pi/agent/sessions` or env overrides).
pub fn sessions_dir() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("PI_CODING_AGENT_SESSION_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    if let Ok(agent_dir) = std::env::var("PI_CODING_AGENT_DIR") {
        let trimmed = agent_dir.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed).join("sessions"));
        }
    }
    dirs::home_dir().map(|h| h.join(".pi").join("agent").join("sessions"))
}

pub fn sync(diary: &Connection) -> Result<SyncStats, String> {
    let base = match sessions_dir() {
        Some(p) if p.exists() => p,
        _ => {
            return Ok(SyncStats {
                new_sessions: 0,
                updated_sessions: 0,
            })
        }
    };

    let existing_pi_count: i64 = diary
        .query_row(
            "SELECT COUNT(*) FROM sessions WHERE agent = 'pi'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);

    let last_sync: i64 = if existing_pi_count == 0 {
        0
    } else {
        db::get_state(diary, LAST_SYNC_KEY)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0)
    };

    let mut stats = SyncStats {
        new_sessions: 0,
        updated_sessions: 0,
    };
    let mut max_seen_ms = last_sync;
    let automation_roots = openbot::automation_roots(diary);
    let openbot_ids = openbot::provider_session_ids_for(diary);

    let mut jsonl_files: Vec<PathBuf> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&base) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                if let Ok(sub_entries) = std::fs::read_dir(&p) {
                    for f in sub_entries.flatten() {
                        let fp = f.path();
                        if fp.extension().and_then(|s| s.to_str()) == Some("jsonl") {
                            jsonl_files.push(fp);
                        }
                    }
                }
            } else if p.extension().and_then(|s| s.to_str()) == Some("jsonl") {
                jsonl_files.push(p);
            }
        }
    }

    for f_path in jsonl_files {
        let Ok(meta) = f_path.metadata() else {
            continue;
        };
        if meta.len() == 0 {
            continue;
        }
        let mod_ms = meta
            .modified()
            .ok()
            .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);

        if mod_ms < last_sync && last_sync > 0 {
            continue;
        }
        if mod_ms > max_seen_ms {
            max_seen_ms = mod_ms;
        }

        let Some(parsed) = parse_pi_session(&f_path) else {
            continue;
        };

        if parsed.ended_ms > max_seen_ms {
            max_seen_ms = parsed.ended_ms;
        }

        if openbot::is_automation_session(
            &parsed.cwd,
            &parsed.title,
            &parsed.id,
            &automation_roots,
            &openbot_ids,
        ) {
            continue;
        }

        let now = now_ms();
        let resolved_root = db::resolve_git_root(Path::new(&parsed.cwd));
        let resolved_cwd = resolved_root.to_string_lossy().into_owned();
        let proj_name = resolved_root
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .unwrap_or("pi-workspace");

        let Ok(project_id) = db::upsert_project(diary, &resolved_cwd, proj_name, now) else {
            continue;
        };

        let exists: bool = diary
            .query_row(
                "SELECT COUNT(*) > 0 FROM sessions WHERE id = ?1",
                [&parsed.id],
                |r| r.get(0),
            )
            .unwrap_or(false);

        let res = diary.execute(
            "INSERT INTO sessions(
                id, project_id, title, agent, model_provider, model_id,
                tokens_input, tokens_output, tokens_reasoning, cost,
                additions, deletions, files_changed, message_count,
                started_at_ms, ended_at_ms, synced_at_ms
            ) VALUES(?1, ?2, ?3, 'pi', ?4, ?5, ?6, ?7, ?8, ?9, 0, 0, ?10, ?11, ?12, ?13, ?14)
            ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                model_provider = excluded.model_provider,
                model_id = excluded.model_id,
                tokens_input = excluded.tokens_input,
                tokens_output = excluded.tokens_output,
                tokens_reasoning = excluded.tokens_reasoning,
                cost = excluded.cost,
                files_changed = excluded.files_changed,
                message_count = excluded.message_count,
                started_at_ms = excluded.started_at_ms,
                ended_at_ms = excluded.ended_at_ms,
                synced_at_ms = excluded.synced_at_ms",
            rusqlite::params![
                parsed.id,
                project_id,
                parsed.title,
                parsed.provider,
                parsed.model,
                parsed.tokens_in,
                parsed.tokens_out,
                parsed.tokens_cache,
                parsed.cost,
                parsed.files_changed,
                parsed.message_count,
                parsed.started_ms,
                parsed.ended_ms,
                now,
            ],
        );

        if res.is_ok() {
            if exists {
                stats.updated_sessions += 1;
            } else {
                stats.new_sessions += 1;
            }
        }
    }

    if max_seen_ms > 0 {
        db::set_state(diary, LAST_SYNC_KEY, &max_seen_ms.to_string());
    }
    Ok(stats)
}

struct ParsedPiSession {
    id: String,
    cwd: String,
    title: String,
    provider: Option<String>,
    model: Option<String>,
    tokens_in: i64,
    tokens_out: i64,
    tokens_cache: i64,
    cost: f64,
    files_changed: i64,
    message_count: i64,
    started_ms: i64,
    ended_ms: i64,
}

fn extract_content_text(content: &Value) -> String {
    if let Some(s) = content.as_str() {
        return s.trim().to_string();
    }
    if let Some(arr) = content.as_array() {
        let mut parts = Vec::new();
        for item in arr {
            let typ = item.get("type").and_then(|t| t.as_str()).unwrap_or("text");
            if typ == "text" {
                if let Some(t) = item.get("text").and_then(|s| s.as_str()) {
                    let clean = t.trim();
                    if !clean.is_empty() {
                        parts.push(clean);
                    }
                }
            }
        }
        return parts.join(" ");
    }
    String::new()
}

fn clean_prompt_title(raw: &str) -> Option<String> {
    let first_line = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('/') && !l.starts_with('<'))?;
    let collapsed: String = first_line.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let truncated: String = collapsed.chars().take(88).collect();
    if collapsed.chars().count() > 88 {
        Some(format!("{truncated}…"))
    } else {
        Some(truncated)
    }
}

fn parse_pi_session(path: &Path) -> Option<ParsedPiSession> {
    let file = File::open(path).ok()?;
    let reader = BufReader::new(file);

    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("session");
    let fallback_id = stem.rsplit('_').next().unwrap_or(stem);

    let mut raw_id = fallback_id.to_string();
    let mut cwd = String::new();
    let mut provider: Option<String> = None;
    let mut model: Option<String> = None;
    let mut tokens_in: i64 = 0;
    let mut tokens_out: i64 = 0;
    let mut tokens_cache: i64 = 0;
    let mut cost: f64 = 0.0;
    let mut message_count: i64 = 0;
    let mut user_messages: i64 = 0;
    let mut first_title: Option<String> = None;
    let mut touched_files: HashSet<String> = HashSet::new();

    let mut t_min: Option<i64> = None;
    let mut t_max: Option<i64> = None;

    let mut observe_ts = |ms: i64| {
        if ms > 946_684_800_000 {
            t_min = Some(t_min.map_or(ms, |m| m.min(ms)));
            t_max = Some(t_max.map_or(ms, |m| m.max(ms)));
        }
    };

    for line in reader.lines().map_while(Result::ok) {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            continue;
        };

        if let Some(ts_str) = v.get("timestamp").and_then(|s| s.as_str()) {
            if let Ok(dt) = DateTime::parse_from_rfc3339(ts_str) {
                observe_ts(dt.timestamp_millis());
            }
        } else if let Some(ts_num) = v.get("timestamp").and_then(|n| n.as_i64()) {
            observe_ts(ts_num);
        }

        let typ = v.get("type").and_then(|s| s.as_str()).unwrap_or("");
        match typ {
            "session" => {
                if let Some(id) = v.get("id").and_then(|s| s.as_str()) {
                    if !id.is_empty() {
                        raw_id = id.to_string();
                    }
                }
                if let Some(c) = v.get("cwd").and_then(|s| s.as_str()) {
                    if !c.is_empty() {
                        cwd = c.to_string();
                    }
                }
            }
            "model_change" => {
                if let Some(p) = v
                    .get("provider")
                    .and_then(|s| s.as_str())
                    .filter(|s| !s.is_empty())
                {
                    provider = Some(p.to_string());
                }
                if let Some(m) = v
                    .get("modelId")
                    .and_then(|s| s.as_str())
                    .filter(|s| !s.is_empty())
                {
                    model = Some(m.to_string());
                }
            }
            "message" => {
                let Some(msg) = v.get("message") else {
                    continue;
                };
                if let Some(ms) = msg.get("timestamp").and_then(|n| n.as_i64()) {
                    observe_ts(ms);
                }
                let role = msg.get("role").and_then(|s| s.as_str()).unwrap_or("");
                if role == "user" {
                    user_messages += 1;
                    message_count += 1;
                    if first_title.is_none() {
                        if let Some(content) = msg.get("content") {
                            let text = extract_content_text(content);
                            first_title = clean_prompt_title(&text);
                        }
                    }
                } else if role == "assistant" {
                    message_count += 1;
                    if let Some(p) = msg
                        .get("provider")
                        .and_then(|s| s.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        provider = Some(p.to_string());
                    }
                    if let Some(m) = msg
                        .get("model")
                        .and_then(|s| s.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        model = Some(m.to_string());
                    }
                    if let Some(u) = msg.get("usage") {
                        tokens_in += u
                            .get("input")
                            .or_else(|| u.get("input_tokens"))
                            .and_then(|n| n.as_i64())
                            .unwrap_or(0);
                        tokens_out += u
                            .get("output")
                            .or_else(|| u.get("output_tokens"))
                            .and_then(|n| n.as_i64())
                            .unwrap_or(0);
                        tokens_cache += u.get("cacheRead").and_then(|n| n.as_i64()).unwrap_or(0)
                            + u.get("cacheWrite").and_then(|n| n.as_i64()).unwrap_or(0);
                        if let Some(c) = u.get("cost") {
                            cost += c
                                .as_f64()
                                .or_else(|| c.get("total").and_then(|t| t.as_f64()))
                                .unwrap_or(0.0);
                        }
                    }
                    if let Some(arr) = msg.get("content").and_then(|c| c.as_array()) {
                        for block in arr {
                            let btype = block.get("type").and_then(|s| s.as_str()).unwrap_or("");
                            if btype == "toolCall" || btype == "tool_use" {
                                let name = block.get("name").and_then(|s| s.as_str()).unwrap_or("");
                                if matches!(name, "write" | "edit" | "write_file" | "edit_file") {
                                    if let Some(p) = block
                                        .get("arguments")
                                        .or_else(|| block.get("input"))
                                        .and_then(|a| a.get("path").or_else(|| a.get("file_path")))
                                        .and_then(|s| s.as_str())
                                    {
                                        touched_files.insert(p.to_string());
                                    }
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    let started_ms = t_min?;
    let ended_ms = t_max.unwrap_or(started_ms);
    if user_messages == 0 {
        return None;
    }

    if cwd.is_empty() {
        cwd = dirs::home_dir()
            .map(|h| h.to_string_lossy().into_owned())
            .unwrap_or_default();
    }

    let title = first_title
        .unwrap_or_else(|| format!("Pi session {}", raw_id.chars().take(8).collect::<String>()));

    Some(ParsedPiSession {
        id: format!("pi_{raw_id}"),
        cwd,
        title,
        provider,
        model,
        tokens_in,
        tokens_out,
        tokens_cache,
        cost,
        files_changed: touched_files.len() as i64,
        message_count,
        started_ms,
        ended_ms,
    })
}
