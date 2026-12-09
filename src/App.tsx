import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  AgentPixelIcon,
  PALETTE_OPTIONS,
  SteamingCoffeeMug,
  ToastLogo,
  type ConcretePaletteId,
  type PaletteId,
} from "./pixelArt";
import "./App.css";

type Tab = "diary" | "tracker" | "projects" | "openbot" | "reports" | "settings";
type HarnessFilter = "all" | "opencode" | "claude-code" | "pi" | "agy";
type RangeId = "today" | "yesterday" | "week" | "last7" | "month";
type ReportFormat = "standup" | "detailed";

interface Commit {
  hash: string;
  message: string;
  author?: string;
  committedAtMs: number;
  projectName?: string;
}

interface Session {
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
  status: string; // "auto" | "shipped" | "wip" | "blocked"
  commits: Commit[];
}

interface TodoItem {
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

interface ProjectInfo {
  id: string;
  name: string;
  path: string;
  totalCommits: number;
  lastCommitMs?: number;
}

interface TimelineData {
  sessions: Session[];
  standaloneCommits: Commit[];
  todos: TodoItem[];
  projects: ProjectInfo[];
}

interface SyncStats {
  new_sessions: number;
  updated_sessions: number;
}

interface AiSettings {
  enabled: boolean;
  provider: string; // "opencode_go" | "opencode_console" | "gateway" | "ollama"
  url: string;
  auth_mode: string; // "api_key" | "token_file" | "opencode_auto"
  token_file?: string;
  api_key?: string;
  model: string;
  reasoning?: string;
}

interface AgentStatus {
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

interface OpenBotDay {
  day: string;
  executions: number;
  tokensUncachedInput: number;
  tokensCachedInput: number;
  tokensOutput: number;
}

interface OpenBotAgent {
  id: string;
  name: string;
  title?: string | null;
  executions: number;
  tokensUncachedInput: number;
  tokensCachedInput: number;
  tokensOutput: number;
  lastActivityMs?: number | null;
}

interface OpenBotModel {
  provider: string;
  model: string;
  executions: number;
  tokensUncachedInput: number;
  tokensCachedInput: number;
  tokensOutput: number;
}

interface OpenBotSummary {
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

interface OpenBotStatus {
  found: boolean;
  dbPath: string;
  defaultPath: string;
  schemaOk: boolean;
  error?: string | null;
  automationRoots: string[];
  treatAcpAsAutomation: boolean;
}

const VALID_PALETTES: PaletteId[] = [
  "espresso",
  "nordic",
  "carbon",
  "matcha",
  "latte",
  "auto",
];

const PROVIDER_DEFAULT_URLS: Record<string, string> = {
  opencode_go: "https://opencode.ai/inference/go",
  opencode_console: "https://opencode.ai/inference",
  gateway: "",
  ollama: "http://localhost:11434",
};

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function normalizeHarness(
  agent?: string
): "opencode" | "claude-code" | "pi" | "agy" {
  if (agent === "claude-code") return "claude-code";
  if (agent === "pi") return "pi";
  if (agent === "agy") return "agy";
  return "opencode";
}

function harnessMeta(agent?: string): {
  key: "opencode" | "claude-code" | "pi" | "agy";
  css: "oc" | "cc" | "pi" | "agy";
  label: string;
  short: string;
} {
  switch (normalizeHarness(agent)) {
    case "claude-code":
      return { key: "claude-code", css: "cc", label: "Claude Code", short: "CC" };
    case "pi":
      return { key: "pi", css: "pi", label: "Pi", short: "π" };
    case "agy":
      return { key: "agy", css: "agy", label: "AGY", short: "AGY" };
    default:
      return { key: "opencode", css: "oc", label: "OpenCode", short: "OC" };
  }
}

function effectiveDeliveryStatus(s: Session): "shipped" | "wip" | "blocked" {
  if (s.status === "shipped") return "shipped";
  if (s.status === "blocked") return "blocked";
  if (s.status === "wip") return "wip";
  return s.commits.length > 0 ? "shipped" : "wip";
}

function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(
    2,
    "0"
  )}-${String(d.getDate()).padStart(2, "0")}`;
}

function parseYmd(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function addDays(s: string, n: number): string {
  const d = parseYmd(s);
  d.setDate(d.getDate() + n);
  return ymd(d);
}

function fmtDay(s: string): string {
  return parseYmd(s).toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmtRelative(ms: number): string {
  if (!ms) return "No activity";
  const diff = Date.now() - ms;
  const mins = Math.floor(diff / 60_000);
  if (mins < 2) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(ms).toLocaleDateString("en-US");
}

function fmtDur(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`;
}

function fmtTok(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function obTotal(t: {
  tokensUncachedInput: number;
  tokensCachedInput: number;
  tokensOutput: number;
}): number {
  return t.tokensUncachedInput + t.tokensCachedInput + t.tokensOutput;
}

function level(n: number): number {
  if (n <= 0) return 0;
  if (n <= 1) return 1;
  if (n <= 3) return 2;
  if (n <= 6) return 3;
  return 4;
}

function currentStreak(counts: Record<string, number>): number {
  let n = 0;
  let cur = ymd(new Date());
  if (!counts[cur]) cur = addDays(cur, -1);
  while (counts[cur]) {
    n++;
    cur = addDays(cur, -1);
  }
  return n;
}

export function App(): JSX.Element {
  const [tab, setTab] = useState<Tab>("diary");
  const [palette, setPalette] = useState<PaletteId>(() => {
    const saved = localStorage.getItem("breadcrumbs-palette") as PaletteId | null;
    if (saved && VALID_PALETTES.includes(saved)) return saved;
    return "espresso";
  });
  const [osPrefersLight, setOsPrefersLight] = useState<boolean>(() =>
    typeof window !== "undefined" && window.matchMedia
      ? window.matchMedia("(prefers-color-scheme: light)").matches
      : false
  );

  const [data, setData] = useState<TimelineData | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncToast, setSyncToast] = useState<string>("");
  const [selectedDay, setSelectedDay] = useState<string>(ymd(new Date()));
  const [projectFilter, setProjectFilter] = useState<string>("");
  const [harnessFilter, setHarnessFilter] = useState<HarnessFilter>("all");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [showCommits, setShowCommits] = useState<boolean>(true);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const handler = (e: MediaQueryListEvent) => setOsPrefersLight(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  const resolvedPalette: ConcretePaletteId =
    palette === "auto" ? (osPrefersLight ? "latte" : "espresso") : palette;

  useEffect(() => {
    document.documentElement.setAttribute("data-palette", resolvedPalette);
    localStorage.setItem("breadcrumbs-palette", palette);
  }, [palette, resolvedPalette]);

  async function load() {
    try {
      const d = await invoke<TimelineData>("get_timeline", { days: 365 });
      setData(d);
    } catch (e) {
      console.error(e);
      setData({
        sessions: [],
        standaloneCommits: [],
        todos: [],
        projects: [],
      });
    }
  }

  async function sync() {
    if (syncing) return;
    setSyncing(true);
    setSyncToast("");
    try {
      const stats = await invoke<SyncStats>("sync_now");
      await load();
      const total = stats.new_sessions + stats.updated_sessions;
      setSyncToast(
        total > 0
          ? `✓ +${stats.new_sessions} new · ${stats.updated_sessions} updated`
          : "✓ 4 harnesses synced"
      );
      setTimeout(() => setSyncToast(""), 3200);
    } catch (e) {
      console.error(e);
    } finally {
      setSyncing(false);
    }
  }

  useEffect(() => {
    load();
    let unlisten: (() => void) | undefined;
    listen("sync-done", () => load()).then((fn) => (unlisten = fn));

    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setTab("diary");
        setTimeout(() => searchRef.current?.focus(), 30);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      unlisten?.();
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  const allSessions = data?.sessions ?? [];
  const allTodos = data?.todos ?? [];
  const allProjects = data?.projects ?? [];
  const standaloneCommits = data?.standaloneCommits ?? [];
  const todayYmd = ymd(new Date());

  const harnessCounts = {
    all: allSessions.length,
    opencode: allSessions.filter((s) => normalizeHarness(s.agent) === "opencode")
      .length,
    "claude-code": allSessions.filter(
      (s) => normalizeHarness(s.agent) === "claude-code"
    ).length,
    pi: allSessions.filter((s) => normalizeHarness(s.agent) === "pi").length,
    agy: allSessions.filter((s) => normalizeHarness(s.agent) === "agy").length,
  };

  const qLower = searchQuery.trim().toLowerCase();
  const visibleSessions = allSessions.filter((s) => {
    if (projectFilter && s.projectName !== projectFilter) return false;
    if (harnessFilter !== "all" && normalizeHarness(s.agent) !== harnessFilter) {
      return false;
    }
    if (qLower) {
      const hay = `${s.title} ${s.projectName} ${s.modelId ?? ""} ${
        s.note ?? ""
      } ${s.commits.map((c) => c.message).join(" ")}`.toLowerCase();
      if (!hay.includes(qLower)) return false;
    }
    return true;
  });

  const visibleStandaloneCommits = standaloneCommits.filter((c) => {
    if (projectFilter && c.projectName !== projectFilter) return false;
    if (harnessFilter !== "all") return false;
    if (qLower) {
      const hay = `${c.message} ${c.projectName ?? ""} ${c.hash}`.toLowerCase();
      if (!hay.includes(qLower)) return false;
    }
    return true;
  });

  const countsByDay: Record<string, number> = {};
  for (const s of visibleSessions) {
    countsByDay[s.endedDate] = (countsByDay[s.endedDate] || 0) + 1;
    if (s.isMultiday && s.startedDate !== s.endedDate) {
      countsByDay[s.startedDate] = (countsByDay[s.startedDate] || 0) + 1;
    }
  }
  for (const c of visibleStandaloneCommits) {
    const cd = ymd(new Date(c.committedAtMs));
    countsByDay[cd] = (countsByDay[cd] || 0) + 1;
  }

  const projectNames = Array.from(
    new Set([
      ...allProjects.map((p) => p.name),
      ...allSessions.map((s) => s.projectName),
    ])
  ).sort();

  const totalTokens = visibleSessions.reduce(
    (acc, s) => acc + s.tokensInput + s.tokensOutput,
    0
  );
  const totalCommitsCount =
    visibleStandaloneCommits.length +
    visibleSessions.reduce((acc, s) => acc + s.commits.length, 0);

  const pendingTodosCount = allTodos.filter((t) => t.status === "pending").length;

  // Day-level delivery metrics for the Streak Mug & Header KPIs
  const dayTodos = allTodos.filter(
    (t) => t.day === selectedDay && t.status !== "skipped"
  );
  const dayDoneTodos = dayTodos.filter((t) => t.status === "done").length;

  const daySessions = visibleSessions.filter(
    (s) =>
      s.endedDate === selectedDay ||
      s.startedDate === selectedDay ||
      (s.isMultiday && s.startedDate <= selectedDay && s.endedDate >= selectedDay)
  );
  const dayShippedSessions = daySessions.filter(
    (s) => effectiveDeliveryStatus(s) === "shipped"
  ).length;

  const dayDeliveredTotal = dayDoneTodos + dayShippedSessions;
  const dayTargetTotal = dayTodos.length + daySessions.length;
  const streakFillPct =
    dayTargetTotal > 0
      ? Math.round((dayDeliveredTotal / dayTargetTotal) * 100)
      : allSessions.length > 0
      ? 100
      : 0;

  const recentCutoff = Date.now() - 14 * 86_400_000;
  const recentWipSessions = allSessions.filter(
    (s) =>
      s.endedAtMs >= recentCutoff && effectiveDeliveryStatus(s) !== "shipped"
  );
  const trackerAttentionCount = pendingTodosCount + recentWipSessions.length;
  const streak = currentStreak(countsByDay);

  return (
    <div class="px-app-shell">
      {/* LEFT COMMAND SIDEBAR */}
      <aside class="px-sidebar">
        {/* Toast & Golden Crumbs Pixel Brand Card */}
        <div class="px-brand-card">
          <ToastLogo size={32} />
          <div>
            <div class="px-brand-name">BREADCRUMBS</div>
          </div>
        </div>

        {/* Steaming Pixel Espresso Mug & Streak Box */}
        <div class="px-streak-box">
          <div class="px-mug-frame">
            <SteamingCoffeeMug palette={resolvedPalette} />
          </div>
          <div class="px-streak-info">
            <span class="px-streak-val">{streak}D STREAK</span>
            <span class="px-streak-sub">
              {dayTargetTotal > 0
                ? `Day: ${dayDeliveredTotal}/${dayTargetTotal} delivered`
                : `${allSessions.length} local sessions`}
            </span>
            <div class="px-seg-bar">
              <div
                class="px-seg-fill"
                style={{ width: `${Math.min(100, Math.max(8, streakFillPct))}%` }}
              />
            </div>
          </div>
        </div>

        {/* Mechanical Keycap Navigation */}
        <nav class="px-nav">
          <button
            class={`px-nav-btn ${tab === "diary" ? "active" : ""}`}
            onClick={() => setTab("diary")}
          >
            <span>Dev Diary</span>
            <span class="px-count-pill">{allSessions.length}</span>
          </button>

          <button
            class={`px-nav-btn ${tab === "tracker" ? "active" : ""}`}
            onClick={() => setTab("tracker")}
          >
            <span>Done vs Pending</span>
            {trackerAttentionCount > 0 ? (
              <span class="px-count-pill warn">{trackerAttentionCount}</span>
            ) : (
              <span class="px-count-pill ok">✓</span>
            )}
          </button>

          <button
            class={`px-nav-btn ${tab === "projects" ? "active" : ""}`}
            onClick={() => setTab("projects")}
          >
            <span>Projects &amp; Repos</span>
            <span class="px-count-pill">{projectNames.length}</span>
          </button>

          <button
            class={`px-nav-btn ${tab === "openbot" ? "active" : ""}`}
            onClick={() => setTab("openbot")}
          >
            <span>OpenBot</span>
            <span class="px-count-pill">AUTO</span>
          </button>

          <button
            class={`px-nav-btn ${tab === "reports" ? "active" : ""}`}
            onClick={() => setTab("reports")}
          >
            <span>Standup &amp; Reports</span>
          </button>

          <button
            class={`px-nav-btn ${tab === "settings" ? "active" : ""}`}
            onClick={() => setTab("settings")}
          >
            <span>Settings</span>
          </button>
        </nav>

        {/* 4 Connected Coding Harnesses Box */}
        <div class="px-harnesses-card">
          <div class="px-micro-heading">
            <span>CONNECTED AGENTS</span>
            <span>4 HARNESSES</span>
          </div>
          <div class="px-harness-grid">
            <div
              class={`px-harness-chip ${
                harnessFilter === "opencode" ? "active" : ""
              }`}
              title="Filter OpenCode"
              onClick={() => {
                setHarnessFilter(
                  harnessFilter === "opencode" ? "all" : "opencode"
                );
                setTab("diary");
              }}
            >
              <AgentPixelIcon agent="opencode" />
              <span>OC · {harnessCounts.opencode}</span>
            </div>
            <div
              class={`px-harness-chip ${
                harnessFilter === "claude-code" ? "active" : ""
              }`}
              title="Filter Claude Code"
              onClick={() => {
                setHarnessFilter(
                  harnessFilter === "claude-code" ? "all" : "claude-code"
                );
                setTab("diary");
              }}
            >
              <AgentPixelIcon agent="claude-code" />
              <span>CC · {harnessCounts["claude-code"]}</span>
            </div>
            <div
              class={`px-harness-chip ${harnessFilter === "pi" ? "active" : ""}`}
              title="Filter Pi Coding Agent"
              onClick={() => {
                setHarnessFilter(harnessFilter === "pi" ? "all" : "pi");
                setTab("diary");
              }}
            >
              <AgentPixelIcon agent="pi" />
              <span>Pi · {harnessCounts.pi}</span>
            </div>
            <div
              class={`px-harness-chip ${harnessFilter === "agy" ? "active" : ""}`}
              title="Filter AGY (Antigravity)"
              onClick={() => {
                setHarnessFilter(harnessFilter === "agy" ? "all" : "agy");
                setTab("diary");
              }}
            >
              <AgentPixelIcon agent="agy" />
              <span>AGY · {harnessCounts.agy}</span>
            </div>
          </div>

          <button class="px-sync-btn" onClick={sync} disabled={syncing}>
            <span class={syncing ? "spin" : ""}>↻</span>
            <span>{syncing ? "SYNCING..." : "SYNC AGENTS & GIT"}</span>
          </button>
          {syncToast && <div class="px-sync-toast">{syncToast}</div>}
        </div>
      </aside>

      {/* MAIN CONTENT STAGE */}
      <main class="px-main">
        {tab === "diary" && (
          <div class="px-view">
            {/* Header Strip */}
            <header class="px-header-bar">
              <div>
                <h1 class="px-page-title">
                  {qLower ? `Search: "${searchQuery}"` : fmtDay(selectedDay)}
                </h1>
                <p class="px-page-sub">
                  Daily view of AI sessions, commits and pending
                  deliveries
                </p>
              </div>

              <div class="px-kpi-row">
                <div
                  class="px-kpi-box clickable"
                  onClick={() => setTab("tracker")}
                  title="Open Done vs Pending"
                >
                  <span class="px-kpi-val">
                    {dayDeliveredTotal} / {dayTargetTotal}
                  </span>
                  <span class="px-kpi-lbl">Delivered Today</span>
                </div>
                <div
                  class="px-kpi-box clickable"
                  onClick={() => setTab("tracker")}
                  title="View sessions without commits"
                >
                  <span class="px-kpi-val">{recentWipSessions.length} WIP</span>
                  <span class="px-kpi-lbl">No Commit (14d)</span>
                </div>
                <div class="px-kpi-box">
                  <span class="px-kpi-val">{totalCommitsCount}</span>
                  <span class="px-kpi-lbl">Git Commits</span>
                </div>
                <div class="px-kpi-box">
                  <span class="px-kpi-val">{fmtTok(totalTokens)}</span>
                  <span class="px-kpi-lbl">Tokens</span>
                </div>
              </div>
            </header>

            {/* 52-Week Pixel Contribution Heatmap */}
            {!qLower && (
              <HeatmapSection
                counts={countsByDay}
                selectedDay={selectedDay}
                todayYmd={todayYmd}
                totalSessions={visibleSessions.length}
                totalCommits={totalCommitsCount}
                repoCount={projectNames.length}
                onSelectDay={setSelectedDay}
              />
            )}

            {/* Search + Project Filter + 4-Agent Pixel Filter Pills */}
            <div class="px-filter-bar">
              <div class="px-filter-left">
                <div class="px-search-wrap">
                  <input
                    ref={searchRef}
                    type="text"
                    class="px-search-input"
                    placeholder="Search sessions, commits, notes... (Ctrl+K)"
                    value={searchQuery}
                    onInput={(e) =>
                      setSearchQuery((e.target as HTMLInputElement).value)
                    }
                  />
                  {searchQuery && (
                    <button
                      class="px-search-clear"
                      onClick={() => setSearchQuery("")}
                      title="Clear search"
                    >
                      ✕
                    </button>
                  )}
                </div>

                <select
                  class="px-select"
                  value={projectFilter}
                  onChange={(e) =>
                    setProjectFilter((e.target as HTMLSelectElement).value)
                  }
                >
                  <option value="">
                    All Projects ({projectNames.length})
                  </option>
                  {projectNames.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </div>

              <div class="px-filter-pills">
                <button
                  class={`px-pill-btn ${
                    harnessFilter === "all" ? "active" : ""
                  }`}
                  onClick={() => setHarnessFilter("all")}
                >
                  All ({harnessCounts.all})
                </button>
                <button
                  class={`px-pill-btn ${
                    harnessFilter === "opencode" ? "active" : ""
                  }`}
                  onClick={() => setHarnessFilter("opencode")}
                >
                  <AgentPixelIcon agent="opencode" />
                  <span>OpenCode ({harnessCounts.opencode})</span>
                </button>
                <button
                  class={`px-pill-btn ${
                    harnessFilter === "claude-code" ? "active" : ""
                  }`}
                  onClick={() => setHarnessFilter("claude-code")}
                >
                  <AgentPixelIcon agent="claude-code" />
                  <span>Claude ({harnessCounts["claude-code"]})</span>
                </button>
                <button
                  class={`px-pill-btn ${
                    harnessFilter === "pi" ? "active" : ""
                  }`}
                  onClick={() => setHarnessFilter("pi")}
                >
                  <AgentPixelIcon agent="pi" />
                  <span>Pi ({harnessCounts.pi})</span>
                </button>
                <button
                  class={`px-pill-btn ${
                    harnessFilter === "agy" ? "active" : ""
                  }`}
                  onClick={() => setHarnessFilter("agy")}
                >
                  <AgentPixelIcon agent="agy" />
                  <span>AGY ({harnessCounts.agy})</span>
                </button>
              </div>
            </div>

            {!qLower ? (
              /* 2-Column Split Workspace: Left = Checklist, Right = Sessions & Commits */
              <div class="px-split-workspace">
                <DayChecklistPanel
                  day={selectedDay}
                  todayYmd={todayYmd}
                  todos={allTodos}
                  projects={projectNames}
                  defaultProject={projectFilter}
                  recentWipSessions={recentWipSessions}
                  onSelectProject={setProjectFilter}
                  onOpenTracker={() => setTab("tracker")}
                  onChanged={load}
                />

                <DayTimelinePanel
                  day={selectedDay}
                  sessions={visibleSessions}
                  standaloneCommits={visibleStandaloneCommits}
                  showCommits={showCommits}
                  onToggleCommits={() => setShowCommits(!showCommits)}
                  onChanged={load}
                  onSelectProject={setProjectFilter}
                />
              </div>
            ) : (
              <SearchResultsPanel
                query={searchQuery}
                sessions={visibleSessions}
                standaloneCommits={visibleStandaloneCommits}
                onChanged={load}
                onSelectProject={(p) => {
                  setProjectFilter(p);
                  setSearchQuery("");
                }}
              />
            )}
          </div>
        )}

        {tab === "tracker" && (
          <AccomplishmentTrackerView
            todos={allTodos}
            sessions={allSessions}
            projects={projectNames}
            todayYmd={todayYmd}
            onChanged={load}
            onJumpToDay={(d) => {
              setSelectedDay(d);
              setTab("diary");
            }}
          />
        )}

        {tab === "projects" && (
          <ProjectsAndHarnessesView
            sessions={allSessions}
            projects={allProjects}
            standaloneCommits={standaloneCommits}
            todos={allTodos}
            onSelectProject={(p) => {
              setProjectFilter(p);
              setTab("diary");
            }}
          />
        )}

        {tab === "openbot" && (
          <OpenBotView onOpenSettings={() => setTab("settings")} />
        )}

        {tab === "reports" && <ReportsStudio />}

        {tab === "settings" && (
          <SettingsView
            palette={palette}
            onSelectPalette={setPalette}
            onWorkspacesChanged={load}
          />
        )}
      </main>
    </div>
  );
}

// ============================================================================
// Component: 52-Week Pixel Contribution Heatmap
// ============================================================================
function HeatmapSection({
  counts,
  selectedDay,
  todayYmd,
  totalSessions,
  totalCommits,
  repoCount,
  onSelectDay,
}: {
  counts: Record<string, number>;
  selectedDay: string;
  todayYmd: string;
  totalSessions: number;
  totalCommits: number;
  repoCount: number;
  onSelectDay: (d: string) => void;
}): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const today = new Date();

  const start = new Date(today);
  start.setDate(start.getDate() - 52 * 7);
  start.setDate(start.getDate() - start.getDay());

  const weeks: { ds: string; n: number; future: boolean }[][] = [];
  const cur = new Date(start);

  for (let w = 0; w < 53; w++) {
    const days = [];
    for (let dow = 0; dow < 7; dow++) {
      const ds = ymd(cur);
      days.push({ ds, n: counts[ds] || 0, future: ds > todayYmd });
      cur.setDate(cur.getDate() + 1);
    }
    weeks.push(days);
  }

  let prevM = -1;
  const monthLabels = weeks.map((days) => {
    const m = parseYmd(days[0].ds).getMonth();
    if (m !== prevM) {
      prevM = m;
      return MONTHS[m];
    }
    return "";
  });

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollLeft = scrollRef.current.scrollWidth;
    }
  }, []);

  return (
    <section class="px-heatmap-strip">
      <div class="px-heatmap-top">
        <span>
          <strong>52-Week Activity</strong> · {totalSessions} sessions +{" "}
          {totalCommits} commits across {repoCount} repositories
        </span>

        <div class="px-day-nav">
          <div class="px-heat-legend" title="Daily intensity">
            <span>Less</span>
            <i class="px-heat-cell" style={{ cursor: "default" }} />
            <i class="px-heat-cell l1" style={{ cursor: "default" }} />
            <i class="px-heat-cell l2" style={{ cursor: "default" }} />
            <i class="px-heat-cell l3" style={{ cursor: "default" }} />
            <i class="px-heat-cell l4" style={{ cursor: "default" }} />
            <span>More</span>
          </div>

          <button
            class="px-key-btn"
            title="Previous day"
            onClick={() => onSelectDay(addDays(selectedDay, -1))}
          >
            ‹
          </button>
          <button
            class={`px-key-btn ${selectedDay === todayYmd ? "active" : ""}`}
            onClick={() => onSelectDay(todayYmd)}
          >
            Today
          </button>
          <button
            class={`px-key-btn ${
              selectedDay === addDays(todayYmd, -1) ? "active" : ""
            }`}
            onClick={() => onSelectDay(addDays(todayYmd, -1))}
          >
            Yesterday
          </button>
          <button
            class="px-key-btn"
            title="Next day"
            onClick={() => onSelectDay(addDays(selectedDay, 1))}
          >
            ›
          </button>
        </div>
      </div>

      <div class="px-heat-scroll" ref={scrollRef}>
        <div class="px-heat-months">
          {monthLabels.map((lbl, i) => (
            <span key={i} class="px-heat-month-lbl">
              {lbl}
            </span>
          ))}
        </div>

        <div class="px-heat-body">
          <div class="px-heat-dow">
            <span />
            <span>Mon</span>
            <span />
            <span>Wed</span>
            <span />
            <span>Fri</span>
            <span />
          </div>

          <div class="px-heat-grid">
            {weeks.map((days, wIdx) => (
              <div key={wIdx} class="px-heat-col">
                {days.map((d) => {
                  const lv = level(d.n);
                  const isSel = d.ds === selectedDay;
                  const isToday = d.ds === todayYmd;
                  return (
                    <button
                      key={d.ds}
                      disabled={d.future}
                      class={`px-heat-cell ${lv ? `l${lv}` : ""} ${
                        isSel ? "sel" : ""
                      } ${isToday ? "today" : ""} ${d.future ? "future" : ""}`}
                      title={`${fmtDay(d.ds)} — ${d.n} item(s)`}
                      onClick={() => onSelectDay(d.ds)}
                    />
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

// ============================================================================
// Left Column: DayChecklistPanel ("CHECKLIST · DONE VS PENDING")
// ============================================================================
function DayChecklistPanel({
  day,
  todayYmd,
  todos,
  projects,
  defaultProject,
  recentWipSessions,
  onSelectProject,
  onOpenTracker,
  onChanged,
}: {
  day: string;
  todayYmd: string;
  todos: TodoItem[];
  projects: string[];
  defaultProject: string;
  recentWipSessions: Session[];
  onSelectProject: (p: string) => void;
  onOpenTracker: () => void;
  onChanged: () => void;
}): JSX.Element {
  const [title, setTitle] = useState("");
  const [project, setProject] = useState(defaultProject);
  const [highPrio, setHighPrio] = useState(false);

  useEffect(() => {
    setProject(defaultProject);
  }, [defaultProject]);

  const dayTodos = todos.filter((t) => t.day === day && t.status !== "skipped");
  const pendingDayCount = dayTodos.filter((t) => t.status === "pending").length;
  const overdueTodos =
    day === todayYmd
      ? todos.filter((t) => t.status === "pending" && t.day < todayYmd)
      : [];

  const wipRepos = Array.from(
    new Set(recentWipSessions.map((s) => s.projectName))
  ).slice(0, 3);

  async function handleAdd(e: Event) {
    e.preventDefault();
    const clean = title.trim();
    if (!clean) return;
    try {
      await invoke("add_todo", {
        day,
        title: clean,
        projectName: project,
        priority: highPrio ? "high" : "normal",
        linkedSessionId: null,
      });
      setTitle("");
      setHighPrio(false);
      onChanged();
    } catch (err) {
      console.error(err);
    }
  }

  async function toggleTodo(t: TodoItem) {
    const next = t.status === "done" ? "pending" : "done";
    await invoke("update_todo_status", { id: t.id, status: next });
    onChanged();
  }

  async function removeTodo(id: string) {
    await invoke("delete_todo", { id });
    onChanged();
  }

  async function carryOver() {
    await invoke("carry_over_todos", { targetDay: todayYmd });
    onChanged();
  }

  return (
    <section class="px-panel">
      <div class="px-panel-header">
        <span class="px-panel-title">CHECKLIST · DONE VS PENDING</span>
        <span
          class={`px-count-pill ${pendingDayCount > 0 ? "warn" : "ok"}`}
        >
          {pendingDayCount > 0 ? `${pendingDayCount} PENDING` : "ON TRACK ✓"}
        </span>
      </div>

      {overdueTodos.length > 0 && (
        <div class="px-carryover-box">
          <span>
            <strong>{overdueTodos.length} overdue</strong> task(s) from
            previous days
          </span>
          <button type="button" class="px-btn-brand" onClick={carryOver}>
            ↷ PULL TO TODAY
          </button>
        </div>
      )}

      <form class="px-add-form" onSubmit={handleAdd}>
        <div class="px-add-row">
          <input
            type="text"
            class="px-add-input"
            placeholder="+ Add a task or goal..."
            value={title}
            onInput={(e) => setTitle((e.target as HTMLInputElement).value)}
          />
          <button type="submit" class="px-btn-brand">
            ADD
          </button>
        </div>

        <div class="px-add-row">
          <select
            class="px-select"
            style={{ flex: 1, minWidth: 0 }}
            value={project}
            onChange={(e) => setProject((e.target as HTMLSelectElement).value)}
          >
            <option value="">General project</option>
            {projects.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>

          <button
            type="button"
            class={`px-key-btn ${highPrio ? "active" : ""}`}
            onClick={() => setHighPrio(!highPrio)}
            title="Mark as high priority"
          >
            {highPrio ? "! HIGH" : "Normal"}
          </button>
        </div>
      </form>

      {dayTodos.length === 0 ? (
        <div class="px-empty-box">
          <strong>NO TASKS ON THIS DAY</strong>
          Add deliveries above or click <code>+ TASK</code> on any
          session beside.
        </div>
      ) : (
        <div class="px-todo-list">
          {dayTodos.map((t) => {
            const isDone = t.status === "done";
            return (
              <div
                key={t.id}
                class={`px-todo-item ${isDone ? "done" : ""}`}
              >
                <div class="px-todo-left" onClick={() => toggleTodo(t)}>
                  <button
                    type="button"
                    class="px-checkbox"
                    aria-label="Toggle completion"
                  >
                    {isDone ? "✓" : ""}
                  </button>
                  <div>
                    <div class="px-todo-text">{t.title}</div>
                    <div class="px-todo-meta">
                      {t.projectName && (
                        <span
                          class="px-proj-tag"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectProject(t.projectName);
                          }}
                        >
                          {t.projectName}
                        </span>
                      )}
                      {t.priority === "high" && (
                        <span class="px-prio-tag">HIGH PRIORITY</span>
                      )}
                      <span>{isDone ? "Done" : "Pending"}</span>
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  class="px-del-btn"
                  title="Remove task"
                  onClick={() => removeTodo(t.id)}
                >
                  ✕
                </button>
              </div>
            );
          })}
        </div>
      )}

      {recentWipSessions.length > 0 && (
        <div
          class="px-wip-callout"
          style={{ cursor: "pointer" }}
          onClick={onOpenTracker}
          title="Open Done vs Pending board"
        >
          <strong>⏳ {recentWipSessions.length} SESSION(S) WITHOUT COMMIT</strong>
          Recent AI work in{" "}
          <code>{wipRepos.join(", ")}</code> has no linked{" "}
          <code>git commit</code> yet. Click to review.
        </div>
      )}
    </section>
  );
}

// ============================================================================
// Right Column: DayTimelinePanel ("TIMELINE · SESSIONS & COMMITS")
// ============================================================================
function DayTimelinePanel({
  day,
  sessions,
  standaloneCommits,
  showCommits,
  onToggleCommits,
  onChanged,
  onSelectProject,
}: {
  day: string;
  sessions: Session[];
  standaloneCommits: Commit[];
  showCommits: boolean;
  onToggleCommits: () => void;
  onChanged: () => void;
  onSelectProject: (p: string) => void;
}): JSX.Element {
  const daySessions = sessions.filter(
    (s) =>
      s.endedDate === day ||
      s.startedDate === day ||
      (s.isMultiday && s.startedDate <= day && s.endedDate >= day)
  );

  const dayCommits = standaloneCommits.filter(
    (c) => ymd(new Date(c.committedAtMs)) === day
  );

  return (
    <section class="px-panel">
      <div class="px-panel-header">
        <span class="px-panel-title">
          TIMELINE · SESSIONS ({daySessions.length}) &amp; COMMITS
        </span>
        <button
          type="button"
          class={`px-key-btn ${showCommits ? "active" : ""}`}
          onClick={onToggleCommits}
        >
          Commits: {showCommits ? "ON" : "OFF"}
        </button>
      </div>

      {daySessions.length === 0 && (!showCommits || dayCommits.length === 0) ? (
        <div class="px-empty-box">
          <strong>QUIET DAY IN THE DIARY</strong>
          No sessions (OpenCode, Claude Code, Pi or AGY) or standalone commits
          recorded on {fmtDay(day)}.
        </div>
      ) : (
        <div class="px-sessions-list">
          {daySessions.map((s) => (
            <PixelSessionCard
              key={s.id}
              session={s}
              currentDay={day}
              onChanged={onChanged}
              onSelectProject={onSelectProject}
            />
          ))}

          {showCommits &&
            dayCommits.map((c) => (
              <div key={c.hash} class="px-standalone-commit">
                <div class="px-commit-row">
                  <span>{fmtTime(c.committedAtMs)}</span>
                  <span class="px-commit-hash">{c.hash.slice(0, 7)}</span>
                  <span>{c.message}</span>
                </div>
                {c.projectName && (
                  <span
                    class="px-proj-tag"
                    onClick={() =>
                      c.projectName && onSelectProject(c.projectName)
                    }
                  >
                    {c.projectName}
                  </span>
                )}
              </div>
            ))}
        </div>
      )}
    </section>
  );
}

function SearchResultsPanel({
  query,
  sessions,
  standaloneCommits,
  onChanged,
  onSelectProject,
}: {
  query: string;
  sessions: Session[];
  standaloneCommits: Commit[];
  onChanged: () => void;
  onSelectProject: (p: string) => void;
}): JSX.Element {
  return (
    <section class="px-panel">
      <div class="px-panel-header">
        <span class="px-panel-title">
          SEARCH RESULTS · {sessions.length} SESSIONS &amp;{" "}
          {standaloneCommits.length} COMMITS
        </span>
      </div>

      {sessions.length === 0 && standaloneCommits.length === 0 ? (
        <div class="px-empty-box">
          <strong>NO RESULTS FOR "{query}"</strong>
          Try searching by repository name, model, hash or commit
          message.
        </div>
      ) : (
        <div class="px-sessions-list">
          {sessions.slice(0, 80).map((s) => (
            <PixelSessionCard
              key={s.id}
              session={s}
              currentDay={s.endedDate}
              showDateBadge
              onChanged={onChanged}
              onSelectProject={onSelectProject}
            />
          ))}

          {standaloneCommits.slice(0, 40).map((c) => (
            <div key={c.hash} class="px-standalone-commit">
              <div class="px-commit-row">
                <span>
                  {ymd(new Date(c.committedAtMs))} · {fmtTime(c.committedAtMs)}
                </span>
                <span class="px-commit-hash">{c.hash.slice(0, 7)}</span>
                <span>{c.message}</span>
              </div>
              {c.projectName && (
                <span
                  class="px-proj-tag"
                  onClick={() =>
                    c.projectName && onSelectProject(c.projectName)
                  }
                >
                  {c.projectName}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// ============================================================================
// Component: PixelSessionCard (4 Harnesses + Shipped/WIP/Blocked + Notes)
// ============================================================================
function PixelSessionCard({
  session: s,
  currentDay,
  showDateBadge,
  onChanged,
  onSelectProject,
}: {
  session: Session;
  currentDay: string;
  showDateBadge?: boolean;
  onChanged: () => void;
  onSelectProject: (p: string) => void;
}): JSX.Element {
  const [editingNote, setEditingNote] = useState(false);
  const [noteText, setNoteText] = useState(s.note || "");
  const [savingNote, setSavingNote] = useState(false);
  const [taskCreated, setTaskCreated] = useState(false);

  const isContinued = s.isMultiday && s.startedDate !== currentDay;
  const isStarting = s.isMultiday && s.startedDate === currentDay;
  const h = harnessMeta(s.agent);
  const effStatus = effectiveDeliveryStatus(s);

  async function saveNote() {
    setSavingNote(true);
    try {
      await invoke("set_note", {
        sessionId: s.id,
        note: noteText,
      });
      setEditingNote(false);
      onChanged();
    } catch (e) {
      console.error(e);
    } finally {
      setSavingNote(false);
    }
  }

  async function setDelivery(nextStatus: "shipped" | "wip" | "blocked") {
    try {
      await invoke("set_session_status", {
        sessionId: s.id,
        status: nextStatus,
      });
      onChanged();
    } catch (e) {
      console.error(e);
    }
  }

  async function createFollowUpTask() {
    try {
      await invoke("add_todo", {
        day: ymd(new Date()),
        title: `Follow up: ${s.title}`,
        projectName: s.projectName,
        priority: effStatus === "blocked" ? "high" : "normal",
        linkedSessionId: s.id,
      });
      setTaskCreated(true);
      setTimeout(() => setTaskCreated(false), 2000);
      onChanged();
    } catch (e) {
      console.error(e);
    }
  }

  return (
    <article class="px-session-card">
      <div class="px-sess-top">
        <div class="px-sess-badges">
          {showDateBadge && <span class="px-metric">{s.endedDate}</span>}
          <span
            class="px-proj-tag"
            onClick={() => onSelectProject(s.projectName)}
            title={`Filter by ${s.projectName}`}
          >
            {s.projectName}
          </span>
          <span class={`px-harness-tag ${h.css}`}>
            <AgentPixelIcon agent={h.key} />
            <span>
              {h.label}
              {s.modelId ? ` · ${s.modelId}` : ""}
            </span>
          </span>
          {s.isMultiday && (
            <span class="px-metric" title={`Active for ${s.daySpan} days`}>
              ✦ {s.daySpan}d
            </span>
          )}
        </div>

        <div class="px-sess-actions">
          <div class="px-delivery-group" title="Session delivery status">
            <button
              type="button"
              class={`px-status-btn shipped ${
                effStatus === "shipped" ? "active" : ""
              }`}
              onClick={() => setDelivery("shipped")}
            >
              ✓ SHIPPED
            </button>
            <button
              type="button"
              class={`px-status-btn wip ${effStatus === "wip" ? "active" : ""}`}
              onClick={() => setDelivery("wip")}
            >
              ⏳ WIP
            </button>
            <button
              type="button"
              class={`px-status-btn blocked ${
                effStatus === "blocked" ? "active" : ""
              }`}
              onClick={() => setDelivery("blocked")}
            >
              ⚠ BLOCKED
            </button>
          </div>

          <button
            type="button"
            class="px-mini-btn"
            onClick={createFollowUpTask}
            title="Create a pending task from this session"
          >
            {taskCreated ? "✓ TASK" : "+ TASK"}
          </button>
          <button
            type="button"
            class="px-mini-btn"
            onClick={() => setEditingNote(!editingNote)}
          >
            {s.note ? "✎ NOTE" : "+ NOTE"}
          </button>
        </div>
      </div>

      <h4 class="px-sess-title">{s.title}</h4>

      {s.isMultiday && (
        <div class="px-multiday-strip">
          {isContinued
            ? `⏱ Continued session: started on ${s.startedDate} (${fmtTime(
                s.startedAtMs
              )}) → updated on ${s.endedDate} (${fmtTime(s.endedAtMs)})`
            : isStarting
            ? `⏱ Started this day: active until ${s.endedDate} (${s.daySpan} days)`
            : `⏱ Multi-day: ${s.startedDate} → ${s.endedDate} (${s.daySpan}d)`}
        </div>
      )}

      <div class="px-sess-metrics">
        <span class="px-metric">
          {fmtTime(s.startedAtMs)}–{fmtTime(s.endedAtMs)} (
          {fmtDur(s.endedAtMs - s.startedAtMs)})
        </span>
        <span class="px-metric">{s.messageCount} steps</span>
        {(s.tokensInput > 0 || s.tokensOutput > 0) && (
          <span class="px-metric">
            {fmtTok(s.tokensInput)} in → {fmtTok(s.tokensOutput)} out
            {s.tokensReasoning > 0 ? ` (+${fmtTok(s.tokensReasoning)} cache)` : ""}
          </span>
        )}
        {s.additions + s.deletions > 0 ? (
          <span class="px-metric">
            <span class="px-diff-add">+{s.additions}</span> /{" "}
            <span class="px-diff-del">−{s.deletions}</span> · {s.filesChanged}{" "}
            files
          </span>
        ) : (
          s.filesChanged > 0 && (
            <span class="px-metric">{s.filesChanged} files touched</span>
          )
        )}
        {s.cost > 0 && <span class="px-metric">${s.cost.toFixed(3)}</span>}
      </div>

      {s.note && !editingNote && (
        <div class="px-note-display">📌 {s.note}</div>
      )}

      {editingNote && (
        <div class="px-note-editor">
          <textarea
            class="px-textarea"
            placeholder="Record decisions, blockers or what is missing..."
            value={noteText}
            onInput={(e) => setNoteText((e.target as HTMLTextAreaElement).value)}
          />
          <div class="px-board-actions">
            <button
              type="button"
              class="px-btn-brand"
              onClick={saveNote}
              disabled={savingNote}
            >
              {savingNote ? "SAVING..." : "SAVE NOTE"}
            </button>
            <button
              type="button"
              class="px-key-btn"
              onClick={() => setEditingNote(false)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {s.commits.length > 0 && (
        <div class="px-commits-box">
          {s.commits.map((c) => (
            <div key={c.hash} class="px-commit-row">
              <span class="px-commit-hash">{c.hash.slice(0, 7)}</span>
              <span>{c.message}</span>
            </div>
          ))}
        </div>
      )}
    </article>
  );
}

// ============================================================================
// Tab 2: AccomplishmentTrackerView ("Done vs Pending - Delivery Radar")
// ============================================================================
function AccomplishmentTrackerView({
  todos,
  sessions,
  projects,
  todayYmd,
  onChanged,
  onJumpToDay,
}: {
  todos: TodoItem[];
  sessions: Session[];
  projects: string[];
  todayYmd: string;
  onChanged: () => void;
  onJumpToDay: (d: string) => void;
}): JSX.Element {
  const [title, setTitle] = useState("");
  const [project, setProject] = useState("");
  const [targetDay, setTargetDay] = useState(todayYmd);
  const [highPrio, setHighPrio] = useState(false);

  const pendingTodos = todos.filter((t) => t.status === "pending");
  const overdueCount = pendingTodos.filter((t) => t.day < todayYmd).length;
  const doneTodos = todos.filter((t) => t.status === "done");

  const recentCutoff = Date.now() - 14 * 86_400_000;
  const wipSessions = sessions.filter(
    (s) =>
      s.endedAtMs >= recentCutoff && effectiveDeliveryStatus(s) !== "shipped"
  );
  const recentShippedSessions = sessions
    .filter(
      (s) =>
        s.endedAtMs >= recentCutoff && effectiveDeliveryStatus(s) === "shipped"
    )
    .slice(0, 18);

  const totalItems =
    doneTodos.length +
    recentShippedSessions.length +
    pendingTodos.length +
    wipSessions.length;
  const donePct =
    totalItems > 0
      ? Math.round(
          ((doneTodos.length + recentShippedSessions.length) / totalItems) * 100
        )
      : 0;
  const wipPct =
    totalItems > 0 ? Math.round((wipSessions.length / totalItems) * 100) : 0;

  async function addTask(e: Event) {
    e.preventDefault();
    if (!title.trim()) return;
    await invoke("add_todo", {
      day: targetDay,
      title: title.trim(),
      projectName: project,
      priority: highPrio ? "high" : "normal",
      linkedSessionId: null,
    });
    setTitle("");
    setHighPrio(false);
    onChanged();
  }

  async function setTodoStatus(id: string, status: string) {
    await invoke("update_todo_status", { id, status });
    onChanged();
  }

  async function deleteTodo(id: string) {
    await invoke("delete_todo", { id });
    onChanged();
  }

  async function carryOverAll() {
    await invoke("carry_over_todos", { targetDay: todayYmd });
    onChanged();
  }

  async function markSessionShipped(sessionId: string) {
    await invoke("set_session_status", { sessionId, status: "shipped" });
    onChanged();
  }

  async function promoteSessionToTodo(s: Session) {
    await invoke("add_todo", {
      day: todayYmd,
      title: `Finish & commit: ${s.title}`,
      projectName: s.projectName,
      priority: s.status === "blocked" ? "high" : "normal",
      linkedSessionId: s.id,
    });
    onChanged();
  }

  return (
    <div class="px-view">
      <header class="px-header-bar">
        <div>
          <h1 class="px-page-title">Done vs Pending — Delivery Radar</h1>
          <p class="px-page-sub">
            Everything left pending, AI sessions without commits and completed
            deliveries
          </p>
        </div>
        {overdueCount > 0 && (
          <button type="button" class="px-btn-brand" onClick={carryOverAll}>
            ↷ MOVE {overdueCount} OVERDUE TO TODAY
          </button>
        )}
      </header>

      <section class="px-panel px-progress-strip">
        <div class="px-micro-heading">
          <span>
            14-DAY BALANCE: {donePct}% DELIVERED · {pendingTodos.length}{" "}
            PENDING · {wipSessions.length} SESSIONS WITHOUT COMMIT
          </span>
        </div>

        <div class="px-ratio-bar">
          <div class="px-ratio-done" style={{ width: `${donePct}%` }} />
          <div class="px-ratio-wip" style={{ width: `${wipPct}%` }} />
        </div>

        <form class="px-add-row" style={{ flexWrap: "wrap" }} onSubmit={addTask}>
          <input
            type="text"
            class="px-add-input"
            style={{ minWidth: "220px" }}
            placeholder="+ Plan a goal or engineering task..."
            value={title}
            onInput={(e) => setTitle((e.target as HTMLInputElement).value)}
          />
          <select
            class="px-select"
            value={project}
            onChange={(e) => setProject((e.target as HTMLSelectElement).value)}
          >
            <option value="">Any Project</option>
            {projects.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
          <input
            type="date"
            class="px-select"
            value={targetDay}
            onChange={(e) =>
              setTargetDay((e.target as HTMLInputElement).value || todayYmd)
            }
          />
          <button
            type="button"
            class={`px-key-btn ${highPrio ? "active" : ""}`}
            onClick={() => setHighPrio(!highPrio)}
          >
            {highPrio ? "! HIGH" : "Normal"}
          </button>
          <button type="submit" class="px-btn-brand">
            + ADD
          </button>
        </form>
      </section>

      {/* 3-Column Board */}
      <div class="px-board-3col">
        {/* Column 1: Pending */}
        <section class="px-panel">
          <div class="px-panel-header">
            <span class="px-panel-title">PENDING / NOT DONE</span>
            <span class="px-count-pill warn">{pendingTodos.length}</span>
          </div>

          <div class="px-todo-list">
            {pendingTodos.length === 0 ? (
              <span class="px-hint">
                No open items in the backlog.
              </span>
            ) : (
              pendingTodos.map((t) => {
                const isOverdue = t.day < todayYmd;
                return (
                  <div key={t.id} class="px-board-card">
                    <div class="px-todo-meta" style={{ marginTop: 0 }}>
                      {t.projectName ? (
                        <span class="px-proj-tag">{t.projectName}</span>
                      ) : (
                        <span>General</span>
                      )}
                      {t.priority === "high" && (
                        <span class="px-prio-tag">HIGH</span>
                      )}
                      <span
                        style={{
                          marginLeft: "auto",
                          cursor: "pointer",
                          color: isOverdue
                            ? "var(--wip-color)"
                            : "var(--text-muted)",
                        }}
                        onClick={() => onJumpToDay(t.day)}
                      >
                        {isOverdue ? `Overdue · ${t.day}` : t.day}
                      </span>
                    </div>
                    <div class="px-todo-text">{t.title}</div>
                    <div class="px-board-actions">
                      <button
                        type="button"
                        class="px-btn-brand"
                        onClick={() => setTodoStatus(t.id, "done")}
                      >
                        ✓ DONE
                      </button>
                      <button
                        type="button"
                        class="px-mini-btn"
                        onClick={() => setTodoStatus(t.id, "skipped")}
                      >
                        Skip
                      </button>
                      <button
                        type="button"
                        class="px-del-btn"
                        style={{ marginLeft: "auto" }}
                        onClick={() => deleteTodo(t.id)}
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Column 2: Uncommitted AI Sessions */}
        <section class="px-panel">
          <div class="px-panel-header">
            <span class="px-panel-title">AI SESSIONS WITHOUT COMMIT (14D)</span>
            <span class="px-count-pill">{wipSessions.length}</span>
          </div>

          <div class="px-todo-list">
            {wipSessions.length === 0 ? (
              <span class="px-hint">
                All recent sessions have a linked commit or were marked as
                Shipped.
              </span>
            ) : (
              wipSessions.slice(0, 20).map((s) => {
                const h = harnessMeta(s.agent);
                return (
                  <div key={s.id} class="px-board-card">
                    <div class="px-todo-meta" style={{ marginTop: 0 }}>
                      <span class="px-proj-tag">{s.projectName}</span>
                      <span class={`px-harness-tag ${h.css}`}>
                        <AgentPixelIcon agent={h.key} />
                        <span>{h.short}</span>
                      </span>
                      {s.status === "blocked" && (
                        <span class="px-prio-tag">BLOCKED</span>
                      )}
                      <span
                        style={{ marginLeft: "auto", cursor: "pointer" }}
                        onClick={() => onJumpToDay(s.endedDate)}
                      >
                        {s.endedDate}
                      </span>
                    </div>
                    <div class="px-todo-text">{s.title}</div>
                    <div class="px-board-actions">
                      <button
                        type="button"
                        class="px-mini-btn"
                        onClick={() => markSessionShipped(s.id)}
                      >
                        ✓ Mark Shipped
                      </button>
                      <button
                        type="button"
                        class="px-mini-btn"
                        onClick={() => promoteSessionToTodo(s)}
                      >
                        + Turn into Task
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Column 3: Completed & Shipped */}
        <section class="px-panel">
          <div class="px-panel-header">
            <span class="px-panel-title">COMPLETED &amp; SHIPPED</span>
            <span class="px-count-pill ok">
              {doneTodos.length + recentShippedSessions.length}
            </span>
          </div>

          <div class="px-todo-list">
            {doneTodos.slice(0, 12).map((t) => (
              <div key={t.id} class="px-todo-item done">
                <div
                  class="px-todo-left"
                  onClick={() => setTodoStatus(t.id, "pending")}
                  title="Reopen task"
                >
                  <button type="button" class="px-checkbox">
                    ✓
                  </button>
                  <div>
                    <div class="px-todo-text">{t.title}</div>
                    <div class="px-todo-meta">
                      {t.projectName && (
                        <span class="px-proj-tag">{t.projectName}</span>
                      )}
                      <span>{t.day}</span>
                    </div>
                  </div>
                </div>
              </div>
            ))}

            {recentShippedSessions.map((s) => {
              const h = harnessMeta(s.agent);
              return (
                <div
                  key={s.id}
                  class="px-board-card"
                  style={{ opacity: 0.86 }}
                >
                  <div class="px-todo-meta" style={{ marginTop: 0 }}>
                    <span class="px-proj-tag">{s.projectName}</span>
                    <span class={`px-harness-tag ${h.css}`}>
                      <AgentPixelIcon agent={h.key} />
                      <span>{h.short}</span>
                    </span>
                    <span style={{ marginLeft: "auto" }}>
                      {s.commits.length > 0
                        ? `${s.commits.length} commit(s)`
                        : "Shipped"}{" "}
                      · {s.endedDate}
                    </span>
                  </div>
                  <div class="px-todo-text">{s.title}</div>
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}

// ============================================================================
// Tab 3: ProjectsAndHarnessesView ("Projects & Repos")
// ============================================================================
function ProjectsAndHarnessesView({
  sessions,
  projects,
  standaloneCommits,
  todos,
  onSelectProject,
}: {
  sessions: Session[];
  projects: ProjectInfo[];
  standaloneCommits: Commit[];
  todos: TodoItem[];
  onSelectProject: (p: string) => void;
}): JSX.Element {
  const [healthFilter, setHealthFilter] = useState<
    "all" | "active" | "wip" | "dormant"
  >("all");

  const harnesses: ("opencode" | "claude-code" | "pi" | "agy")[] = [
    "opencode",
    "claude-code",
    "pi",
    "agy",
  ];

  const harnessStats = harnesses.map((hk) => {
    const list = sessions.filter((s) => normalizeHarness(s.agent) === hk);
    const tokens = list.reduce(
      (acc, s) => acc + s.tokensInput + s.tokensOutput,
      0
    );
    const files = list.reduce((acc, s) => acc + s.filesChanged, 0);
    const modelFreq: Record<string, number> = {};
    for (const s of list) {
      if (s.modelId) modelFreq[s.modelId] = (modelFreq[s.modelId] || 0) + 1;
    }
    const topModel =
      Object.entries(modelFreq).sort((a, b) => b[1] - a[1])[0]?.[0] || "—";
    return {
      meta: harnessMeta(hk),
      count: list.length,
      tokens,
      files,
      topModel,
    };
  });

  const totalSess = Math.max(1, sessions.length);

  const map: Record<
    string,
    {
      name: string;
      path: string;
      sessions: Session[];
      totalTokens: number;
      totalCommits: number;
      lastActiveMs: number;
      harnesses: Set<string>;
      hasUncommittedWip: boolean;
      pendingTasks: number;
    }
  > = {};

  for (const p of projects) {
    map[p.name] = {
      name: p.name,
      path: p.path,
      sessions: [],
      totalTokens: 0,
      totalCommits: p.totalCommits,
      lastActiveMs: p.lastCommitMs || 0,
      harnesses: new Set(),
      hasUncommittedWip: false,
      pendingTasks: 0,
    };
  }

  for (const s of sessions) {
    if (!map[s.projectName]) {
      map[s.projectName] = {
        name: s.projectName,
        path: s.projectPath,
        sessions: [],
        totalTokens: 0,
        totalCommits: 0,
        lastActiveMs: 0,
        harnesses: new Set(),
        hasUncommittedWip: false,
        pendingTasks: 0,
      };
    }
    const entry = map[s.projectName];
    entry.sessions.push(s);
    entry.totalTokens += s.tokensInput + s.tokensOutput;
    entry.lastActiveMs = Math.max(entry.lastActiveMs, s.endedAtMs);
    entry.harnesses.add(normalizeHarness(s.agent));
    if (
      s.endedAtMs >= Date.now() - 14 * 86_400_000 &&
      effectiveDeliveryStatus(s) !== "shipped"
    ) {
      entry.hasUncommittedWip = true;
    }
  }

  for (const c of standaloneCommits) {
    if (c.projectName && map[c.projectName]) {
      map[c.projectName].lastActiveMs = Math.max(
        map[c.projectName].lastActiveMs,
        c.committedAtMs
      );
    }
  }

  for (const t of todos) {
    if (t.status === "pending" && t.projectName && map[t.projectName]) {
      map[t.projectName].pendingTasks += 1;
    }
  }

  const now = Date.now();
  const enrichedProjects = Object.values(map)
    .map((p) => {
      const daysSince = p.lastActiveMs
        ? (now - p.lastActiveMs) / 86_400_000
        : 999;
      const health: "active" | "wip" | "dormant" = p.hasUncommittedWip
        ? "wip"
        : daysSince <= 10
        ? "active"
        : "dormant";
      return { ...p, health };
    })
    .sort((a, b) => b.lastActiveMs - a.lastActiveMs);

  const visibleProjects = enrichedProjects.filter(
    (p) => healthFilter === "all" || p.health === healthFilter
  );

  const counts = {
    all: enrichedProjects.length,
    active: enrichedProjects.filter((p) => p.health === "active").length,
    wip: enrichedProjects.filter((p) => p.health === "wip").length,
    dormant: enrichedProjects.filter((p) => p.health === "dormant").length,
  };

  return (
    <div class="px-view">
      <header class="px-header-bar">
        <div>
          <h1 class="px-page-title">Projects &amp; Repos</h1>
          <p class="px-page-sub">
            Cross-agent telemetry from all 4 harnesses (OpenCode · Claude Code · Pi · AGY)
            and active vs dormant repository radar
          </p>
        </div>
      </header>

      <section class="px-panel">
        <div class="px-panel-header">
          <span class="px-panel-title">DISTRIBUTION BY HARNESS</span>
          <span class="px-count-pill">{sessions.length} SESSIONS</span>
        </div>

        <div class="px-share-bar">
          {harnessStats.map(
            (hs) =>
              hs.count > 0 && (
                <div
                  key={hs.meta.key}
                  class={`px-share-seg ${hs.meta.css}`}
                  style={{ width: `${(hs.count / totalSess) * 100}%` }}
                  title={`${hs.meta.label}: ${hs.count} sessions`}
                />
              )
          )}
        </div>

        <div class="px-agent-stats-grid">
          {harnessStats.map((hs) => (
            <div key={hs.meta.key} class="px-agent-stat-card">
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "6px",
                }}
              >
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    fontSize: "12px",
                    fontWeight: 700,
                  }}
                >
                  <AgentPixelIcon agent={hs.meta.key} />
                  {hs.meta.label}
                </span>
                <span class="px-count-pill">
                  {sessions.length > 0
                    ? `${Math.round((hs.count / totalSess) * 100)}%`
                    : "0%"}
                </span>
              </div>
              <span class="px-agent-stat-num">{hs.count}</span>
              <span class="px-hint">
                {fmtTok(hs.tokens)} tok · {hs.files} files · {hs.topModel}
              </span>
            </div>
          ))}
        </div>
      </section>

      <div class="px-filter-pills">
        <button
          class={`px-pill-btn ${healthFilter === "all" ? "active" : ""}`}
          onClick={() => setHealthFilter("all")}
        >
          All ({counts.all})
        </button>
        <button
          class={`px-pill-btn ${healthFilter === "active" ? "active" : ""}`}
          onClick={() => setHealthFilter("active")}
        >
          ● Active ({counts.active})
        </button>
        <button
          class={`px-pill-btn ${healthFilter === "wip" ? "active" : ""}`}
          onClick={() => setHealthFilter("wip")}
        >
          ⏳ WIP Without Commit ({counts.wip})
        </button>
        <button
          class={`px-pill-btn ${healthFilter === "dormant" ? "active" : ""}`}
          onClick={() => setHealthFilter("dormant")}
        >
          ○ Dormant ({counts.dormant})
        </button>
      </div>

      <div class="px-repos-grid">
        {visibleProjects.map((info) => (
          <div
            key={info.name}
            class={`px-repo-card ${info.health === "dormant" ? "dormant" : ""}`}
            onClick={() => onSelectProject(info.name)}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
              }}
            >
              <strong style={{ fontSize: "14px" }}>{info.name}</strong>
              <span
                class={`px-count-pill ${
                  info.health === "active"
                    ? "ok"
                    : info.health === "wip"
                    ? "warn"
                    : ""
                }`}
              >
                {info.health === "active"
                  ? "ACTIVE"
                  : info.health === "wip"
                  ? "WIP"
                  : "DORMANT"}
              </span>
            </div>

            <p class="px-repo-path">{info.path}</p>

            <div class="px-sess-badges">
              {Array.from(info.harnesses).map((hk) => {
                const hm = harnessMeta(hk);
                return (
                  <span key={hk} class={`px-harness-tag ${hm.css}`}>
                    <AgentPixelIcon agent={hm.key} />
                    <span>{hm.short}</span>
                  </span>
                );
              })}
              {info.harnesses.size === 0 && (
                <span class="px-hint">Git only (no AI sessions)</span>
              )}
              {info.pendingTasks > 0 && (
                <span class="px-prio-tag">{info.pendingTasks} PENDING</span>
              )}
            </div>

            <div class="px-repo-foot">
              <span>
                {info.sessions.length} sessions · {info.totalCommits} commits
              </span>
              <span>{fmtRelative(info.lastActiveMs)}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ============================================================================
// Tab 4: ReportsStudio ("Standup & Reports")
// ============================================================================
function ReportsStudio(): JSX.Element {
  const [range, setRange] = useState<RangeId>("today");
  const [format, setFormat] = useState<ReportFormat>("standup");
  const [report, setReport] = useState<string>("");
  const [copied, setCopied] = useState(false);
  const [enhancing, setEnhancing] = useState(false);
  const [aiInstructions, setAiInstructions] = useState("");

  function boundsForRange(r: RangeId): {
    from: number;
    to: number;
    title: string;
  } {
    const now = new Date();
    const to = now.getTime();
    const startOfToday = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate()
    ).getTime();
    const fmt = (d: Date) =>
      d.toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
      });

    switch (r) {
      case "today":
        return {
          from: startOfToday,
          to,
          title: `Daily Report — ${fmt(now)}`,
        };
      case "yesterday": {
        const yStart = startOfToday - 86_400_000;
        return {
          from: yStart,
          to: startOfToday - 1,
          title: `Yesterday's Report — ${fmt(new Date(yStart))}`,
        };
      }
      case "week": {
        const dow = (now.getDay() + 6) % 7;
        const monday = startOfToday - dow * 86_400_000;
        return {
          from: monday,
          to,
          title: `Weekly Recap — ${fmt(new Date(monday))} to ${fmt(now)}`,
        };
      }
      case "last7":
        return {
          from: startOfToday - 6 * 86_400_000,
          to,
          title: `7-Day Recap — ${fmt(
            new Date(startOfToday - 6 * 86_400_000)
          )} to ${fmt(now)}`,
        };
      case "month":
        return {
          from: new Date(now.getFullYear(), now.getMonth(), 1).getTime(),
          to,
          title: `Monthly Chronicle — ${now.toLocaleDateString("en-US", {
            month: "long",
            year: "numeric",
          })}`,
        };
    }
  }

  async function loadReport(r: RangeId, fmt: ReportFormat) {
    const b = boundsForRange(r);
    try {
      const md = await invoke<string>("generate_report", {
        fromMs: b.from,
        toMs: b.to,
        title: b.title,
        format: fmt,
      });
      setReport(md);
    } catch (e) {
      console.error(e);
      setReport("Failed to generate report.");
    }
  }

  useEffect(() => {
    loadReport(range, format);
  }, [range, format]);

  async function copyMarkdown() {
    try {
      await navigator.clipboard.writeText(report);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch (e) {
      console.error(e);
    }
  }

  async function enhance() {
    if (enhancing) return;
    setEnhancing(true);
    try {
      const b = boundsForRange(range);
      const enhancedMd = await invoke<string>("enhance_report", {
        fromMs: b.from,
        toMs: b.to,
        title: b.title,
        format,
        instructions: aiInstructions.trim() || null,
      });
      if (enhancedMd) setReport(enhancedMd);
    } catch (e) {
      console.error(e);
      alert(String(e));
    } finally {
      setEnhancing(false);
    }
  }

  return (
    <div class="px-view">
      <header class="px-header-bar">
        <div>
          <h1 class="px-page-title">Standup &amp; Reports</h1>
          <p class="px-page-sub">
            Deterministic Done vs Pending summary ready for daily standups, Slack or
            weekly closeouts
          </p>
        </div>
      </header>

      <div class="px-filter-bar">
        <div class="px-filter-pills">
          <button
            class={`px-pill-btn ${range === "today" ? "active" : ""}`}
            onClick={() => setRange("today")}
          >
            Today
          </button>
          <button
            class={`px-pill-btn ${range === "yesterday" ? "active" : ""}`}
            onClick={() => setRange("yesterday")}
          >
            Yesterday
          </button>
          <button
            class={`px-pill-btn ${range === "week" ? "active" : ""}`}
            onClick={() => setRange("week")}
          >
            This Week
          </button>
          <button
            class={`px-pill-btn ${range === "last7" ? "active" : ""}`}
            onClick={() => setRange("last7")}
          >
            Last 7 Days
          </button>
          <button
            class={`px-pill-btn ${range === "month" ? "active" : ""}`}
            onClick={() => setRange("month")}
          >
            This Month
          </button>
        </div>

        <div class="px-filter-pills">
          <button
            class={`px-key-btn ${format === "standup" ? "active" : ""}`}
            onClick={() => setFormat("standup")}
          >
            ⚡ Standup (Done / Pending)
          </button>
          <button
            class={`px-key-btn ${format === "detailed" ? "active" : ""}`}
            onClick={() => setFormat("detailed")}
          >
            📄 Detailed Log
          </button>
        </div>
      </div>

      <div class="px-report-preview">
        <pre class="px-report-pre">{report}</pre>
      </div>

      <div class="px-ai-context">
        <label class="px-label" for="ai-instructions">
          AI CONTEXT (OPTIONAL)
        </label>
        <textarea
          id="ai-instructions"
          class="px-textarea"
          rows={2}
          placeholder="e.g. Audience: engineering manager. Emphasize the Windows release and the auth fix. Keep it under 120 words."
          value={aiInstructions}
          onInput={(e) =>
            setAiInstructions((e.target as HTMLTextAreaElement).value)
          }
        />
        <span class="px-hint">
          Tell the AI who the message is for, what to emphasize and how long it
          should be. It will use the report and the structured session evidence
          as facts.
        </span>
      </div>

      <div class="px-board-actions">
        <button
          type="button"
          class="px-btn-brand"
          onClick={enhance}
          disabled={enhancing}
        >
          {enhancing ? "SYNTHESIZING WITH AI..." : "✦ REFINE WITH AI"}
        </button>
        <button type="button" class="px-key-btn" onClick={copyMarkdown}>
          {copied ? "COPIED ✓" : "COPY MARKDOWN"}
        </button>
      </div>
    </div>
  );
}

// ============================================================================
// Tab 5: OpenBotView (Automation Ledger)
// ============================================================================

const OPENBOT_PERIODS: { id: "7" | "30" | "all"; label: string }[] = [
  { id: "7", label: "7D" },
  { id: "30", label: "30D" },
  { id: "all", label: "ALL" },
];

function OpenBotView({
  onOpenSettings,
}: {
  onOpenSettings: () => void;
}): JSX.Element {
  const [status, setStatus] = useState<OpenBotStatus | null>(null);
  const [summary, setSummary] = useState<OpenBotSummary | null>(null);
  const [period, setPeriod] = useState<"7" | "30" | "all">("30");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  async function refresh() {
    setLoading(true);
    setError("");
    try {
      const st = await invoke<OpenBotStatus>("get_openbot_status");
      setStatus(st);
      if (!st.found || !st.schemaOk) {
        setSummary(null);
        return;
      }
      const days = period === "all" ? null : Number(period);
      const result = await invoke<OpenBotSummary>("get_openbot_summary", {
        days,
      });
      setSummary(result);
    } catch (e) {
      setError(String(e));
      setSummary(null);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period]);

  const totalTokens = summary
    ? summary.tokensUncachedInput +
      summary.tokensCachedInput +
      summary.tokensCacheCreation +
      summary.tokensOutput
    : 0;
  const routineRate =
    summary && summary.routinesTotal > 0
      ? Math.round((summary.routinesSucceeded / summary.routinesTotal) * 100)
      : 0;

  return (
    <div class="px-view">
      <header class="px-header-bar">
        <div>
          <h1 class="px-page-title">OpenBot — Automation Ledger</h1>
          <p class="px-page-sub">
            Aggregated usage from your OpenBot agents. Bot sessions stay out of
            the dev diary.
          </p>
        </div>
        <div class="px-day-nav">
          {OPENBOT_PERIODS.map((p) => (
            <button
              key={p.id}
              type="button"
              class={`px-key-btn ${period === p.id ? "active" : ""}`}
              onClick={() => setPeriod(p.id)}
            >
              {p.label}
            </button>
          ))}
          <button
            type="button"
            class="px-key-btn"
            onClick={refresh}
            disabled={loading}
          >
            {loading ? "…" : "↻ Refresh"}
          </button>
        </div>
      </header>

      {(!status || !status.found || !status.schemaOk) && !loading ? (
        <section class="px-panel">
          <div class="px-panel-header">
            <span class="px-panel-title">OPENBOT DATABASE</span>
            <span class={`px-count-pill ${status?.schemaOk ? "ok" : ""}`}>
              {status?.schemaOk ? "DETECTED" : "NOT FOUND"}
            </span>
          </div>
          <p class="px-hint">
            Expected at{" "}
            <code>{status?.defaultPath || status?.dbPath || "..."}</code>
          </p>
          {status?.error && <p class="px-hint">{status.error}</p>}
          {error && <p class="px-hint">{error}</p>}
          <div class="px-board-actions">
            <button type="button" class="px-key-btn" onClick={onOpenSettings}>
              Open Settings
            </button>
            <button type="button" class="px-key-btn" onClick={refresh}>
              Retry
            </button>
          </div>
        </section>
      ) : loading && !summary ? (
        <section class="px-panel">
          <p class="px-hint">Reading OpenBot ledger…</p>
        </section>
      ) : summary ? (
        <>
          <div class="px-ob-kpi-grid">
            <div class="px-kpi-box">
              <span class="px-kpi-val">{summary.executions}</span>
              <span class="px-kpi-lbl">Executions</span>
            </div>
            <div class="px-kpi-box">
              <span class="px-kpi-val">{summary.conversations}</span>
              <span class="px-kpi-lbl">Conversations</span>
            </div>
            <div class="px-kpi-box">
              <span class="px-kpi-val">{summary.agents}</span>
              <span class="px-kpi-lbl">Agents</span>
            </div>
            <div class="px-kpi-box">
              <span class="px-kpi-val">{fmtTok(totalTokens)}</span>
              <span class="px-kpi-lbl">Tokens</span>
              <span class="px-ob-kpi-sub">
                {fmtTok(summary.tokensUncachedInput)} in ·{" "}
                {fmtTok(summary.tokensCachedInput)} cached ·{" "}
                {fmtTok(summary.tokensOutput)} out
              </span>
            </div>
            <div class="px-kpi-box">
              <span class="px-kpi-val">{routineRate}%</span>
              <span class="px-kpi-lbl">Routines OK</span>
              <span class="px-ob-kpi-sub">
                {summary.routinesSucceeded}/{summary.routinesTotal} runs
              </span>
            </div>
          </div>

          <section class="px-panel">
            <div class="px-panel-header">
              <span class="px-panel-title">TOKEN USAGE BY DAY</span>
              <span class="px-hint">
                {summary.activeDays} active days · last activity{" "}
                {fmtRelative(summary.lastActivityMs ?? 0)}
              </span>
            </div>
            <OpenBotChart days={summary.daily} />
            <div class="px-ob-legend">
              <span>
                <i class="px-ob-dot input" /> Input
              </span>
              <span>
                <i class="px-ob-dot cached" /> Cached
              </span>
              <span>
                <i class="px-ob-dot output" /> Output
              </span>
            </div>
          </section>

          <div class="px-ob-split">
            <section class="px-panel">
              <div class="px-panel-header">
                <span class="px-panel-title">BY AGENT</span>
                <span class="px-count-pill">{summary.agents} AGENTS</span>
              </div>
              {summary.byAgent.length === 0 ? (
                <span class="px-hint">No usage recorded in this period.</span>
              ) : (
                <div class="px-ob-agent-list">
                  {summary.byAgent.map((agent) => (
                    <OpenBotAgentRow
                      key={agent.id}
                      agent={agent}
                      maxExecutions={summary.byAgent[0].executions}
                    />
                  ))}
                </div>
              )}
            </section>

            <div class="px-ob-right-col">
              <section class="px-panel">
                <div class="px-panel-header">
                  <span class="px-panel-title">ROUTINES</span>
                  <span class="px-count-pill ok">{routineRate}% OK</span>
                </div>
                <div class="px-ob-mini-grid">
                  <div>
                    <span class="px-ob-mini-val">
                      {summary.routinesSucceeded}
                    </span>
                    <span class="px-ob-mini-lbl">SUCCEEDED</span>
                  </div>
                  <div>
                    <span class="px-ob-mini-val">
                      {summary.routinesCancelled}
                    </span>
                    <span class="px-ob-mini-lbl">CANCELLED</span>
                  </div>
                  <div>
                    <span class="px-ob-mini-val">{summary.routinesTotal}</span>
                    <span class="px-ob-mini-lbl">TOTAL</span>
                  </div>
                </div>
                <div class="px-ob-track">
                  <div
                    class="px-ob-fill ok"
                    style={{ width: `${routineRate}%` }}
                  />
                </div>
              </section>

              <section class="px-panel">
                <div class="px-panel-header">
                  <span class="px-panel-title">BY MODEL</span>
                  <span class="px-count-pill">
                    {summary.byModel.length} MODELS
                  </span>
                </div>
                {summary.byModel.length === 0 ? (
                  <span class="px-hint">No usage recorded in this period.</span>
                ) : (
                  summary.byModel.map((model) => (
                    <div
                      class="px-ob-model-row"
                      key={`${model.provider}/${model.model}`}
                    >
                      <code>{model.model || "(unknown)"}</code>
                      <span>{model.executions} exec</span>
                      <span>{fmtTok(obTotal(model))} tok</span>
                    </div>
                  ))
                )}
              </section>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}

function OpenBotChart({ days }: { days: OpenBotDay[] }) {
  if (days.length === 0) {
    return <span class="px-hint">No daily activity.</span>;
  }
  const max = Math.max(1, ...days.map((d) => obTotal(d)));
  const labelEvery = Math.max(1, Math.ceil(days.length / 10));
  return (
    <div class="px-ob-chart-scroll">
      <div class="px-ob-chart">
        {days.map((day, idx) => {
          const total = obTotal(day);
          const heightPct =
            total > 0 ? Math.max(3, (total / max) * 100) : 1.5;
          const showLabel = idx % labelEvery === 0 || idx === days.length - 1;
          return (
            <div
              class="px-ob-col"
              key={day.day}
              title={`${day.day} · ${day.executions} executions · ${fmtTok(
                total
              )} tokens`}
            >
              <div class="px-ob-bar-area">
                <div class="px-ob-bar" style={{ height: `${heightPct}%` }}>
                  {total === 0 ? (
                    <div class="px-ob-seg empty" />
                  ) : (
                    <>
                      {day.tokensUncachedInput > 0 && (
                        <div
                          class="px-ob-seg input"
                          style={{ flexGrow: day.tokensUncachedInput }}
                        />
                      )}
                      {day.tokensCachedInput > 0 && (
                        <div
                          class="px-ob-seg cached"
                          style={{ flexGrow: day.tokensCachedInput }}
                        />
                      )}
                      {day.tokensOutput > 0 && (
                        <div
                          class="px-ob-seg output"
                          style={{ flexGrow: day.tokensOutput }}
                        />
                      )}
                    </>
                  )}
                </div>
              </div>
              <span class="px-ob-day-lbl">
                {showLabel ? day.day.slice(5).replace("-", "/") : ""}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function OpenBotAgentRow({
  agent,
  maxExecutions,
}: {
  agent: OpenBotAgent;
  maxExecutions: number;
}) {
  const pct =
    maxExecutions > 0
      ? Math.max(4, (agent.executions / maxExecutions) * 100)
      : 0;
  return (
    <div
      class="px-ob-agent-row"
      title={`${agent.name} · ${agent.executions} executions · ${fmtTok(
        obTotal(agent)
      )} tokens`}
    >
      <div class="px-ob-agent-name">
        <span>{agent.name}</span>
        {agent.title && <span class="px-hint">{agent.title}</span>}
      </div>
      <span class="px-ob-agent-stat">{agent.executions} exec</span>
      <span class="px-ob-agent-stat">{fmtTok(obTotal(agent))} tok</span>
      <div class="px-ob-agent-track">
        <div class="px-ob-agent-fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

// ============================================================================
// Tab 6: SettingsView (5-Palette Theme Selector + 4 Harnesses + Git + AI)
// ============================================================================
function SettingsView({
  palette,
  onSelectPalette,
  onWorkspacesChanged,
}: {
  palette: PaletteId;
  onSelectPalette: (next: PaletteId) => void;
  onWorkspacesChanged: () => void;
}): JSX.Element {
  const [cfg, setCfg] = useState<AiSettings | null>(null);
  const [agentStatus, setAgentStatus] = useState<AgentStatus | null>(null);
  const [roots, setRoots] = useState<string[]>([]);
  const [newRoot, setNewRoot] = useState<string>("");
  const [models, setModels] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string>("");
  const [obStatus, setObStatus] = useState<OpenBotStatus | null>(null);
  const [obPath, setObPath] = useState<string>("");
  const [obRoots, setObRoots] = useState<string[]>([]);
  const [newObRoot, setNewObRoot] = useState<string>("");
  const [treatAcp, setTreatAcp] = useState<boolean>(false);

  useEffect(() => {
    invoke<AiSettings>("get_settings")
      .then(setCfg)
      .catch((e) => console.error(e));
    invoke<AgentStatus>("get_agent_status")
      .then(setAgentStatus)
      .catch((e) => console.error(e));
    invoke<string[]>("get_workspace_roots")
      .then(setRoots)
      .catch((e) => console.error(e));
    invoke<OpenBotStatus>("get_openbot_status")
      .then((st) => {
        setObStatus(st);
        setObPath(st.dbPath);
        setObRoots(st.automationRoots);
        setTreatAcp(st.treatAcpAsAutomation);
      })
      .catch((e) => console.error(e));
  }, []);

  function handleProviderChange(nextProvider: string) {
    if (!cfg) return;
    const knownDefaults = Object.values(PROVIDER_DEFAULT_URLS);
    const currentTrimmed = (cfg.url || "").trim().replace(/\/+$/, "");
    const shouldReplaceUrl =
      !currentTrimmed ||
      knownDefaults.some((d) => currentTrimmed.startsWith(d)) ||
      currentTrimmed.includes("opencode.ai/inference");

    const nextUrl = shouldReplaceUrl
      ? nextProvider === "gateway"
        ? ""
        : PROVIDER_DEFAULT_URLS[nextProvider] || cfg.url
      : cfg.url;

    let nextAuthMode = cfg.auth_mode || "api_key";
    if (
      nextProvider === "opencode_go" ||
      nextProvider === "opencode_console"
    ) {
      if (nextAuthMode === "token_file" && !cfg.api_key) {
        nextAuthMode = agentStatus?.opencodeHasLocalKey
          ? "opencode_auto"
          : "api_key";
      }
    } else if (nextProvider === "gateway" && nextAuthMode === "opencode_auto") {
      nextAuthMode = "token_file";
    }

    setModels([]);
    setTestResult("");
    setCfg({
      ...cfg,
      provider: nextProvider,
      url: nextUrl,
      auth_mode: nextAuthMode,
    });
  }

  function addWorkspaceRoot() {
    const trimmed = newRoot.trim();
    if (!trimmed) return;
    if (!roots.includes(trimmed)) {
      setRoots([...roots, trimmed]);
    }
    setNewRoot("");
  }

  function removeWorkspaceRoot(target: string) {
    setRoots(roots.filter((r) => r !== target));
  }

  async function resetDefaultRoots() {
    try {
      const updated = await invoke<string[]>("set_workspace_roots", {
        roots: [],
      });
      setRoots(updated);
      onWorkspacesChanged();
    } catch (e) {
      console.error(e);
    }
  }

  function addOpenBotRoot() {
    const trimmed = newObRoot.trim();
    if (!trimmed) return;
    if (!obRoots.includes(trimmed)) {
      setObRoots([...obRoots, trimmed]);
    }
    setNewObRoot("");
  }

  function removeOpenBotRoot(target: string) {
    setObRoots(obRoots.filter((r) => r !== target));
  }

  function resetOpenBotAuto() {
    setObPath("");
    setObRoots([]);
    setTreatAcp(false);
  }

  async function saveSettings() {
    if (!cfg) return;
    try {
      await invoke("set_ai_settings", { settings: cfg });
      const updatedRoots = await invoke<string[]>("set_workspace_roots", {
        roots,
      });
      setRoots(updatedRoots);
      const updatedOpenBot = await invoke<OpenBotStatus>(
        "set_openbot_settings",
        {
          settings: {
            db_path: obPath.trim() ? obPath.trim() : null,
            automation_roots: obRoots,
            treat_acp_as_automation: treatAcp,
          },
        }
      );
      setObStatus(updatedOpenBot);
      setObRoots(updatedOpenBot.automationRoots);
      setObPath(updatedOpenBot.found ? updatedOpenBot.dbPath : "");
      setTreatAcp(updatedOpenBot.treatAcpAsAutomation);
      // Re-run sync immediately so newly ignored/automation roots are pruned.
      try {
        await invoke("sync_now");
      } catch (e) {
        console.error(e);
      }
      onWorkspacesChanged();
      setSaved(true);
      setTimeout(() => setSaved(false), 1600);
    } catch (e) {
      console.error(e);
    }
  }

  async function testConnection() {
    if (!cfg) return;
    setTesting(true);
    setTestResult("");
    try {
      const res = await invoke<string[]>("list_ai_models", { settings: cfg });
      setModels(res);
      const nextCfg =
        !cfg.model && res.length > 0 ? { ...cfg, model: res[0] } : cfg;
      if (nextCfg !== cfg) {
        setCfg(nextCfg);
      }
      setTestResult(
        `✓ Connected successfully (${res.length} models available)`
      );
    } catch (e) {
      setTestResult(`✗ Connection failed: ${e}`);
    } finally {
      setTesting(false);
    }
  }

  const isWindows = agentStatus?.platform === "windows";
  const isOpenCodeProvider =
    cfg?.provider === "opencode_go" || cfg?.provider === "opencode_console";
  const workspacePlaceholder = isWindows
    ? "e.g. C:\\Users\\you\\Documents\\Projects"
    : "e.g. ~/Git or ~/Projects";
  const tokenFilePlaceholder = isWindows
    ? "%USERPROFILE%\\.config\\breadcrumbs\\gateway_token"
    : "~/.config/breadcrumbs/gateway_token";

  return (
    <div class="px-view">
      <header class="px-header-bar">
        <div>
          <h1 class="px-page-title">Settings</h1>
          <p class="px-page-sub">
            Color themes, connected harnesses, automation roots, Git
            directories and AI inference
          </p>
        </div>
      </header>

      {/* 1. THEME & COLOR PALETTE SELECTOR (ALL 5 THEMES + AUTO) */}
      <section class="px-panel">
        <div class="px-panel-header">
          <span class="px-panel-title">APPEARANCE &amp; COLOR THEME</span>
          <span class="px-count-pill ok">
            {PALETTE_OPTIONS.find((p) => p.id === palette)?.label ?? "Espresso"}
          </span>
        </div>

        <div class="px-theme-grid">
          {PALETTE_OPTIONS.map((opt) => {
            const isActive = palette === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                class={`px-theme-card ${isActive ? "active" : ""}`}
                onClick={() => onSelectPalette(opt.id)}
              >
                <div class="px-theme-card-top">
                  <span class="px-swatch-dots">
                    {opt.swatches.map((hex, idx) => (
                      <i
                        key={idx}
                        class="px-swatch-dot"
                        style={{ background: hex }}
                      />
                    ))}
                  </span>
                  {isActive && <span class="px-count-pill ok">ACTIVE ✓</span>}
                </div>
                <span class="px-theme-name">{opt.label}</span>
                <span class="px-theme-desc">{opt.description}</span>
              </button>
            );
          })}
        </div>
      </section>

      {/* 2. CONNECTED CODING HARNESSES */}
      <section class="px-panel">
        <div class="px-panel-header">
          <span class="px-panel-title">
            CONNECTED HARNESSES (READ-ONLY WATCHERS)
          </span>
          <span class="px-count-pill">4 AGENTS</span>
        </div>

        <div class="px-agent-row">
          <div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                fontWeight: 700,
                fontSize: "13px",
              }}
            >
              <AgentPixelIcon agent="opencode" />
              <span>OpenCode</span>
            </div>
            <span class="px-hint">
              {agentStatus?.opencodePath ||
                "~/.local/share/opencode/opencode.db"}
            </span>
          </div>
          <span
            class={`px-count-pill ${agentStatus?.opencodeFound ? "ok" : ""}`}
          >
            {agentStatus
              ? agentStatus.opencodeFound
                ? `DETECTED · ${agentStatus.opencodeSessions} SESS`
                : "NOT FOUND"
              : "CHECKING..."}
          </span>
        </div>

        <div class="px-agent-row">
          <div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                fontWeight: 700,
                fontSize: "13px",
              }}
            >
              <AgentPixelIcon agent="claude-code" />
              <span>Claude Code</span>
            </div>
            <span class="px-hint">
              {agentStatus?.claudePath || "~/.claude/projects"}
            </span>
          </div>
          <span class={`px-count-pill ${agentStatus?.claudeFound ? "ok" : ""}`}>
            {agentStatus
              ? agentStatus.claudeFound
                ? `DETECTED · ${agentStatus.claudeSessions} SESS`
                : "NOT FOUND"
              : "CHECKING..."}
          </span>
        </div>

        <div class="px-agent-row">
          <div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                fontWeight: 700,
                fontSize: "13px",
              }}
            >
              <AgentPixelIcon agent="pi" />
              <span>Pi Coding Agent (π)</span>
            </div>
            <span class="px-hint">
              {agentStatus?.piPath || "~/.pi/agent/sessions"}
            </span>
          </div>
          <span class={`px-count-pill ${agentStatus?.piFound ? "ok" : ""}`}>
            {agentStatus
              ? agentStatus.piFound
                ? `DETECTED · ${agentStatus.piSessions} SESS`
                : "NOT FOUND"
              : "CHECKING..."}
          </span>
        </div>

        <div class="px-agent-row">
          <div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                fontWeight: 700,
                fontSize: "13px",
              }}
            >
              <AgentPixelIcon agent="agy" />
              <span>AGY (Antigravity IDE &amp; CLI)</span>
            </div>
            <span class="px-hint">
              {agentStatus?.agyPath || "~/.gemini/antigravity"}
            </span>
          </div>
          <span class={`px-count-pill ${agentStatus?.agyFound ? "ok" : ""}`}>
            {agentStatus
              ? agentStatus.agyFound
                ? `DETECTED · ${agentStatus.agySessions} SESS`
                : "NOT FOUND"
              : "CHECKING..."}
          </span>
        </div>
      </section>

      {/* 3. GIT WORKSPACE FOLDERS */}
      <section class="px-panel">
        <div class="px-panel-header">
          <span class="px-panel-title">GIT DIRECTORIES (WORKSPACES)</span>
          <button
            type="button"
            class="px-mini-btn"
            onClick={resetDefaultRoots}
          >
            Restore Defaults
          </button>
        </div>

        <div class="px-roots-wrap">
          {roots.length === 0 ? (
            <span class="px-hint">
              Using default directories detected automatically when saving.
            </span>
          ) : (
            roots.map((r) => (
              <div key={r} class="px-root-chip">
                <code>{r}</code>
                <button
                  type="button"
                  class="px-del-btn"
                  title="Remove directory"
                  onClick={() => removeWorkspaceRoot(r)}
                >
                  ✕
                </button>
              </div>
            ))
          )}
        </div>

        <div class="px-add-row">
          <input
            type="text"
            class="px-input"
            placeholder={workspacePlaceholder}
            value={newRoot}
            onInput={(e) => setNewRoot((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addWorkspaceRoot();
              }
            }}
          />
          <button type="button" class="px-key-btn" onClick={addWorkspaceRoot}>
            + Add Folder
          </button>
        </div>
      </section>

      {/* 4. OPENBOT AUTOMATION LEDGER */}
      <section class="px-panel">
        <div class="px-panel-header">
          <span class="px-panel-title">OPENBOT AUTOMATION</span>
          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <span
              class={`px-count-pill ${obStatus?.schemaOk ? "ok" : ""}`}
            >
              {obStatus
                ? obStatus.schemaOk
                  ? "DETECTED"
                  : "NOT FOUND"
                : "CHECKING..."}
            </span>
            <button
              type="button"
              class="px-mini-btn"
              onClick={resetOpenBotAuto}
            >
              Auto-detect
            </button>
          </div>
        </div>

        <div class="px-form-grid">
          <div class="px-field">
            <label class="px-label">OPENBOT DATABASE (READ-ONLY)</label>
            <input
              type="text"
              class="px-input"
              placeholder={
                obStatus?.defaultPath || "%APPDATA%\\OpenBot\\openbot.db"
              }
              value={obPath}
              onInput={(e) =>
                setObPath((e.target as HTMLInputElement).value)
              }
            />
            <span class="px-hint">
              Leave empty to auto-detect the Electron userData path.
            </span>
          </div>
        </div>

        <div class="px-roots-wrap">
          {obRoots.length === 0 ? (
            <span class="px-hint">
              Using auto-detected automation roots (~/OpenBot).
            </span>
          ) : (
            obRoots.map((r) => (
              <div key={r} class="px-root-chip">
                <code>{r}</code>
                <button
                  type="button"
                  class="px-del-btn"
                  title="Remove automation root"
                  onClick={() => removeOpenBotRoot(r)}
                >
                  ✕
                </button>
              </div>
            ))
          )}
        </div>

        <div class="px-add-row">
          <input
            type="text"
            class="px-input"
            placeholder={
              isWindows
                ? "e.g. C:\\Users\\you\\OpenBot"
                : "e.g. ~/OpenBot"
            }
            value={newObRoot}
            onInput={(e) =>
              setNewObRoot((e.target as HTMLInputElement).value)
            }
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addOpenBotRoot();
              }
            }}
          />
          <button
            type="button"
            class="px-key-btn"
            onClick={addOpenBotRoot}
          >
            + Add Root
          </button>
        </div>

        <label class="px-check-toggle">
          <input
            type="checkbox"
            checked={treatAcp}
            onChange={(e) =>
              setTreatAcp((e.target as HTMLInputElement).checked)
            }
          />
          <span>Treat ACP sessions as automation (fallback)</span>
        </label>

        <span class="px-hint">
          Sessions under these roots are classified as automation and removed
          from the diary. The OpenBot screen reads its ledger directly from
          this database. Path matching is the primary rule; ACP metadata is an
          optional fallback.
        </span>
      </section>

      {/* 5. AI REPORT ENHANCEMENTS */}
      {cfg && (
        <section class="px-panel">
          <div class="px-panel-header">
            <span class="px-panel-title">
              AI REPORT SYNTHESIS (OPENCODE GO / GATEWAY / OLLAMA)
            </span>
            <label class="px-check-toggle">
              <input
                type="checkbox"
                checked={cfg.enabled}
                onChange={(e) =>
                  setCfg({
                    ...cfg,
                    enabled: (e.target as HTMLInputElement).checked,
                  })
                }
              />
              <span>{cfg.enabled ? "ENABLED" : "DISABLED"}</span>
            </label>
          </div>

          {cfg.enabled && (
            <div class="px-form-grid">
              <div class="px-field">
                <label class="px-label">PROVIDER</label>
                <select
                  class="px-input"
                  value={cfg.provider}
                  onChange={(e) =>
                    handleProviderChange((e.target as HTMLSelectElement).value)
                  }
                >
                  <option value="opencode_go">
                    OpenCode Go (Subscription Inference — Multi-Model)
                  </option>
                  <option value="opencode_console">
                    OpenCode Console / Zen (Workspace Credits API)
                  </option>
                  <option value="gateway">
                    Custom AI Gateway (OpenAI-compatible)
                  </option>
                  <option value="ollama">Ollama (Local / Private)</option>
                </select>
              </div>

              <div class="px-field">
                <label class="px-label">
                  {isOpenCodeProvider
                    ? "OPENCODE INFERENCE BASE URL"
                    : cfg.provider === "gateway"
                    ? "GATEWAY ENDPOINT BASE URL"
                    : "OLLAMA URL"}
                </label>
                <input
                  type="text"
                  class="px-input"
                  placeholder={
                    cfg.provider === "gateway"
                      ? "https://gateway.example.com/v1"
                      : PROVIDER_DEFAULT_URLS[cfg.provider] ||
                        "https://opencode.ai/inference/go"
                  }
                  value={cfg.url}
                  onChange={(e) =>
                    setCfg({
                      ...cfg,
                      url: (e.target as HTMLInputElement).value,
                    })
                  }
                />
                {isOpenCodeProvider && (
                  <span class="px-hint">
                    Automatic per-model protocol routing
                    (Chat Completions, Responses, Messages or Gemini) with the{" "}
                    <code>x-opencode-session</code> header.
                  </span>
                )}
              </div>

              {isOpenCodeProvider && (
                <>
                  <div class="px-field">
                    <label class="px-label">AUTHENTICATION</label>
                    <select
                      class="px-input"
                      value={cfg.auth_mode || "api_key"}
                      onChange={(e) =>
                        setCfg({
                          ...cfg,
                          auth_mode: (e.target as HTMLSelectElement).value,
                        })
                      }
                    >
                      <option value="api_key">
                        OpenCode Console API Key (oc_sk_...)
                      </option>
                      <option value="opencode_auto">
                        Auto-Detect Local Key (OPENCODE_API_KEY / auth.json)
                        {agentStatus?.opencodeHasLocalKey
                          ? " — Found ✓"
                          : ""}
                      </option>
                      <option value="token_file">
                        Dynamic Token File
                      </option>
                    </select>
                  </div>

                  {cfg.auth_mode === "token_file" ? (
                    <div class="px-field">
                      <label class="px-label">TOKEN PATH</label>
                      <input
                        type="text"
                        class="px-input"
                        placeholder={tokenFilePlaceholder}
                        value={cfg.token_file || ""}
                        onChange={(e) =>
                          setCfg({
                            ...cfg,
                            token_file: (e.target as HTMLInputElement).value,
                          })
                        }
                      />
                    </div>
                  ) : cfg.auth_mode === "opencode_auto" ? (
                    <span class="px-hint">
                      {agentStatus?.opencodeHasLocalKey
                        ? "✓ Local OpenCode credential detected automatically."
                        : "No OPENCODE_API_KEY or auth.json found — provide an oc_sk_... key or export OPENCODE_API_KEY."}
                    </span>
                  ) : (
                    <div class="px-field">
                      <label class="px-label">OPENCODE API KEY</label>
                      <input
                        type="password"
                        class="px-input"
                        placeholder="oc_sk_..."
                        value={cfg.api_key || ""}
                        onChange={(e) =>
                          setCfg({
                            ...cfg,
                            api_key: (e.target as HTMLInputElement).value,
                          })
                        }
                      />
                    </div>
                  )}
                </>
              )}

              {cfg.provider === "gateway" && (
                <>
                  <div class="px-field">
                    <label class="px-label">AUTHENTICATION</label>
                    <select
                      class="px-input"
                      value={cfg.auth_mode || "token_file"}
                      onChange={(e) =>
                        setCfg({
                          ...cfg,
                          auth_mode: (e.target as HTMLSelectElement).value,
                        })
                      }
                    >
                      <option value="token_file">
                        Dynamic Token File (Rotated by daemon)
                      </option>
                      <option value="api_key">
                        Manual API Key / Bearer Token
                      </option>
                    </select>
                  </div>

                  {cfg.auth_mode !== "api_key" ? (
                    <div class="px-field">
                      <label class="px-label">TOKEN PATH</label>
                      <input
                        type="text"
                        class="px-input"
                        placeholder={tokenFilePlaceholder}
                        value={
                          cfg.token_file || "~/.config/breadcrumbs/gateway_token"
                        }
                        onChange={(e) =>
                          setCfg({
                            ...cfg,
                            token_file: (e.target as HTMLInputElement).value,
                          })
                        }
                      />
                    </div>
                  ) : (
                    <div class="px-field">
                      <label class="px-label">API KEY / BEARER TOKEN</label>
                      <input
                        type="password"
                        class="px-input"
                        placeholder="Paste your gateway key"
                        value={cfg.api_key || ""}
                        onChange={(e) =>
                          setCfg({
                            ...cfg,
                            api_key: (e.target as HTMLInputElement).value,
                          })
                        }
                      />
                    </div>
                  )}
                </>
              )}

              <div class="px-field">
                <label class="px-label">MODEL</label>
                {models.length > 0 ? (
                  <select
                    class="px-input"
                    value={cfg.model}
                    onChange={(e) =>
                      setCfg({
                        ...cfg,
                        model: (e.target as HTMLSelectElement).value,
                      })
                    }
                  >
                    {!models.includes(cfg.model) && cfg.model && (
                      <option value={cfg.model}>{cfg.model}</option>
                    )}
                    <option value="" disabled>
                      Select a model...
                    </option>
                    {models.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    class="px-input"
                    placeholder={
                      isOpenCodeProvider
                        ? "e.g. glm-5.4, kimi-k3.1-pro, claude-haiku-5-5 (click Test Connection)"
                        : "e.g. claude-3-7-sonnet, gpt-4o, llama3.3"
                    }
                    value={cfg.model}
                    onChange={(e) =>
                      setCfg({
                        ...cfg,
                        model: (e.target as HTMLInputElement).value,
                      })
                    }
                  />
                )}
              </div>

              <div class="px-field">
                <label class="px-label">REASONING EFFORT (OPTIONAL)</label>
                <select
                  class="px-input"
                  value={cfg.reasoning || "none"}
                  onChange={(e) =>
                    setCfg({
                      ...cfg,
                      reasoning: (e.target as HTMLSelectElement).value,
                    })
                  }
                >
                  <option value="none">Off</option>
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                  <option value="xhigh">Extra High (xhigh)</option>
                </select>
              </div>

              <div class="px-board-actions">
                <button
                  type="button"
                  class="px-key-btn"
                  onClick={testConnection}
                  disabled={testing}
                >
                  {testing ? "Testing..." : "Test Connection & Load Models"}
                </button>
                {testResult && (
                  <span
                    class="px-hint"
                    style={{
                      color: testResult.startsWith("✓")
                        ? "var(--ok-color)"
                        : "var(--danger-color)",
                    }}
                  >
                    {testResult}
                  </span>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      <div class="px-board-actions">
        <button type="button" class="px-btn-brand" onClick={saveSettings}>
          {saved ? "SAVED ✓" : "SAVE SETTINGS"}
        </button>
      </div>
    </div>
  );
}

export default App;
