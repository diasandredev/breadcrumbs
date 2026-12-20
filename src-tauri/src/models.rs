use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    pub project_name: String,
    pub project_path: String,
    pub title: String,
    pub agent: Option<String>,
    pub model_provider: Option<String>,
    pub model_id: Option<String>,
    pub tokens_input: i64,
    pub tokens_output: i64,
    pub tokens_reasoning: i64,
    pub cost: f64,
    pub additions: i64,
    pub deletions: i64,
    pub files_changed: i64,
    pub message_count: i64,
    pub started_at_ms: i64,
    pub ended_at_ms: i64,
    pub is_multiday: bool,
    pub day_span: i64,
    pub started_date: String,
    pub ended_date: String,
    pub note: Option<String>,
    pub status: String, // "auto" | "shipped" | "wip" | "blocked"
}

#[derive(Debug, Clone, Serialize)]
pub struct SyncStats {
    pub new_sessions: u32,
    pub updated_sessions: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub hash: String,
    pub message: String,
    pub author: Option<String>,
    pub committed_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionWithCommits {
    #[serde(flatten)]
    pub session: Session,
    pub commits: Vec<Commit>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoItem {
    pub id: String,
    pub day: String,
    pub project_name: String,
    pub title: String,
    pub status: String,   // "pending" | "done" | "skipped"
    pub priority: String, // "high" | "normal"
    pub linked_session_id: Option<String>,
    pub created_at_ms: i64,
    pub completed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    pub id: String,
    pub name: String,
    pub path: String,
    pub total_commits: i64,
    pub last_commit_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitSettings {
    pub all_branches: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoGitStatus {
    pub project_id: String,
    pub branch: Option<String>,
    pub dirty_files: u32,
    pub untracked_files: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportHistoryItem {
    pub id: String,
    pub created_at_ms: i64,
    pub title: String,
    pub format: String,
    pub from_ms: i64,
    pub to_ms: i64,
    pub content: String,
    pub ai_enhanced: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResultItem {
    pub kind: String, // "session" | "commit" | "note"
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub project_name: String,
    pub timestamp_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineData {
    pub sessions: Vec<SessionWithCommits>,
    /// commits not matched to any session window
    pub standalone_commits: Vec<Commit>,
    pub todos: Vec<TodoItem>,
    pub projects: Vec<ProjectInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    pub opencode_found: bool,
    pub opencode_path: String,
    pub opencode_has_local_key: bool,
    pub opencode_sessions: i64,
    pub claude_found: bool,
    pub claude_path: String,
    pub claude_sessions: i64,
    pub pi_found: bool,
    pub pi_path: String,
    pub pi_sessions: i64,
    pub agy_found: bool,
    pub agy_path: String,
    pub agy_sessions: i64,
    pub platform: String,
}

// ---------- OpenBot automation ledger ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenBotSettings {
    pub db_path: Option<String>,
    #[serde(default)]
    pub automation_roots: Vec<String>,
    #[serde(default)]
    pub treat_acp_as_automation: bool,
}

impl Default for OpenBotSettings {
    fn default() -> Self {
        Self {
            db_path: None,
            automation_roots: Vec::new(),
            treat_acp_as_automation: false,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenBotStatus {
    pub found: bool,
    pub db_path: String,
    pub default_path: String,
    pub schema_ok: bool,
    pub error: Option<String>,
    pub automation_roots: Vec<String>,
    pub treat_acp_as_automation: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenBotDay {
    pub day: String,
    pub executions: i64,
    pub tokens_uncached_input: i64,
    pub tokens_cached_input: i64,
    pub tokens_output: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenBotAgent {
    pub id: String,
    pub name: String,
    pub title: Option<String>,
    pub executions: i64,
    pub tokens_uncached_input: i64,
    pub tokens_cached_input: i64,
    pub tokens_output: i64,
    pub last_activity_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenBotModel {
    pub provider: String,
    pub model: String,
    pub executions: i64,
    pub tokens_uncached_input: i64,
    pub tokens_cached_input: i64,
    pub tokens_output: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenBotSummary {
    pub found: bool,
    pub db_path: String,
    pub generated_at_ms: i64,
    pub range_days: Option<u32>,
    pub executions: i64,
    pub conversations: i64,
    pub agents: i64,
    pub tokens_uncached_input: i64,
    pub tokens_cached_input: i64,
    pub tokens_cache_creation: i64,
    pub tokens_output: i64,
    pub routines_succeeded: i64,
    pub routines_cancelled: i64,
    pub routines_total: i64,
    pub first_activity_ms: Option<i64>,
    pub last_activity_ms: Option<i64>,
    pub active_days: i64,
    pub daily: Vec<OpenBotDay>,
    pub by_agent: Vec<OpenBotAgent>,
    pub by_model: Vec<OpenBotModel>,
}
