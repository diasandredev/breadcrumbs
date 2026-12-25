use std::collections::{BTreeMap, HashSet};

use chrono::DateTime;
use rusqlite::Connection;

fn local_day_string(ms: i64) -> String {
    let dt = DateTime::from_timestamp_millis(ms)
        .unwrap_or_else(|| DateTime::from_timestamp(0, 0).unwrap());
    dt.with_timezone(&chrono::Local)
        .format("%Y-%m-%d")
        .to_string()
}

pub struct ReportRow {
    pub project: String,
    pub title: String,
    pub agent: Option<String>,
    pub model_id: Option<String>,
    pub tokens_in: i64,
    pub tokens_out: i64,
    pub message_count: i64,
    pub additions: i64,
    pub deletions: i64,
    pub files_changed: i64,
    pub duration_ms: i64,
    pub is_multiday: bool,
    pub day_span: i64,
    pub status: String,
    pub note: String,
    pub commits: Vec<String>,
}

struct TodoRow {
    day: String,
    project: String,
    title: String,
    status: String,
    priority: String,
}

fn agent_display(agent: Option<&str>) -> &'static str {
    match agent.unwrap_or("opencode") {
        "claude-code" => "Claude Code",
        "pi" => "Pi",
        "agy" => "AGY",
        _ => "OpenCode",
    }
}

/// Builds a deterministic markdown report for [from_ms, to_ms] (default detailed format).
pub fn build(conn: &Connection, from_ms: i64, to_ms: i64, title: &str) -> Result<String, String> {
    build_with_format(conn, from_ms, to_ms, title, "detailed")
}

fn hidden_projects_set(conn: &Connection) -> HashSet<String> {
    crate::db::get_state(conn, "hidden_projects")
        .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
        .unwrap_or_default()
        .into_iter()
        .map(|p| p.to_lowercase())
        .collect()
}

/// Builds either a `"detailed"` or `"standup"` markdown report including Done vs Pending tracking.
pub fn build_with_format(
    conn: &Connection,
    from_ms: i64,
    to_ms: i64,
    title: &str,
    format: &str,
) -> Result<String, String> {
    let hidden = hidden_projects_set(conn);
    let mut stmt = conn
        .prepare(
            "SELECT s.id, p.name, s.title, s.agent, s.model_id,
                    s.tokens_input, s.tokens_output, s.message_count,
                    s.additions, s.deletions, s.files_changed,
                    s.started_at_ms, s.ended_at_ms, s.status, s.note
             FROM sessions s JOIN projects p ON p.id = s.project_id
             WHERE s.ended_at_ms >= ?1 AND s.started_at_ms <= ?2
             ORDER BY p.name ASC, s.started_at_ms ASC",
        )
        .map_err(|e| e.to_string())?;

    #[allow(clippy::type_complexity)]
    let rows: Vec<(
        String,
        String,
        String,
        Option<String>,
        Option<String>,
        i64,
        i64,
        i64,
        i64,
        i64,
        i64,
        i64,
        i64,
        String,
        String,
    )> = stmt
        .query_map([from_ms, to_ms], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
                r.get(8)?,
                r.get(9)?,
                r.get(10)?,
                r.get(11)?,
                r.get(12)?,
                r.get::<_, Option<String>>(13)?
                    .unwrap_or_else(|| "auto".into()),
                r.get::<_, Option<String>>(14)?.unwrap_or_default(),
            ))
        })
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();

    let mut proj_ids: Vec<(String, String)> = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT id, name FROM projects")
            .map_err(|e| e.to_string())?;
        let it = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|e| e.to_string())?;
        for x in it.filter_map(|x| x.ok()) {
            proj_ids.push(x);
        }
    }

    const WINDOW_MS: i64 = 15 * 60_000;
    let mut items: Vec<ReportRow> = Vec::new();
    for (
        _id,
        project,
        stitle,
        agent,
        model_id,
        tin,
        tout,
        msgs,
        adds,
        dels,
        files_changed,
        t0,
        t1,
        status,
        note,
    ) in &rows
    {
        if hidden.contains(&project.to_lowercase()) {
            continue;
        }
        let commits = commit_messages(conn, &proj_ids, project, t0 - WINDOW_MS, t1 + WINDOW_MS)?;
        let dur = (t1 - t0).max(0);
        let is_multiday = local_day_string(*t0) != local_day_string(*t1);
        let day_span = (dur / 86_400_000) + 1;

        items.push(ReportRow {
            project: project.clone(),
            title: stitle.clone(),
            agent: agent.clone(),
            model_id: model_id.clone(),
            tokens_in: *tin,
            tokens_out: *tout,
            message_count: *msgs,
            additions: *adds,
            deletions: *dels,
            files_changed: *files_changed,
            duration_ms: dur,
            is_multiday,
            day_span,
            status: status.clone(),
            note: note.clone(),
            commits,
        });
    }

    // unmatched standalone commits inside the range
    let mut stmt = conn
        .prepare(
            "SELECT p.name, c.message FROM commits c JOIN projects p ON p.id = c.project_id
             WHERE c.committed_at_ms >= ?1 AND c.committed_at_ms <= ?2
             ORDER BY c.committed_at_ms ASC",
        )
        .map_err(|e| e.to_string())?;
    let all_commits: Vec<(String, String)> = stmt
        .query_map([from_ms, to_ms], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();

    let used: HashSet<String> = items
        .iter()
        .flat_map(|i| i.commits.iter().cloned())
        .collect();
    for (project, msg) in &all_commits {
        if hidden.contains(&project.to_lowercase()) {
            continue;
        }
        if !used.contains(msg) {
            if let Some(item) = items.iter_mut().find(|i| &i.project == project) {
                item.commits.push(msg.clone());
            } else {
                items.push(ReportRow {
                    project: project.clone(),
                    title: String::new(),
                    agent: None,
                    model_id: None,
                    tokens_in: 0,
                    tokens_out: 0,
                    message_count: 0,
                    additions: 0,
                    deletions: 0,
                    files_changed: 0,
                    duration_ms: 0,
                    is_multiday: false,
                    day_span: 1,
                    status: "shipped".into(),
                    note: String::new(),
                    commits: vec![msg.clone()],
                });
            }
        }
    }

    // Fetch todos inside the date range (plus overdue pending tasks up to to_day)
    let from_day = local_day_string(from_ms);
    let to_day = local_day_string(to_ms);
    let mut todos: Vec<TodoRow> = Vec::new();
    if let Ok(mut t_stmt) = conn.prepare(
        "SELECT day, project_name, title, status, priority
         FROM todos
         WHERE (day >= ?1 AND day <= ?2) OR (status = 'pending' AND day <= ?2)
         ORDER BY day ASC, created_at_ms ASC",
    ) {
        if let Ok(t_rows) = t_stmt.query_map(rusqlite::params![from_day, to_day], |r| {
            Ok(TodoRow {
                day: r.get(0)?,
                project: r.get(1)?,
                title: r.get(2)?,
                status: r.get(3)?,
                priority: r.get(4)?,
            })
        }) {
            todos.extend(
                t_rows
                    .flatten()
                    .filter(|t| t.project.is_empty() || !hidden.contains(&t.project.to_lowercase())),
            );
        }
    }

    if format == "standup" {
        render_standup(title, &items, &todos)
    } else {
        render_detailed(title, &items, &todos)
    }
}

const MAX_EVIDENCE_SESSIONS: usize = 60;
const MAX_EVIDENCE_COMMITS: usize = 120;
const MAX_EVIDENCE_TODOS: usize = 60;

struct EvidenceSession {
    project: String,
    title: String,
    agent: Option<String>,
    model: Option<String>,
    status: String,
    note: String,
    tokens_in: i64,
    tokens_out: i64,
    tokens_reasoning: i64,
    additions: i64,
    deletions: i64,
    files_changed: i64,
    message_count: i64,
    cost: f64,
    started_at_ms: i64,
    ended_at_ms: i64,
}

struct EvidenceCommit {
    project: String,
    hash: String,
    author: Option<String>,
    committed_at_ms: i64,
    message: String,
}

fn local_datetime_string(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .map(|dt| {
            dt.with_timezone(&chrono::Local)
                .format("%Y-%m-%d %H:%M")
                .to_string()
        })
        .unwrap_or_else(|| "unknown".to_string())
}

/// Builds compact, structured evidence for AI refinement. The deterministic report
/// describes the story; this block gives the model the exact facts behind it.
pub fn build_ai_evidence(conn: &Connection, from_ms: i64, to_ms: i64) -> Result<String, String> {
    let hidden = hidden_projects_set(conn);
    let mut sessions_stmt = conn
        .prepare(
            "SELECT p.name, s.title, s.agent, s.model_id, s.status, s.note,
                    s.tokens_input, s.tokens_output, s.tokens_reasoning,
                    s.additions, s.deletions, s.files_changed, s.message_count,
                    s.cost, s.started_at_ms, s.ended_at_ms
             FROM sessions s JOIN projects p ON p.id = s.project_id
             WHERE s.ended_at_ms >= ?1 AND s.started_at_ms <= ?2
             ORDER BY s.started_at_ms ASC",
        )
        .map_err(|e| e.to_string())?;

    let sessions: Vec<EvidenceSession> = sessions_stmt
        .query_map([from_ms, to_ms], |r| {
            Ok(EvidenceSession {
                project: r.get(0)?,
                title: r.get(1)?,
                agent: r.get(2)?,
                model: r.get(3)?,
                status: r
                    .get::<_, Option<String>>(4)?
                    .unwrap_or_else(|| "auto".into()),
                note: r.get::<_, Option<String>>(5)?.unwrap_or_default(),
                tokens_in: r.get(6)?,
                tokens_out: r.get(7)?,
                tokens_reasoning: r.get(8)?,
                additions: r.get(9)?,
                deletions: r.get(10)?,
                files_changed: r.get(11)?,
                message_count: r.get(12)?,
                cost: r.get(13)?,
                started_at_ms: r.get(14)?,
                ended_at_ms: r.get(15)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|s| !hidden.contains(&s.project.to_lowercase()) && s.status != "ignored")
        .collect();

    let mut commits_stmt = conn
        .prepare(
            "SELECT p.name, c.hash, c.author, c.committed_at_ms, c.message
             FROM commits c JOIN projects p ON p.id = c.project_id
             WHERE c.committed_at_ms >= ?1 AND c.committed_at_ms <= ?2
             ORDER BY c.committed_at_ms ASC",
        )
        .map_err(|e| e.to_string())?;

    let commits: Vec<EvidenceCommit> = commits_stmt
        .query_map([from_ms, to_ms], |r| {
            Ok(EvidenceCommit {
                project: r.get(0)?,
                hash: r.get(1)?,
                author: r.get(2)?,
                committed_at_ms: r.get(3)?,
                message: r.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|c| !hidden.contains(&c.project.to_lowercase()))
        .collect();

    let from_day = local_day_string(from_ms);
    let to_day = local_day_string(to_ms);
    let mut todos: Vec<TodoRow> = Vec::new();
    if let Ok(mut t_stmt) = conn.prepare(
        "SELECT day, project_name, title, status, priority
         FROM todos
         WHERE (day >= ?1 AND day <= ?2) OR (status = 'pending' AND day <= ?2)
         ORDER BY day ASC, created_at_ms ASC",
    ) {
        if let Ok(t_rows) = t_stmt.query_map(rusqlite::params![from_day, to_day], |r| {
            Ok(TodoRow {
                day: r.get(0)?,
                project: r.get(1)?,
                title: r.get(2)?,
                status: r.get(3)?,
                priority: r.get(4)?,
            })
        }) {
            todos.extend(
                t_rows
                    .flatten()
                    .filter(|t| t.project.is_empty() || !hidden.contains(&t.project.to_lowercase())),
            );
        }
    }

    let total_sessions = sessions.len();
    let total_commits = commits.len();
    let total_todos = todos.len();
    let tokens_in: i64 = sessions.iter().map(|s| s.tokens_in).sum();
    let tokens_out: i64 = sessions.iter().map(|s| s.tokens_out).sum();
    let tokens_reasoning: i64 = sessions.iter().map(|s| s.tokens_reasoning).sum();

    let mut projects: HashSet<&str> = HashSet::new();
    let mut harness_counts: BTreeMap<&'static str, usize> = BTreeMap::new();
    for s in &sessions {
        projects.insert(s.project.as_str());
        *harness_counts
            .entry(agent_display(s.agent.as_deref()))
            .or_insert(0) += 1;
    }
    for c in &commits {
        projects.insert(c.project.as_str());
    }
    for t in &todos {
        if !t.project.is_empty() {
            projects.insert(t.project.as_str());
        }
    }

    let mut out = String::new();
    out.push_str("# Structured Evidence\n\n");
    out.push_str("## Reporting window\n");
    out.push_str(&format!("- From: {}\n", local_datetime_string(from_ms)));
    out.push_str(&format!("- To: {}\n", local_datetime_string(to_ms)));
    out.push_str(&format!(
        "- Generated: {}\n",
        chrono::Local::now().format("%Y-%m-%d %H:%M")
    ));

    out.push_str("\n## Metrics\n");
    out.push_str(&format!("- Projects: {}\n", projects.len()));
    out.push_str(&format!("- Sessions: {total_sessions}\n"));
    out.push_str(&format!("- Commits: {total_commits}\n"));
    out.push_str(&format!("- Goals/tasks in range: {total_todos}\n"));
    out.push_str(&format!(
        "- Tokens: {} input / {} output",
        fmt_tok(tokens_in),
        fmt_tok(tokens_out)
    ));
    if tokens_reasoning > 0 {
        out.push_str(&format!(" / {} cache", fmt_tok(tokens_reasoning)));
    }
    out.push('\n');
    if !harness_counts.is_empty() {
        let parts: Vec<String> = harness_counts
            .into_iter()
            .map(|(name, count)| format!("{name}: {count}"))
            .collect();
        out.push_str(&format!("- Harnesses: {}\n", parts.join(", ")));
    }

    out.push_str(&format!("\n## Sessions ({total_sessions})\n"));
    if sessions.is_empty() {
        out.push_str("- None\n");
    }
    for (index, s) in sessions.iter().take(MAX_EVIDENCE_SESSIONS).enumerate() {
        let title = if s.title.is_empty() {
            "(untitled)"
        } else {
            s.title.as_str()
        };
        out.push_str(&format!("\n### {}. {} — {title}\n", index + 1, s.project));
        out.push_str(&format!("- Agent: {}\n", agent_display(s.agent.as_deref())));
        out.push_str(&format!(
            "- Model: {}\n",
            s.model
                .as_deref()
                .filter(|m| !m.is_empty())
                .unwrap_or("unknown")
        ));
        out.push_str(&format!("- Status: {}\n", s.status));
        out.push_str(&format!(
            "- Window: {} → {} ({})\n",
            local_datetime_string(s.started_at_ms),
            local_datetime_string(s.ended_at_ms),
            fmt_dur(s.ended_at_ms - s.started_at_ms)
        ));
        out.push_str(&format!("- Messages: {}\n", s.message_count));
        out.push_str(&format!(
            "- Tokens: {} input / {} output",
            fmt_tok(s.tokens_in),
            fmt_tok(s.tokens_out)
        ));
        if s.tokens_reasoning > 0 {
            out.push_str(&format!(" / {} cache", fmt_tok(s.tokens_reasoning)));
        }
        out.push('\n');
        if s.additions + s.deletions > 0 {
            out.push_str(&format!(
                "- Changes: +{} / -{} lines across {} files\n",
                s.additions, s.deletions, s.files_changed
            ));
        } else if s.files_changed > 0 {
            out.push_str(&format!("- Changes: {} files touched\n", s.files_changed));
        }
        if s.cost > 0.0 {
            out.push_str(&format!("- Cost: ${:.3}\n", s.cost));
        }
        if !s.note.is_empty() {
            out.push_str(&format!("- Note: {}\n", s.note));
        }
    }
    if total_sessions > MAX_EVIDENCE_SESSIONS {
        out.push_str(&format!(
            "\n_... {} more sessions omitted._\n",
            total_sessions - MAX_EVIDENCE_SESSIONS
        ));
    }

    out.push_str(&format!("\n## Goals and tasks ({total_todos})\n"));
    if todos.is_empty() {
        out.push_str("- None\n");
    }
    for t in todos.iter().take(MAX_EVIDENCE_TODOS) {
        let project = if t.project.is_empty() {
            "general"
        } else {
            t.project.as_str()
        };
        out.push_str(&format!(
            "- [{} · {}] {} · {} · {}\n",
            t.status, t.priority, t.day, project, t.title
        ));
    }
    if total_todos > MAX_EVIDENCE_TODOS {
        out.push_str(&format!(
            "\n_... {} more goals/tasks omitted._\n",
            total_todos - MAX_EVIDENCE_TODOS
        ));
    }

    out.push_str(&format!("\n## Commits ({total_commits})\n"));
    if commits.is_empty() {
        out.push_str("- None\n");
    }
    for c in commits.iter().take(MAX_EVIDENCE_COMMITS) {
        let hash: String = c.hash.chars().take(7).collect();
        out.push_str(&format!(
            "- {} · {} · {} · {} · {}\n",
            local_datetime_string(c.committed_at_ms),
            c.project,
            hash,
            c.author.as_deref().unwrap_or("unknown"),
            c.message
        ));
    }
    if total_commits > MAX_EVIDENCE_COMMITS {
        out.push_str(&format!(
            "\n_... {} more commits omitted._\n",
            total_commits - MAX_EVIDENCE_COMMITS
        ));
    }

    out.push_str("\n_End of evidence._\n");
    Ok(out)
}

pub type DiffCommitRow = (String, String, String, String, i64);

/// Collects commit metadata `(project_name, project_path, hash, message, committed_at_ms)`
/// for deep Git diff inspection outside the SQLite lock.
pub fn collect_commits_for_diff(
    conn: &Connection,
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<DiffCommitRow>, String> {
    let hidden = hidden_projects_set(conn);
    let mut stmt = conn
        .prepare(
            "SELECT p.name, p.path, c.hash, c.message, c.committed_at_ms
             FROM commits c JOIN projects p ON p.id = c.project_id
             WHERE c.committed_at_ms >= ?1 AND c.committed_at_ms <= ?2
             ORDER BY c.committed_at_ms DESC
             LIMIT 35",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map([from_ms, to_ms], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
            ))
        })
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .filter(|(proj, _, _, _, _)| !hidden.contains(&proj.to_lowercase()))
        .collect();

    Ok(rows)
}

/// Runs `git show --stat --patch` on the collected commits to build deep code-change evidence.
pub fn format_git_diff_evidence(commits: &[(String, String, String, String, i64)]) -> String {
    if commits.is_empty() {
        return String::new();
    }
    const MAX_TOTAL_CHARS: usize = 34_000;
    const PER_COMMIT_CHARS: usize = 1_500;

    let mut out = String::from("\n=== GIT COMMIT DIFFS (ACTUAL CODE CHANGES) ===\n");
    let mut used = 0usize;

    for (proj, path, hash, message, ts) in commits {
        if used >= MAX_TOTAL_CHARS {
            out.push_str("\n[Additional commit diffs omitted due to context budget]\n");
            break;
        }
        let short_hash: String = hash.chars().take(7).collect();
        let when = local_datetime_string(*ts);
        let remaining = (MAX_TOTAL_CHARS - used).min(PER_COMMIT_CHARS);
        if let Some(diff) =
            crate::git::commit_diff_summary(std::path::Path::new(path), hash, remaining)
        {
            let block = format!("\n--- [{proj}] {short_hash} ({when}) {message} ---\n{diff}\n");
            used += block.len();
            out.push_str(&block);
        }
    }
    out
}

fn commit_messages(
    conn: &Connection,
    proj_ids: &[(String, String)],
    project_name: &str,
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<String>, String> {
    let Some((pid, _)) = proj_ids.iter().find(|(_, n)| n == project_name) else {
        return Ok(vec![]);
    };
    let mut stmt = conn
        .prepare(
            "SELECT message FROM commits
             WHERE project_id = ?1 AND committed_at_ms BETWEEN ?2 AND ?3
             ORDER BY committed_at_ms ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(rusqlite::params![pid, from_ms, to_ms], |r| {
            r.get::<_, String>(0)
        })
        .map_err(|e| e.to_string())?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

fn fmt_dur(ms: i64) -> String {
    let m = (ms / 60_000).max(0) as usize;
    if m < 60 {
        format!("{m}m")
    } else {
        format!("{}h{:02}m", m / 60, m % 60)
    }
}

fn fmt_tok(n: i64) -> String {
    if n >= 1_000_000 {
        format!("{:.1}M", n as f64 / 1_000_000.0)
    } else if n >= 1_000 {
        format!("{:.1}k", n as f64 / 1_000.0)
    } else {
        n.to_string()
    }
}

fn render_standup(title: &str, items: &[ReportRow], todos: &[TodoRow]) -> Result<String, String> {
    let done_todos: Vec<&TodoRow> = todos.iter().filter(|t| t.status == "done").collect();
    let pending_todos: Vec<&TodoRow> = todos.iter().filter(|t| t.status == "pending").collect();
    let blocked_sessions: Vec<&ReportRow> = items
        .iter()
        .filter(|i| i.status == "blocked" && !i.title.is_empty())
        .collect();
    let wip_sessions: Vec<&ReportRow> = items
        .iter()
        .filter(|i| {
            !i.title.is_empty()
                && (i.status == "wip"
                    || (i.status == "auto"
                        && i.commits.is_empty()
                        && (i.files_changed > 0 || i.additions + i.deletions > 0)))
        })
        .collect();
    let shipped_items: Vec<&ReportRow> = items
        .iter()
        .filter(|i| {
            i.status == "shipped"
                || (!i.commits.is_empty()
                    && i.status != "blocked"
                    && i.status != "wip"
                    && i.status != "ignored")
        })
        .collect();

    if items.is_empty() && todos.is_empty() {
        return Ok(format!("# {title}\n\n_No activity or goals recorded._\n"));
    }

    let mut out = String::new();
    out.push_str(&format!("# {title} (Standup)\n\n"));

    out.push_str("## ✅ Shipped & Completed\n");
    if done_todos.is_empty() && shipped_items.is_empty() {
        out.push_str("- _No shipped items logged yet._\n");
    } else {
        for t in &done_todos {
            let prefix = if t.project.is_empty() {
                String::new()
            } else {
                format!("**[{}]** ", t.project)
            };
            out.push_str(&format!("- [x] {prefix}{}\n", t.title));
        }
        for s in &shipped_items {
            if !s.title.is_empty() {
                out.push_str(&format!(
                    "- **[{}]** {} _({})_\n",
                    s.project,
                    s.title,
                    agent_display(s.agent.as_deref())
                ));
            }
            for c in s.commits.iter().take(4) {
                out.push_str(&format!("  - `{}`: {c}\n", s.project));
            }
        }
    }

    out.push_str("\n## ⏳ In Progress & Pending (Not Done Yet)\n");
    if pending_todos.is_empty() && wip_sessions.is_empty() {
        out.push_str("- _Queue clear — no pending tasks or uncommitted sessions._\n");
    } else {
        for t in &pending_todos {
            let prefix = if t.project.is_empty() {
                String::new()
            } else {
                format!("**[{}]** ", t.project)
            };
            let prio = if t.priority == "high" { " 🔥" } else { "" };
            out.push_str(&format!(
                "- [ ] {prefix}{}{prio} _(scheduled {})_\n",
                t.title, t.day
            ));
        }
        for w in &wip_sessions {
            out.push_str(&format!(
                "- **[{}]** {} _(WIP via {}, no commit yet)_\n",
                w.project,
                w.title,
                agent_display(w.agent.as_deref())
            ));
        }
    }

    out.push_str("\n## ⚠️ Blockers\n");
    if blocked_sessions.is_empty() {
        out.push_str("- None\n");
    } else {
        for b in &blocked_sessions {
            let note_suffix = if b.note.is_empty() {
                String::new()
            } else {
                format!(" — {}", b.note)
            };
            out.push_str(&format!("- **[{}]** {}{note_suffix}\n", b.project, b.title));
        }
    }

    let total_sessions = items.iter().filter(|i| !i.title.is_empty()).count();
    let total_commits: usize = items.iter().map(|i| i.commits.len()).sum();
    let total_tokens: i64 = items.iter().map(|i| i.tokens_in + i.tokens_out).sum();

    out.push_str(&format!(
        "\n---\n**Pulse:** {total_sessions} sessions · {total_commits} commits · {} done / {} pending tasks · {} tokens\n",
        done_todos.len(),
        pending_todos.len(),
        fmt_tok(total_tokens)
    ));
    Ok(out)
}

fn render_detailed(title: &str, items: &[ReportRow], todos: &[TodoRow]) -> Result<String, String> {
    if items.is_empty() && todos.is_empty() {
        return Ok(format!("# {title}\n\n_No activity recorded._\n"));
    }

    let mut out = String::new();
    out.push_str(&format!("# {title}\n"));

    let done_todos: Vec<&TodoRow> = todos.iter().filter(|t| t.status == "done").collect();
    let pending_todos: Vec<&TodoRow> = todos.iter().filter(|t| t.status == "pending").collect();

    if !done_todos.is_empty() || !pending_todos.is_empty() {
        out.push_str("\n## 🎯 Goals & Action Tracker\n");
        for t in &done_todos {
            let proj = if t.project.is_empty() {
                String::new()
            } else {
                format!("`{}` · ", t.project)
            };
            out.push_str(&format!("- [x] {proj}{}\n", t.title));
        }
        for t in &pending_todos {
            let proj = if t.project.is_empty() {
                String::new()
            } else {
                format!("`{}` · ", t.project)
            };
            let prio = if t.priority == "high" {
                " **(High Priority)**"
            } else {
                ""
            };
            out.push_str(&format!("- [ ] {proj}{}{prio}\n", t.title));
        }
    }

    let mut by_project: BTreeMap<&str, Vec<&ReportRow>> = BTreeMap::new();
    for i in items {
        by_project.entry(i.project.as_str()).or_default().push(i);
    }

    let mut total_sessions = 0usize;
    let mut total_commits = 0usize;
    let mut total_tokens = 0i64;
    let mut harness_counts: BTreeMap<&'static str, usize> = BTreeMap::new();

    for (project, entries) in &by_project {
        out.push_str(&format!("\n## {project}\n"));
        let sess_count = entries.iter().filter(|e| !e.title.is_empty()).count();
        let commits_count: usize = entries.iter().map(|e| e.commits.len()).sum();
        let tokens: i64 = entries.iter().map(|e| e.tokens_in + e.tokens_out).sum();
        out.push_str(&format!(
            "_{} session{}, {} commit{}, {} tokens_\n\n",
            sess_count,
            if sess_count == 1 { "" } else { "s" },
            commits_count,
            if commits_count == 1 { "" } else { "s" },
            fmt_tok(tokens),
        ));

        for e in entries {
            if !e.title.is_empty() {
                let h_name = agent_display(e.agent.as_deref());
                *harness_counts.entry(h_name).or_insert(0) += 1;

                let status_badge = match e.status.as_str() {
                    "shipped" => " ✓ Shipped",
                    "wip" => " ⏳ WIP",
                    "blocked" => " ⚠️ Blocked",
                    _ if e.commits.is_empty() => " · Uncommitted",
                    _ => "",
                };

                let mut line = format!("- **[{}]** {}{status_badge}", h_name, e.title);
                if e.is_multiday {
                    line.push_str(&format!(" (✦ multi-day · {}d span)", e.day_span));
                } else if e.duration_ms > 0 {
                    line.push_str(&format!(" ({})", fmt_dur(e.duration_ms)));
                }
                if e.additions + e.deletions > 0 {
                    line.push_str(&format!(
                        ", +{}/−{} lines across {} files",
                        e.additions, e.deletions, e.files_changed
                    ));
                } else if e.files_changed > 0 {
                    line.push_str(&format!(", {} files touched", e.files_changed));
                }
                out.push_str(&line);
                out.push('\n');
                if !e.note.is_empty() {
                    out.push_str(&format!("  - 📌 _{}_\n", e.note));
                }
                total_sessions += 1;
                total_tokens += e.tokens_in + e.tokens_out;
            }
            for c in &e.commits {
                out.push_str(&format!("  - {c}\n"));
                total_commits += 1;
            }
        }
    }

    let harness_summary = if harness_counts.is_empty() {
        String::new()
    } else {
        let parts: Vec<String> = harness_counts
            .into_iter()
            .map(|(k, v)| format!("{k}: {v}"))
            .collect();
        format!(" ({})", parts.join(", "))
    };

    out.push_str(&format!(
        "\n---\n**Totals:** {total_sessions} session{}{harness_summary}, {total_commits} commit{}, {} tokens\n",
        if total_sessions == 1 { "" } else { "s" },
        if total_commits == 1 { "" } else { "s" },
        fmt_tok(total_tokens),
    ));
    Ok(out)
}
