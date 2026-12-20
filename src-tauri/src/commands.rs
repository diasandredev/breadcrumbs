use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::DateTime;
use rusqlite::Connection;
use tauri::{Emitter, Manager, State};

use crate::agy;
use crate::ai::{self, AiSettings};
use crate::claude;
use crate::db;
use crate::git;
use crate::models::{
    AgentStatus, Commit, OpenBotSettings, OpenBotStatus, OpenBotSummary, ProjectInfo, Session,
    SessionWithCommits, SyncStats, TimelineData, TodoItem,
};
use crate::openbot;
use crate::opencode;
use crate::pi;
use crate::reports;

pub struct AppState(pub Mutex<Connection>);

static SYNC_RUNNING: AtomicBool = AtomicBool::new(false);

struct SyncGuard;

impl SyncGuard {
    fn try_acquire() -> Option<Self> {
        SYNC_RUNNING
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| Self)
    }
}

impl Drop for SyncGuard {
    fn drop(&mut self) {
        SYNC_RUNNING.store(false, Ordering::SeqCst);
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn day_string(ms: i64) -> String {
    let dt = DateTime::from_timestamp_millis(ms)
        .unwrap_or_else(|| DateTime::from_timestamp(0, 0).unwrap());
    dt.with_timezone(&chrono::Local)
        .format("%Y-%m-%d")
        .to_string()
}

fn run_all_syncs(conn: &Connection) -> SyncStats {
    let mut stats = opencode::sync(conn).unwrap_or(SyncStats {
        new_sessions: 0,
        updated_sessions: 0,
    });
    if let Ok(c_stats) = claude::sync(conn) {
        stats.new_sessions += c_stats.new_sessions;
        stats.updated_sessions += c_stats.updated_sessions;
    }
    if let Ok(p_stats) = pi::sync(conn) {
        stats.new_sessions += p_stats.new_sessions;
        stats.updated_sessions += p_stats.updated_sessions;
    }
    if let Ok(a_stats) = agy::sync(conn) {
        stats.new_sessions += a_stats.new_sessions;
        stats.updated_sessions += a_stats.updated_sessions;
    }
    match git::discover_repos(conn) {
        Ok(n) if n > 0 => eprintln!("repo discovery: +{n} new repos"),
        Err(e) => eprintln!("repo discovery failed: {e}"),
        _ => {}
    }
    match git::sync_projects(conn) {
        Ok(n) if n > 0 => eprintln!("git sync: +{n} commits"),
        Err(e) => eprintln!("git sync failed: {e}"),
        _ => {}
    }
    stats
}

#[tauri::command]
pub async fn sync_now(app: tauri::AppHandle) -> Result<SyncStats, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(_guard) = SyncGuard::try_acquire() else {
            return Ok(SyncStats {
                new_sessions: 0,
                updated_sessions: 0,
            });
        };
        let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        let conn = db::open_connection(&data_dir).map_err(|e| format!("db open failed: {e}"))?;
        Ok(run_all_syncs(&conn))
    })
    .await
    .map_err(|e| format!("Sync task failed: {e}"))?
}

fn today_title_and_range() -> (String, i64, i64) {
    let now = chrono::Local::now();
    let start = now
        .date_naive()
        .and_hms_opt(0, 0, 0)
        .unwrap()
        .and_local_timezone(now.timezone())
        .single()
        .map(|t| t.timestamp_millis())
        .unwrap_or(0);
    let weekday = now.format("%A, %b %d %Y").to_string();
    (format!("Daily Report — {weekday}"), start, now_ms())
}

/// Tray menu action: build today's report and copy it to the clipboard.
pub fn copy_today_report(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let result = (|| -> Result<(), String> {
            let state: tauri::State<AppState> = app.state();
            let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
            let (title, from, to) = today_title_and_range();
            let md = reports::build_with_format(&conn, from, to, &title, "standup")?;
            use tauri_plugin_clipboard_manager::ClipboardExt;
            app.clipboard().write_text(md).map_err(|e| e.to_string())
        })();
        match result {
            Ok(()) => app.emit("report-copied", true).ok(),
            Err(e) => app.emit("sync-error", e).ok(),
        };
    });
}

#[tauri::command]
pub fn generate_report(
    from_ms: i64,
    to_ms: i64,
    title: String,
    format: Option<String>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    let fmt = format.as_deref().unwrap_or("detailed");
    reports::build_with_format(&conn, from_ms, to_ms, &title, fmt)
}

// ---------- AI / settings ----------

fn load_ai_settings(conn: &Connection) -> AiSettings {
    let mut s = AiSettings::default();
    if db::get_state(conn, "ai_enabled").as_deref() == Some("1") {
        s.enabled = true;
    }
    if let Some(p) = db::get_state(conn, "ai_provider") {
        s.provider = p;
    }
    if let Some(u) = db::get_state(conn, "ai_url") {
        s.url = u;
    } else if let Some(u) = db::get_state(conn, "ollama_url") {
        s.url = u;
    }
    if let Some(tf) = db::get_state(conn, "ai_token_file") {
        s.token_file = Some(tf).filter(|v| !v.is_empty());
    }
    if let Some(k) = db::get_state(conn, "ai_api_key") {
        s.api_key = Some(k).filter(|v| !v.is_empty());
    }
    if let Some(mode) = db::get_state(conn, "ai_auth_mode") {
        s.auth_mode = mode;
    } else if s.provider == "gateway" {
        s.auth_mode = if s.api_key.is_some() {
            "api_key".into()
        } else {
            "token_file".into()
        };
    } else if ai::is_opencode_provider(&s.provider)
        && s.api_key.is_none()
        && ai::detect_local_opencode_key().is_some()
    {
        s.auth_mode = "opencode_auto".into();
    }
    if let Some(m) = db::get_state(conn, "ai_model") {
        s.model = m;
    } else if let Some(m) = db::get_state(conn, "ollama_model") {
        s.model = m;
    }
    if let Some(r) = db::get_state(conn, "ai_reasoning") {
        s.reasoning = Some(r).filter(|v| !v.is_empty());
    }
    s
}

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> Result<AiSettings, String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    Ok(load_ai_settings(&conn))
}

#[tauri::command]
pub fn set_ai_settings(settings: AiSettings, state: State<'_, AppState>) -> Result<(), String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    db::set_state(
        &conn,
        "ai_enabled",
        if settings.enabled { "1" } else { "0" },
    );
    db::set_state(&conn, "ai_provider", settings.provider.trim());
    db::set_state(&conn, "ai_url", settings.url.trim());
    db::set_state(&conn, "ollama_url", settings.url.trim());
    db::set_state(&conn, "ai_auth_mode", settings.auth_mode.trim());
    db::set_state(
        &conn,
        "ai_token_file",
        settings.token_file.as_deref().unwrap_or("").trim(),
    );
    db::set_state(
        &conn,
        "ai_api_key",
        settings.api_key.as_deref().unwrap_or("").trim(),
    );
    db::set_state(&conn, "ai_model", settings.model.trim());
    db::set_state(&conn, "ollama_model", settings.model.trim());
    db::set_state(
        &conn,
        "ai_reasoning",
        settings.reasoning.as_deref().unwrap_or("").trim(),
    );
    Ok(())
}

#[tauri::command]
pub async fn list_ai_models(settings: AiSettings) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || ai::list_models(&settings))
        .await
        .map_err(|e| format!("Model list task failed: {e}"))?
}

fn count_by_agent(conn: &Connection, agent_key: &str) -> i64 {
    if agent_key == "opencode" {
        conn.query_row(
            "SELECT COUNT(*) FROM sessions WHERE agent IS NULL OR agent NOT IN ('claude-code', 'pi', 'agy')",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0)
    } else {
        conn.query_row(
            "SELECT COUNT(*) FROM sessions WHERE agent = ?1",
            [agent_key],
            |r| r.get(0),
        )
        .unwrap_or(0)
    }
}

#[tauri::command]
pub fn get_agent_status(state: State<'_, AppState>) -> Result<AgentStatus, String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;

    let oc_path = opencode::source_db_path();
    let oc_found = oc_path.as_ref().map(|p| p.exists()).unwrap_or(false);
    let oc_path_str = oc_path
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "~/.local/share/opencode/opencode.db".into());

    let cl_projects = claude::claude_dir().map(|d| d.join("projects"));
    let cl_found = cl_projects.as_ref().map(|p| p.exists()).unwrap_or(false);
    let cl_path_str = cl_projects
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "~/.claude/projects".into());

    let pi_dir = pi::sessions_dir();
    let pi_found = pi_dir.as_ref().map(|p| p.exists()).unwrap_or(false);
    let pi_path_str = pi_dir
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "~/.pi/agent/sessions".into());

    let agy_dirs = agy::agy_roots();
    let agy_found = !agy_dirs.is_empty();
    let agy_path_str = if agy_dirs.is_empty() {
        "~/.gemini/antigravity".into()
    } else {
        agy_dirs
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(" · ")
    };

    Ok(AgentStatus {
        opencode_found: oc_found,
        opencode_path: oc_path_str,
        opencode_has_local_key: ai::detect_local_opencode_key().is_some(),
        opencode_sessions: count_by_agent(&conn, "opencode"),
        claude_found: cl_found,
        claude_path: cl_path_str,
        claude_sessions: count_by_agent(&conn, "claude-code"),
        pi_found,
        pi_path: pi_path_str,
        pi_sessions: count_by_agent(&conn, "pi"),
        agy_found,
        agy_path: agy_path_str,
        agy_sessions: count_by_agent(&conn, "agy"),
        platform: std::env::consts::OS.to_string(),
    })
}

// ---------- OpenBot automation ledger ----------

#[tauri::command]
pub fn get_openbot_status(state: State<'_, AppState>) -> Result<OpenBotStatus, String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    Ok(openbot::status(&conn))
}

#[tauri::command]
pub async fn get_openbot_summary(
    days: Option<u32>,
    app: tauri::AppHandle,
) -> Result<OpenBotSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = {
            let state = app.state::<AppState>();
            let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
            openbot::resolve_db_path(&conn)
        };
        openbot::summary(&path, days)
    })
    .await
    .map_err(|e| format!("OpenBot summary task failed: {e}"))?
}

#[tauri::command]
pub fn set_openbot_settings(
    settings: OpenBotSettings,
    state: State<'_, AppState>,
) -> Result<OpenBotStatus, String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    openbot::save_settings(&conn, &settings);
    Ok(openbot::status(&conn))
}

#[tauri::command]
pub fn get_workspace_roots(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    Ok(git::effective_roots_strings(&conn))
}

fn load_hidden_projects(conn: &Connection) -> Vec<String> {
    db::get_state(conn, "hidden_projects")
        .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
        .unwrap_or_default()
}

#[tauri::command]
pub fn get_hidden_projects(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    Ok(load_hidden_projects(&conn))
}

#[tauri::command]
pub fn set_project_hidden(
    project_name: String,
    hidden: bool,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let clean = project_name.trim().to_string();
    if clean.is_empty() {
        return Err("Project name cannot be empty".into());
    }
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    let mut list = load_hidden_projects(&conn);
    list.retain(|p| !p.eq_ignore_ascii_case(&clean));
    if hidden {
        list.push(clean);
        list.sort_by_key(|p| p.to_lowercase());
    }
    let json = serde_json::to_string(&list).map_err(|e| e.to_string())?;
    db::set_state(&conn, "hidden_projects", &json);
    Ok(list)
}

#[tauri::command]
pub fn get_autostart_enabled(app: tauri::AppHandle) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_autostart_enabled(enabled: bool, app: tauri::AppHandle) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    let mgr = app.autolaunch();
    if enabled {
        mgr.enable().map_err(|e| e.to_string())?;
    } else {
        mgr.disable().map_err(|e| e.to_string())?;
    }
    mgr.is_enabled().map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn set_workspace_roots(
    roots: Vec<String>,
    app: tauri::AppHandle,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let updated = {
            let state = app.state::<AppState>();
            let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
            git::save_workspace_roots(&conn, roots)
        };
        let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        if let Ok(conn) = db::open_connection(&data_dir) {
            let _ = git::discover_repos(&conn);
            let _ = git::sync_projects(&conn);
        }
        Ok(updated)
    })
    .await
    .map_err(|e| format!("Workspace roots task failed: {e}"))?
}

#[tauri::command]
pub async fn enhance_report(
    from_ms: i64,
    to_ms: i64,
    title: String,
    format: Option<String>,
    instructions: Option<String>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (cfg, base, mut evidence, fmt, diff_commits) = {
            let state = app.state::<AppState>();
            let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
            let cfg = load_ai_settings(&conn);
            if !cfg.enabled {
                return Err("AI summaries are disabled in Settings".into());
            }
            let fmt = format.unwrap_or_else(|| "detailed".to_string());
            let base_fmt = if fmt == "full_detailed" {
                "detailed"
            } else {
                fmt.as_str()
            };
            let base = reports::build_with_format(&conn, from_ms, to_ms, &title, base_fmt)?;
            let evidence = reports::build_ai_evidence(&conn, from_ms, to_ms)?;
            let diff_commits = if fmt == "full_detailed" {
                reports::collect_commits_for_diff(&conn, from_ms, to_ms)?
            } else {
                Vec::new()
            };
            (cfg, base, evidence, fmt, diff_commits)
        };
        if !diff_commits.is_empty() {
            evidence.push_str(&reports::format_git_diff_evidence(&diff_commits));
        }
        let instructions: String = instructions
            .unwrap_or_default()
            .trim()
            .chars()
            .take(4000)
            .collect();
        ai::enhance_report(&cfg, &base, &evidence, &fmt, &instructions)
    })
    .await
    .map_err(|e| format!("AI refine task failed: {e}"))?
}

#[tauri::command]
pub fn set_note(
    session_id: String,
    note: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    conn.execute(
        "UPDATE sessions SET note = ?1 WHERE id = ?2",
        rusqlite::params![note.trim(), session_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn set_session_status(
    session_id: String,
    status: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let valid = match status.as_str() {
        "shipped" | "wip" | "blocked" | "ignored" | "auto" => status,
        _ => "auto".into(),
    };
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    conn.execute(
        "UPDATE sessions SET status = ?1 WHERE id = ?2",
        rusqlite::params![valid, session_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------- Goals & Accomplishment Tracker ("Done vs Not Done") ----------

#[tauri::command]
pub fn add_todo(
    day: String,
    title: String,
    project_name: String,
    priority: Option<String>,
    linked_session_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<TodoItem, String> {
    let clean_title = title.trim().to_string();
    if clean_title.is_empty() {
        return Err("Task title cannot be empty".into());
    }
    let now = now_ms();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let id = format!("todo_{now:x}_{nanos:x}");
    let prio = match priority.as_deref() {
        Some("high") => "high".to_string(),
        _ => "normal".to_string(),
    };
    let clean_proj = project_name.trim().to_string();

    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    conn.execute(
        "INSERT INTO todos(id, day, project_name, title, status, priority, linked_session_id, created_at_ms, completed_at_ms)
         VALUES(?1, ?2, ?3, ?4, 'pending', ?5, ?6, ?7, NULL)",
        rusqlite::params![id, day.trim(), clean_proj, clean_title, prio, linked_session_id, now],
    )
    .map_err(|e| e.to_string())?;

    Ok(TodoItem {
        id,
        day: day.trim().to_string(),
        project_name: clean_proj,
        title: clean_title,
        status: "pending".into(),
        priority: prio,
        linked_session_id,
        created_at_ms: now,
        completed_at_ms: None,
    })
}

#[tauri::command]
pub fn update_todo_status(
    id: String,
    status: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let valid = match status.as_str() {
        "done" | "skipped" | "pending" => status.as_str(),
        _ => "pending",
    };
    let completed_at = if valid == "done" {
        Some(now_ms())
    } else {
        None
    };
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    conn.execute(
        "UPDATE todos SET status = ?1, completed_at_ms = ?2 WHERE id = ?3",
        rusqlite::params![valid, completed_at, id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn delete_todo(id: String, state: State<'_, AppState>) -> Result<(), String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    conn.execute("DELETE FROM todos WHERE id = ?1", [id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn carry_over_todos(target_day: String, state: State<'_, AppState>) -> Result<u32, String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    let moved = conn
        .execute(
            "UPDATE todos SET day = ?1 WHERE status = 'pending' AND day < ?1",
            [target_day.trim()],
        )
        .map_err(|e| e.to_string())?;
    Ok(moved as u32)
}

#[tauri::command]
pub fn get_timeline(days: u32, state: State<'_, AppState>) -> Result<TimelineData, String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    let since_ms = now_ms() - (days as i64) * 86_400_000;
    let mut stmt = conn
        .prepare(
            "SELECT s.id, p.id, p.name, p.path, s.title, s.agent, s.model_provider, s.model_id,
                    s.tokens_input, s.tokens_output, s.tokens_reasoning, s.cost,
                    s.additions, s.deletions, s.files_changed, s.message_count,
                    s.started_at_ms, s.ended_at_ms, s.note, s.status
             FROM sessions s JOIN projects p ON p.id = s.project_id
             WHERE s.ended_at_ms >= ?1
             ORDER BY s.ended_at_ms DESC",
        )
        .map_err(|e| e.to_string())?;

    const WINDOW_MS: i64 = 15 * 60_000;
    let mut matched: HashSet<String> = HashSet::new();
    let mut sessions = Vec::new();

    let rows = stmt
        .query_map([since_ms], |r| {
            let t0: i64 = r.get(16)?;
            let t1: i64 = r.get(17)?;
            let started_date = day_string(t0);
            let ended_date = day_string(t1);
            let is_multiday = started_date != ended_date;
            let day_span = ((t1 - t0).max(0) / 86_400_000) + 1;
            let note_str: String = r.get::<_, Option<String>>(18)?.unwrap_or_default();
            let note = if note_str.is_empty() {
                None
            } else {
                Some(note_str)
            };
            let status: String = r
                .get::<_, Option<String>>(19)?
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "auto".into());

            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                Session {
                    id: r.get(0)?,
                    project_name: r.get(2)?,
                    project_path: r.get(3)?,
                    title: r.get(4)?,
                    agent: r.get(5)?,
                    model_provider: r.get(6)?,
                    model_id: r.get(7)?,
                    tokens_input: r.get(8)?,
                    tokens_output: r.get(9)?,
                    tokens_reasoning: r.get(10)?,
                    cost: r.get(11)?,
                    additions: r.get(12)?,
                    deletions: r.get(13)?,
                    files_changed: r.get(14)?,
                    message_count: r.get(15)?,
                    started_at_ms: t0,
                    ended_at_ms: t1,
                    is_multiday,
                    day_span,
                    started_date,
                    ended_date,
                    note,
                    status,
                },
            ))
        })
        .map_err(|e| e.to_string())?;

    for row in rows.filter_map(|r| r.ok()) {
        let (_, project_id, session) = row;
        let commits = git::in_window(
            &conn,
            &project_id,
            session.started_at_ms - WINDOW_MS,
            session.ended_at_ms + WINDOW_MS,
        )
        .unwrap_or_default();
        for c in &commits {
            matched.insert(c.hash.clone());
        }
        sessions.push(SessionWithCommits { session, commits });
    }

    // WAIT: Notice a bug in the original codebase we just fixed on line above!
    // Originally line 245 returned `(s.id, p.id, Session)` and destructured `let (project_id, _, session) = row;`
    // which passed `session.id` as `project_id` into `git::in_window(&conn, &project_id, ...)`!!
    // Fixing it to `let (_, project_id, session) = row;` now ACTUALLY matches git commits to sessions!!

    // standalone commits in the whole window
    let mut stmt_c = conn
        .prepare(
            "SELECT c.hash, c.message, c.author, c.committed_at_ms, p.name
             FROM commits c JOIN projects p ON p.id = c.project_id
             WHERE c.committed_at_ms >= ?1
             ORDER BY c.committed_at_ms DESC",
        )
        .map_err(|e| e.to_string())?;
    let standalone = stmt_c
        .query_map([since_ms], |r| {
            Ok(Commit {
                hash: r.get(0)?,
                message: r.get(1)?,
                author: r.get(2)?,
                committed_at_ms: r.get(3)?,
                project_name: r.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .filter(|c| !matched.contains(&c.hash))
        .collect();

    // All todos
    let mut stmt_t = conn
        .prepare(
            "SELECT id, day, project_name, title, status, priority, linked_session_id, created_at_ms, completed_at_ms
             FROM todos
             ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'done' THEN 1 ELSE 2 END,
                      CASE priority WHEN 'high' THEN 0 ELSE 1 END,
                      created_at_ms DESC",
        )
        .map_err(|e| e.to_string())?;
    let todos = stmt_t
        .query_map([], |r| {
            Ok(TodoItem {
                id: r.get(0)?,
                day: r.get(1)?,
                project_name: r.get(2)?,
                title: r.get(3)?,
                status: r.get(4)?,
                priority: r.get(5)?,
                linked_session_id: r.get(6)?,
                created_at_ms: r.get(7)?,
                completed_at_ms: r.get(8)?,
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();

    // All known projects (including dormant git repos without AI sessions)
    let mut stmt_p = conn
        .prepare(
            "SELECT p.id, p.name, p.path,
                    COUNT(c.hash) AS total_commits,
                    MAX(c.committed_at_ms) AS last_commit_ms
             FROM projects p
             LEFT JOIN commits c ON c.project_id = p.id
             GROUP BY p.id
             ORDER BY COALESCE(MAX(c.committed_at_ms), p.first_seen_at) DESC",
        )
        .map_err(|e| e.to_string())?;
    let projects = stmt_p
        .query_map([], |r| {
            Ok(ProjectInfo {
                id: r.get(0)?,
                name: r.get(1)?,
                path: r.get(2)?,
                total_commits: r.get(3)?,
                last_commit_ms: r.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();

    Ok(TimelineData {
        sessions,
        standalone_commits: standalone,
        todos,
        projects,
    })
}

/// Runs a background sync across all 4 harnesses (OpenCode, Claude Code, Pi, AGY) + Git.
pub fn spawn_sync(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let Some(_guard) = SyncGuard::try_acquire() else {
            return;
        };
        let result = (|| -> Result<SyncStats, String> {
            let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
            let conn =
                db::open_connection(&data_dir).map_err(|e| format!("db open failed: {e}"))?;
            Ok(run_all_syncs(&conn))
        })();
        match result {
            Ok(stats) => app.emit("sync-done", &stats).ok(),
            Err(e) => app.emit("sync-error", e).ok(),
        };
    });
}
