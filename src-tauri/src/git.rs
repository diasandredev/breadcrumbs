#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use rusqlite::Connection;

use crate::db;
use crate::models::{Commit, RepoGitStatus};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Expands `~/`, `~\`, and common Windows `%VAR%` prefixes in workspace root strings.
pub fn expand_workspace_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    for (prefix, env_key) in [
        ("%USERPROFILE%", "USERPROFILE"),
        ("%LOCALAPPDATA%", "LOCALAPPDATA"),
        ("%APPDATA%", "APPDATA"),
    ] {
        if trimmed.len() >= prefix.len() && trimmed[..prefix.len()].eq_ignore_ascii_case(prefix) {
            if let Ok(val) = std::env::var(env_key) {
                let suffix = trimmed[prefix.len()..].trim_start_matches(['/', '\\']);
                return if suffix.is_empty() {
                    PathBuf::from(val)
                } else {
                    PathBuf::from(val).join(suffix)
                };
            }
        }
    }
    PathBuf::from(trimmed)
}

/// Default workspace roots scanned for repositories across macOS, Windows, and Linux.
pub fn default_roots() -> Vec<PathBuf> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    let candidates = [
        home.join("Git"),
        home.join("Projects"),
        home.join("Documents").join("Projects"),
        home.join("Documents").join("GitHub"),
        home.join("source").join("repos"),
        home.join("dev"),
        home.join("code"),
        home.join("repos"),
    ];
    let existing: Vec<PathBuf> = candidates.into_iter().filter(|p| p.is_dir()).collect();
    if !existing.is_empty() {
        existing
    } else {
        #[cfg(target_os = "windows")]
        {
            vec![home.join("Documents").join("Projects")]
        }
        #[cfg(not(target_os = "windows"))]
        {
            vec![home.join("Git")]
        }
    }
}

/// Workspace roots from settings (JSON array), falling back to detected default roots.
pub fn workspace_roots(conn: &Connection) -> Vec<PathBuf> {
    match db::get_state(conn, "workspace_roots") {
        Some(json) => serde_json::from_str::<Vec<String>>(&json)
            .ok()
            .map(|v| {
                v.into_iter()
                    .filter(|s| !s.trim().is_empty())
                    .map(|s| expand_workspace_path(&s))
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty())
            .unwrap_or_else(default_roots),
        None => default_roots(),
    }
}

/// Returns effective workspace root paths as normalized strings for UI display.
pub fn effective_roots_strings(conn: &Connection) -> Vec<String> {
    workspace_roots(conn)
        .into_iter()
        .map(|p| db::normalize_project_path(&p.to_string_lossy()))
        .collect()
}

/// Saves custom workspace roots (or resets to defaults when empty).
pub fn save_workspace_roots(conn: &Connection, roots: Vec<String>) -> Vec<String> {
    let mut cleaned: Vec<String> = Vec::new();
    for r in roots {
        let trimmed = r.trim();
        if trimmed.is_empty() {
            continue;
        }
        let expanded = expand_workspace_path(trimmed);
        let norm = db::normalize_project_path(&expanded.to_string_lossy());
        let dup = cleaned.iter().any(|existing| {
            #[cfg(target_os = "windows")]
            {
                existing.eq_ignore_ascii_case(&norm)
            }
            #[cfg(not(target_os = "windows"))]
            {
                existing == &norm
            }
        });
        if !dup {
            cleaned.push(norm);
        }
    }

    if cleaned.is_empty() {
        let _ = conn.execute("DELETE FROM sync_state WHERE key = 'workspace_roots'", []);
    } else if let Ok(json) = serde_json::to_string(&cleaned) {
        db::set_state(conn, "workspace_roots", &json);
    }
    effective_roots_strings(conn)
}

/// Walks workspace roots up to 2 levels deep registering every git repository
/// as a project so its commits show up even without OpenCode sessions there.
pub fn discover_repos(diary: &Connection) -> Result<usize, String> {
    let roots = workspace_roots(diary);
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let mut count = 0usize;
    for root in roots {
        if !root.is_dir() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            if p.join(".git").exists() {
                if register_repo(diary, &p, now_ms) {
                    count += 1;
                }
                continue;
            }
            // one nesting level deeper (e.g. ~/Git/org/repo)
            if let Ok(subs) = std::fs::read_dir(&p) {
                for sub in subs.flatten() {
                    let sp = sub.path();
                    if sp.is_dir() && sp.join(".git").exists() && register_repo(diary, &sp, now_ms)
                    {
                        count += 1;
                    }
                }
            }
        }
    }
    Ok(count)
}

fn register_repo(diary: &Connection, path: &Path, now_ms: i64) -> bool {
    let clean_path = db::normalize_project_path(&path.to_string_lossy());
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("unknown");

    #[cfg(target_os = "windows")]
    let before: i64 = diary
        .query_row(
            "SELECT COUNT(*) FROM projects WHERE LOWER(path) = LOWER(?1)",
            [&clean_path],
            |r| r.get(0),
        )
        .unwrap_or(0);

    #[cfg(not(target_os = "windows"))]
    let before: i64 = diary
        .query_row(
            "SELECT COUNT(*) FROM projects WHERE path = ?1",
            [&clean_path],
            |r| r.get(0),
        )
        .unwrap_or(0);

    match db::upsert_project(diary, &clean_path, name, now_ms) {
        Ok(_) => before == 0,
        Err(_) => false,
    }
}

/// Whether Git commit sync should scan all branches (`--all`) or only HEAD.
pub fn all_branches_enabled(conn: &Connection) -> bool {
    db::get_state(conn, "git_all_branches").as_deref() == Some("1")
}

/// Saves the `git_all_branches` toggle and invalidates mtime caches so the next sync re-scans.
pub fn set_all_branches_enabled(conn: &Connection, enabled: bool) {
    db::set_state(conn, "git_all_branches", if enabled { "1" } else { "0" });
    let _ = conn.execute("DELETE FROM sync_state WHERE key LIKE 'git_sig_%'", []);
}

/// Lightweight fingerprint of a repo's `.git` HEAD/logs mtimes to skip redundant `git log` calls.
fn repo_head_sig(repo: &Path, all_branches: bool) -> Option<String> {
    let git_dir = repo.join(".git");
    if !git_dir.exists() {
        return None;
    }
    let mtime = |p: PathBuf| -> u64 {
        std::fs::metadata(p)
            .and_then(|m| m.modified())
            .and_then(|t| {
                t.duration_since(std::time::UNIX_EPOCH)
                    .map_err(|_| std::io::Error::new(std::io::ErrorKind::Other, "epoch"))
            })
            .map(|d| d.as_secs())
            .unwrap_or(0)
    };
    let head = mtime(git_dir.join("HEAD"));
    let logs = mtime(git_dir.join("logs").join("HEAD"));
    let packed = mtime(git_dir.join("packed-refs"));
    let mode = if all_branches { "all" } else { "head" };
    Some(format!("{mode}:{head}:{logs}:{packed}"))
}

/// Fetch recent commits for every known project and upsert them into the
/// diary using mtime caching, incremental `--since`, parallel `git log`,
/// and batched SQLite transactions.
pub fn sync_projects(diary: &Connection) -> Result<u32, String> {
    let all_branches = all_branches_enabled(diary);
    let mut stmt = diary
        .prepare(
            "SELECT p.id, p.path, MAX(c.committed_at_ms)
             FROM projects p
             LEFT JOIN commits c ON c.project_id = p.id
             GROUP BY p.id",
        )
        .map_err(|e| e.to_string())?;
    let projects: Vec<(String, String, Option<i64>)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();

    // Filter down to repos whose HEAD/logs mtime changed since last sync
    let mut to_scan: Vec<(String, PathBuf, Option<i64>, String)> = Vec::new();
    for (project_id, path, max_ms) in projects {
        let p = PathBuf::from(&path);
        let Some(sig) = repo_head_sig(&p, all_branches) else {
            continue;
        };
        let sig_key = format!("git_sig_{project_id}");
        if max_ms.is_some() && db::get_state(diary, &sig_key).as_deref() == Some(sig.as_str()) {
            continue;
        }
        // Overlap by 24h on incremental sync to tolerate rebases / clock skew
        let since_secs = max_ms.map(|ms| (ms / 1000).saturating_sub(86_400));
        to_scan.push((project_id, p, since_secs, sig));
    }

    if to_scan.is_empty() {
        return Ok(0);
    }

    // Execute `git log` with bounded concurrency (max 2 repos at a time)
    let mut total = 0u32;
    for chunk in to_scan.chunks(2) {
        let results: Vec<(String, String, Result<Vec<Commit>, String>)> =
            std::thread::scope(|s| {
                let handles: Vec<_> = chunk
                    .iter()
                    .map(|(project_id, p, since_secs, sig)| {
                        let pid = project_id.clone();
                        let sig_c = sig.clone();
                        let path = p.clone();
                        let since = *since_secs;
                        s.spawn(move || {
                            let res = log_recent(&path, 300, since, all_branches);
                            (pid, sig_c, res)
                        })
                    })
                    .collect();
                handles.into_iter().filter_map(|h| h.join().ok()).collect()
            });

        let tx = diary.unchecked_transaction().map_err(|e| e.to_string())?;
        for (project_id, sig, res) in results {
            let Ok(commits) = res else {
                continue;
            };
            {
                let mut insert = tx
                    .prepare_cached(
                        "INSERT OR IGNORE INTO commits(hash, project_id, message, author, committed_at_ms)
                         VALUES(?1, ?2, ?3, ?4, ?5)",
                    )
                    .map_err(|e| e.to_string())?;
                for c in commits {
                    let inserted = insert
                        .execute(rusqlite::params![
                            c.hash,
                            project_id,
                            c.message,
                            c.author,
                            c.committed_at_ms
                        ])
                        .map_err(|e| e.to_string())?;
                    total += inserted as u32;
                }
            }
            db::set_state(&tx, &format!("git_sig_{project_id}"), &sig);
        }
        tx.commit().map_err(|e| e.to_string())?;
    }

    Ok(total)
}

fn log_recent(
    repo: &Path,
    limit: u32,
    since_secs: Option<i64>,
    all_branches: bool,
) -> Result<Vec<Commit>, String> {
    if !repo.join(".git").exists() {
        return Err("not a git repository".into());
    }
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(repo).arg("log");
    if all_branches {
        cmd.arg("--all");
    }
    cmd.arg(format!("-n{limit}"));
    if let Some(secs) = since_secs {
        cmd.arg(format!("--since={secs}"));
    }
    cmd.arg("--pretty=format:%H%x1f%an%x1f%at%x1f%s")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null());

    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let out = cmd.output().map_err(|e| e.to_string())?;

    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).into_owned());
    }

    let text = String::from_utf8_lossy(&out.stdout);
    let sep = '\u{1f}';
    let mut commits = Vec::new();
    for line in text.lines() {
        let parts: Vec<&str> = line.split(sep).collect();
        if parts.len() != 4 || parts[0].is_empty() {
            continue;
        }
        let secs: i64 = parts[2].parse().unwrap_or(0);
        commits.push(Commit {
            hash: parts[0].to_string(),
            author: Some(parts[1].to_string()).filter(|a| !a.is_empty()),
            committed_at_ms: secs * 1000,
            message: parts[3].to_string(),
            project_name: None,
        });
    }
    Ok(commits)
}

/// Inspects a repo's current branch and uncommitted/untracked file counts.
pub fn repo_git_status(project_id: &str, repo: &Path) -> RepoGitStatus {
    let empty = RepoGitStatus {
        project_id: project_id.to_string(),
        branch: None,
        dirty_files: 0,
        untracked_files: 0,
    };
    if !repo.join(".git").exists() {
        return empty;
    }
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(repo)
        .args(["status", "--porcelain", "--branch"])
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null());
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let Ok(out) = cmd.output() else {
        return empty;
    };
    if !out.status.success() {
        return empty;
    }

    let text = String::from_utf8_lossy(&out.stdout);
    let mut branch: Option<String> = None;
    let mut dirty = 0u32;
    let mut untracked = 0u32;

    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("## ") {
            let clean = rest.split("...").next().unwrap_or(rest).trim();
            if !clean.is_empty() && clean != "HEAD (no branch)" {
                branch = Some(clean.to_string());
            } else if clean.starts_with("HEAD") {
                branch = Some("detached".into());
            }
            continue;
        }
        if line.starts_with("?? ") {
            untracked += 1;
        } else if line.len() >= 2 {
            dirty += 1;
        }
    }

    RepoGitStatus {
        project_id: project_id.to_string(),
        branch,
        dirty_files: dirty,
        untracked_files: untracked,
    }
}

/// Collects live branch and dirty working tree status for all known projects
/// with low concurrency to avoid spawning bursts of git subprocesses on Windows.
pub fn collect_repo_statuses(projects: &[(String, String)]) -> Vec<RepoGitStatus> {
    let mut all = Vec::with_capacity(projects.len());
    for chunk in projects.chunks(2) {
        let batch: Vec<RepoGitStatus> = std::thread::scope(|s| {
            let handles: Vec<_> = chunk
                .iter()
                .map(|(id, path)| {
                    let id = id.clone();
                    let p = PathBuf::from(path);
                    s.spawn(move || repo_git_status(&id, &p))
                })
                .collect();
            handles.into_iter().filter_map(|h| h.join().ok()).collect()
        });
        all.extend(batch);
    }
    all
}

/// Returns commit body, file stat summary, and a bounded unified diff excerpt for AI deep analysis.
pub fn commit_diff_summary(repo_path: &Path, hash: &str, max_chars: usize) -> Option<String> {
    if !repo_path.is_dir() {
        return None;
    }
    let mut cmd = Command::new("git");
    cmd.args([
        "-C",
        &repo_path.to_string_lossy(),
        "show",
        "--stat",
        "--patch",
        "--unified=1",
        "--no-color",
        "--format=%B",
        hash,
        "--",
        ".",
        ":!*.lock",
        ":!*lock.json",
        ":!*.png",
        ":!*.ico",
        ":!*.icns",
        ":!*.woff2",
        ":!*.jpg",
        ":!*.webp",
    ]);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&out.stdout);
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() <= max_chars {
        Some(trimmed.to_string())
    } else {
        let mut s: String = trimmed.chars().take(max_chars).collect();
        s.push_str("\n... [diff truncated]");
        Some(s)
    }
}

/// Commits for one project within a time window [from_ms, to_ms].
pub fn in_window(
    diary: &Connection,
    project_id: &str,
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<Commit>, String> {
    let mut stmt = diary
        .prepare(
            "SELECT hash, message, author, committed_at_ms
             FROM commits
             WHERE project_id = ?1 AND committed_at_ms BETWEEN ?2 AND ?3
             ORDER BY committed_at_ms ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(rusqlite::params![project_id, from_ms, to_ms], |r| {
            Ok(Commit {
                hash: r.get(0)?,
                message: r.get(1)?,
                author: r.get(2)?,
                committed_at_ms: r.get(3)?,
                project_name: None,
            })
        })
        .map_err(|e| e.to_string())?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}
