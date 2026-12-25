use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::{DateTime, NaiveDateTime, Utc};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use crate::db;
use crate::models::SyncStats;
use crate::openbot;

const LAST_SYNC_KEY: &str = "agy_last_sync_ms";

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Returns existing Antigravity roots (`~/.gemini/antigravity` and `~/.gemini/antigravity-cli`).
pub fn agy_roots() -> Vec<PathBuf> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    let gemini = home.join(".gemini");
    ["antigravity", "antigravity-cli"]
        .into_iter()
        .map(|sub| gemini.join(sub))
        .filter(|p| p.exists())
        .collect()
}

#[derive(Default, Clone)]
struct SummaryMeta {
    title: String,
    preview: String,
    step_count: i64,
    last_modified_ms: Option<i64>,
    last_user_input_ms: Option<i64>,
    workspace_path: Option<String>,
    is_subagent: bool,
}

fn open_ro_or_copy(path: &Path, tag: &str) -> Option<Connection> {
    if let Ok(c) = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        if c.prepare("SELECT 1 FROM sqlite_master LIMIT 1").is_ok() {
            return Some(c);
        }
    }
    let pid = std::process::id();
    let tmp_base = std::env::temp_dir().join(format!("breadcrumbs-agy-{tag}-{pid}"));
    let _ = std::fs::remove_dir_all(&tmp_base);
    std::fs::create_dir_all(&tmp_base).ok()?;
    let dst_db = tmp_base.join("summaries.db");
    for suffix in ["", "-wal", "-shm"] {
        let mut src_os = path.as_os_str().to_os_string();
        src_os.push(suffix);
        let src = PathBuf::from(src_os);
        if src.exists() {
            let mut dst_os = dst_db.as_os_str().to_os_string();
            dst_os.push(suffix);
            let _ = std::fs::copy(&src, PathBuf::from(dst_os));
        }
    }
    Connection::open_with_flags(
        &dst_db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()
}

fn parse_any_datetime_ms(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with("0001-") {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        let ms = dt.timestamp_millis();
        if ms > 946_684_800_000 {
            return Some(ms);
        }
    }
    // SQLite datetime format e.g. "2026-08-04 00:26:16.072832+00:00"
    let normalized = trimmed.replacen(' ', "T", 1);
    if let Ok(dt) = DateTime::parse_from_rfc3339(&normalized) {
        let ms = dt.timestamp_millis();
        if ms > 946_684_800_000 {
            return Some(ms);
        }
    }
    if let Ok(ndt) = NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S%.f") {
        let ms = DateTime::<Utc>::from_naive_utc_and_offset(ndt, Utc).timestamp_millis();
        if ms > 946_684_800_000 {
            return Some(ms);
        }
    }
    None
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn decode_workspace_uris(raw_json: &str) -> Option<String> {
    let arr: Vec<String> = serde_json::from_str(raw_json).ok()?;
    let first = arr.first()?.trim();
    if first.is_empty() {
        return None;
    }
    let decoded = percent_decode(first);
    if let Some(rest) = decoded.strip_prefix("file://") {
        let bytes = rest.as_bytes();
        // Windows URI e.g. "/c:/Users/andre/..."
        if bytes.len() >= 3
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b':'
        {
            return Some(rest[1..].to_string());
        }
        return Some(rest.to_string());
    }
    Some(decoded)
}

fn load_summaries_db(root: &Path, tag: &str) -> HashMap<String, SummaryMeta> {
    let mut map = HashMap::new();
    let db_path = root.join("conversation_summaries.db");
    if !db_path.exists() {
        return map;
    }
    let Some(conn) = open_ro_or_copy(&db_path, tag) else {
        return map;
    };
    let sql = "SELECT conversation_id, title, preview, step_count, last_modified_time,
                      workspace_uris, parent_conversation_id, nesting_depth, last_user_input_time
               FROM conversation_summaries";
    let Ok(mut stmt) = conn.prepare(sql) else {
        return map;
    };
    let Ok(rows) = stmt.query_map([], |r| {
        let id: String = r.get(0)?;
        let title: String = r.get::<_, Option<String>>(1)?.unwrap_or_default();
        let preview: String = r.get::<_, Option<String>>(2)?.unwrap_or_default();
        let step_count: i64 = r.get::<_, Option<i64>>(3)?.unwrap_or(0);
        let last_mod_str: String = r.get::<_, Option<String>>(4)?.unwrap_or_default();
        let uris: String = r.get::<_, Option<String>>(5)?.unwrap_or_default();
        let parent_id: String = r.get::<_, Option<String>>(6)?.unwrap_or_default();
        let depth: i64 = r.get::<_, Option<i64>>(7)?.unwrap_or(0);
        let last_input_str: String = r.get::<_, Option<String>>(8)?.unwrap_or_default();
        Ok((
            id,
            SummaryMeta {
                title: title.trim().to_string(),
                preview: preview.trim().to_string(),
                step_count,
                last_modified_ms: parse_any_datetime_ms(&last_mod_str),
                last_user_input_ms: parse_any_datetime_ms(&last_input_str),
                workspace_path: decode_workspace_uris(&uris),
                is_subagent: !parent_id.trim().is_empty() || depth > 0,
            },
        ))
    }) else {
        return map;
    };

    for item in rows.flatten() {
        map.insert(item.0, item.1);
    }
    map
}

fn load_history_map(root: &Path) -> HashMap<String, (Option<String>, Option<String>)> {
    let mut map = HashMap::new();
    let hist_path = root.join("history.jsonl");
    let Ok(file) = File::open(hist_path) else {
        return map;
    };
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let Some(cid) = v.get("conversationId").and_then(|s| s.as_str()) else {
            continue;
        };
        let display = v
            .get("display")
            .and_then(|s| s.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && !s.starts_with('/'));
        let workspace = v
            .get("workspace")
            .and_then(|s| s.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        map.entry(cid.to_string()).or_insert((display, workspace));
    }
    map
}

fn read_annotation_title(root: &Path, conv_id: &str) -> Option<String> {
    let p = root.join("annotations").join(format!("{conv_id}.pbtxt"));
    let content = std::fs::read_to_string(p).ok()?;
    for line in content.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("title:") {
            let unquoted = rest.trim().trim_matches('"').trim();
            if !unquoted.is_empty() {
                return Some(unquoted.replace("\\\"", "\""));
            }
        }
    }
    None
}

#[derive(Default)]
struct TranscriptStats {
    started_ms: Option<i64>,
    ended_ms: Option<i64>,
    model: Option<String>,
    tokens_in: i64,
    tokens_out: i64,
    tokens_cache: i64,
    message_count: i64,
    user_messages: i64,
    first_prompt: Option<String>,
    touched_files: HashSet<String>,
    inferred_workspace: Option<String>,
}

fn extract_user_request_text(raw: &str) -> Option<String> {
    let body = if let Some(start) = raw.find("<USER_REQUEST>") {
        let after = &raw[start + "<USER_REQUEST>".len()..];
        if let Some(end) = after.find("</USER_REQUEST>") {
            &after[..end]
        } else {
            after
        }
    } else {
        raw
    };

    let line = body
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('<') && !l.starts_with('/'))?;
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

fn clean_json_encoded_arg(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Ok(unquoted) = serde_json::from_str::<String>(trimmed) {
        return unquoted;
    }
    trimmed.trim_matches('"').to_string()
}

fn collect_tool_call_files(tc: &Value, stats: &mut TranscriptStats) {
    let items: Vec<&Value> = if let Some(arr) = tc.as_array() {
        arr.iter().collect()
    } else if tc.is_object() {
        vec![tc]
    } else {
        return;
    };

    for item in items {
        let name = item.get("name").and_then(|s| s.as_str()).unwrap_or("");
        let Some(args) = item.get("args") else {
            continue;
        };
        let path_val = args
            .get("Path")
            .or_else(|| args.get("TargetFile"))
            .or_else(|| args.get("path"))
            .and_then(|s| s.as_str())
            .map(clean_json_encoded_arg);

        if let Some(p) = path_val {
            if matches!(
                name,
                "write_file" | "edit_file" | "replace_file_content" | "multi_replace_file_content"
            ) && !p.contains(".gemini")
            {
                stats.touched_files.insert(p.clone());
            }
            if stats.inferred_workspace.is_none()
                && !p.contains(".gemini")
                && !p.contains(".agents")
            {
                let candidate = Path::new(&p);
                let base = if candidate.is_file() {
                    candidate.parent().unwrap_or(candidate)
                } else {
                    candidate
                };
                let root = db::resolve_git_root(base);
                if root.join(".git").exists() {
                    stats.inferred_workspace = Some(root.to_string_lossy().into_owned());
                }
            }
        }
    }
}

fn parse_transcript(path: &Path) -> Option<TranscriptStats> {
    let file = File::open(path).ok()?;
    let mut st = TranscriptStats::default();

    for line in BufReader::new(file).lines().map_while(Result::ok) {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            continue;
        };

        if let Some(ts_str) = v.get("created_at").and_then(|s| s.as_str()) {
            if let Some(ms) = parse_any_datetime_ms(ts_str) {
                st.started_ms = Some(st.started_ms.map_or(ms, |m| m.min(ms)));
                st.ended_ms = Some(st.ended_ms.map_or(ms, |m| m.max(ms)));
            }
        }

        let typ = v.get("type").and_then(|s| s.as_str()).unwrap_or("");
        match typ {
            "USER_INPUT" => {
                st.user_messages += 1;
                st.message_count += 1;
                if st.first_prompt.is_none() {
                    if let Some(c) = v.get("content").and_then(|s| s.as_str()) {
                        st.first_prompt = extract_user_request_text(c);
                    }
                }
            }
            "PLANNER_RESPONSE" => {
                st.message_count += 1;
                if let Some(m) = v
                    .get("model")
                    .and_then(|s| s.as_str())
                    .filter(|s| !s.is_empty())
                {
                    st.model = Some(m.to_string());
                }
                st.tokens_in += v.get("input_tokens").and_then(|n| n.as_i64()).unwrap_or(0);
                st.tokens_out += v.get("output_tokens").and_then(|n| n.as_i64()).unwrap_or(0);
                st.tokens_cache += v
                    .get("cache_read_tokens")
                    .and_then(|n| n.as_i64())
                    .unwrap_or(0);
                if let Some(tc) = v.get("tool_calls") {
                    collect_tool_call_files(tc, &mut st);
                }
            }
            _ => {}
        }
    }

    if st.user_messages == 0 && st.message_count == 0 {
        return None;
    }
    Some(st)
}

pub fn sync(diary: &Connection) -> Result<SyncStats, String> {
    let roots = agy_roots();
    if roots.is_empty() {
        return Ok(SyncStats {
            new_sessions: 0,
            updated_sessions: 0,
        });
    }

    let existing_agy_count: i64 = diary
        .query_row(
            "SELECT COUNT(*) FROM sessions WHERE agent = 'agy'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);

    let last_sync: i64 = if existing_agy_count == 0 {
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

    for (idx, root) in roots.iter().enumerate() {
        let tag = format!("r{idx}");
        let summaries = load_summaries_db(root, &tag);
        let history = load_history_map(root);

        let mut all_ids: HashSet<String> = summaries.keys().cloned().collect();
        let brain_dir = root.join("brain");
        if let Ok(entries) = std::fs::read_dir(&brain_dir) {
            for e in entries.flatten() {
                if e.path().is_dir() {
                    if let Some(name) = e.file_name().to_str() {
                        if !name.starts_with('.') {
                            all_ids.insert(name.to_string());
                        }
                    }
                }
            }
        }

        for conv_id in all_ids {
            let summary = summaries.get(&conv_id);
            if summary.map(|s| s.is_subagent).unwrap_or(false) {
                continue;
            }

            let transcript_path = brain_dir
                .join(&conv_id)
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");

            let transcript_mod_ms = transcript_path
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);

            let summary_mod_ms = summary.and_then(|s| s.last_modified_ms).unwrap_or(0);
            let candidate_mod_ms = transcript_mod_ms.max(summary_mod_ms);

            if last_sync > 0 && candidate_mod_ms > 0 && candidate_mod_ms < last_sync {
                continue;
            }
            if candidate_mod_ms > max_seen_ms {
                max_seen_ms = candidate_mod_ms;
            }

            let t_stats = if transcript_path.exists() {
                parse_transcript(&transcript_path)
            } else {
                None
            };

            let ended_ms = match t_stats
                .as_ref()
                .and_then(|t| t.ended_ms)
                .or(summary.and_then(|s| s.last_modified_ms))
            {
                Some(ms) => ms,
                None => continue,
            };

            let started_ms = t_stats
                .as_ref()
                .and_then(|t| t.started_ms)
                .or_else(|| {
                    summary
                        .and_then(|s| s.last_user_input_ms)
                        .filter(|&t| t <= ended_ms)
                })
                .unwrap_or(ended_ms);

            if ended_ms > max_seen_ms {
                max_seen_ms = ended_ms;
            }

            let msg_count = t_stats
                .as_ref()
                .map(|t| t.message_count)
                .filter(|&c| c > 0)
                .or_else(|| summary.map(|s| s.step_count).filter(|&c| c > 0))
                .unwrap_or(0);

            if msg_count == 0 {
                continue;
            }

            let hist_entry = history.get(&conv_id);

            let title = summary
                .map(|s| s.title.clone())
                .filter(|s| !s.is_empty())
                .or_else(|| summary.map(|s| s.preview.clone()).filter(|s| !s.is_empty()))
                .or_else(|| read_annotation_title(root, &conv_id))
                .or_else(|| hist_entry.and_then(|h| h.0.clone()))
                .or_else(|| t_stats.as_ref().and_then(|t| t.first_prompt.clone()))
                .unwrap_or_else(|| {
                    format!(
                        "Antigravity session {}",
                        conv_id.chars().take(8).collect::<String>()
                    )
                });

            let workspace = summary
                .and_then(|s| s.workspace_path.clone())
                .or_else(|| hist_entry.and_then(|h| h.1.clone()))
                .or_else(|| t_stats.as_ref().and_then(|t| t.inferred_workspace.clone()));

            let Some(raw_ws) = workspace else {
                // Skip non-workspace scratch chats that have no project binding
                continue;
            };

            if openbot::is_automation_session(
                &raw_ws,
                &title,
                &conv_id,
                &automation_roots,
                &openbot_ids,
            ) {
                continue;
            }

            let resolved_root = db::resolve_git_root(Path::new(&raw_ws));
            let resolved_cwd = resolved_root.to_string_lossy().into_owned();
            let proj_name = resolved_root
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|n| !n.is_empty())
                .unwrap_or("agy-project");

            let now = now_ms();
            let Ok(project_id) = db::upsert_project(diary, &resolved_cwd, proj_name, now) else {
                continue;
            };

            let model = t_stats
                .as_ref()
                .and_then(|t| t.model.clone())
                .or_else(|| Some("gemini".into()));
            let provider = match model.as_deref().unwrap_or("") {
                m if m.contains("claude") => "anthropic",
                m if m.contains("gpt") => "openai",
                _ => "google",
            };

            let tokens_in = t_stats.as_ref().map(|t| t.tokens_in).unwrap_or(0);
            let tokens_out = t_stats.as_ref().map(|t| t.tokens_out).unwrap_or(0);
            let tokens_cache = t_stats.as_ref().map(|t| t.tokens_cache).unwrap_or(0);
            let files_changed = t_stats
                .as_ref()
                .map(|t| t.touched_files.len() as i64)
                .unwrap_or(0);

            let session_id = format!("agy_{conv_id}");
            let exists: bool = diary
                .query_row(
                    "SELECT COUNT(*) > 0 FROM sessions WHERE id = ?1",
                    [&session_id],
                    |r| r.get(0),
                )
                .unwrap_or(false);

            let res = diary.execute(
                "INSERT INTO sessions(
                    id, project_id, title, agent, model_provider, model_id,
                    tokens_input, tokens_output, tokens_reasoning, cost,
                    additions, deletions, files_changed, message_count,
                    started_at_ms, ended_at_ms, synced_at_ms
                ) VALUES(?1, ?2, ?3, 'agy', ?4, ?5, ?6, ?7, ?8, 0, 0, 0, ?9, ?10, ?11, ?12, ?13)
                ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title,
                    model_provider = excluded.model_provider,
                    model_id = CASE WHEN excluded.model_id = 'gemini' AND sessions.model_id IS NOT NULL AND sessions.model_id != 'gemini' THEN sessions.model_id ELSE excluded.model_id END,
                    tokens_input = MAX(sessions.tokens_input, excluded.tokens_input),
                    tokens_output = MAX(sessions.tokens_output, excluded.tokens_output),
                    tokens_reasoning = MAX(sessions.tokens_reasoning, excluded.tokens_reasoning),
                    files_changed = MAX(sessions.files_changed, excluded.files_changed),
                    message_count = MAX(sessions.message_count, excluded.message_count),
                    started_at_ms = MIN(sessions.started_at_ms, excluded.started_at_ms),
                    ended_at_ms = MAX(sessions.ended_at_ms, excluded.ended_at_ms),
                    synced_at_ms = excluded.synced_at_ms",
                rusqlite::params![
                    session_id,
                    project_id,
                    title,
                    provider,
                    model,
                    tokens_in,
                    tokens_out,
                    tokens_cache,
                    files_changed,
                    msg_count,
                    started_ms,
                    ended_ms,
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
    }

    if max_seen_ms > 0 {
        db::set_state(diary, LAST_SYNC_KEY, &max_seen_ms.to_string());
    }
    Ok(stats)
}
