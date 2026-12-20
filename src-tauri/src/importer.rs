use rusqlite::Connection;

use crate::{agy, claude, models::SyncStats, opencode, pi};

/// Unified interface for local coding-agent session importers.
/// Adding a new harness (e.g. Codex CLI, Cursor, Windsurf, Cline) only requires
/// implementing this trait and registering it in `all_importers()`.
pub trait HarnessImporter: Sync {
    fn key(&self) -> &'static str;
    fn display_name(&self) -> &'static str;
    fn sync(&self, conn: &Connection) -> Result<SyncStats, String>;
}

struct OpenCodeImporter;
impl HarnessImporter for OpenCodeImporter {
    fn key(&self) -> &'static str {
        "opencode"
    }
    fn display_name(&self) -> &'static str {
        "OpenCode"
    }
    fn sync(&self, conn: &Connection) -> Result<SyncStats, String> {
        opencode::sync(conn)
    }
}

struct ClaudeImporter;
impl HarnessImporter for ClaudeImporter {
    fn key(&self) -> &'static str {
        "claude-code"
    }
    fn display_name(&self) -> &'static str {
        "Claude Code"
    }
    fn sync(&self, conn: &Connection) -> Result<SyncStats, String> {
        claude::sync(conn)
    }
}

struct PiImporter;
impl HarnessImporter for PiImporter {
    fn key(&self) -> &'static str {
        "pi"
    }
    fn display_name(&self) -> &'static str {
        "Pi"
    }
    fn sync(&self, conn: &Connection) -> Result<SyncStats, String> {
        pi::sync(conn)
    }
}

struct AgyImporter;
impl HarnessImporter for AgyImporter {
    fn key(&self) -> &'static str {
        "agy"
    }
    fn display_name(&self) -> &'static str {
        "AGY"
    }
    fn sync(&self, conn: &Connection) -> Result<SyncStats, String> {
        agy::sync(conn)
    }
}

/// Returns all registered coding-agent session importers in sync order.
pub fn all_importers() -> &'static [&'static dyn HarnessImporter] {
    &[
        &OpenCodeImporter,
        &ClaudeImporter,
        &PiImporter,
        &AgyImporter,
    ]
}

/// Runs every registered harness importer and aggregates session counts.
pub fn sync_all(conn: &Connection) -> SyncStats {
    let mut total = SyncStats {
        new_sessions: 0,
        updated_sessions: 0,
    };
    for importer in all_importers() {
        match importer.sync(conn) {
            Ok(s) => {
                total.new_sessions += s.new_sessions;
                total.updated_sessions += s.updated_sessions;
            }
            Err(e) => eprintln!("{} sync failed: {e}", importer.display_name()),
        }
    }
    total
}
