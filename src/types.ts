export type Tab =
  | "diary"
  | "tracker"
  | "projects"
  | "openbot"
  | "reports"
  | "settings";

export type HarnessFilter = "all" | "opencode" | "claude-code" | "pi" | "agy";
export type RangeId =
  | "today"
  | "yesterday"
  | "week"
  | "lastWeek"
  | "last7"
  | "month";
export type ReportFormat = "standup" | "detailed" | "full_detailed";

export interface Commit {
  hash: string;
  message: string;
  author?: string;
  committedAtMs: number;
  projectName?: string;
}

export interface Session {
  id: string;
  projectName: string;
  projectPath: string;
  title: string;
  agent?: string;
  modelProvider?: string;
  modelId?: string;
  tokensInput: number;
  tokensOutput: number;
  tokensReasoning: number;
  cost: number;
  additions: number;
  deletions: number;
  filesChanged: number;
  messageCount: number;
  startedAtMs: number;
  endedAtMs: number;
  isMultiday: boolean;
  daySpan: number;
  startedDate: string;
  endedDate: string;
  note?: string;
  status: string; // "auto" | "shipped" | "wip" | "blocked" | "ignored"
  commits: Commit[];
}

export interface TodoItem {
  id: string;
  day: string;
  projectName: string;
  title: string;
  status: string; // "pending" | "done" | "skipped"
  priority: string; // "high" | "normal"
  linkedSessionId?: string;
  createdAtMs: number;
  completedAtMs?: number;
}

export interface ProjectInfo {
  id: string;
  name: string;
  path: string;
  totalCommits: number;
  lastCommitMs?: number;
}

export interface GitSettings {
  allBranches: boolean;
}

export interface RepoGitStatus {
  projectId: string;
  branch?: string | null;
  dirtyFiles: number;
  untrackedFiles: number;
}

export interface ReportHistoryItem {
  id: string;
  createdAtMs: number;
  title: string;
  format: string;
  fromMs: number;
  toMs: number;
  content: string;
  aiEnhanced: boolean;
}

export interface SearchResultItem {
  kind: string; // "session" | "commit" | "note"
  id: string;
  title: string;
  subtitle: string;
  projectName: string;
  timestampMs: number;
}

export interface TimelineData {
  sessions: Session[];
  standaloneCommits: Commit[];
  todos: TodoItem[];
  projects: ProjectInfo[];
}

export interface SyncStats {
  new_sessions: number;
  updated_sessions: number;
}

export interface AiSettings {
  enabled: boolean;
  provider: string; // "opencode_go" | "opencode_console" | "gateway" | "ollama"
  url: string;
  auth_mode: string; // "api_key" | "token_file" | "opencode_auto"
  token_file?: string;
  api_key?: string;
  model: string;
  reasoning?: string;
}

export interface AgentStatus {
  opencodeFound: boolean;
  opencodePath: string;
  opencodeHasLocalKey: boolean;
  opencodeSessions: number;
  claudeFound: boolean;
  claudePath: string;
  claudeSessions: number;
  piFound: boolean;
  piPath: string;
  piSessions: number;
  agyFound: boolean;
  agyPath: string;
  agySessions: number;
  platform: string;
}

export interface OpenBotDay {
  day: string;
  executions: number;
  tokensUncachedInput: number;
  tokensCachedInput: number;
  tokensOutput: number;
}

export interface OpenBotAgent {
  id: string;
  name: string;
  title?: string | null;
  executions: number;
  tokensUncachedInput: number;
  tokensCachedInput: number;
  tokensOutput: number;
  lastActivityMs?: number | null;
}

export interface OpenBotModel {
  provider: string;
  model: string;
  executions: number;
  tokensUncachedInput: number;
  tokensCachedInput: number;
  tokensOutput: number;
}

export interface OpenBotSummary {
  found: boolean;
  dbPath: string;
  generatedAtMs: number;
  rangeDays?: number | null;
  executions: number;
  conversations: number;
  agents: number;
  tokensUncachedInput: number;
  tokensCachedInput: number;
  tokensCacheCreation: number;
  tokensOutput: number;
  routinesSucceeded: number;
  routinesCancelled: number;
  routinesTotal: number;
  firstActivityMs?: number | null;
  lastActivityMs?: number | null;
  activeDays: number;
  daily: OpenBotDay[];
  byAgent: OpenBotAgent[];
  byModel: OpenBotModel[];
}

export interface OpenBotStatus {
  found: boolean;
  dbPath: string;
  defaultPath: string;
  schemaOk: boolean;
  error?: string | null;
  automationRoots: string[];
  treatAcpAsAutomation: boolean;
}
