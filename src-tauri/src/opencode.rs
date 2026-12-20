use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags};

use crate::db;
use crate::models::SyncStats;
use crate::openbot;

const LAST_UPDATED_KEY: &str = "opencode_last_time_updated";
const V2_LAST_UPDATED_KEY: &str = "opencode_v2_last_time_updated";
const BATCH_SIZE: i64 = 500;

/// Known session tables, newest format first. OpenCode 2.x migrated sessions to
/// `session_v2`; the legacy `session` table may still exist alongside it after
/// an in-place upgrade, so we sync both.
const SESSION_SOURCES: &[(&str, &str)] = &[
    ("session_v2", V2_LAST_UPDATED_KEY),
    ("session", LAST_UPDATED_KEY),
];

pub fn source_db_path() -> Option<PathBuf> {
    let primary = dirs::home_dir().map(|h| {
        h.join(".local")
            .join("share")
            .join("opencode")
            .join("opencode.db")
    });
    if let Some(ref p) = primary {
        if p.exists() {
            return primary;
        }
    }
    for fallback_base in [dirs::data_local_dir(), dirs::data_dir()]
        .into_iter()
        .flatten()
    {
        let candidate = fallback_base.join("opencode").join("opencode.db");
        if candidate.exists() {
            return Some(candidate);
        }
    }
    primary
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn open_source(path: &Path) -> Result<Connection, String> {
    Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| e.to_string())
}

/// Fallback when the WAL cannot be initialized read-only (e.g. opencode not
/// running or Windows file-locking): copy db + wal/shm sidecars into a temp dir.
fn open_source_via_copy(path: &Path) -> Result<Connection, String> {
    let pid = std::process::id();
    let tmp_base = std::env::temp_dir().join(format!("breadcrumbs-opencode-copy-{pid}"));
    let _ = std::fs::remove_dir_all(&tmp_base);
    std::fs::create_dir_all(&tmp_base).map_err(|e| e.to_string())?;
    let dst_db = tmp_base.join("opencode.db");
    for suffix in ["", "-wal", "-shm"] {
        let mut src_os = path.as_os_str().to_os_string();
        src_os.push(suffix);
        let src = PathBuf::from(src_os);
        if src.exists() {
            let mut dst_os = dst_db.as_os_str().to_os_string();
            dst_os.push(suffix);
            let dst = PathBuf::from(dst_os);
            std::fs::copy(&src, &dst).map_err(|e| format!("copy failed: {e}"))?;
        }
    }
    open_source(&dst_db)
}

fn table_columns(conn: &Connection, table: &str) -> HashSet<String> {
    let mut stmt = match conn.prepare(&format!("PRAGMA table_info({table})")) {
        Ok(s) => s,
        Err(_) => return HashSet::new(),
    };
    let rows = match stmt.query_map([], |r| r.get::<_, String>(1)) {
        Ok(rows) => rows,
        Err(_) => return HashSet::new(),
    };
    rows.filter_map(|r| r.ok()).collect()
}

struct SourceSchema {
    table: &'static str,
    cursor_key: &'static str,
    has_parent_id: bool,
    message_count_sql: Option<String>,
    first_user_data_sql: Option<String>,
    select_cols: Vec<&'static str>,
}

const OPTIONAL_COLS: &[&str] = &[
    "slug",
    "agent",
    "model",
    "metadata",
    "cost",
    "tokens_input",
    "tokens_output",
    "tokens_reasoning",
    "tokens_cache_read",
    "tokens_cache_write",
    "summary_additions",
    "summary_deletions",
    "summary_files",
];

fn inspect_source(
    conn: &Connection,
    table: &'static str,
    cursor_key: &'static str,
) -> Option<SourceSchema> {
    let cols = table_columns(conn, table);
    let required = ["id", "directory", "title", "time_created", "time_updated"];
    if !required.iter().all(|c| cols.contains(*c)) {
        return None;
    }

    let present: Vec<&'static str> = OPTIONAL_COLS
        .iter()
        .copied()
        .filter(|c| cols.contains(*c))
        .collect();

    // OpenCode 2.x stores messages in `session_message` with a `type` column;
    // older databases use `message`. Count only real user/assistant turns so
    // the number stays comparable with the legacy format.
    let message_count_sql =
        if table == "session_v2" && table_columns(conn, "session_message").contains("session_id") {
            let limit_to_turns = table_columns(conn, "session_message").contains("type");
            Some(if limit_to_turns {
                "(SELECT COUNT(*) FROM session_message m WHERE m.session_id = s.id \
             AND m.type IN ('user', 'assistant'))"
                    .to_string()
            } else {
                "(SELECT COUNT(*) FROM session_message m WHERE m.session_id = s.id)".to_string()
            })
        } else if table_columns(conn, "message").contains("session_id") {
            Some("(SELECT COUNT(*) FROM message m WHERE m.session_id = s.id)".to_string())
        } else {
            None
        };

    // V2 often leaves `title` NULL until a summary is generated. Fall back to
    // the first user prompt so the diary shows something meaningful.
    let session_message_cols = table_columns(conn, "session_message");
    let first_user_data_sql = if table == "session_v2"
        && session_message_cols.contains("data")
        && session_message_cols.contains("type")
    {
        let order = if session_message_cols.contains("seq") {
            "m.seq"
        } else {
            "m.time_created"
        };
        Some(format!(
            "(SELECT m.data FROM session_message m WHERE m.session_id = s.id \
             AND m.type = 'user' ORDER BY {order} LIMIT 1)"
        ))
    } else {
        None
    };

    Some(SourceSchema {
        table,
        cursor_key,
        has_parent_id: cols.contains("parent_id"),
        message_count_sql,
        first_user_data_sql,
        select_cols: present,
    })
}

fn discover_sources(conn: &Connection) -> Vec<SourceSchema> {
    SESSION_SOURCES
        .iter()
        .filter_map(|(table, key)| inspect_source(conn, table, key))
        .collect()
}

fn parse_model(raw: Option<String>) -> (Option<String>, Option<String>) {
    let Some(raw) = raw else {
        return (None, None);
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else {
        // not JSON — treat as plain model id
        return (None, Some(raw));
    };
    (
        v.get("providerID")
            .and_then(|x| x.as_str())
            .map(String::from),
        v.get("id").and_then(|x| x.as_str()).map(String::from),
    )
}

fn is_acp_metadata(metadata: Option<&str>) -> bool {
    metadata
        .map(|raw| raw.contains("opencode.acp."))
        .unwrap_or(false)
}

/// Decides which OpenCode sessions belong to an automation harness (OpenBot)
/// and must stay out of the human dev diary.
struct AutomationPolicy {
    roots: Vec<String>,
    provider_session_ids: HashSet<String>,
    treat_acp_as_automation: bool,
}

impl AutomationPolicy {
    fn load(diary: &Connection) -> Self {
        Self {
            roots: openbot::automation_roots(diary),
            provider_session_ids: openbot::provider_session_ids_for(diary),
            treat_acp_as_automation: openbot::treat_acp_as_automation(diary),
        }
    }

    fn path_matches_root(&self, path: &str) -> bool {
        if path.trim().is_empty() {
            return false;
        }
        let normalized = db::normalize_project_path(path).to_lowercase();
        let separator = std::path::MAIN_SEPARATOR;
        self.roots.iter().any(|root| {
            let root = db::normalize_project_path(root).to_lowercase();
            if root.is_empty() {
                return false;
            }
            normalized == root || normalized.starts_with(&format!("{root}{separator}"))
        })
    }

    fn looks_like_openbot_prompt(title: &str) -> bool {
        title
            .to_ascii_lowercase()
            .contains("<openbot-developer-instructions>")
    }

    fn looks_like_openbot_temp_dir(directory: &str) -> bool {
        directory
            .replace('\\', "/")
            .to_ascii_lowercase()
            .split('/')
            .any(|seg| seg.starts_with("openbot-profile-"))
    }

    fn is_automation(&self, raw: &RawSession) -> bool {
        self.path_matches_root(&raw.directory)
            || Self::looks_like_openbot_temp_dir(&raw.directory)
            || Self::looks_like_openbot_prompt(&raw.title)
            || (!raw.id.is_empty() && self.provider_session_ids.contains(&raw.id))
            || (self.treat_acp_as_automation && raw.is_acp)
    }
}

/// Removes automation sessions that may have been imported before the policy
/// existed (or before a root was added). Human notes/status are preserved
/// because only matching automation IDs are deleted.
fn prune_automation(
    diary: &Connection,
    src: &Connection,
    sources: &[SourceSchema],
    policy: &AutomationPolicy,
) -> Result<usize, String> {
    let mut ids = Vec::new();

    for schema in sources {
        let metadata_select = if schema.select_cols.contains(&"metadata") {
            "metadata"
        } else {
            "NULL AS metadata"
        };
        let sql = format!(
            "SELECT id, directory, {metadata_select} FROM {} s",
            schema.table
        );
        let mut stmt = src.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?;

        for (id, directory, metadata) in rows.flatten() {
            let raw = RawSession {
                id,
                directory: directory.unwrap_or_default(),
                is_acp: is_acp_metadata(metadata.as_deref()),
                ..RawSession::default()
            };
            if policy.is_automation(&raw) {
                ids.push(raw.id);
            }
        }
    }

    ids.sort();
    ids.dedup();

    let mut removed = 0usize;
    for id in &ids {
        removed += diary
            .execute("DELETE FROM sessions WHERE id = ?1", [id])
            .map_err(|e| e.to_string())?;
    }
    // Retroactively remove OpenBot temp-profile / injected-instruction sessions
    removed += diary
        .execute(
            "DELETE FROM sessions
             WHERE lower(title) LIKE '%<openbot-developer-instructions>%'
                OR project_id IN (
                    SELECT id FROM projects WHERE lower(path) LIKE '%openbot-profile-%'
                )",
            [],
        )
        .unwrap_or(0);

    // Remove now-empty automation projects (agent-* dirs) so the Projects view
    // stays clean. Dormant git repos with no sessions/commits are preserved.
    let mut project_stmt = diary
        .prepare("SELECT id, path FROM projects")
        .map_err(|e| e.to_string())?;
    let projects: Vec<(String, String)> = project_stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();
    for (project_id, path) in projects {
        if !(policy.path_matches_root(&path) || AutomationPolicy::looks_like_openbot_temp_dir(&path))
        {
            continue;
        }
        let sessions: i64 = diary
            .query_row(
                "SELECT COUNT(*) FROM sessions WHERE project_id = ?1",
                [&project_id],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if sessions > 0 {
            continue;
        }
        let commits: i64 = diary
            .query_row(
                "SELECT COUNT(*) FROM commits WHERE project_id = ?1",
                [&project_id],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if commits > 0 {
            continue;
        }
        let _ = diary.execute("DELETE FROM projects WHERE id = ?1", [&project_id]);
    }

    Ok(removed)
}

pub fn sync(diary: &Connection) -> Result<SyncStats, String> {
    let src_path = source_db_path().ok_or_else(|| "cannot resolve home directory".to_string())?;
    if !src_path.exists() {
        return Err(format!(
            "OpenCode database not found at {}",
            src_path.display()
        ));
    }

    let src = open_source(&src_path).or_else(|_| open_source_via_copy(&src_path))?;

    let sources = discover_sources(&src);
    if sources.is_empty() {
        return Err(format!(
            "opencode.db schema mismatch at {}: no supported session table found",
            src_path.display()
        ));
    }

    let policy = AutomationPolicy::load(diary);
    let pruned = prune_automation(diary, &src, &sources, &policy)?;
    if pruned > 0 {
        eprintln!("opencode prune: removed {pruned} automation sessions");
    }

    let mut stats = SyncStats {
        new_sessions: 0,
        updated_sessions: 0,
    };
    for schema in &sources {
        let partial = sync_source(diary, &src, schema, &policy)?;
        stats.new_sessions += partial.new_sessions;
        stats.updated_sessions += partial.updated_sessions;
    }
    Ok(stats)
}

fn sync_source(
    diary: &Connection,
    src: &Connection,
    schema: &SourceSchema,
    policy: &AutomationPolicy,
) -> Result<SyncStats, String> {
    let last: i64 = db::get_state(diary, schema.cursor_key)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    let col_list = {
        let mut v: Vec<String> = vec![
            "id".into(),
            "directory".into(),
            "title".into(),
            "time_created".into(),
            "time_updated".into(),
        ];
        v.extend(schema.select_cols.iter().map(|c| c.to_string()));
        if schema.has_parent_id {
            v.push("parent_id".into());
        }
        v.join(", ")
    };

    let msg_count_expr = schema
        .message_count_sql
        .clone()
        .unwrap_or_else(|| "0".to_string());

    let mut extras = vec![format!("{msg_count_expr} AS msg_count")];
    if let Some(expr) = &schema.first_user_data_sql {
        extras.push(format!("{expr} AS first_user_data"));
    }
    let extras = extras.join(", ");

    let table = schema.table;
    let base_sql = format!(
        "SELECT {col_list}, {extras} FROM {table} s \
         WHERE time_updated > ?1 \
         ORDER BY time_updated ASC LIMIT {BATCH_SIZE}",
        col_list = col_list,
        extras = extras,
        table = table,
    );

    let mut stats = SyncStats {
        new_sessions: 0,
        updated_sessions: 0,
    };
    let mut cursor = last;

    loop {
        let mut stmt = src.prepare(&base_sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([cursor], row_to_raw)
            .map_err(|e| e.to_string())?;

        let mut batch_count = 0i64;
        for raw in rows {
            let raw = raw.map_err(|e| e.to_string())?;
            batch_count += 1;
            cursor = cursor.max(raw.time_updated);

            if raw.is_subagent || is_noise(&raw) || policy.is_automation(&raw) {
                continue;
            }

            let (provider, model_id) = parse_model(raw.model.clone());
            let root = git_root_for(&raw.directory);
            let project_id =
                db::upsert_project(diary, &root.1, &root.0, now_ms()).map_err(|e| e.to_string())?;

            // V2 sessions may have a NULL title; fall back to the first user
            // prompt, then to the slug.
            let title = if !raw.title.trim().is_empty() {
                raw.title.clone()
            } else if let Some(prompt) = first_user_title(raw.first_user_data.as_deref()) {
                prompt
            } else if let Some(slug) = raw.slug.as_deref().map(str::trim).filter(|s| !s.is_empty())
            {
                slug.to_string()
            } else {
                "(untitled)".to_string()
            };

            let existed: bool = diary
                .query_row(
                    "SELECT COUNT(*) FROM sessions WHERE id = ?1",
                    [&raw.id],
                    |r| r.get::<_, i64>(0),
                )
                .map(|c| c > 0)
                .unwrap_or(false);

            diary
                .execute(
                    "INSERT INTO sessions(id, project_id, title, agent, model_provider, model_id,
                        tokens_input, tokens_output, tokens_reasoning, cost,
                        additions, deletions, files_changed, message_count,
                        started_at_ms, ended_at_ms, synced_at_ms)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)
                     ON CONFLICT(id) DO UPDATE SET
                        title=excluded.title,
                        agent=excluded.agent,
                        model_provider=excluded.model_provider,
                        model_id=excluded.model_id,
                        tokens_input=excluded.tokens_input,
                        tokens_output=excluded.tokens_output,
                        tokens_reasoning=excluded.tokens_reasoning,
                        cost=excluded.cost,
                        additions=excluded.additions,
                        deletions=excluded.deletions,
                        files_changed=excluded.files_changed,
                        message_count=excluded.message_count,
                        ended_at_ms=excluded.ended_at_ms,
                        synced_at_ms=excluded.synced_at_ms",
                    rusqlite::params![
                        raw.id,
                        project_id,
                        title,
                        raw.agent,
                        provider,
                        model_id,
                        raw.tokens_input,
                        raw.tokens_output,
                        raw.tokens_reasoning,
                        raw.cost,
                        raw.additions,
                        raw.deletions,
                        raw.files_changed,
                        raw.message_count,
                        raw.time_created,
                        raw.time_updated,
                        now_ms(),
                    ],
                )
                .map_err(|e| e.to_string())?;

            if existed {
                stats.updated_sessions += 1;
            } else {
                stats.new_sessions += 1;
            }
        }

        if batch_count < BATCH_SIZE {
            break;
        }
    }

    db::set_state(diary, schema.cursor_key, &cursor.to_string());
    Ok(stats)
}

#[derive(Default)]
struct RawSession {
    id: String,
    directory: String,
    title: String,
    slug: Option<String>,
    first_user_data: Option<String>,
    is_acp: bool,
    time_created: i64,
    time_updated: i64,
    agent: Option<String>,
    model: Option<String>,
    cost: f64,
    tokens_input: i64,
    tokens_output: i64,
    tokens_reasoning: i64,
    additions: i64,
    deletions: i64,
    files_changed: i64,
    message_count: i64,
    is_subagent: bool,
}

fn row_to_raw(r: &rusqlite::Row<'_>) -> rusqlite::Result<RawSession> {
    let get_str =
        |name: &str| -> Option<String> { r.get::<_, Option<String>>(name).ok().flatten() };
    let get_i64 = |name: &str, default: i64| -> i64 {
        r.get::<_, Option<i64>>(name)
            .ok()
            .flatten()
            .unwrap_or(default)
    };

    Ok(RawSession {
        id: get_str("id").unwrap_or_default(),
        directory: get_str("directory").unwrap_or_default(),
        title: get_str("title").unwrap_or_default(),
        slug: get_str("slug"),
        first_user_data: get_str("first_user_data"),
        is_acp: is_acp_metadata(get_str("metadata").as_deref()),
        time_created: get_i64("time_created", 0),
        time_updated: get_i64("time_updated", 0),
        agent: get_str("agent"),
        model: get_str("model"),
        cost: r
            .get::<_, Option<f64>>("cost")
            .ok()
            .flatten()
            .unwrap_or(0.0),
        tokens_input: get_i64("tokens_input", 0),
        tokens_output: get_i64("tokens_output", 0),
        tokens_reasoning: get_i64("tokens_reasoning", 0),
        additions: get_i64("summary_additions", 0),
        deletions: get_i64("summary_deletions", 0),
        files_changed: get_i64("summary_files", 0),
        message_count: get_i64("msg_count", 0),
        is_subagent: get_str("parent_id").map(|p| !p.is_empty()).unwrap_or(false),
    })
}

/// Extracts a one-line title from the JSON payload of the first user message.
fn first_user_title(raw: Option<&str>) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(raw?).ok()?;
    let text = v.get("text").and_then(|x| x.as_str())?;
    let one_line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if one_line.is_empty() {
        return None;
    }
    const MAX_CHARS: usize = 90;
    if one_line.chars().count() > MAX_CHARS {
        let mut truncated: String = one_line.chars().take(MAX_CHARS).collect();
        truncated.push('…');
        Some(truncated)
    } else {
        Some(one_line)
    }
}

fn is_noise(s: &RawSession) -> bool {
    s.id.is_empty()
        || s.directory.is_empty()
        || (s.tokens_input == 0 && s.tokens_output == 0 && s.message_count == 0)
}

/// Returns (project_name, project_path) resolving the session directory to its
/// git root when possible.
fn git_root_for(directory: &str) -> (String, String) {
    let dir = Path::new(directory);
    let root = db::resolve_git_root(dir);
    let name = root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("unknown")
        .to_string();
    (name, root.to_string_lossy().into_owned())
}
