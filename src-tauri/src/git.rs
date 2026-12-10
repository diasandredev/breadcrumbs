#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use rusqlite::Connection;

use crate::db;
use crate::models::Commit;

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

/// Fetch recent commits for every known project and upsert them into the
/// diary. Missing dirs or non-repos are skipped silently.
pub fn sync_projects(diary: &Connection) -> Result<u32, String> {
    let mut stmt = diary
        .prepare("SELECT id, path FROM projects")
        .map_err(|e| e.to_string())?;
    let projects: Vec<(String, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();

    let mut total = 0u32;
    for (project_id, path) in &projects {
        let commits = match log_recent(Path::new(path), 300) {
            Ok(c) => c,
            Err(_) => continue,
        };
        for c in commits {
            let inserted = diary
                .execute(
                    "INSERT OR IGNORE INTO commits(hash, project_id, message, author, committed_at_ms)
                     VALUES(?1, ?2, ?3, ?4, ?5)",
                    rusqlite::params![c.hash, project_id, c.message, c.author, c.committed_at_ms],
                )
                .map_err(|e| e.to_string())?;
            total += inserted as u32;
        }
    }
    Ok(total)
}

fn log_recent(repo: &Path, limit: u32) -> Result<Vec<Commit>, String> {
    if !repo.join(".git").exists() {
        return Err("not a git repository".into());
    }
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(repo).args([
        "log",
        &format!("-n{limit}"),
        "--pretty=format:%H%x1f%an%x1f%at%x1f%s",
    ]);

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
