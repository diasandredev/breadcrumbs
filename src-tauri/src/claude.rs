use std::collections::{HashMap, HashSet};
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

const LAST_SYNC_KEY: &str = "claude_last_sync_ms";

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn claude_dir() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".claude"))
}

/// Reads ~/.claude/history.jsonl to map sessionId -> display prompt / title
fn load_history_prompts(claude_base: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let history_file = claude_base.join("history.jsonl");
    if !history_file.exists() {
        return map;
    }

    if let Ok(file) = File::open(history_file) {
        let reader = BufReader::new(file);
        for line in reader.lines().map_while(Result::ok) {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                if let (Some(sid), Some(display)) = (
                    v.get("sessionId").and_then(|s| s.as_str()),
                    v.get("display").and_then(|s| s.as_str()),
                ) {
                    let clean = display.trim();
                    if !clean.is_empty() && !clean.starts_with('/') {
                        // Keep the earliest non-command prompt as session title if not already present
                        map.entry(sid.to_string())
                            .or_insert_with(|| clean.to_string());
                    }
                }
            }
        }
    }
    map
}

pub fn sync(diary: &Connection) -> Result<SyncStats, String> {
    let base = match claude_dir() {
        Some(p) if p.exists() => p,
        _ => {
            return Ok(SyncStats {
                new_sessions: 0,
                updated_sessions: 0,
            })
        }
    };

    let projects_dir = base.join("projects");
    if !projects_dir.exists() {
        return Ok(SyncStats {
            new_sessions: 0,
            updated_sessions: 0,
        });
    }

    let prompts = load_history_prompts(&base);
    let last_sync: i64 = db::get_state(diary, LAST_SYNC_KEY)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    let mut stats = SyncStats {
        new_sessions: 0,
        updated_sessions: 0,
    };

    let mut max_seen_ms = last_sync;
    let automation_roots = openbot::automation_roots(diary);
    let openbot_ids = openbot::provider_session_ids_for(diary);

    // Scan all *.jsonl files in subdirectories of ~/.claude/projects/
    let Ok(proj_entries) = std::fs::read_dir(&projects_dir) else {
        return Ok(stats);
    };

    for p_entry in proj_entries.flatten() {
        let p_path = p_entry.path();
        if !p_path.is_dir() {
            continue;
        }

        let Ok(files) = std::fs::read_dir(&p_path) else {
            continue;
        };

        for f_entry in files.flatten() {
            let f_path = f_entry.path();
            if f_path.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                continue;
            }
            if let Some(fname) = f_path.file_name().and_then(|s| s.to_str()) {
                if fname.starts_with("agent-") {
                    continue;
                }
            }

            // Skip 0-byte empty session files and ancient unmodified files
            if let Ok(meta) = f_path.metadata() {
                if meta.len() == 0 {
                    continue;
                }
                if let Ok(modified) = meta.modified() {
                    let mod_ms = modified
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_millis() as i64)
                        .unwrap_or(0);
                    if mod_ms < last_sync && last_sync > 0 {
                        continue;
                    }
                }
            }

            if let Some((
                sess_id,
                cwd,
                title,
                model,
                tin,
                tout,
                treasons,
                files_changed,
                msgs,
                t0,
                t1,
            )) = parse_session_file(&f_path, &prompts)
            {
                if t1 > max_seen_ms {
                    max_seen_ms = t1;
                }

                if openbot::is_automation_session(
                    &cwd,
                    &title,
                    &sess_id,
                    &automation_roots,
                    &openbot_ids,
                ) {
                    continue;
                }

                let now = now_ms();
                let resolved_root = db::resolve_git_root(Path::new(&cwd));
                let resolved_cwd = resolved_root.to_string_lossy().into_owned();
                let proj_name = resolved_root
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("project");

                let project_id = match db::upsert_project(diary, &resolved_cwd, proj_name, now) {
                    Ok(id) => id,
                    Err(_) => continue,
                };

                let exists: bool = diary
                    .query_row(
                        "SELECT COUNT(*) > 0 FROM sessions WHERE id = ?1",
                        [&sess_id],
                        |r| r.get(0),
                    )
                    .unwrap_or(false);

                let res = diary.execute(
                    "INSERT INTO sessions(
                        id, project_id, title, agent, model_provider, model_id,
                        tokens_input, tokens_output, tokens_reasoning, cost,
                        additions, deletions, files_changed, message_count,
                        started_at_ms, ended_at_ms, synced_at_ms
                    ) VALUES(?1, ?2, ?3, 'claude-code', 'anthropic', ?4, ?5, ?6, ?7, 0, 0, 0, ?8, ?9, ?10, ?11, ?12)
                    ON CONFLICT(id) DO UPDATE SET
                        title = excluded.title,
                        model_id = excluded.model_id,
                        tokens_input = excluded.tokens_input,
                        tokens_output = excluded.tokens_output,
                        tokens_reasoning = excluded.tokens_reasoning,
                        files_changed = excluded.files_changed,
                        message_count = excluded.message_count,
                        started_at_ms = excluded.started_at_ms,
                        ended_at_ms = excluded.ended_at_ms,
                        synced_at_ms = excluded.synced_at_ms",
                    rusqlite::params![
                        sess_id,
                        project_id,
                        title,
                        model,
                        tin,
                        tout,
                        treasons,
                        files_changed,
                        msgs,
                        t0,
                        t1,
                        now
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
        }
    }

    db::set_state(diary, LAST_SYNC_KEY, &max_seen_ms.to_string());
    Ok(stats)
}

#[allow(clippy::type_complexity)]
fn parse_session_file(
    path: &Path,
    prompts: &HashMap<String, String>,
) -> Option<(
    String,
    String,
    String,
    String,
    i64,
    i64,
    i64,
    i64,
    i64,
    i64,
    i64,
)> {
    let file = File::open(path).ok()?;
    let reader = BufReader::new(file);

    let session_id_from_file = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();

    let mut detected_session_id = session_id_from_file.clone();
    let mut cwd = String::new();
    let mut model = String::from("claude");
    let mut tokens_in: i64 = 0;
    let mut tokens_out: i64 = 0;
    let mut tokens_reasoning: i64 = 0;
    let mut message_count: i64 = 0;
    let mut user_messages: i64 = 0;
    let mut first_user_prompt = String::new();
    let mut touched_files: HashSet<String> = HashSet::new();

    let mut t_min: Option<i64> = None;
    let mut t_max: Option<i64> = None;

    for line in reader.lines().map_while(Result::ok) {
        if line.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            continue;
        };

        if v.get("isSidechain")
            .and_then(|b| b.as_bool())
            .unwrap_or(false)
        {
            continue;
        }

        if cwd.is_empty() {
            if let Some(c) = v.get("cwd").and_then(|s| s.as_str()) {
                cwd = c.to_string();
            }
        }

        if let Some(sid) = v.get("sessionId").and_then(|s| s.as_str()) {
            detected_session_id = sid.to_string();
        }

        // Parse timestamps
        if let Some(ts_str) = v.get("timestamp").and_then(|s| s.as_str()) {
            if let Ok(dt) = DateTime::parse_from_rfc3339(ts_str) {
                let ms = dt.timestamp_millis();
                t_min = Some(t_min.map_or(ms, |m| m.min(ms)));
                t_max = Some(t_max.map_or(ms, |m| m.max(ms)));
            }
        }

        let typ = v.get("type").and_then(|s| s.as_str()).unwrap_or("");
        if typ == "user" {
            user_messages += 1;
            message_count += 1;
            if first_user_prompt.is_empty() {
                if let Some(msg) = v.get("message") {
                    if let Some(extracted) = extract_claude_user_text(msg) {
                        first_user_prompt = extracted;
                    }
                }
            }
        } else if typ == "assistant" {
            message_count += 1;
            if let Some(msg) = v.get("message") {
                if let Some(m) = msg.get("model").and_then(|s| s.as_str()) {
                    model = m.to_string();
                }
                if let Some(u) = msg.get("usage") {
                    tokens_in += u.get("input_tokens").and_then(|n| n.as_i64()).unwrap_or(0);
                    tokens_out += u.get("output_tokens").and_then(|n| n.as_i64()).unwrap_or(0);
                    tokens_reasoning += u
                        .get("cache_creation_input_tokens")
                        .and_then(|n| n.as_i64())
                        .unwrap_or(0)
                        + u.get("cache_read_input_tokens")
                            .and_then(|n| n.as_i64())
                            .unwrap_or(0);
                }
                if let Some(arr) = msg.get("content").and_then(|c| c.as_array()) {
                    for block in arr {
                        if block.get("type").and_then(|t| t.as_str()) == Some("tool_use") {
                            let tool_name =
                                block.get("name").and_then(|s| s.as_str()).unwrap_or("");
                            if matches!(tool_name, "Edit" | "MultiEdit" | "Write" | "NotebookEdit")
                            {
                                if let Some(fp) = block
                                    .get("input")
                                    .and_then(|i| {
                                        i.get("file_path").or_else(|| i.get("notebook_path"))
                                    })
                                    .and_then(|s| s.as_str())
                                {
                                    touched_files.insert(fp.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Never stamp now_ms() on empty/corrupt files; skip sessions with zero meaningful interaction
    let t0 = t_min?;
    let t1 = t_max.unwrap_or(t0);
    if user_messages == 0 || (tokens_in == 0 && tokens_out == 0 && first_user_prompt.is_empty()) {
        return None;
    }

    // If cwd wasn't found in events, infer from parent dir name (handles Windows "C--Users-..." and Unix "-Users-..." slugs)
    if cwd.is_empty() {
        if let Some(parent) = path
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|s| s.to_str())
        {
            cwd = infer_cwd_from_slug(parent);
        }
    }

    if cwd.is_empty() {
        cwd = dirs::home_dir()
            .map(|h| h.to_string_lossy().to_string())
            .unwrap_or_default();
    }

    // Determine clean title:
    // 1. History prompt from history.jsonl
    // 2. First user prompt from transcript
    // 3. Fallback to session ID snippet
    let title = prompts
        .get(&detected_session_id)
        .cloned()
        .filter(|s| !s.is_empty())
        .or((!first_user_prompt.is_empty()).then_some(first_user_prompt))
        .unwrap_or_else(|| {
            format!(
                "Claude session {}",
                detected_session_id.chars().take(8).collect::<String>()
            )
        });

    Some((
        detected_session_id,
        cwd,
        title,
        model,
        tokens_in,
        tokens_out,
        tokens_reasoning,
        touched_files.len() as i64,
        message_count,
        t0,
        t1,
    ))
}

fn extract_claude_user_text(msg: &Value) -> Option<String> {
    let raw = if let Some(s) = msg.as_str() {
        s.to_string()
    } else if let Some(content) = msg.get("content") {
        if let Some(s) = content.as_str() {
            s.to_string()
        } else if let Some(arr) = content.as_array() {
            arr.iter()
                .filter(|b| b.get("type").and_then(|t| t.as_str()).unwrap_or("text") == "text")
                .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                .collect::<Vec<_>>()
                .join(" ")
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    let line = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('/') && !l.starts_with('<'))?;
    let collapsed = line.split_whitespace().collect::<Vec<_>>().join(" ");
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

fn resolve_slug_segments(root: PathBuf, parts: &[&str]) -> PathBuf {
    let mut cur = root;
    let mut i = 0;
    while i < parts.len() {
        if parts[i].is_empty() {
            i += 1;
            continue;
        }
        let mut matched = None;
        if cur.is_dir() {
            for end in ((i + 1)..=parts.len()).rev() {
                let candidate_name = parts[i..end].join("-");
                let candidate = cur.join(&candidate_name);
                if candidate.exists() {
                    matched = Some((candidate, end));
                    break;
                }
            }
        }
        if let Some((next_path, next_i)) = matched {
            cur = next_path;
            i = next_i;
        } else {
            cur = cur.join(parts[i]);
            i += 1;
        }
    }
    cur
}

fn infer_cwd_from_slug(slug: &str) -> String {
    let bytes = slug.as_bytes();
    // Windows Claude slug: e.g. "C--Users-andre-Documents-Projects-next-stop"
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && &slug[1..3] == "--" {
        let drive = (bytes[0] as char).to_ascii_uppercase();
        let root = PathBuf::from(format!("{drive}:\\"));
        let parts: Vec<&str> = slug[3..].split('-').collect();
        return resolve_slug_segments(root, &parts)
            .to_string_lossy()
            .into_owned();
    }
    // Unix Claude slug: e.g. "-Users-andre-Git-breadcrumbs"
    if let Some(stripped) = slug.strip_prefix('-') {
        let root = PathBuf::from("/");
        let parts: Vec<&str> = stripped.split('-').collect();
        return resolve_slug_segments(root, &parts)
            .to_string_lossy()
            .into_owned();
    }
    slug.replace("--", "/").replace('-', "/")
}
