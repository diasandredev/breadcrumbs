use std::path::{Path, PathBuf};

use rusqlite::Connection;

const MIGRATIONS: &str = r#"
CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    title TEXT NOT NULL,
    agent TEXT,
    model_provider TEXT,
    model_id TEXT,
    tokens_input INTEGER NOT NULL DEFAULT 0,
    tokens_output INTEGER NOT NULL DEFAULT 0,
    tokens_reasoning INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    additions INTEGER NOT NULL DEFAULT 0,
    deletions INTEGER NOT NULL DEFAULT 0,
    files_changed INTEGER NOT NULL DEFAULT 0,
    message_count INTEGER NOT NULL DEFAULT 0,
    started_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER NOT NULL,
    synced_at_ms INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS sessions_ended_idx ON sessions(ended_at_ms);

CREATE TABLE IF NOT EXISTS commits (
    hash TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    message TEXT NOT NULL,
    author TEXT,
    committed_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS commits_time_idx ON commits(committed_at_ms);

CREATE TABLE IF NOT EXISTS sync_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS todos (
    id TEXT PRIMARY KEY,
    day TEXT NOT NULL,
    project_name TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    priority TEXT NOT NULL DEFAULT 'normal',
    linked_session_id TEXT,
    created_at_ms INTEGER NOT NULL,
    completed_at_ms INTEGER
);

CREATE INDEX IF NOT EXISTS todos_day_idx ON todos(day);
"#;

pub fn open_connection(app_data_dir: &Path) -> Result<Connection, rusqlite::Error> {
    std::fs::create_dir_all(app_data_dir).ok();
    let conn = Connection::open(app_data_dir.join("diary.db"))?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;")?;
    Ok(conn)
}

pub fn open_diary(app_data_dir: &Path) -> Result<Connection, rusqlite::Error> {
    let conn = open_connection(app_data_dir)?;
    conn.execute_batch(MIGRATIONS)?;

    // safe migrations for existing databases
    let _ = conn.execute(
        "ALTER TABLE sessions ADD COLUMN note TEXT NOT NULL DEFAULT ''",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE sessions ADD COLUMN status TEXT NOT NULL DEFAULT 'auto'",
        [],
    );

    if get_state(&conn, "migration_v3_harnesses").is_none() {
        // Purge phantom 0-byte / sidechain sessions and trigger a clean Claude re-parse
        let _ = conn.execute(
            "DELETE FROM sessions WHERE (message_count = 0 AND tokens_input = 0 AND tokens_output = 0)
             OR (agent = 'claude-code' AND id LIKE 'agent-%')",
            [],
        );
        let _ = conn.execute(
            "DELETE FROM sync_state WHERE key = 'claude_last_sync_ms'",
            [],
        );
        set_state(&conn, "migration_v3_harnesses", "1");
    }

    if get_state(&conn, "migration_v4_opencode_v2_titles").is_none() {
        // Re-scan OpenCode V2 sessions once so missing titles are backfilled
        // from the first user prompt.
        let _ = conn.execute(
            "DELETE FROM sync_state WHERE key = 'opencode_v2_last_time_updated'",
            [],
        );
        set_state(&conn, "migration_v4_opencode_v2_titles", "1");
    }

    Ok(conn)
}

pub fn get_state(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT value FROM sync_state WHERE key = ?1", [key], |r| {
        r.get::<_, String>(0)
    })
    .ok()
}

pub fn set_state(conn: &Connection, key: &str, value: &str) {
    conn.execute(
        "INSERT INTO sync_state(key, value) VALUES(?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [key, value],
    )
    .ok();
}

pub fn normalize_project_path(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = trimmed.strip_prefix(r"\\?\").unwrap_or(trimmed);

    #[cfg(target_os = "windows")]
    {
        let mut s = stripped.replace('/', "\\");
        while s.len() > 3 && s.ends_with('\\') {
            s.pop();
        }
        let mut chars = s.chars();
        if let (Some(first), Some(':')) = (chars.next(), chars.next()) {
            if first.is_ascii_alphabetic() {
                let rest: String = chars.collect();
                return format!("{}:{}", first.to_ascii_uppercase(), rest);
            }
        }
        s
    }

    #[cfg(not(target_os = "windows"))]
    {
        let mut s = stripped.to_string();
        while s.len() > 1 && s.ends_with('/') {
            s.pop();
        }
        s
    }
}

pub fn upsert_project(
    conn: &Connection,
    path: &str,
    name: &str,
    now_ms: i64,
) -> Result<String, rusqlite::Error> {
    let clean_path = normalize_project_path(path);

    #[cfg(target_os = "windows")]
    if let Ok(existing) = conn.query_row(
        "SELECT id FROM projects WHERE LOWER(path) = LOWER(?1) LIMIT 1",
        [&clean_path],
        |r| r.get::<_, String>(0),
    ) {
        return Ok(existing);
    }

    let id = hash_path(&clean_path);
    conn.execute(
        "INSERT INTO projects(id, path, name, first_seen_at) VALUES(?1, ?2, ?3, ?4)
         ON CONFLICT(path) DO NOTHING",
        rusqlite::params![id, clean_path, name, now_ms],
    )?;
    // ensure id matches existing row if it was already there under same path
    let stored: String = conn.query_row(
        "SELECT id FROM projects WHERE path = ?1",
        [&clean_path],
        |r| r.get(0),
    )?;
    Ok(stored)
}

fn hash_path(path: &str) -> String {
    // stable simple hash (FNV-1a 64) as hex; case-insensitive on Windows
    #[cfg(target_os = "windows")]
    let normalized = path.to_lowercase();
    #[cfg(target_os = "windows")]
    let bytes = normalized.as_bytes();
    #[cfg(not(target_os = "windows"))]
    let bytes = path.as_bytes();

    let mut h: u64 = 0xcbf29ce484222325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("prj_{h:016x}")
}

pub fn resolve_git_root(from: &Path) -> PathBuf {
    let mut cur = from.to_path_buf();
    loop {
        if cur.join(".git").exists() {
            return cur;
        }
        if !cur.pop() {
            return from.to_path_buf();
        }
    }
}
