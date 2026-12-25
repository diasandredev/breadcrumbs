use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::{DateTime, Duration, Local, Utc};
use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;

use crate::db;
use crate::models::{
    OpenBotAgent, OpenBotDay, OpenBotModel, OpenBotSettings, OpenBotStatus, OpenBotSummary,
};

const DB_PATH_KEY: &str = "openbot_db_path";
const AUTOMATION_ROOTS_KEY: &str = "automation_roots";
const TREAT_ACP_KEY: &str = "treat_acp_as_automation";

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn push_unique(paths: &mut Vec<PathBuf>, path: PathBuf) {
    if !paths.iter().any(|p| p == &path) {
        paths.push(path);
    }
}

pub fn default_db_candidates() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(base) = dirs::data_dir() {
        push_unique(&mut paths, base.join("OpenBot").join("openbot.db"));
    }
    if let Some(base) = dirs::data_local_dir() {
        push_unique(&mut paths, base.join("OpenBot").join("openbot.db"));
    }
    if let Some(base) = dirs::config_dir() {
        push_unique(&mut paths, base.join("OpenBot").join("openbot.db"));
    }
    if let Some(base) = dirs::data_dir() {
        push_unique(&mut paths, base.join("openbot").join("openbot.db"));
    }
    if let Some(home) = dirs::home_dir() {
        push_unique(&mut paths, home.join("OpenBot").join("openbot.db"));
    }
    paths
}

pub fn default_db_path() -> PathBuf {
    let candidates = default_db_candidates();
    candidates
        .iter()
        .find(|p| p.exists())
        .cloned()
        .or_else(|| candidates.into_iter().next())
        .unwrap_or_else(|| PathBuf::from("openbot.db"))
}

fn expand_path(raw: &str) -> PathBuf {
    let mut value = raw.trim().to_string();
    if let Some(rest) = value
        .strip_prefix("~/")
        .or_else(|| value.strip_prefix("~\\"))
    {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    // Basic %ENV_VAR% expansion (Windows-style), useful for settings overrides.
    if let Some(stripped) = value.strip_prefix('%') {
        if let Some(end) = stripped.find('%') {
            let var = &stripped[..end];
            if let Ok(expanded) = std::env::var(var) {
                value = format!("{}{}", expanded, &stripped[end + 1..]);
            }
        }
    }
    PathBuf::from(value)
}

pub fn resolve_db_path(conn: &Connection) -> PathBuf {
    if let Some(raw) = db::get_state(conn, DB_PATH_KEY) {
        if !raw.trim().is_empty() {
            return expand_path(&raw);
        }
    }
    default_db_path()
}

fn open_source(path: &Path) -> Result<Connection, String> {
    Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| e.to_string())
}

/// Fallback for Windows file locking while OpenBot is running: copy the DB and
/// its WAL sidecars into a temp directory and read the copy.
fn open_source_via_copy(path: &Path) -> Result<Connection, String> {
    let pid = std::process::id();
    let tmp_base = std::env::temp_dir().join(format!("breadcrumbs-openbot-copy-{pid}"));
    let _ = std::fs::remove_dir_all(&tmp_base);
    std::fs::create_dir_all(&tmp_base).map_err(|e| e.to_string())?;
    let dst_db = tmp_base.join("openbot.db");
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

fn open_readonly(path: &Path) -> Result<Connection, String> {
    open_source(path).or_else(|_| open_source_via_copy(path))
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

fn has_table(conn: &Connection, table: &str) -> bool {
    conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [table],
        |r| r.get::<_, i64>(0),
    )
    .map(|c| c > 0)
    .unwrap_or(false)
}

/// OpenCode session IDs that OpenBot explicitly owns. Used to keep automation
/// out of the dev diary even when it runs outside the configured roots.
pub fn provider_session_ids(path: &Path) -> HashSet<String> {
    let Ok(conn) = open_readonly(path) else {
        return HashSet::new();
    };
    if !has_table(&conn, "projection_provider_sessions") {
        return HashSet::new();
    }
    let cols = table_columns(&conn, "projection_provider_sessions");
    if !cols.contains("external_session_id") {
        return HashSet::new();
    }
    let mut stmt = match conn.prepare(
        "SELECT external_session_id FROM projection_provider_sessions \
         WHERE external_session_id IS NOT NULL",
    ) {
        Ok(s) => s,
        Err(_) => return HashSet::new(),
    };
    let rows = match stmt.query_map([], |r| r.get::<_, String>(0)) {
        Ok(rows) => rows,
        Err(_) => return HashSet::new(),
    };
    rows.filter_map(|r| r.ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

pub fn provider_session_ids_for(conn: &Connection) -> HashSet<String> {
    provider_session_ids(&resolve_db_path(conn))
}

fn same_path(a: &str, b: &str) -> bool {
    #[cfg(target_os = "windows")]
    {
        a.eq_ignore_ascii_case(b)
    }
    #[cfg(not(target_os = "windows"))]
    {
        a == b
    }
}

pub fn default_automation_roots() -> Vec<String> {
    let mut roots: Vec<String> = Vec::new();
    if let Some(home) = dirs::home_dir() {
        for name in ["OpenBot", "openbot"] {
            let candidate = home.join(name);
            if candidate.exists() {
                let normalized = db::normalize_project_path(&candidate.to_string_lossy());
                if !normalized.is_empty() && !roots.iter().any(|r| same_path(r, &normalized)) {
                    roots.push(normalized);
                }
            }
        }
    }
    roots
}

pub fn automation_roots(conn: &Connection) -> Vec<String> {
    let stored = db::get_state(conn, AUTOMATION_ROOTS_KEY)
        .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
        .unwrap_or_default();

    let roots = if stored.is_empty() {
        default_automation_roots()
    } else {
        stored
    };

    let mut deduped: Vec<String> = Vec::new();
    for r in roots {
        let normalized = db::normalize_project_path(&r);
        if !normalized.trim().is_empty() && !deduped.iter().any(|e| same_path(e, &normalized)) {
            deduped.push(normalized);
        }
    }
    deduped.sort_by_key(|r| r.to_lowercase());
    deduped
}

pub fn treat_acp_as_automation(conn: &Connection) -> bool {
    db::get_state(conn, TREAT_ACP_KEY).as_deref() != Some("0")
}

pub fn path_matches_roots(path: &str, roots: &[String]) -> bool {
    if path.trim().is_empty() {
        return false;
    }
    let normalized = db::normalize_project_path(path).to_lowercase();
    let separator = std::path::MAIN_SEPARATOR;
    roots.iter().any(|root| {
        let root = db::normalize_project_path(root).to_lowercase();
        if root.is_empty() {
            return false;
        }
        normalized == root || normalized.starts_with(&format!("{root}{separator}"))
    })
}

pub fn looks_like_openbot_prompt(title: &str) -> bool {
    title
        .to_ascii_lowercase()
        .contains("<openbot-developer-instructions>")
}

pub fn looks_like_openbot_temp_dir(directory: &str) -> bool {
    directory
        .replace('\\', "/")
        .to_ascii_lowercase()
        .split('/')
        .any(|seg| {
            seg.starts_with("openbot-")
                || seg == "openbot"
                || is_generated_agent_dir(seg)
        })
}

/// Matches OpenBot-generated workspace directories like `agent-0192abcd...` or `agent-3f8a9b`
/// without filtering ordinary human repos such as `agent-kit` or `agent-browser`.
fn is_generated_agent_dir(seg: &str) -> bool {
    let Some(rest) = seg.strip_prefix("agent-") else {
        return false;
    };
    let compact: String = rest.chars().filter(|c| *c != '-').collect();
    compact.len() >= 6 && compact.chars().all(|c| c.is_ascii_hexdigit())
}

pub fn looks_like_openbot_title(title: &str) -> bool {
    let lower = title.to_ascii_lowercase();
    lower.contains("<openbot-developer-instructions>")
        || lower.starts_with("openbot-")
        || is_generated_agent_dir(lower.split_whitespace().next().unwrap_or(""))
}

pub fn is_automation_session(
    directory: &str,
    title: &str,
    session_id: &str,
    roots: &[String],
    provider_session_ids: &HashSet<String>,
) -> bool {
    path_matches_roots(directory, roots)
        || looks_like_openbot_temp_dir(directory)
        || looks_like_openbot_prompt(title)
        || looks_like_openbot_title(title)
        || (!session_id.is_empty() && provider_session_ids.contains(session_id))
}

pub fn settings(conn: &Connection) -> OpenBotSettings {
    OpenBotSettings {
        db_path: db::get_state(conn, DB_PATH_KEY).filter(|s| !s.trim().is_empty()),
        automation_roots: automation_roots(conn),
        treat_acp_as_automation: treat_acp_as_automation(conn),
    }
}

pub fn save_settings(conn: &Connection, settings: &OpenBotSettings) {
    db::set_state(
        conn,
        DB_PATH_KEY,
        settings.db_path.as_deref().unwrap_or("").trim(),
    );
    let roots: Vec<String> = settings
        .automation_roots
        .iter()
        .map(|r| r.trim())
        .filter(|r| !r.is_empty())
        .map(db::normalize_project_path)
        .collect();
    let encoded = serde_json::to_string(&roots).unwrap_or_else(|_| "[]".to_string());
    db::set_state(conn, AUTOMATION_ROOTS_KEY, &encoded);
    db::set_state(
        conn,
        TREAT_ACP_KEY,
        if settings.treat_acp_as_automation {
            "1"
        } else {
            "0"
        },
    );
}

pub fn status(conn: &Connection) -> OpenBotStatus {
    let path = resolve_db_path(conn);
    let found = path.exists();
    let mut schema_ok = false;
    let mut error = None;

    if found {
        match open_readonly(&path) {
            Ok(source) => {
                let cols = table_columns(&source, "agent_usage_records");
                let required = ["agent_id", "session_id", "occurred_at", "tokens_json"];
                let missing: Vec<&str> = required
                    .iter()
                    .copied()
                    .filter(|c| !cols.contains(*c))
                    .collect();
                if missing.is_empty() {
                    schema_ok = true;
                } else {
                    error = Some(format!(
                        "OpenBot database schema mismatch, missing: {missing:?}"
                    ));
                }
            }
            Err(e) => error = Some(e),
        }
    }

    OpenBotStatus {
        found,
        db_path: path.to_string_lossy().into_owned(),
        default_path: default_db_path().to_string_lossy().into_owned(),
        schema_ok,
        error,
        automation_roots: automation_roots(conn),
        treat_acp_as_automation: treat_acp_as_automation(conn),
    }
}

#[derive(Debug, Default, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct TokensJson {
    uncached_input: i64,
    cached_input: i64,
    cache_creation: i64,
    output: i64,
}

#[derive(Debug, Default, Clone, Copy)]
struct Agg {
    executions: i64,
    uncached_input: i64,
    cached_input: i64,
    cache_creation: i64,
    output: i64,
}

impl Agg {
    fn add(&mut self, tokens: &TokensJson) {
        self.executions += 1;
        self.uncached_input += tokens.uncached_input;
        self.cached_input += tokens.cached_input;
        self.cache_creation += tokens.cache_creation;
        self.output += tokens.output;
    }
}

#[derive(Debug, Default)]
struct AgentAgg {
    agg: Agg,
    last_activity_ms: i64,
}

struct UsageRow {
    agent_id: String,
    session_id: String,
    provider: String,
    model: String,
    occurred_at: DateTime<Utc>,
    tokens: TokensJson,
}

fn read_usage_rows(conn: &Connection) -> Result<Vec<UsageRow>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT agent_id, session_id, provider, model, occurred_at, tokens_json \
             FROM agent_usage_records ORDER BY occurred_at ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<String>>(5)?,
            ))
        })
        .map_err(|e| e.to_string())?;

    let mut out = Vec::new();
    for row in rows.flatten() {
        let (agent_id, session_id, provider, model, occurred_at, tokens_json) = row;
        let Some(occurred_at) = occurred_at
            .as_deref()
            .and_then(|raw| DateTime::parse_from_rfc3339(raw).ok())
            .map(|dt| dt.with_timezone(&Utc))
        else {
            continue;
        };
        let tokens = tokens_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<TokensJson>(raw).ok())
            .unwrap_or_default();
        out.push(UsageRow {
            agent_id: agent_id.unwrap_or_default().trim().to_string(),
            session_id: session_id.unwrap_or_default().trim().to_string(),
            provider: provider.unwrap_or_default(),
            model: model.unwrap_or_default(),
            occurred_at,
            tokens,
        });
    }
    Ok(out)
}

fn internal_provider_session_ids(conn: &Connection) -> HashSet<String> {
    if !has_table(conn, "projection_provider_sessions") {
        return HashSet::new();
    }
    let cols = table_columns(conn, "projection_provider_sessions");
    if !cols.contains("id") {
        return HashSet::new();
    }
    let Ok(mut stmt) = conn.prepare("SELECT id FROM projection_provider_sessions") else {
        return HashSet::new();
    };
    let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) else {
        return HashSet::new();
    };
    rows.filter_map(|r| r.ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn agent_names(conn: &Connection) -> HashMap<String, (String, Option<String>)> {
    let mut map = HashMap::new();
    if !has_table(conn, "projection_agents") {
        return map;
    }
    let cols = table_columns(conn, "projection_agents");
    if !cols.contains("agent_id") || !cols.contains("agent_json") {
        return map;
    }
    let Ok(mut stmt) = conn.prepare("SELECT agent_id, agent_json FROM projection_agents") else {
        return map;
    };
    let Ok(rows) = stmt.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
    }) else {
        return map;
    };
    for (agent_id, raw_json) in rows.flatten() {
        let mut display_name = String::new();
        let mut title = None;
        if let Some(raw_json) = raw_json {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw_json) {
                display_name = value
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                title = value
                    .get("title")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
            }
        }
        if !display_name.is_empty() {
            map.insert(agent_id, (display_name, title));
        }
    }
    map
}

fn routine_counts(conn: &Connection, cutoff: Option<DateTime<Utc>>) -> (i64, i64, i64) {
    if !has_table(conn, "projection_routine_runs") {
        return (0, 0, 0);
    }
    let cols = table_columns(conn, "projection_routine_runs");
    if !cols.contains("status") || !cols.contains("created_at") {
        return (0, 0, 0);
    }
    let Ok(mut stmt) = conn.prepare("SELECT status, created_at FROM projection_routine_runs")
    else {
        return (0, 0, 0);
    };
    let Ok(rows) = stmt.query_map([], |r| {
        Ok((
            r.get::<_, Option<String>>(0)?,
            r.get::<_, Option<String>>(1)?,
        ))
    }) else {
        return (0, 0, 0);
    };

    let mut succeeded = 0i64;
    let mut cancelled = 0i64;
    let mut total = 0i64;
    for (status, created_at) in rows.flatten() {
        if let Some(cut) = cutoff.as_ref() {
            let Some(created) = created_at
                .as_deref()
                .and_then(|raw| DateTime::parse_from_rfc3339(raw).ok())
            else {
                continue;
            };
            if created.with_timezone(&Utc) < *cut {
                continue;
            }
        }
        total += 1;
        match status.as_deref() {
            Some("succeeded") => succeeded += 1,
            Some("cancelled") => cancelled += 1,
            _ => {}
        }
    }
    (succeeded, cancelled, total)
}

pub fn summary(path: &Path, days: Option<u32>) -> Result<OpenBotSummary, String> {
    if !path.exists() {
        return Err(format!("OpenBot database not found at {}", path.display()));
    }
    let conn = open_readonly(path)?;
    let cols = table_columns(&conn, "agent_usage_records");
    let required = ["agent_id", "session_id", "occurred_at", "tokens_json"];
    let missing: Vec<&str> = required
        .iter()
        .copied()
        .filter(|c| !cols.contains(*c))
        .collect();
    if !missing.is_empty() {
        return Err(format!(
            "OpenBot database schema mismatch, missing: {missing:?}"
        ));
    }

    let cutoff = days.map(|d| Utc::now() - Duration::days(d.max(1) as i64));
    let rows = read_usage_rows(&conn)?;
    let known_provider_sessions = internal_provider_session_ids(&conn);

    let mut total = Agg::default();
    let mut daily: BTreeMap<String, Agg> = BTreeMap::new();
    let mut by_agent: HashMap<String, AgentAgg> = HashMap::new();
    let mut by_model: HashMap<(String, String), Agg> = HashMap::new();
    let mut conversations: HashSet<String> = HashSet::new();
    let mut agents: HashSet<String> = HashSet::new();
    let mut first_activity_ms: Option<i64> = None;
    let mut last_activity_ms: Option<i64> = None;
    let mut min_day: Option<chrono::NaiveDate> = None;
    let mut max_day: Option<chrono::NaiveDate> = None;

    for row in rows {
        if let Some(cut) = cutoff.as_ref() {
            if row.occurred_at < *cut {
                continue;
            }
        }

        let occurred_ms = row.occurred_at.timestamp_millis();
        first_activity_ms = Some(first_activity_ms.map_or(occurred_ms, |v| v.min(occurred_ms)));
        last_activity_ms = Some(last_activity_ms.map_or(occurred_ms, |v| v.max(occurred_ms)));

        let local_day = row.occurred_at.with_timezone(&Local).date_naive();
        min_day = Some(min_day.map_or(local_day, |d| d.min(local_day)));
        max_day = Some(max_day.map_or(local_day, |d| d.max(local_day)));
        let day_key = local_day.format("%Y-%m-%d").to_string();

        total.add(&row.tokens);
        daily.entry(day_key).or_default().add(&row.tokens);

        if !row.agent_id.is_empty() {
            agents.insert(row.agent_id.clone());
            let entry = by_agent.entry(row.agent_id.clone()).or_default();
            entry.agg.add(&row.tokens);
            entry.last_activity_ms = entry.last_activity_ms.max(occurred_ms);
        }

        let model_key = (row.provider.clone(), row.model.clone());
        by_model.entry(model_key).or_default().add(&row.tokens);

        if !row.session_id.is_empty()
            && !row.session_id.starts_with("routine:")
            && (known_provider_sessions.is_empty()
                || known_provider_sessions.contains(&row.session_id))
        {
            conversations.insert(row.session_id);
        }
    }

    let (routines_succeeded, routines_cancelled, routines_total) = routine_counts(&conn, cutoff);

    let today = Local::now().date_naive();
    let (start_day, end_day) = if let Some(d) = days {
        (today - Duration::days((d.max(1) as i64) - 1), today)
    } else if let (Some(min), Some(max)) = (min_day, max_day) {
        (min, max)
    } else {
        (today, today)
    };

    let mut daily_out = Vec::new();
    let mut cursor = start_day;
    while cursor <= end_day {
        let key = cursor.format("%Y-%m-%d").to_string();
        let agg = daily.get(&key).copied().unwrap_or_default();
        daily_out.push(OpenBotDay {
            day: key,
            executions: agg.executions,
            tokens_uncached_input: agg.uncached_input,
            tokens_cached_input: agg.cached_input,
            tokens_output: agg.output,
        });
        let Some(next) = cursor.succ_opt() else {
            break;
        };
        cursor = next;
        if daily_out.len() > 3700 {
            break;
        }
    }

    let active_days = daily_out.iter().filter(|d| d.executions > 0).count() as i64;

    let names = agent_names(&conn);
    let mut agents_out: Vec<OpenBotAgent> = by_agent
        .into_iter()
        .map(|(id, entry)| {
            let (name, title) = names
                .get(&id)
                .cloned()
                .unwrap_or_else(|| (id.clone(), None));
            OpenBotAgent {
                id,
                name,
                title,
                executions: entry.agg.executions,
                tokens_uncached_input: entry.agg.uncached_input,
                tokens_cached_input: entry.agg.cached_input,
                tokens_output: entry.agg.output,
                last_activity_ms: if entry.last_activity_ms > 0 {
                    Some(entry.last_activity_ms)
                } else {
                    None
                },
            }
        })
        .collect();
    agents_out.sort_by(|a, b| {
        b.executions
            .cmp(&a.executions)
            .then_with(|| a.name.cmp(&b.name))
    });

    let mut models_out: Vec<OpenBotModel> = by_model
        .into_iter()
        .map(|((provider, model), agg)| OpenBotModel {
            provider,
            model,
            executions: agg.executions,
            tokens_uncached_input: agg.uncached_input,
            tokens_cached_input: agg.cached_input,
            tokens_output: agg.output,
        })
        .collect();
    models_out.sort_by(|a, b| {
        (b.tokens_uncached_input + b.tokens_cached_input + b.tokens_output)
            .cmp(&(a.tokens_uncached_input + a.tokens_cached_input + a.tokens_output))
    });

    Ok(OpenBotSummary {
        found: true,
        db_path: path.to_string_lossy().into_owned(),
        generated_at_ms: now_ms(),
        range_days: days,
        executions: total.executions,
        conversations: conversations.len() as i64,
        agents: agents.len() as i64,
        tokens_uncached_input: total.uncached_input,
        tokens_cached_input: total.cached_input,
        tokens_cache_creation: total.cache_creation,
        tokens_output: total.output,
        routines_succeeded,
        routines_cancelled,
        routines_total,
        first_activity_ms,
        last_activity_ms,
        active_days,
        daily: daily_out,
        by_agent: agents_out,
        by_model: models_out,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_automation_root_paths() {
        let root = db::normalize_project_path("C:\\Users\\Test\\OpenBot");
        assert!(root.ends_with("OpenBot"));
    }

    #[test]
    fn tokens_json_defaults_missing_fields() {
        let tokens: TokensJson =
            serde_json::from_str(r#"{"uncachedInput":10,"output":3}"#).unwrap();
        assert_eq!(tokens.uncached_input, 10);
        assert_eq!(tokens.cached_input, 0);
        assert_eq!(tokens.output, 3);
    }
}
