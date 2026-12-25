use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::DateTime;
use rusqlite::Connection;
use tauri::{Emitter, Manager, State};

use crate::agy;
use crate::ai::{self, AiSettings};
use crate::claude;
use crate::db;
use crate::git;
use crate::importer;
use crate::models::{
    AgentStatus, Commit, GitSettings, OpenBotSettings, OpenBotStatus, OpenBotSummary, ProjectInfo,
    RepoGitStatus, ReportHistoryItem, SearchResultItem, Session, SessionWithCommits, SyncStats,
    TimelineData, TodoItem,
};
use crate::openbot;
use crate::opencode;
use crate::pi;
use crate::reports;

pub struct AppState(pub Mutex<Connection>);

type RepoStatusCache = OnceLock<Mutex<Option<(i64, Vec<RepoGitStatus>)>>>;

static SYNC_RUNNING: AtomicBool = AtomicBool::new(false);
static LAST_SYNC_MS: AtomicI64 = AtomicI64::new(0);
static REPO_STATUS_RUNNING: AtomicBool = AtomicBool::new(false);
static REPO_STATUS_CACHE: RepoStatusCache = OnceLock::new();

struct RepoStatusGuard;

impl RepoStatusGuard {
    fn try_acquire() -> Option<Self> {
        REPO_STATUS_RUNNING
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| Self)
    }
}

impl Drop for RepoStatusGuard {
    fn drop(&mut self) {
        REPO_STATUS_RUNNING.store(false, Ordering::SeqCst);
    }
}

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
    let stats = importer::sync_all(conn);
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
    db::rebuild_fts_index(conn);
    LAST_SYNC_MS.store(now_ms(), Ordering::SeqCst);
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
        app.emit("sync-started", true).ok();
        let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        let conn = db::open_connection(&data_dir).map_err(|e| format!("db open failed: {e}"))?;
        let stats = run_all_syncs(&conn);
        app.emit("sync-done", &stats).ok();
        Ok(stats)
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

    // Load all commits in the timeline window in a SINGLE query (eliminates N+1)
    let mut commits_by_project: HashMap<String, Vec<Commit>> = HashMap::new();
    {
        let mut stmt_all_c = conn
            .prepare(
                "SELECT project_id, hash, message, author, committed_at_ms
                 FROM commits
                 WHERE committed_at_ms >= ?1
                 ORDER BY committed_at_ms ASC",
            )
            .map_err(|e| e.to_string())?;
        let all_c_rows = stmt_all_c
            .query_map([since_ms - WINDOW_MS], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    Commit {
                        hash: r.get(1)?,
                        message: r.get(2)?,
                        author: r.get(3)?,
                        committed_at_ms: r.get(4)?,
                        project_name: None,
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        for (pid, commit) in all_c_rows.filter_map(|r| r.ok()) {
            commits_by_project.entry(pid).or_default().push(commit);
        }
    }

    // Load manual commit -> session link overrides in a single query
    let mut manual_links: HashMap<String, String> = HashMap::new();
    let mut commits_by_hash: HashMap<String, Commit> = HashMap::new();
    if let Ok(mut stmt_l) =
        conn.prepare("SELECT commit_hash, session_id FROM commit_session_links")
    {
        if let Ok(link_rows) = stmt_l.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        }) {
            for (h, sid) in link_rows.filter_map(|r| r.ok()) {
                manual_links.insert(h, sid);
            }
        }
    }
    if !manual_links.is_empty() {
        for list in commits_by_project.values() {
            for c in list {
                if manual_links.contains_key(&c.hash) {
                    commits_by_hash.insert(c.hash.clone(), c.clone());
                }
            }
        }
    }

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
        let win_start = session.started_at_ms - WINDOW_MS;
        let win_end = session.ended_at_ms + WINDOW_MS;
        let mut commits: Vec<Commit> = Vec::new();
        let mut seen_hashes: HashSet<String> = HashSet::new();

        // Include manually linked commits first
        for (hash, target_sid) in &manual_links {
            if target_sid == &session.id {
                if let Some(c) = commits_by_hash.get(hash) {
                    if seen_hashes.insert(c.hash.clone()) {
                        matched.insert(c.hash.clone());
                        commits.push(c.clone());
                    }
                }
            }
        }

        // Match commits from the same project within the session time window
        if let Some(proj_commits) = commits_by_project.get(&project_id) {
            for c in proj_commits {
                if c.committed_at_ms < win_start {
                    continue;
                }
                if c.committed_at_ms > win_end {
                    break;
                }
                if let Some(override_sid) = manual_links.get(&c.hash) {
                    if override_sid != &session.id {
                        continue;
                    }
                }
                if seen_hashes.insert(c.hash.clone()) {
                    matched.insert(c.hash.clone());
                    commits.push(c.clone());
                }
            }
        }

        sessions.push(SessionWithCommits { session, commits });
    }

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

/// Runs a background sync across all registered harnesses + Git.
pub fn spawn_sync(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let Some(_guard) = SyncGuard::try_acquire() else {
            return;
        };
        app.emit("sync-started", true).ok();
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

/// Runs a background sync only if at least `min_interval_ms` have elapsed since the last sync.
pub fn spawn_sync_throttled(app: tauri::AppHandle, min_interval_ms: i64) {
    let last = LAST_SYNC_MS.load(Ordering::SeqCst);
    if last > 0 && now_ms().saturating_sub(last) < min_interval_ms {
        return;
    }
    spawn_sync(app);
}

// ---------- Git settings & live dirty working tree status ----------

#[tauri::command]
pub fn get_git_settings(state: State<'_, AppState>) -> Result<GitSettings, String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    Ok(GitSettings {
        all_branches: git::all_branches_enabled(&conn),
    })
}

#[tauri::command]
pub fn set_git_settings(
    settings: GitSettings,
    state: State<'_, AppState>,
) -> Result<GitSettings, String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    git::set_all_branches_enabled(&conn, settings.all_branches);
    Ok(settings)
}

#[tauri::command]
pub async fn get_repo_statuses(app: tauri::AppHandle) -> Result<Vec<RepoGitStatus>, String> {
    const CACHE_TTL_MS: i64 = 30_000;
    let cache = REPO_STATUS_CACHE.get_or_init(|| Mutex::new(None));

    // Return cached statuses immediately if fresh
    if let Ok(guard) = cache.lock() {
        if let Some((ts, ref list)) = *guard {
            if now_ms().saturating_sub(ts) < CACHE_TTL_MS {
                return Ok(list.clone());
            }
        }
    }

    // Prevent concurrent bursts of `git status` subprocesses
    let Some(_inflight) = RepoStatusGuard::try_acquire() else {
        let cached = cache
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|(_, list)| list.clone()))
            .unwrap_or_default();
        return Ok(cached);
    };

    tauri::async_runtime::spawn_blocking(move || {
        let _guard = _inflight;
        let projects: Vec<(String, String)> = {
            let state = app.state::<AppState>();
            let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
            let mut stmt = conn
                .prepare("SELECT id, path FROM projects")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(|e| e.to_string())?
                .filter_map(|r| r.ok())
                .collect();
            rows
        };
        let list = git::collect_repo_statuses(&projects);
        if let Ok(mut guard) = cache.lock() {
            *guard = Some((now_ms(), list.clone()));
        }
        Ok(list)
    })
    .await
    .map_err(|e| format!("Repo status task failed: {e}"))?
}

// ---------- Manual commit <-> session links ----------

#[tauri::command]
pub fn link_commit_to_session(
    commit_hash: String,
    session_id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    conn.execute(
        "INSERT INTO commit_session_links(commit_hash, session_id, created_at_ms)
         VALUES(?1, ?2, ?3)
         ON CONFLICT(commit_hash) DO UPDATE SET session_id = excluded.session_id, created_at_ms = excluded.created_at_ms",
        rusqlite::params![commit_hash.trim(), session_id.trim(), now_ms()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn unlink_commit_session(
    commit_hash: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    conn.execute(
        "DELETE FROM commit_session_links WHERE commit_hash = ?1",
        [commit_hash.trim()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------- Report history, evidence preview & export ----------

#[tauri::command]
pub fn save_report_history(
    title: String,
    format: String,
    from_ms: i64,
    to_ms: i64,
    content: String,
    ai_enhanced: bool,
    state: State<'_, AppState>,
) -> Result<ReportHistoryItem, String> {
    let now = now_ms();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let id = format!("rpt_{now:x}_{nanos:x}");
    let clean_title = title.trim().to_string();
    let clean_format = format.trim().to_string();
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    conn.execute(
        "INSERT INTO reports_history(id, created_at_ms, title, format, from_ms, to_ms, content, ai_enhanced)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        rusqlite::params![
            id,
            now,
            clean_title,
            clean_format,
            from_ms,
            to_ms,
            content,
            if ai_enhanced { 1 } else { 0 }
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(ReportHistoryItem {
        id,
        created_at_ms: now,
        title: clean_title,
        format: clean_format,
        from_ms,
        to_ms,
        content,
        ai_enhanced,
    })
}

#[tauri::command]
pub fn list_report_history(
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> Result<Vec<ReportHistoryItem>, String> {
    let cap = limit.unwrap_or(40).min(200) as i64;
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT id, created_at_ms, title, format, from_ms, to_ms, content, ai_enhanced
             FROM reports_history
             ORDER BY created_at_ms DESC
             LIMIT ?1",
        )
        .map_err(|e| e.to_string())?;
    let items = stmt
        .query_map([cap], |r| {
            Ok(ReportHistoryItem {
                id: r.get(0)?,
                created_at_ms: r.get(1)?,
                title: r.get(2)?,
                format: r.get(3)?,
                from_ms: r.get(4)?,
                to_ms: r.get(5)?,
                content: r.get(6)?,
                ai_enhanced: r.get::<_, i64>(7)? != 0,
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();
    Ok(items)
}

#[tauri::command]
pub fn delete_report_history(id: String, state: State<'_, AppState>) -> Result<(), String> {
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
    conn.execute("DELETE FROM reports_history WHERE id = ?1", [id.trim()])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn preview_report_evidence(
    from_ms: i64,
    to_ms: i64,
    format: Option<String>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (mut evidence, diff_commits) = {
            let state = app.state::<AppState>();
            let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;
            let fmt = format.unwrap_or_else(|| "detailed".to_string());
            let evidence = reports::build_ai_evidence(&conn, from_ms, to_ms)?;
            let diff_commits = if fmt == "full_detailed" {
                reports::collect_commits_for_diff(&conn, from_ms, to_ms)?
            } else {
                Vec::new()
            };
            (evidence, diff_commits)
        };
        if !diff_commits.is_empty() {
            evidence.push_str(&reports::format_git_diff_evidence(&diff_commits));
        }
        Ok(evidence)
    })
    .await
    .map_err(|e| format!("Evidence preview task failed: {e}"))?
}

#[tauri::command]
pub fn export_report_file(
    filename: String,
    content: String,
    app: tauri::AppHandle,
) -> Result<String, String> {
    let safe_name: String = filename
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '-'
            }
        })
        .collect();
    let final_name = if safe_name.trim_matches('.').is_empty() {
        "breadcrumbs-report.md".to_string()
    } else if safe_name.ends_with(".md") || safe_name.ends_with(".txt") || safe_name.ends_with(".html") {
        safe_name
    } else {
        format!("{safe_name}.md")
    };
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let dest = dir.join(final_name);
    std::fs::write(&dest, content).map_err(|e| e.to_string())?;
    Ok(dest.to_string_lossy().into_owned())
}

// ---------- SQLite backup, OS quick open & FTS5 search ----------

#[tauri::command]
pub async fn backup_diary_db(app: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        let ts = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
        let dest = data_dir
            .join("backups")
            .join(format!("diary-backup-{ts}.db"));
        let conn = db::open_connection(&data_dir).map_err(|e| format!("db open failed: {e}"))?;
        db::backup_diary(&conn, &dest)?;
        Ok(dest.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| format!("Backup task failed: {e}"))?
}

#[tauri::command]
pub fn open_path_in_os(path: String, app_mode: Option<String>) -> Result<(), String> {
    let target = PathBuf::from(path.trim());
    if !target.exists() {
        return Err("Path does not exist".into());
    }
    let mode = app_mode.unwrap_or_else(|| "folder".into());
    let custom_cmd = mode.strip_prefix("custom:").map(|s| s.trim()).filter(|s| !s.is_empty());

    #[cfg(not(target_os = "macos"))]
    let cli_for = |m: &str| -> Option<&str> {
        match m {
            "vscode" => Some("code"),
            "zed" => Some("zed"),
            "cursor" => Some("cursor"),
            "windsurf" => Some("windsurf"),
            "intellij" => Some("idea"),
            "webstorm" => Some("webstorm"),
            _ => None,
        }
    };

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        if let Some(bin) = custom_cmd.or_else(|| cli_for(&mode)) {
            let mut cmd = std::process::Command::new("cmd");
            cmd.args(["/C", bin, &target.to_string_lossy()])
                .creation_flags(CREATE_NO_WINDOW);
            cmd.spawn().map_err(|e| format!("Failed to open {bin}: {e}"))?;
        } else if mode == "terminal" {
            std::process::Command::new("cmd")
                .args(["/C", "start", "cmd", "/K", "cd", "/D", &target.to_string_lossy()])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| format!("Failed to open terminal: {e}"))?;
        } else {
            std::process::Command::new("explorer")
                .arg(&target)
                .spawn()
                .map_err(|e| format!("Failed to open Explorer: {e}"))?;
        }
    }

    #[cfg(target_os = "macos")]
    {
        let mac_app = match mode.as_str() {
            "vscode" => Some("Visual Studio Code"),
            "zed" => Some("Zed"),
            "cursor" => Some("Cursor"),
            "windsurf" => Some("Windsurf"),
            "intellij" => Some("IntelliJ IDEA"),
            "webstorm" => Some("WebStorm"),
            "terminal" => Some("Terminal"),
            _ => None,
        };
        if let Some(app_name) = mac_app {
            std::process::Command::new("open")
                .args(["-a", app_name, &target.to_string_lossy()])
                .spawn()
                .map_err(|e| format!("Failed to open {app_name}: {e}"))?;
        } else if let Some(bin) = custom_cmd {
            std::process::Command::new(bin)
                .arg(&target)
                .spawn()
                .map_err(|e| format!("Failed to open {bin}: {e}"))?;
        } else {
            std::process::Command::new("open")
                .arg(&target)
                .spawn()
                .map_err(|e| format!("Failed to open Finder: {e}"))?;
        }
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let bin = custom_cmd.or_else(|| cli_for(&mode)).unwrap_or("xdg-open");
        std::process::Command::new(bin)
            .arg(&target)
            .spawn()
            .map_err(|e| format!("Failed to open {bin}: {e}"))?;
    }

    Ok(())
}

#[tauri::command]
pub fn search_diary(
    query: String,
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> Result<Vec<SearchResultItem>, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let cap = limit.unwrap_or(50).min(200) as i64;
    let conn = state.0.lock().map_err(|_| "db lock poisoned".to_string())?;

    // Try FTS5 prefix match first
    let fts_tokens: Vec<String> = q
        .split_whitespace()
        .map(|w| w.chars().filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-').collect::<String>())
        .filter(|w| !w.is_empty())
        .map(|w| format!("\"{w}\"*"))
        .collect();

    if !fts_tokens.is_empty() {
        let match_expr = fts_tokens.join(" AND ");
        if let Ok(mut stmt) = conn.prepare(
            "SELECT kind, ref_id, title, body, project_name, timestamp_ms
             FROM diary_fts
             WHERE diary_fts MATCH ?1
             ORDER BY timestamp_ms DESC
             LIMIT ?2",
        ) {
            if let Ok(rows) = stmt.query_map(rusqlite::params![match_expr, cap], |r| {
                Ok(SearchResultItem {
                    kind: r.get(0)?,
                    id: r.get(1)?,
                    title: r.get(2)?,
                    subtitle: r.get(3)?,
                    project_name: r.get(4)?,
                    timestamp_ms: r.get(5)?,
                })
            }) {
                let collected: Vec<SearchResultItem> = rows.filter_map(|r| r.ok()).collect();
                if !collected.is_empty() {
                    return Ok(collected);
                }
            }
        }
    }

    // Fallback to LIKE query if FTS5 is empty/unavailable
    let like_pat = format!("%{q}%");
    let mut results = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT s.id, s.title, COALESCE(s.note, s.model_id, ''), p.name, s.ended_at_ms
         FROM sessions s JOIN projects p ON p.id = s.project_id
         WHERE s.title LIKE ?1 OR s.note LIKE ?1 OR p.name LIKE ?1
         ORDER BY s.ended_at_ms DESC LIMIT ?2",
    ) {
        if let Ok(rows) = stmt.query_map(rusqlite::params![&like_pat, cap], |r| {
            Ok(SearchResultItem {
                kind: "session".into(),
                id: r.get(0)?,
                title: r.get(1)?,
                subtitle: r.get(2)?,
                project_name: r.get(3)?,
                timestamp_ms: r.get(4)?,
            })
        }) {
            results.extend(rows.filter_map(|r| r.ok()));
        }
    }
    if let Ok(mut stmt) = conn.prepare(
        "SELECT c.hash, c.message, COALESCE(c.author, ''), p.name, c.committed_at_ms
         FROM commits c JOIN projects p ON p.id = c.project_id
         WHERE c.message LIKE ?1 OR p.name LIKE ?1
         ORDER BY c.committed_at_ms DESC LIMIT ?2",
    ) {
        if let Ok(rows) = stmt.query_map(rusqlite::params![&like_pat, cap], |r| {
            Ok(SearchResultItem {
                kind: "commit".into(),
                id: r.get(0)?,
                title: r.get(1)?,
                subtitle: r.get(2)?,
                project_name: r.get(3)?,
                timestamp_ms: r.get(4)?,
            })
        }) {
            results.extend(rows.filter_map(|r| r.ok()));
        }
    }
    results.sort_by_key(|a| std::cmp::Reverse(a.timestamp_ms));
    results.truncate(cap as usize);
    Ok(results)
}
