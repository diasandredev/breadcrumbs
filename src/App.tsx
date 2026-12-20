import { useEffect, useMemo, useRef, useState } from "preact/hooks";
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
import {
  CommandPalette,
  type PaletteAction,
} from "./components/CommandPalette";
import { ShareReportCardModal } from "./components/ShareReportCardModal";
import type {
  AgentStatus,
  AiSettings,
  Commit,
  GitSettings,
  HarnessFilter,
  OpenBotAgent,
  OpenBotDay,
  OpenBotStatus,
  OpenBotSummary,
  ProjectInfo,
  RangeId,
  RepoGitStatus,
  ReportFormat,
  ReportHistoryItem,
  Session,
  SyncStats,
  Tab,
  TimelineData,
  TodoItem,
} from "./types";
import {
  addDays,
  currentStreak,
  effectiveDeliveryStatus,
  endOfIsoWeek,
  fmtDay,
  fmtDur,
  fmtRelative,
  fmtShortDay,
  fmtTime,
  fmtTok,
  fmtWeekTitle,
  harnessMeta,
  level,
  MONTHS,
  normalizeHarness,
  obTotal,
  parseYmd,
  PROVIDER_DEFAULT_URLS,
  sessionTouchedCode,
  startOfIsoWeek,
  VALID_PALETTES,
  ymd,
} from "./lib/format";
import "./App.css";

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
  const [hiddenProjects, setHiddenProjects] = useState<string[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [syncToast, setSyncToast] = useState<string>("");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [repoStatuses, setRepoStatuses] = useState<
    Record<string, RepoGitStatus>
  >({});
  const [selectedDay, setSelectedDay] = useState<string>(ymd(new Date()));
  const [diaryScope, setDiaryScope] = useState<"day" | "week">("day");
  const [projectFilter, setProjectFilter] = useState<string>("");
  const [harnessFilter, setHarnessFilter] = useState<HarnessFilter>("all");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [showCommits, setShowCommits] = useState<boolean>(true);
  const [showCompactChecklist, setShowCompactChecklist] =
    useState<boolean>(false);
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
      const [d, hidden] = await Promise.all([
        invoke<TimelineData>("get_timeline", { days: 365 }),
        invoke<string[]>("get_hidden_projects").catch(() => [] as string[]),
      ]);
      setData(d);
      setHiddenProjects(hidden);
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

  async function handleSetProjectHidden(projectName: string, hidden: boolean) {
    try {
      const updated = await invoke<string[]>("set_project_hidden", {
        projectName,
        hidden,
      });
      setHiddenProjects(updated);
      if (hidden && projectFilter.toLowerCase() === projectName.toLowerCase()) {
        setProjectFilter("");
      }
    } catch (e) {
      console.error(e);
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

  async function refreshRepoStatuses() {
    try {
      const list = await invoke<RepoGitStatus[]>("get_repo_statuses");
      const map: Record<string, RepoGitStatus> = {};
      for (const st of list) {
        map[st.projectId] = st;
      }
      setRepoStatuses(map);
    } catch (e) {
      console.error(e);
    }
  }

  useEffect(() => {
    load();
    refreshRepoStatuses();
    let unlistenDone: (() => void) | undefined;
    let unlistenStart: (() => void) | undefined;
    listen("sync-started", () => setSyncing(true)).then(
      (fn) => (unlistenStart = fn)
    );
    listen("sync-done", () => {
      setSyncing(false);
      load();
      refreshRepoStatuses();
    }).then((fn) => (unlistenDone = fn));

    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      unlistenDone?.();
      unlistenStart?.();
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  const allSessions = data?.sessions ?? [];
  const allTodos = data?.todos ?? [];
  const allProjects = data?.projects ?? [];
  const standaloneCommits = data?.standaloneCommits ?? [];
  const todayYmd = ymd(new Date());

  const hiddenProjectSet = new Set(hiddenProjects.map((p) => p.toLowerCase()));
  const activeSessions = allSessions.filter(
    (s) => !hiddenProjectSet.has(s.projectName.toLowerCase())
  );
  const activeStandaloneCommits = standaloneCommits.filter(
    (c) => !c.projectName || !hiddenProjectSet.has(c.projectName.toLowerCase())
  );

  const harnessCounts = {
    all: activeSessions.length,
    opencode: activeSessions.filter(
      (s) => normalizeHarness(s.agent) === "opencode"
    ).length,
    "claude-code": activeSessions.filter(
      (s) => normalizeHarness(s.agent) === "claude-code"
    ).length,
    pi: activeSessions.filter((s) => normalizeHarness(s.agent) === "pi").length,
    agy: activeSessions.filter((s) => normalizeHarness(s.agent) === "agy")
      .length,
  };

  const qLower = searchQuery.trim().toLowerCase();
  const visibleSessions = activeSessions.filter((s) => {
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

  const visibleStandaloneCommits = activeStandaloneCommits.filter((c) => {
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
      ...activeSessions.map((s) => s.projectName),
    ])
  )
    .filter((name) => !hiddenProjectSet.has(name.toLowerCase()))
    .sort();

  const totalTokens = visibleSessions.reduce(
    (acc, s) => acc + s.tokensInput + s.tokensOutput,
    0
  );
  const totalCommitsCount =
    visibleStandaloneCommits.length +
    visibleSessions.reduce((acc, s) => acc + s.commits.length, 0);

  const pendingTodosCount = allTodos.filter((t) => t.status === "pending").length;

  const isWeekView = diaryScope === "week";
  const rangeStart = isWeekView ? startOfIsoWeek(selectedDay) : selectedDay;
  const rangeEnd = isWeekView ? endOfIsoWeek(rangeStart) : selectedDay;

  function selectSingleDay(day: string) {
    setDiaryScope("day");
    setSelectedDay(day);
  }

  function selectWeekContaining(day: string) {
    setDiaryScope("week");
    setSelectedDay(startOfIsoWeek(day));
  }

  function stepDiary(dir: -1 | 1) {
    if (diaryScope === "week") {
      setSelectedDay(addDays(rangeStart, dir * 7));
    } else {
      setSelectedDay(addDays(selectedDay, dir));
    }
  }

  // Scoped delivery metrics for the Streak Mug & Header KPIs
  const scopedTodos = allTodos.filter(
    (t) => t.day >= rangeStart && t.day <= rangeEnd && t.status !== "skipped"
  );
  const scopedDoneTodos = scopedTodos.filter((t) => t.status === "done").length;

  const scopedSessions = visibleSessions.filter(
    (s) => s.startedDate <= rangeEnd && s.endedDate >= rangeStart
  );
  const scopedShippedSessions = scopedSessions.filter(
    (s) => effectiveDeliveryStatus(s) === "shipped"
  ).length;

  const dayDeliveredTotal = scopedDoneTodos + scopedShippedSessions;
  const dayTargetTotal = scopedTodos.length + scopedSessions.length;
  const streakFillPct =
    dayTargetTotal > 0
      ? Math.round((dayDeliveredTotal / dayTargetTotal) * 100)
      : allSessions.length > 0
      ? 100
      : 0;

  const recentCutoff = Date.now() - 14 * 86_400_000;
  const linkedSessionIds = new Set(
    allTodos.map((t) => t.linkedSessionId).filter(Boolean) as string[]
  );
  const recentWipSessions = activeSessions.filter((s) => {
    const st = effectiveDeliveryStatus(s);
    return (
      s.endedAtMs >= recentCutoff &&
      st !== "shipped" &&
      st !== "ignored" &&
      !linkedSessionIds.has(s.id) &&
      sessionTouchedCode(s)
    );
  });
  const trackerAttentionCount = pendingTodosCount;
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

        {/* Mechanical Keycap Navigation */}
        <nav class="px-nav">
          <button
            class={`px-nav-btn ${tab === "diary" ? "active" : ""}`}
            onClick={() => setTab("diary")}
          >
            <span>Journal</span>
            <span class="px-count-pill">{activeSessions.length}</span>
          </button>

          <button
            class={`px-nav-btn ${tab === "tracker" ? "active" : ""}`}
            onClick={() => setTab("tracker")}
          >
            <span>Tasks</span>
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
            <span>Projects</span>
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
            <span>Reports</span>
          </button>

          <button
            class={`px-nav-btn ${tab === "settings" ? "active" : ""}`}
            onClick={() => setTab("settings")}
          >
            <span>Settings</span>
          </button>
        </nav>

        {/* Steaming Pixel Espresso Mug & Streak Box */}
        <div class="px-streak-box">
          <div class="px-mug-frame">
            <SteamingCoffeeMug palette={resolvedPalette} />
          </div>
          <div class="px-streak-info">
            <span class="px-streak-val">
              {streak} {streak === 1 ? "DAY" : "DAYS"} STREAK
            </span>
            <span class="px-streak-sub">
              {dayTargetTotal > 0
                ? `${isWeekView ? "Week" : "Day"}: ${dayDeliveredTotal}/${dayTargetTotal} delivered`
                : `${activeSessions.length} local sessions`}
            </span>
            <div class="px-seg-bar">
              <div
                class="px-seg-fill"
                style={{ width: `${Math.min(100, Math.max(8, streakFillPct))}%` }}
              />
            </div>
          </div>
        </div>

        {/* Connected Agents Box */}
        <div class="px-harnesses-card">
          <div class="px-micro-heading">
            <span>CONNECTED AGENTS</span>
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

          <button
            class={`px-sync-btn ${syncToast && !syncing ? "done" : ""}`}
            onClick={sync}
            disabled={syncing}
          >
            {syncing ? (
              <>
                <span class="spin">↻</span>
                <span>SYNCING...</span>
              </>
            ) : syncToast ? (
              <span>{syncToast}</span>
            ) : (
              <>
                <span>↻</span>
                <span>SYNC AGENTS &amp; GIT</span>
              </>
            )}
          </button>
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
                  {qLower ? `Search: "${searchQuery}"` : "Journal"}
                </h1>
                <p class="px-page-sub">
                  {qLower
                    ? "Matching sessions, commits and notes across your history"
                    : isWeekView
                    ? fmtWeekTitle(rangeStart, rangeEnd, todayYmd)
                    : fmtDay(selectedDay)}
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
                  <span class="px-kpi-lbl">
                    {isWeekView ? "Week Delivered" : "Delivered"}
                  </span>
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

            {/* 52-Week Pixel Contribution Heatmap (Pure Annual Pulse) */}
            {!qLower && (
              <HeatmapSection
                counts={countsByDay}
                selectedDay={selectedDay}
                diaryScope={diaryScope}
                rangeStart={rangeStart}
                rangeEnd={rangeEnd}
                todayYmd={todayYmd}
                totalSessions={visibleSessions.length}
                totalCommits={totalCommitsCount}
                repoCount={projectNames.length}
                onSelectDay={selectSingleDay}
              />
            )}

            {/* Unified Journal Command Bar: Row 1 = Period + Agents, Row 2 = Full-width Search + Project */}
            <div class="px-journal-bar">
              <div class="px-journal-row">
                {!qLower && (
                  <div class="px-period-group">
                    <button
                      class="px-key-btn"
                      title={
                        diaryScope === "week" ? "Previous week" : "Previous day"
                      }
                      onClick={() => stepDiary(-1)}
                    >
                      ‹
                    </button>
                    <button
                      class={`px-key-btn ${
                        diaryScope === "day" && selectedDay === todayYmd
                          ? "active"
                          : ""
                      }`}
                      onClick={() => selectSingleDay(todayYmd)}
                    >
                      Today
                    </button>
                    <button
                      class={`px-key-btn ${
                        diaryScope === "day" &&
                        selectedDay === addDays(todayYmd, -1)
                          ? "active"
                          : ""
                      }`}
                      onClick={() => selectSingleDay(addDays(todayYmd, -1))}
                    >
                      Yesterday
                    </button>
                    <button
                      class={`px-key-btn ${
                        diaryScope === "week" &&
                        rangeStart === startOfIsoWeek(todayYmd)
                          ? "active"
                          : ""
                      }`}
                      title="Current week (Mon → Sun)"
                      onClick={() => selectWeekContaining(todayYmd)}
                    >
                      This Week
                    </button>
                    <button
                      class={`px-key-btn ${
                        diaryScope === "week" &&
                        rangeStart === addDays(startOfIsoWeek(todayYmd), -7)
                          ? "active"
                          : ""
                      }`}
                      title="Previous week (Mon → Sun)"
                      onClick={() =>
                        selectWeekContaining(
                          addDays(startOfIsoWeek(todayYmd), -7)
                        )
                      }
                    >
                      Last Week
                    </button>
                    <button
                      class="px-key-btn"
                      title={diaryScope === "week" ? "Next week" : "Next day"}
                      onClick={() => stepDiary(1)}
                    >
                      ›
                    </button>
                  </div>
                )}

                <div class="px-filter-pills" style={{ marginLeft: "auto" }}>
                  <button
                    class={`px-pill-btn ${
                      harnessFilter === "all" ? "active" : ""
                    }`}
                    onClick={() => setHarnessFilter("all")}
                  >
                    All
                  </button>
                  <button
                    class={`px-pill-btn ${
                      harnessFilter === "opencode" ? "active" : ""
                    }`}
                    onClick={() => setHarnessFilter("opencode")}
                    title={`OpenCode (${harnessCounts.opencode})`}
                  >
                    <AgentPixelIcon agent="opencode" />
                    <span>OC</span>
                  </button>
                  <button
                    class={`px-pill-btn ${
                      harnessFilter === "claude-code" ? "active" : ""
                    }`}
                    onClick={() => setHarnessFilter("claude-code")}
                    title={`Claude Code (${harnessCounts["claude-code"]})`}
                  >
                    <AgentPixelIcon agent="claude-code" />
                    <span>CC</span>
                  </button>
                  <button
                    class={`px-pill-btn ${
                      harnessFilter === "pi" ? "active" : ""
                    }`}
                    onClick={() => setHarnessFilter("pi")}
                    title={`Pi (${harnessCounts.pi})`}
                  >
                    <AgentPixelIcon agent="pi" />
                    <span>Pi</span>
                  </button>
                  <button
                    class={`px-pill-btn ${
                      harnessFilter === "agy" ? "active" : ""
                    }`}
                    onClick={() => setHarnessFilter("agy")}
                    title={`AGY (${harnessCounts.agy})`}
                  >
                    <AgentPixelIcon agent="agy" />
                    <span>AGY</span>
                  </button>
                </div>
              </div>

              <div class="px-journal-search-row">
                <div class="px-search-wrap" style={{ flex: 1, minWidth: 0 }}>
                  <input
                    ref={searchRef}
                    type="text"
                    class="px-search-input"
                    style={{ width: "100%" }}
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
            </div>

            {!qLower ? (
              /* 2-Column Split on wide screens (>= 1280px); Full-width Timeline + optional Checklist toggle on compact windows */
              <div
                class={`px-split-workspace ${
                  showCompactChecklist ? "show-compact-checklist" : ""
                }`}
              >
                <div class="px-checklist-slot">
                  <DayChecklistPanel
                    rangeStart={rangeStart}
                    rangeEnd={rangeEnd}
                    isWeekView={isWeekView}
                    todayYmd={todayYmd}
                    todos={allTodos}
                    projects={projectNames}
                    defaultProject={projectFilter}
                    recentWipSessions={recentWipSessions}
                    onSelectProject={setProjectFilter}
                    onOpenTracker={() => setTab("tracker")}
                    onChanged={load}
                  />
                </div>

                <DayTimelinePanel
                  rangeStart={rangeStart}
                  rangeEnd={rangeEnd}
                  isWeekView={isWeekView}
                  sessions={visibleSessions}
                  standaloneCommits={visibleStandaloneCommits}
                  showCommits={showCommits}
                  showCompactChecklist={showCompactChecklist}
                  pendingChecklistCount={
                    scopedTodos.filter((t) => t.status === "pending").length
                  }
                  onToggleCompactChecklist={() =>
                    setShowCompactChecklist(!showCompactChecklist)
                  }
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
            sessions={activeSessions}
            projects={projectNames}
            todayYmd={todayYmd}
            onChanged={load}
            onJumpToDay={(d) => {
              selectSingleDay(d);
              setTab("diary");
            }}
          />
        )}

        {tab === "projects" && (
          <ProjectsAndHarnessesView
            sessions={allSessions}
            projects={allProjects}
            repoStatuses={repoStatuses}
            standaloneCommits={standaloneCommits}
            todos={allTodos}
            hiddenProjects={hiddenProjects}
            onSetProjectHidden={handleSetProjectHidden}
            onWorkspacesChanged={() => {
              load();
              refreshRepoStatuses();
            }}
            onSelectProject={(p) => {
              setProjectFilter(p);
              setTab("diary");
            }}
          />
        )}

        {tab === "openbot" && (
          <OpenBotView onOpenSettings={() => setTab("settings")} />
        )}

        {tab === "reports" && (
          <ReportsStudio sessions={activeSessions} projects={projectNames} />
        )}

        {tab === "settings" && (
          <SettingsView
            palette={palette}
            onSelectPalette={setPalette}
            onWorkspacesChanged={() => {
              load();
              refreshRepoStatuses();
            }}
          />
        )}
      </main>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        actions={useMemo<PaletteAction[]>(() => {
          const base: PaletteAction[] = [
            {
              id: "nav-diary",
              group: "Navigate",
              label: "Journal",
              hint: "Timeline & Heatmap",
              run: () => setTab("diary"),
            },
            {
              id: "nav-tracker",
              group: "Navigate",
              label: "Tasks & AI Triage",
              run: () => setTab("tracker"),
            },
            {
              id: "nav-projects",
              group: "Navigate",
              label: "Projects & Repos",
              hint: "Live Git status",
              run: () => setTab("projects"),
            },
            {
              id: "nav-openbot",
              group: "Navigate",
              label: "OpenBot Ledger",
              run: () => setTab("openbot"),
            },
            {
              id: "nav-reports",
              group: "Navigate",
              label: "Reports Studio",
              hint: "Standup / History / Share Card",
              run: () => setTab("reports"),
            },
            {
              id: "nav-settings",
              group: "Navigate",
              label: "Settings",
              run: () => setTab("settings"),
            },
            {
              id: "act-search",
              group: "Action",
              label: "Focus Diary Search",
              run: () => {
                setTab("diary");
                setTimeout(() => searchRef.current?.focus(), 30);
              },
            },
            {
              id: "act-sync",
              group: "Action",
              label: "Sync All Harnesses & Git",
              run: () => {
                sync();
                refreshRepoStatuses();
              },
            },
            {
              id: "act-backup",
              group: "Action",
              label: "Backup diary.db (SQLite VACUUM INTO)",
              run: () => {
                invoke<string>("backup_diary_db")
                  .then((path) => {
                    setSyncToast(`✓ Backup saved`);
                    console.info("Backup saved:", path);
                    setTimeout(() => setSyncToast(""), 3200);
                  })
                  .catch((e) => console.error(e));
              },
            },
          ];
          const projActions: PaletteAction[] = projectNames
            .slice(0, 12)
            .map((name) => ({
              id: `proj-${name}`,
              group: "Project",
              label: name,
              hint: "Filter Journal",
              run: () => {
                setProjectFilter(name);
                setTab("diary");
              },
            }));
          return [...base, ...projActions];
        }, [projectNames, sync])}
      />
    </div>
  );
}

// ============================================================================
// Component: 52-Week Pixel Contribution Heatmap
// ============================================================================
function HeatmapSection({
  counts,
  selectedDay,
  diaryScope,
  rangeStart,
  rangeEnd,
  todayYmd,
  totalSessions,
  totalCommits,
  repoCount,
  onSelectDay,
}: {
  counts: Record<string, number>;
  selectedDay: string;
  diaryScope: "day" | "week";
  rangeStart: string;
  rangeEnd: string;
  todayYmd: string;
  totalSessions: number;
  totalCommits: number;
  repoCount: number;
  onSelectDay: (d: string) => void;
}): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState<{ ds: string; n: number } | null>(null);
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
  const rawMonthLabels = weeks.map((days) => {
    const dt = parseYmd(days[0].ds);
    const m = dt.getMonth();
    if (m !== prevM) {
      const isNewYear = prevM !== -1 && m === 0;
      prevM = m;
      return isNewYear ? `${MONTHS[m]} '${String(dt.getFullYear()).slice(-2)}` : MONTHS[m];
    }
    return "";
  });
  // Avoid colliding month labels when the first week is right before a month boundary
  const monthLabels = rawMonthLabels.map((lbl, i) => {
    if (i === 0 && (rawMonthLabels[1] || rawMonthLabels[2])) return "";
    return lbl;
  });

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollLeft = scrollRef.current.scrollWidth;
    }
  }, []);

  return (
    <section class="px-heatmap-strip">
      <div class="px-heatmap-top">
        <div class="px-heatmap-title-row">
          <strong>52-Week Activity</strong>
          {hovered ? (
            <span class="px-heat-hover-pill">
              {fmtDay(hovered.ds)} · {hovered.n} item{hovered.n === 1 ? "" : "s"}
            </span>
          ) : (
            <span>
              · {totalSessions} sessions + {totalCommits} commits across{" "}
              {repoCount} repos
            </span>
          )}
        </div>

        <div class="px-heat-legend" title="Daily intensity">
          <span>Less</span>
          <i class="px-heat-cell" style={{ cursor: "default" }} />
          <i class="px-heat-cell l1" style={{ cursor: "default" }} />
          <i class="px-heat-cell l2" style={{ cursor: "default" }} />
          <i class="px-heat-cell l3" style={{ cursor: "default" }} />
          <i class="px-heat-cell l4" style={{ cursor: "default" }} />
          <span>More</span>
        </div>
      </div>

      <div
        class="px-heat-scroll"
        ref={scrollRef}
        onMouseLeave={() => setHovered(null)}
      >
        <div class="px-heat-inner">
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
                    const isSel =
                      diaryScope === "day" && d.ds === selectedDay;
                    const isInRange =
                      diaryScope === "week" &&
                      d.ds >= rangeStart &&
                      d.ds <= rangeEnd;
                    const isToday = d.ds === todayYmd;
                    return (
                      <button
                        key={d.ds}
                        disabled={d.future}
                        class={`px-heat-cell ${lv ? `l${lv}` : ""} ${
                          isSel ? "sel" : ""
                        } ${isInRange ? "in-range" : ""} ${
                          isToday ? "today" : ""
                        } ${d.future ? "future" : ""}`}
                        aria-label={`${fmtDay(d.ds)} — ${d.n} item(s)`}
                        onMouseEnter={() =>
                          !d.future && setHovered({ ds: d.ds, n: d.n })
                        }
                        onClick={() => onSelectDay(d.ds)}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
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
  rangeStart,
  rangeEnd,
  isWeekView,
  todayYmd,
  todos,
  projects,
  defaultProject,
  recentWipSessions,
  onSelectProject,
  onOpenTracker,
  onChanged,
}: {
  rangeStart: string;
  rangeEnd: string;
  isWeekView: boolean;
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

  const includesToday = todayYmd >= rangeStart && todayYmd <= rangeEnd;
  const addTargetDay = includesToday ? todayYmd : rangeStart;

  const dayTodos = todos.filter(
    (t) => t.day >= rangeStart && t.day <= rangeEnd && t.status !== "skipped"
  );
  const pendingDayCount = dayTodos.filter((t) => t.status === "pending").length;
  const overdueTodos = includesToday
    ? todos.filter((t) => t.status === "pending" && t.day < rangeStart)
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
        day: addTargetDay,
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
        <span class="px-panel-title">CHECKLIST · TASKS</span>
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
          <strong>{isWeekView ? "NO TASKS THIS WEEK" : "NO TASKS ON THIS DAY"}</strong>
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
                      {isWeekView && (
                        <span class="px-metric">{fmtShortDay(t.day)}</span>
                      )}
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
  rangeStart,
  rangeEnd,
  isWeekView,
  sessions,
  standaloneCommits,
  showCommits,
  showCompactChecklist,
  pendingChecklistCount,
  onToggleCompactChecklist,
  onToggleCommits,
  onChanged,
  onSelectProject,
}: {
  rangeStart: string;
  rangeEnd: string;
  isWeekView: boolean;
  sessions: Session[];
  standaloneCommits: Commit[];
  showCommits: boolean;
  showCompactChecklist: boolean;
  pendingChecklistCount: number;
  onToggleCompactChecklist: () => void;
  onToggleCommits: () => void;
  onChanged: () => void;
  onSelectProject: (p: string) => void;
}): JSX.Element {
  const [expandAll, setExpandAll] = useState(false);

  const daySessions = sessions.filter(
    (s) => s.startedDate <= rangeEnd && s.endedDate >= rangeStart
  );

  const dayCommits = standaloneCommits.filter((c) => {
    const cd = ymd(new Date(c.committedAtMs));
    return cd >= rangeStart && cd <= rangeEnd;
  });

  return (
    <section class="px-panel">
      <div class="px-panel-header">
        <span class="px-panel-title">
          TIMELINE · SESSIONS ({daySessions.length}) &amp; COMMITS
        </span>
        <div class="px-board-actions">
          <button
            type="button"
            class={`px-key-btn px-compact-checklist-btn ${
              showCompactChecklist ? "active" : ""
            }`}
            onClick={onToggleCompactChecklist}
          >
            Tasks{pendingChecklistCount > 0 ? ` (${pendingChecklistCount})` : ""}
          </button>
          {daySessions.length > 0 && (
            <button
              type="button"
              class="px-key-btn"
              onClick={() => setExpandAll(!expandAll)}
            >
              {expandAll ? "Collapse all" : "Expand all"}
            </button>
          )}
          <button
            type="button"
            class={`px-key-btn ${showCommits ? "active" : ""}`}
            onClick={onToggleCommits}
          >
            Commits: {showCommits ? "ON" : "OFF"}
          </button>
        </div>
      </div>

      {daySessions.length === 0 && (!showCommits || dayCommits.length === 0) ? (
        <div class="px-empty-box">
          <strong>{isWeekView ? "QUIET WEEK" : "QUIET DAY"}</strong>
          No sessions (OpenCode, Claude Code, Pi or AGY) or standalone commits
          recorded{" "}
          {isWeekView
            ? `between ${fmtShortDay(rangeStart)} and ${fmtShortDay(rangeEnd)}.`
            : `on ${fmtDay(rangeStart)}.`}
        </div>
      ) : (
        <div class="px-sessions-list">
          {daySessions.map((s) => (
            <PixelSessionCard
              key={s.id}
              session={s}
              currentDay={isWeekView ? s.endedDate : rangeStart}
              showDateBadge={isWeekView}
              forceExpanded={expandAll}
              onChanged={onChanged}
              onSelectProject={onSelectProject}
            />
          ))}

          {showCommits &&
            dayCommits.map((c) => (
              <div key={c.hash} class="px-standalone-commit">
                <div class="px-commit-row">
                  <span>
                    {isWeekView
                      ? `${fmtShortDay(ymd(new Date(c.committedAtMs)))} · ${fmtTime(
                          c.committedAtMs
                        )}`
                      : fmtTime(c.committedAtMs)}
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
  forceExpanded = false,
  onChanged,
  onSelectProject,
}: {
  session: Session;
  currentDay: string;
  showDateBadge?: boolean;
  forceExpanded?: boolean;
  onChanged: () => void;
  onSelectProject: (p: string) => void;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const [editingNote, setEditingNote] = useState(false);
  const [noteText, setNoteText] = useState(s.note || "");
  const [savingNote, setSavingNote] = useState(false);
  const [taskCreated, setTaskCreated] = useState(false);

  useEffect(() => {
    setExpanded(forceExpanded);
  }, [forceExpanded]);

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

  async function setDelivery(
    nextStatus: "shipped" | "wip" | "blocked" | "ignored"
  ) {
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

  const statusLabel =
    effStatus === "shipped"
      ? "✓ SHIPPED"
      : effStatus === "blocked"
      ? "⚠ BLOCKED"
      : effStatus === "ignored"
      ? "IGNORED"
      : "⏳ WIP";

  return (
    <article
      class={`px-session-card ${expanded ? "expanded" : "compact"} ${
        effStatus === "ignored" ? "ignored" : ""
      }`}
    >
      {/* Compact Scannable Summary Row (Click anywhere to toggle details) */}
      <div
        class="px-sess-summary"
        onClick={() => setExpanded(!expanded)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setExpanded(!expanded);
          }
        }}
      >
        <div class="px-sess-summary-left">
          <AgentPixelIcon agent={h.key} />
          <span
            class="px-proj-tag"
            onClick={(e) => {
              e.stopPropagation();
              onSelectProject(s.projectName);
            }}
            title={`Filter by ${s.projectName}`}
          >
            {s.projectName}
          </span>
          {showDateBadge && (
            <span class="px-sess-mini-meta">{fmtShortDay(s.endedDate)}</span>
          )}
          <span class="px-sess-summary-title">{s.title}</span>
          {s.note && (
            <span class="px-sess-mini-meta" title={s.note}>
              📌
            </span>
          )}
        </div>

        <div class="px-sess-summary-right">
          <span class="px-sess-mini-meta">
            {fmtTime(s.endedAtMs)} · {fmtDur(s.endedAtMs - s.startedAtMs)}
            {s.commits.length > 0
              ? ` · ${s.commits.length}c`
              : s.filesChanged > 0
              ? ` · ${s.filesChanged}f`
              : ""}
          </span>
          <span class={`px-status-btn ${effStatus} active`}>{statusLabel}</span>
          <span class="px-sess-chevron">{expanded ? "▾" : "▸"}</span>
        </div>
      </div>

      {/* Expandable Details Drawer */}
      {expanded && (
        <div class="px-sess-details">
          <div class="px-sess-top">
            <div class="px-sess-badges">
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
                  class={`px-status-btn wip ${
                    effStatus === "wip" ? "active" : ""
                  }`}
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
                <button
                  type="button"
                  class={`px-status-btn ignored ${
                    effStatus === "ignored" ? "active" : ""
                  }`}
                  onClick={() => setDelivery("ignored")}
                  title="Mark as non-deliverable / ignore in triage"
                >
                  IGNORE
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
                {s.tokensReasoning > 0
                  ? ` (+${fmtTok(s.tokensReasoning)} cache)`
                  : ""}
              </span>
            )}
            {s.additions + s.deletions > 0 ? (
              <span class="px-metric">
                <span class="px-diff-add">+{s.additions}</span> /{" "}
                <span class="px-diff-del">−{s.deletions}</span> ·{" "}
                {s.filesChanged} files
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
                onInput={(e) =>
                  setNoteText((e.target as HTMLTextAreaElement).value)
                }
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
        </div>
      )}
    </article>
  );
}

// ============================================================================
// Tab 2: AccomplishmentTrackerView (Focused Task List + AI Triage Inbox)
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
  const [listFilter, setListFilter] = useState<"pending" | "done" | "all">(
    "pending"
  );
  const [projFilter, setProjFilter] = useState("");
  const [showZeroEditChats, setShowZeroEditChats] = useState(false);

  const visibleTodosBase = todos.filter(
    (t) =>
      t.status !== "skipped" &&
      (!projFilter || t.projectName === projFilter)
  );
  const pendingTodos = visibleTodosBase
    .filter((t) => t.status === "pending")
    .sort((a, b) => {
      const aPri = a.priority === "high" ? 0 : 1;
      const bPri = b.priority === "high" ? 0 : 1;
      if (aPri !== bPri) return aPri - bPri;
      return a.day.localeCompare(b.day);
    });
  const doneTodos = visibleTodosBase
    .filter((t) => t.status === "done")
    .sort((a, b) => (b.completedAtMs || b.createdAtMs) - (a.completedAtMs || a.createdAtMs));

  const overdueCount = todos.filter(
    (t) => t.status === "pending" && t.day < todayYmd
  ).length;

  const displayedTodos =
    listFilter === "pending"
      ? pendingTodos
      : listFilter === "done"
      ? doneTodos
      : [...pendingTodos, ...doneTodos];

  const linkedSessionIds = new Set(
    todos.map((t) => t.linkedSessionId).filter(Boolean) as string[]
  );
  const recentCutoff = Date.now() - 14 * 86_400_000;

  const allUncommittedRecent = sessions.filter((s) => {
    const st = effectiveDeliveryStatus(s);
    return (
      s.endedAtMs >= recentCutoff &&
      st !== "shipped" &&
      st !== "ignored" &&
      !linkedSessionIds.has(s.id) &&
      (!projFilter || s.projectName === projFilter)
    );
  });

  const triageSessions = showZeroEditChats
    ? allUncommittedRecent
    : allUncommittedRecent.filter(sessionTouchedCode);

  const hiddenZeroEditCount =
    allUncommittedRecent.length - allUncommittedRecent.filter(sessionTouchedCode).length;

  const totalTracked = pendingTodos.length + doneTodos.length;
  const donePct =
    totalTracked > 0 ? Math.round((doneTodos.length / totalTracked) * 100) : 100;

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
    setListFilter("pending");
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

  async function setSessionDelivery(
    sessionId: string,
    status: "shipped" | "ignored"
  ) {
    await invoke("set_session_status", { sessionId, status });
    onChanged();
  }

  async function promoteSessionToTodo(s: Session) {
    await invoke("add_todo", {
      day: todayYmd,
      title: s.title,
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
          <h1 class="px-page-title">Tasks</h1>
          <p class="px-page-sub">
            Deliverables and optional AI triage
          </p>
        </div>

        <div class="px-kpi-row">
          <div class="px-kpi-box">
            <span class="px-kpi-val">{pendingTodos.length}</span>
            <span class="px-kpi-lbl">Pending</span>
          </div>
          <div class="px-kpi-box">
            <span class="px-kpi-val">{doneTodos.length}</span>
            <span class="px-kpi-lbl">Completed</span>
          </div>
          <div class="px-kpi-box">
            <span class="px-kpi-val">{donePct}%</span>
            <span class="px-kpi-lbl">Completion</span>
          </div>
          {overdueCount > 0 && (
            <button type="button" class="px-btn-brand" onClick={carryOverAll}>
              ↷ MOVE {overdueCount} OVERDUE TO TODAY
            </button>
          )}
        </div>
      </header>

      {/* Focused 2-Column Layout: Left = My Tasks, Right = Optional AI Triage Inbox */}
      <div class="px-tasks-layout">
        {/* PRIMARY: MY TASKS */}
        <section class="px-panel">
          <div class="px-panel-header">
            <span class="px-panel-title">MY TASKS</span>
            <div class="px-filter-pills">
              <button
                type="button"
                class={`px-key-btn ${listFilter === "pending" ? "active" : ""}`}
                onClick={() => setListFilter("pending")}
              >
                Pending ({pendingTodos.length})
              </button>
              <button
                type="button"
                class={`px-key-btn ${listFilter === "done" ? "active" : ""}`}
                onClick={() => setListFilter("done")}
              >
                Done ({doneTodos.length})
              </button>
              <button
                type="button"
                class={`px-key-btn ${listFilter === "all" ? "active" : ""}`}
                onClick={() => setListFilter("all")}
              >
                All ({totalTracked})
              </button>
              <select
                class="px-select"
                value={projFilter}
                onChange={(e) =>
                  setProjFilter((e.target as HTMLSelectElement).value)
                }
              >
                <option value="">All Projects</option>
                {projects.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <form
            class="px-add-row"
            style={{ flexWrap: "wrap", marginBottom: "14px" }}
            onSubmit={addTask}
          >
            <input
              type="text"
              class="px-add-input"
              style={{ minWidth: "220px" }}
              placeholder="+ Add a concrete task or deliverable..."
              value={title}
              onInput={(e) => setTitle((e.target as HTMLInputElement).value)}
            />
            <select
              class="px-select"
              value={project}
              onChange={(e) =>
                setProject((e.target as HTMLSelectElement).value)
              }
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

          {displayedTodos.length === 0 ? (
            <div class="px-empty-box">
              <strong>
                {listFilter === "pending"
                  ? "ALL CLEAR — NO PENDING TASKS"
                  : "NO TASKS MATCHING THIS FILTER"}
              </strong>
              Add a task above, or promote a code session from the AI Triage
              panel on the right.
            </div>
          ) : (
            <div class="px-todo-list">
              {displayedTodos.map((t) => {
                const isDone = t.status === "done";
                const isOverdue = !isDone && t.day < todayYmd;
                const isToday = t.day === todayYmd;
                return (
                  <div
                    key={t.id}
                    class={`px-todo-item ${isDone ? "done" : ""}`}
                  >
                    <div
                      class="px-todo-left"
                      onClick={() =>
                        setTodoStatus(t.id, isDone ? "pending" : "done")
                      }
                    >
                      <button
                        type="button"
                        class="px-checkbox"
                        aria-label="Toggle task"
                      >
                        {isDone ? "✓" : ""}
                      </button>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div class="px-todo-text">{t.title}</div>
                        <div class="px-todo-meta">
                          {t.projectName && (
                            <span class="px-proj-tag">{t.projectName}</span>
                          )}
                          {t.priority === "high" && !isDone && (
                            <span class="px-prio-tag">HIGH</span>
                          )}
                          <span
                            style={{
                              cursor: "pointer",
                              color: isOverdue
                                ? "var(--wip-color)"
                                : isToday && !isDone
                                ? "var(--brand-primary)"
                                : "var(--text-muted)",
                            }}
                            onClick={(e) => {
                              e.stopPropagation();
                              onJumpToDay(t.day);
                            }}
                            title="Open this day in Journal"
                          >
                            {isOverdue
                              ? `Overdue · ${fmtShortDay(t.day)}`
                              : isToday
                              ? "Today"
                              : fmtShortDay(t.day)}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div class="px-board-actions">
                      {!isDone && (
                        <button
                          type="button"
                          class="px-mini-btn"
                          onClick={() => setTodoStatus(t.id, "skipped")}
                          title="Skip task"
                        >
                          Skip
                        </button>
                      )}
                      <button
                        type="button"
                        class="px-del-btn"
                        title="Delete task"
                        onClick={() => deleteTodo(t.id)}
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* SECONDARY: AI TRIAGE INBOX (CODE EDITS WITHOUT COMMIT) */}
        <aside class="px-panel">
          <div class="px-panel-header">
            <span class="px-panel-title">AI TRIAGE INBOX</span>
            <span class="px-count-pill">{triageSessions.length}</span>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
              minHeight: "33px",
              marginBottom: "14px",
            }}
          >
            <span class="px-hint">
              {showZeroEditChats
                ? "All uncommitted sessions (14d)"
                : "Code edits without commit (14d)"}
            </span>
            {hiddenZeroEditCount > 0 && (
              <button
                type="button"
                class={`px-mini-btn ${showZeroEditChats ? "active" : ""}`}
                onClick={() => setShowZeroEditChats(!showZeroEditChats)}
                title="Toggle sessions that did not edit any files"
              >
                {showZeroEditChats
                  ? "Hide chat-only"
                  : `+${hiddenZeroEditCount} chat-only`}
              </button>
            )}
          </div>

          {triageSessions.length === 0 ? (
            <div class="px-empty-box">
              <strong>INBOX CLEAN ✓</strong>
              {hiddenZeroEditCount > 0
                ? `No uncommitted code sessions. ${hiddenZeroEditCount} chat-only session(s) auto-filtered.`
                : "No uncommitted AI work waiting for triage."}
            </div>
          ) : (
            <div class="px-todo-list">
              {triageSessions.slice(0, 15).map((s) => {
                const h = harnessMeta(s.agent);
                const touched = sessionTouchedCode(s);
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
                        title="Open in Journal"
                      >
                        {fmtShortDay(s.endedDate)}
                      </span>
                    </div>

                    <div class="px-todo-text">{s.title}</div>

                    <div class="px-todo-meta" style={{ marginTop: 0 }}>
                      {touched ? (
                        <span>
                          {s.additions + s.deletions > 0
                            ? `+${s.additions} / −${s.deletions} · `
                            : ""}
                          {s.filesChanged} file{s.filesChanged === 1 ? "" : "s"}
                        </span>
                      ) : (
                        <span>Chat only · 0 files edited</span>
                      )}
                    </div>

                    <div class="px-board-actions">
                      <button
                        type="button"
                        class="px-btn-brand"
                        onClick={() => promoteSessionToTodo(s)}
                      >
                        + TRACK TASK
                      </button>
                      <button
                        type="button"
                        class="px-mini-btn"
                        onClick={() => setSessionDelivery(s.id, "shipped")}
                        title="Mark as already done/shipped"
                      >
                        ✓ Shipped
                      </button>
                      <button
                        type="button"
                        class="px-del-btn"
                        style={{ marginLeft: "auto" }}
                        onClick={() => setSessionDelivery(s.id, "ignored")}
                        title="Not a task — dismiss permanently"
                      >
                        Ignore ✕
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </aside>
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
  repoStatuses,
  standaloneCommits,
  todos,
  hiddenProjects,
  onSetProjectHidden,
  onWorkspacesChanged,
  onSelectProject,
}: {
  sessions: Session[];
  projects: ProjectInfo[];
  repoStatuses: Record<string, RepoGitStatus>;
  standaloneCommits: Commit[];
  todos: TodoItem[];
  hiddenProjects: string[];
  onSetProjectHidden: (projectName: string, hidden: boolean) => void;
  onWorkspacesChanged: () => void;
  onSelectProject: (p: string) => void;
}): JSX.Element {
  const [healthFilter, setHealthFilter] = useState<
    "all" | "active" | "wip" | "dormant" | "hidden"
  >("all");
  const [repoSearch, setRepoSearch] = useState("");
  const [confirmingHide, setConfirmingHide] = useState<string | null>(null);
  const [showAddDrawer, setShowAddDrawer] = useState(false);
  const [newFolderPath, setNewFolderPath] = useState("");
  const [addingFolder, setAddingFolder] = useState(false);
  const [addFolderMsg, setAddFolderMsg] = useState("");

  const hiddenSet = new Set(hiddenProjects.map((p) => p.toLowerCase()));
  const visibleSessionsForStats = sessions.filter(
    (s) => !hiddenSet.has(s.projectName.toLowerCase())
  );

  async function handleAddFolder(e: Event) {
    e.preventDefault();
    const trimmed = newFolderPath.trim();
    if (!trimmed || addingFolder) return;
    setAddingFolder(true);
    setAddFolderMsg("");
    try {
      const current = await invoke<string[]>("get_workspace_roots");
      const next = current.includes(trimmed) ? current : [...current, trimmed];
      await invoke<string[]>("set_workspace_roots", { roots: next });
      setNewFolderPath("");
      setAddFolderMsg("✓ Workspace folder added & scanned");
      onWorkspacesChanged();
      setTimeout(() => setAddFolderMsg(""), 2500);
    } catch (err) {
      setAddFolderMsg(`✗ ${err}`);
    } finally {
      setAddingFolder(false);
    }
  }

  const harnesses: ("opencode" | "claude-code" | "pi" | "agy")[] = [
    "opencode",
    "claude-code",
    "pi",
    "agy",
  ];

  const harnessStats = harnesses.map((hk) => {
    const list = visibleSessionsForStats.filter(
      (s) => normalizeHarness(s.agent) === hk
    );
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

  const totalSess = Math.max(1, visibleSessionsForStats.length);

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
      const isHidden = hiddenSet.has(p.name.toLowerCase());
      return { ...p, health, isHidden };
    })
    .sort((a, b) => b.lastActiveMs - a.lastActiveMs);

  const nonHiddenProjects = enrichedProjects.filter((p) => !p.isHidden);
  const hiddenList = enrichedProjects.filter((p) => p.isHidden);

  const repoQ = repoSearch.trim().toLowerCase();
  const visibleProjects = (
    healthFilter === "hidden"
      ? hiddenList
      : nonHiddenProjects.filter(
          (p) => healthFilter === "all" || p.health === healthFilter
        )
  ).filter(
    (p) =>
      !repoQ ||
      p.name.toLowerCase().includes(repoQ) ||
      p.path.toLowerCase().includes(repoQ)
  );

  const counts = {
    all: nonHiddenProjects.length,
    active: nonHiddenProjects.filter((p) => p.health === "active").length,
    wip: nonHiddenProjects.filter((p) => p.health === "wip").length,
    dormant: nonHiddenProjects.filter((p) => p.health === "dormant").length,
    hidden: hiddenList.length,
  };

  return (
    <div class="px-view">
      <header class="px-header-bar">
        <div>
          <h1 class="px-page-title">Projects</h1>
          <p class="px-page-sub">
            Repositories and activity across your 4 coding agents
          </p>
        </div>

        <div class="px-board-actions">
          <button
            type="button"
            class={`px-btn-brand ${showAddDrawer ? "active" : ""}`}
            onClick={() => setShowAddDrawer(!showAddDrawer)}
          >
            {showAddDrawer ? "CLOSE" : "+ ADD PROJECT"}
          </button>
        </div>
      </header>

      {showAddDrawer && (
        <section class="px-panel">
          <div class="px-panel-header">
            <span class="px-panel-title">ADD OR RESTORE PROJECT</span>
            <span class="px-hint">
              Scan a new folder or restore previously hidden projects
            </span>
          </div>

          <form class="px-add-row" onSubmit={handleAddFolder}>
            <input
              type="text"
              class="px-add-input"
              placeholder="Paste a repository or workspace folder path (e.g. C:\Users\andre\Documents\Projects)"
              value={newFolderPath}
              onInput={(e) =>
                setNewFolderPath((e.target as HTMLInputElement).value)
              }
            />
            <button
              type="submit"
              class="px-btn-brand"
              disabled={addingFolder}
            >
              {addingFolder ? "SCANNING..." : "+ ADD FOLDER"}
            </button>
          </form>
          {addFolderMsg && (
            <div class="px-hint" style={{ marginTop: "6px" }}>
              {addFolderMsg}
            </div>
          )}

          {hiddenList.length > 0 && (
            <div style={{ marginTop: "12px" }}>
              <div class="px-micro-heading" style={{ marginBottom: "6px" }}>
                <span>HIDDEN PROJECTS ({hiddenList.length}) — CLICK TO RESTORE</span>
              </div>
              <div class="px-filter-pills">
                {hiddenList.map((hp) => (
                  <button
                    key={hp.name}
                    type="button"
                    class="px-pill-btn"
                    onClick={() => onSetProjectHidden(hp.name, false)}
                  >
                    <span>+ {hp.name}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      <section class="px-panel">
        <div class="px-panel-header">
          <span class="px-panel-title">DISTRIBUTION BY HARNESS</span>
          <span class="px-count-pill">
            {visibleSessionsForStats.length} SESSIONS
          </span>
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

      <div class="px-filter-bar">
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
            ⏳ WIP ({counts.wip})
          </button>
          <button
            class={`px-pill-btn ${healthFilter === "dormant" ? "active" : ""}`}
            onClick={() => setHealthFilter("dormant")}
          >
            ○ Dormant ({counts.dormant})
          </button>
          {counts.hidden > 0 && (
            <button
              class={`px-pill-btn ${healthFilter === "hidden" ? "active" : ""}`}
              onClick={() => setHealthFilter("hidden")}
            >
              Hidden ({counts.hidden})
            </button>
          )}
        </div>

        <div class="px-search-wrap">
          <input
            type="text"
            class="px-search-input"
            style={{ width: "220px" }}
            placeholder="Filter projects..."
            value={repoSearch}
            onInput={(e) =>
              setRepoSearch((e.target as HTMLInputElement).value)
            }
          />
          {repoSearch && (
            <button
              type="button"
              class="px-search-clear"
              onClick={() => setRepoSearch("")}
              title="Clear"
            >
              ✕
            </button>
          )}
        </div>
      </div>

      <section class="px-panel px-repos-panel">
        <div class="px-repos-head">
          <span>PROJECT</span>
          <span>STATUS</span>
          <span>AGENTS</span>
          <span class="px-col-right">ACTIVITY</span>
          <span class="px-col-right">LAST ACTIVE</span>
          <span class="px-col-right">ACTION</span>
        </div>

        {visibleProjects.length === 0 ? (
          <div class="px-empty-box" style={{ margin: "12px" }}>
            <strong>NO PROJECTS FOUND</strong>
            Try switching filters or clearing your search query.
          </div>
        ) : (
          <div class="px-repos-list">
            {visibleProjects.map((info) => (
              <div
                key={info.name}
                class={`px-repo-row ${
                  info.health === "dormant" ? "dormant" : ""
                }`}
                onClick={() => !info.isHidden && onSelectProject(info.name)}
              >
                <div class="px-repo-col-main">
                  <div class="px-repo-name-line">
                    <strong class="px-repo-row-name">{info.name}</strong>
                    {(() => {
                      const proj = projects.find(
                        (p) => p.name.toLowerCase() === info.name.toLowerCase()
                      );
                      const st = proj ? repoStatuses[proj.id] : undefined;
                      if (!st) return null;
                      const totalDirty = st.dirtyFiles + st.untrackedFiles;
                      return (
                        <>
                          {st.branch && (
                            <span class="px-git-branch-pill">{st.branch}</span>
                          )}
                          {totalDirty > 0 && (
                            <span
                              class="px-prio-tag"
                              title={`${st.dirtyFiles} modified, ${st.untrackedFiles} untracked`}
                            >
                              {totalDirty} DIRTY
                            </span>
                          )}
                        </>
                      );
                    })()}
                    {info.pendingTasks > 0 && (
                      <span class="px-prio-tag">
                        {info.pendingTasks} PENDING
                      </span>
                    )}
                  </div>
                  <div class="px-repo-path-row">
                    <span class="px-repo-path" title={info.path}>
                      {info.path}
                    </span>
                    {info.path && (
                      <span class="px-repo-quick-actions">
                        <button
                          type="button"
                          class="px-mini-btn"
                          title="Open folder"
                          onClick={(e) => {
                            e.stopPropagation();
                            invoke("open_path_in_os", {
                              path: info.path,
                              appMode: "folder",
                            }).catch(console.error);
                          }}
                        >
                          DIR
                        </button>
                        <button
                          type="button"
                          class="px-mini-btn"
                          title="Open in VS Code"
                          onClick={(e) => {
                            e.stopPropagation();
                            invoke("open_path_in_os", {
                              path: info.path,
                              appMode: "vscode",
                            }).catch(console.error);
                          }}
                        >
                          CODE
                        </button>
                      </span>
                    )}
                  </div>
                </div>

                <div class="px-repo-col-status">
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

                <div class="px-repo-col-agents">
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
                    <span class="px-hint">Git only</span>
                  )}
                </div>

                <div class="px-repo-col-num">
                  {info.sessions.length} sess · {info.totalCommits} commits
                </div>

                <div class="px-repo-col-num">
                  {fmtRelative(info.lastActiveMs)}
                </div>

                <div class="px-repo-col-act">
                  {!info.isHidden ? (
                    confirmingHide === info.name ? (
                      <>
                        <button
                          type="button"
                          class="px-status-btn blocked active"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmingHide(null);
                            onSetProjectHidden(info.name, true);
                          }}
                        >
                          YES
                        </button>
                        <button
                          type="button"
                          class="px-mini-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmingHide(null);
                          }}
                        >
                          No
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        class="px-repo-hide-btn"
                        title={`Hide ${info.name} from Projects & Journal`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmingHide(info.name);
                        }}
                      >
                        ✕
                      </button>
                    )
                  ) : (
                    <button
                      type="button"
                      class="px-btn-brand"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSetProjectHidden(info.name, false);
                        if (counts.hidden <= 1) setHealthFilter("all");
                      }}
                    >
                      + RESTORE
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

// ============================================================================
// Tab 4: ReportsStudio (Standup · Detailed Log · Full Detailed Deep Analysis)
// ============================================================================
type ReportLang = "en" | "pt-br";
type ReportTone = "direct" | "executive" | "technical";

const REPORT_TONES: { id: ReportTone; label: string; guidance: string }[] = [
  {
    id: "direct",
    label: "Direct",
    guidance:
      "Write in clear, direct prose explaining concretely what was built, changed and fixed without fluff.",
  },
  {
    id: "executive",
    label: "Executive",
    guidance:
      "Audience: engineering manager / stakeholders. Focus on outcomes, product impact and blockers; skip low-level code details.",
  },
  {
    id: "technical",
    label: "Technical",
    guidance:
      "Audience: senior engineers. Include concrete architectural decisions, modules touched, refactors and bug root causes.",
  },
];

function renderInlineMarkdown(text: string): (string | JSX.Element)[] {
  const parts: (string | JSX.Element)[] = [];
  const regex = /(\*\*[^*]+\*\*|`[^`]+`|_[^_]+_)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      parts.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("`") && token.endsWith("`")) {
      parts.push(
        <code key={key++} class="px-md-code">
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith("_") && token.endsWith("_")) {
      parts.push(
        <em key={key++} class="px-md-em">
          {token.slice(1, -1)}
        </em>
      );
    }
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

function MarkdownPreview({ content }: { content: string }): JSX.Element {
  const lines = content.split(/\r?\n/);
  return (
    <div class="px-md-view">
      {lines.map((line, idx) => {
        const trimmed = line.trim();
        if (!trimmed) return <div key={idx} class="px-md-spacer" />;
        if (trimmed === "---" || trimmed === "***") {
          return <hr key={idx} class="px-md-hr" />;
        }
        if (trimmed.startsWith("# ")) {
          return (
            <h2 key={idx} class="px-md-h1">
              {renderInlineMarkdown(trimmed.slice(2))}
            </h2>
          );
        }
        if (trimmed.startsWith("## ")) {
          return (
            <h3 key={idx} class="px-md-h2">
              {renderInlineMarkdown(trimmed.slice(3))}
            </h3>
          );
        }
        if (trimmed.startsWith("### ")) {
          return (
            <h4 key={idx} class="px-md-h3">
              {renderInlineMarkdown(trimmed.slice(4))}
            </h4>
          );
        }
        const bulletMatch = line.match(/^(\s*)[-*]\s+(.*)$/);
        if (bulletMatch) {
          const nested = bulletMatch[1].length >= 2;
          let body = bulletMatch[2];
          let checkState: "done" | "pending" | null = null;
          if (body.startsWith("[x] ") || body.startsWith("[X] ")) {
            checkState = "done";
            body = body.slice(4);
          } else if (body.startsWith("[ ] ")) {
            checkState = "pending";
            body = body.slice(4);
          }
          return (
            <div key={idx} class={`px-md-li ${nested ? "nested" : ""}`}>
              <span
                class={`px-md-bullet ${
                  checkState === "done"
                    ? "done"
                    : checkState === "pending"
                    ? "pending"
                    : ""
                }`}
              >
                {checkState === "done"
                  ? "✓"
                  : checkState === "pending"
                  ? "☐"
                  : nested
                  ? "◦"
                  : "•"}
              </span>
              <span class="px-md-li-text">{renderInlineMarkdown(body)}</span>
            </div>
          );
        }
        return (
          <p key={idx} class="px-md-p">
            {renderInlineMarkdown(trimmed)}
          </p>
        );
      })}
    </div>
  );
}

const REPORTS_STORAGE_KEY = "breadcrumbs-reports-state";

interface PersistedReportsState {
  range: RangeId;
  format: ReportFormat;
  reportLang: ReportLang;
  reportTone: ReportTone;
  aiInstructions: string;
  drafts: Record<string, { content: string; isAiRefined: boolean }>;
}

function loadPersistedReports(): PersistedReportsState {
  try {
    const raw = localStorage.getItem(REPORTS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PersistedReportsState>;
      return {
        range: parsed.range || "today",
        format: parsed.format || "standup",
        reportLang: parsed.reportLang === "pt-br" ? "pt-br" : "en",
        reportTone:
          parsed.reportTone === "executive" || parsed.reportTone === "technical"
            ? parsed.reportTone
            : "direct",
        aiInstructions: parsed.aiInstructions || "",
        drafts: parsed.drafts && typeof parsed.drafts === "object" ? parsed.drafts : {},
      };
    }
  } catch {
    // ignore corrupt storage
  }
  return {
    range: "today",
    format: "standup",
    reportLang: "en",
    reportTone: "direct",
    aiInstructions: "",
    drafts: {},
  };
}

function ReportsStudio({
  sessions,
  projects,
}: {
  sessions: Session[];
  projects: string[];
}): JSX.Element {
  const initial = useRef<PersistedReportsState>(loadPersistedReports()).current;
  const [range, setRange] = useState<RangeId>(initial.range);
  const [format, setFormat] = useState<ReportFormat>(initial.format);
  const [viewMode, setViewMode] = useState<"preview" | "raw">("preview");
  const [baseReport, setBaseReport] = useState<string>("");
  const [drafts, setDrafts] = useState<
    Record<string, { content: string; isAiRefined: boolean }>
  >(initial.drafts);
  const [copied, setCopied] = useState(false);
  const [enhancing, setEnhancing] = useState(false);
  const [aiError, setAiError] = useState<string>("");
  const [reportLang, setReportLang] = useState<ReportLang>(initial.reportLang);
  const [reportTone, setReportTone] = useState<ReportTone>(initial.reportTone);
  const [aiInstructions, setAiInstructions] = useState(initial.aiInstructions);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyItems, setHistoryItems] = useState<ReportHistoryItem[]>([]);
  const [statusNotice, setStatusNotice] = useState("");
  const [payloadOpen, setPayloadOpen] = useState(false);
  const [payloadText, setPayloadText] = useState("");
  const [payloadLoading, setPayloadLoading] = useState(false);
  const [cardOpen, setCardOpen] = useState(false);

  const draftKey = `${range}:${format}`;
  const activeDraft = drafts[draftKey];
  const report = activeDraft ? activeDraft.content : baseReport;
  const isAiRefined = Boolean(activeDraft?.isAiRefined);

  useEffect(() => {
    try {
      const state: PersistedReportsState = {
        range,
        format,
        reportLang,
        reportTone,
        aiInstructions,
        drafts,
      };
      localStorage.setItem(REPORTS_STORAGE_KEY, JSON.stringify(state));
    } catch {
      // ignore quota errors
    }
  }, [range, format, reportLang, reportTone, aiInstructions, drafts]);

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
      case "lastWeek": {
        const dow = (now.getDay() + 6) % 7;
        const thisMonday = startOfToday - dow * 86_400_000;
        const lastMonday = thisMonday - 7 * 86_400_000;
        const lastSundayEnd = thisMonday - 1;
        return {
          from: lastMonday,
          to: lastSundayEnd,
          title: `Last Week Recap — ${fmt(new Date(lastMonday))} to ${fmt(
            new Date(lastSundayEnd)
          )}`,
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
    setAiError("");
    try {
      const baseFmt = fmt === "full_detailed" ? "detailed" : fmt;
      const md = await invoke<string>("generate_report", {
        fromMs: b.from,
        toMs: b.to,
        title: b.title,
        format: baseFmt,
      });
      setBaseReport(md);
    } catch (e) {
      console.error(e);
      setBaseReport("Failed to generate report.");
    }
  }

  useEffect(() => {
    loadReport(range, format);
  }, [range, format]);

  function updateReportDraft(content: string, refined = isAiRefined) {
    setDrafts((prev) => ({
      ...prev,
      [draftKey]: { content, isAiRefined: refined },
    }));
  }

  function resetCurrentDraft() {
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[draftKey];
      return next;
    });
    loadReport(range, format);
  }

  async function copyMarkdown() {
    try {
      await navigator.clipboard.writeText(report);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch (e) {
      console.error(e);
    }
  }

  function buildFinalInstructions(): string {
    const parts: string[] = [];
    if (reportLang === "pt-br") {
      parts.push("Write the entire report in natural Brazilian Portuguese (PT-BR).");
    } else {
      parts.push("Write the entire report in clear, natural English.");
    }
    const toneObj = REPORT_TONES.find((t) => t.id === reportTone);
    if (toneObj) parts.push(toneObj.guidance);
    const custom = aiInstructions.trim();
    if (custom) parts.push(custom);
    return parts.join(" ");
  }

  async function enhance() {
    if (enhancing) return;
    setEnhancing(true);
    setAiError("");
    const targetKey = draftKey;
    try {
      const b = boundsForRange(range);
      const enhancedMd = await invoke<string>("enhance_report", {
        fromMs: b.from,
        toMs: b.to,
        title: b.title,
        format,
        instructions: buildFinalInstructions(),
      });
      if (enhancedMd) {
        setDrafts((prev) => ({
          ...prev,
          [targetKey]: { content: enhancedMd, isAiRefined: true },
        }));
      }
    } catch (e) {
      console.error(e);
      setAiError(String(e));
    } finally {
      setEnhancing(false);
    }
  }

  const wordCount = report.trim() ? report.trim().split(/\s+/).length : 0;
  const isModified = Boolean(activeDraft);
  const isFullDetailed = format === "full_detailed";

  return (
    <div class="px-view">
      <header class="px-header-bar">
        <div>
          <h1 class="px-page-title">Reports</h1>
          <p class="px-page-sub">
            Daily standups, weekly recaps and AI summaries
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
            class={`px-pill-btn ${range === "lastWeek" ? "active" : ""}`}
            onClick={() => setRange("lastWeek")}
          >
            Last Week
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
            Standup
          </button>
          <button
            class={`px-key-btn ${format === "detailed" ? "active" : ""}`}
            onClick={() => setFormat("detailed")}
          >
            Detailed Log
          </button>
          <button
            class={`px-key-btn ${format === "full_detailed" ? "active" : ""}`}
            onClick={() => setFormat("full_detailed")}
            title="Analyzes actual Git commit diffs and writes a direct narrative per project"
          >
            ✦ Full Detailed
          </button>
        </div>
      </div>

      {/* 2-Column Reports Studio: Left = Preview/Edit, Right = AI Options */}
      <div class="px-reports-layout">
        {/* LEFT: REPORT PREVIEW / EDIT */}
        <section class="px-panel px-report-main-panel">
          <div class="px-panel-header">
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <span class="px-panel-title">
                {isFullDetailed ? "FULL DETAILED REPORT" : "REPORT"}
              </span>
              {isAiRefined && (
                <span class="px-count-pill ok">✦ AI GENERATED</span>
              )}
              <span class="px-hint">{wordCount} words</span>
            </div>

            <div class="px-board-actions">
              <button
                type="button"
                class={`px-key-btn ${viewMode === "preview" ? "active" : ""}`}
                onClick={() => setViewMode("preview")}
              >
                Preview
              </button>
              <button
                type="button"
                class={`px-key-btn ${viewMode === "raw" ? "active" : ""}`}
                onClick={() => setViewMode("raw")}
              >
                Edit
              </button>
              {isModified && (
                <button
                  type="button"
                  class="px-key-btn"
                  onClick={resetCurrentDraft}
                  title="Discard saved draft and reload base log"
                >
                  Reset
                </button>
              )}
              <button
                type="button"
                class="px-key-btn"
                title="Save report snapshot to history"
                onClick={async () => {
                  try {
                    const b = boundsForRange(range);
                    await invoke("save_report_history", {
                      title: b.title,
                      format,
                      fromMs: b.from,
                      toMs: b.to,
                      content: report,
                      aiEnhanced: isAiRefined,
                    });
                    setStatusNotice("✓ Saved to history");
                    setTimeout(() => setStatusNotice(""), 2400);
                    if (historyOpen) {
                      const items = await invoke<ReportHistoryItem[]>(
                        "list_report_history",
                        { limit: 30 }
                      );
                      setHistoryItems(items);
                    }
                  } catch (e) {
                    setStatusNotice(String(e));
                  }
                }}
              >
                Save
              </button>
              <button
                type="button"
                class={`px-key-btn ${historyOpen ? "active" : ""}`}
                onClick={async () => {
                  const next = !historyOpen;
                  setHistoryOpen(next);
                  if (next) {
                    const items = await invoke<ReportHistoryItem[]>(
                      "list_report_history",
                      { limit: 30 }
                    ).catch(() => [] as ReportHistoryItem[]);
                    setHistoryItems(items);
                  }
                }}
              >
                History
              </button>
              <button
                type="button"
                class="px-key-btn"
                title="Export Markdown file to Downloads"
                onClick={async () => {
                  try {
                    const fname = `breadcrumbs-${range}-${format}-${new Date()
                      .toISOString()
                      .slice(0, 10)}.md`;
                    await invoke<string>("export_report_file", {
                      filename: fname,
                      content: report,
                    });
                    setStatusNotice("✓ Exported .md");
                    setTimeout(() => setStatusNotice(""), 2600);
                  } catch (e) {
                    setStatusNotice(String(e));
                  }
                }}
              >
                Export
              </button>
              <button
                type="button"
                class="px-key-btn"
                title="Generate shareable PNG report card"
                onClick={() => setCardOpen(true)}
              >
                Card
              </button>
              <button
                type="button"
                class="px-btn-brand"
                onClick={copyMarkdown}
              >
                {copied ? "COPIED ✓" : "COPY"}
              </button>
            </div>
          </div>
          {statusNotice && (
            <div class="px-hint" style={{ padding: "4px 12px" }}>
              {statusNotice}
            </div>
          )}
          {historyOpen && (
            <div class="px-report-history-drawer">
              {historyItems.length === 0 ? (
                <div class="px-hint">No saved reports yet. Click Save to keep a snapshot.</div>
              ) : (
                historyItems.map((h) => (
                  <div key={h.id} class="px-history-row">
                    <div>
                      <strong>{h.title}</strong>
                      <span class="px-hint">
                        {" "}
                        · {h.format} · {h.aiEnhanced ? "AI" : "Base"} ·{" "}
                        {fmtRelative(h.createdAtMs)}
                      </span>
                    </div>
                    <div style={{ display: "flex", gap: "6px" }}>
                      <button
                        type="button"
                        class="px-mini-btn"
                        onClick={() => {
                          updateReportDraft(h.content);
                          setViewMode("preview");
                          setHistoryOpen(false);
                        }}
                      >
                        Load
                      </button>
                      <button
                        type="button"
                        class="px-mini-btn"
                        onClick={async () => {
                          await invoke("delete_report_history", { id: h.id });
                          setHistoryItems((prev) =>
                            prev.filter((item) => item.id !== h.id)
                          );
                        }}
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {isFullDetailed && !isAiRefined && (
            <div class="px-deep-banner">
              <div>
                <strong>DEEP CODE &amp; COMMIT ANALYSIS</strong>
                <span>
                  Inspects actual Git commit diffs, file changes and sessions to
                  write a direct narrative of everything built in each project.
                </span>
              </div>
              <button
                type="button"
                class="px-btn-brand"
                onClick={enhance}
                disabled={enhancing}
              >
                {enhancing ? "ANALYZING COMMITS..." : "✦ GENERATE NOW"}
              </button>
            </div>
          )}

          <div class="px-report-body">
            {viewMode === "preview" ? (
              <MarkdownPreview content={report} />
            ) : (
              <textarea
                class="px-report-editor"
                value={report}
                onInput={(e) =>
                  updateReportDraft((e.target as HTMLTextAreaElement).value)
                }
              />
            )}
          </div>
        </section>

        {/* RIGHT: AI OPTIONS */}
        <aside class="px-panel px-report-ai-panel">
          <div class="px-panel-header">
            <span class="px-panel-title">AI OPTIONS</span>
            {aiInstructions && (
              <button
                type="button"
                class="px-mini-btn"
                onClick={() => setAiInstructions("")}
              >
                Clear
              </button>
            )}
          </div>

          <div class="px-ai-studio-body">
            <div>
              <div class="px-micro-heading" style={{ marginBottom: "7px" }}>
                <span>LANGUAGE</span>
              </div>
              <div class="px-preset-grid">
                <button
                  type="button"
                  class={`px-key-btn ${reportLang === "en" ? "active" : ""}`}
                  onClick={() => setReportLang("en")}
                >
                  English
                </button>
                <button
                  type="button"
                  class={`px-key-btn ${reportLang === "pt-br" ? "active" : ""}`}
                  onClick={() => setReportLang("pt-br")}
                >
                  Português (BR)
                </button>
              </div>
            </div>

            <div>
              <div class="px-micro-heading" style={{ marginBottom: "7px" }}>
                <span>TONE</span>
              </div>
              <div class="px-tone-grid">
                {REPORT_TONES.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    class={`px-key-btn ${reportTone === t.id ? "active" : ""}`}
                    onClick={() => setReportTone(t.id)}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>

            <div class="px-field">
              <label class="px-label" for="ai-instructions">
                EXTRA CONTEXT (OPTIONAL)
              </label>
              <textarea
                id="ai-instructions"
                class="px-textarea"
                style={{ minHeight: "105px" }}
                placeholder="e.g. Emphasize the Windows release and the auth migration. Keep it concise."
                value={aiInstructions}
                onInput={(e) =>
                  setAiInstructions((e.target as HTMLTextAreaElement).value)
                }
              />
              <span class="px-hint">
                {isFullDetailed
                  ? "Includes Git commit diffs + file stats + sessions as facts."
                  : "Uses the deterministic report + session evidence as facts."}
              </span>
            </div>

            {aiError && <div class="px-ai-error">{aiError}</div>}

            <button
              type="button"
              class="px-key-btn"
              style={{ width: "100%" }}
              disabled={payloadLoading}
              onClick={async () => {
                setPayloadLoading(true);
                try {
                  const b = boundsForRange(range);
                  const ev = await invoke<string>("preview_report_evidence", {
                    fromMs: b.from,
                    toMs: b.to,
                    format,
                  });
                  setPayloadText(ev);
                  setPayloadOpen(true);
                } catch (e) {
                  setPayloadText(String(e));
                  setPayloadOpen(true);
                } finally {
                  setPayloadLoading(false);
                }
              }}
            >
              {payloadLoading ? "LOADING PAYLOAD..." : "Inspect AI Payload"}
            </button>

            <button
              type="button"
              class="px-btn-brand px-refine-full-btn"
              onClick={enhance}
              disabled={enhancing}
            >
              {enhancing
                ? isFullDetailed
                  ? "ANALYZING GIT DIFFS..."
                  : "REFINING WITH AI..."
                : isFullDetailed
                ? "✦ GENERATE FULL REPORT"
                : "✦ REFINE WITH AI"}
            </button>
          </div>
        </aside>
      </div>

      {payloadOpen && (
        <div
          class="cmd-palette-backdrop"
          onClick={() => setPayloadOpen(false)}
        >
          <div
            class="share-card-modal"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Inspect AI Payload"
          >
            <div class="share-card-head">
              <span>AI Evidence Payload ({payloadText.length} chars)</span>
              <button
                type="button"
                class="btn-ghost"
                onClick={() => setPayloadOpen(false)}
              >
                Close
              </button>
            </div>
            <pre class="payload-preview-pre">
              {payloadText || "(Empty evidence block)"}
            </pre>
          </div>
        </div>
      )}

      <ShareReportCardModal
        open={cardOpen}
        onClose={() => setCardOpen(false)}
        stats={(() => {
          const b = boundsForRange(range);
          const inRange = sessions.filter(
            (s) => s.endedAtMs >= b.from && s.endedAtMs <= b.to
          );
          const commitsCount = inRange.reduce(
            (acc, s) => acc + s.commits.length,
            0
          );
          const shippedCount = inRange.filter(
            (s) => effectiveDeliveryStatus(s) === "shipped"
          ).length;
          const totalTokens = inRange.reduce(
            (acc, s) =>
              acc + s.tokensInput + s.tokensOutput + s.tokensReasoning,
            0
          );
          const activeRepos = Array.from(
            new Set(inRange.map((s) => s.projectName))
          );
          return {
            title: b.title,
            rangeLabel: `${format.toUpperCase()} · ${reportLang.toUpperCase()}`,
            sessions: inRange.length,
            commits: commitsCount,
            shipped: shippedCount,
            tokensLabel: fmtTok(totalTokens),
            projects: activeRepos.length > 0 ? activeRepos : projects,
          };
        })()}
      />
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
  const [chartMode, setChartMode] = useState<"tokens" | "non_cached" | "runs">(
    "tokens"
  );
  const [agentSort, setAgentSort] = useState<"runs" | "tokens">("runs");
  const [hoveredDay, setHoveredDay] = useState<OpenBotDay | null>(null);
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
  const cancelledRate =
    summary && summary.routinesTotal > 0
      ? Math.round((summary.routinesCancelled / summary.routinesTotal) * 100)
      : 0;

  const sortedAgents = summary
    ? [...summary.byAgent].sort((a, b) =>
        agentSort === "tokens"
          ? obTotal(b) - obTotal(a)
          : b.executions - a.executions
      )
    : [];
  const maxAgentMetric = sortedAgents.length
    ? Math.max(
        1,
        agentSort === "tokens"
          ? obTotal(sortedAgents[0])
          : sortedAgents[0].executions
      )
    : 1;

  return (
    <div class="px-view">
      <header class="px-header-bar">
        <div>
          <h1 class="px-page-title">OpenBot</h1>
          <p class="px-page-sub">
            Automated agent usage and run history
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
              <span class="px-ob-kpi-sub">
                {summary.activeDays > 0
                  ? `~${(summary.executions / summary.activeDays).toFixed(
                      1
                    )} / active day`
                  : "0 active days"}
              </span>
            </div>
            <div class="px-kpi-box">
              <span class="px-kpi-val">{summary.conversations}</span>
              <span class="px-kpi-lbl">Conversations</span>
              <span class="px-ob-kpi-sub">
                {summary.conversations > 0
                  ? `~${(summary.executions / summary.conversations).toFixed(
                      1
                    )} exec / conv`
                  : "No threads"}
              </span>
            </div>
            <div class="px-kpi-box">
              <span class="px-kpi-val">{summary.agents}</span>
              <span class="px-kpi-lbl">Agents</span>
              <span class="px-ob-kpi-sub">
                Top: {summary.byAgent[0]?.name || "—"}
              </span>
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
              <div class="px-heatmap-title-row">
                <span class="px-panel-title">
                  {chartMode === "runs"
                    ? "EXECUTIONS BY DAY"
                    : chartMode === "non_cached"
                    ? "NON-CACHED TOKENS BY DAY"
                    : "TOKEN USAGE BY DAY"}
                </span>
                {hoveredDay ? (
                  <span class="px-heat-hover-pill">
                    {hoveredDay.day.slice(5).replace("-", "/")} ·{" "}
                    {hoveredDay.executions} exec ·{" "}
                    {fmtTok(hoveredDay.tokensUncachedInput)} in ·{" "}
                    {fmtTok(hoveredDay.tokensCachedInput)} cached ·{" "}
                    {fmtTok(hoveredDay.tokensOutput)} out
                  </span>
                ) : (
                  <span class="px-hint">
                    {summary.activeDays} active days · last activity{" "}
                    {fmtRelative(summary.lastActivityMs ?? 0)}
                  </span>
                )}
              </div>

              <div class="px-board-actions">
                <button
                  type="button"
                  class={`px-key-btn ${chartMode === "tokens" ? "active" : ""}`}
                  onClick={() => setChartMode("tokens")}
                >
                  All Tokens
                </button>
                <button
                  type="button"
                  class={`px-key-btn ${
                    chartMode === "non_cached" ? "active" : ""
                  }`}
                  onClick={() => setChartMode("non_cached")}
                  title="Excludes cached input tokens so normal days stay readable"
                >
                  In + Out
                </button>
                <button
                  type="button"
                  class={`px-key-btn ${chartMode === "runs" ? "active" : ""}`}
                  onClick={() => setChartMode("runs")}
                >
                  Runs
                </button>
              </div>
            </div>

            <OpenBotChart
              days={summary.daily}
              mode={chartMode}
              onHoverDay={setHoveredDay}
            />

            <div class="px-ob-legend">
              {chartMode === "runs" ? (
                <span>
                  <i class="px-ob-dot output" /> Executions
                </span>
              ) : (
                <>
                  <span>
                    <i class="px-ob-dot input" /> Input
                  </span>
                  {chartMode === "tokens" && (
                    <span>
                      <i class="px-ob-dot cached" /> Cached
                    </span>
                  )}
                  <span>
                    <i class="px-ob-dot output" /> Output
                  </span>
                </>
              )}
            </div>
          </section>

          <div class="px-ob-split">
            <section class="px-panel">
              <div class="px-panel-header">
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <span class="px-panel-title">BY AGENT</span>
                  <span class="px-count-pill">{summary.agents} AGENTS</span>
                </div>
                <div class="px-board-actions">
                  <button
                    type="button"
                    class={`px-key-btn ${agentSort === "runs" ? "active" : ""}`}
                    onClick={() => setAgentSort("runs")}
                  >
                    By Runs
                  </button>
                  <button
                    type="button"
                    class={`px-key-btn ${
                      agentSort === "tokens" ? "active" : ""
                    }`}
                    onClick={() => setAgentSort("tokens")}
                  >
                    By Tokens
                  </button>
                </div>
              </div>
              {sortedAgents.length === 0 ? (
                <span class="px-hint">No usage recorded in this period.</span>
              ) : (
                <div class="px-ob-agent-list">
                  {sortedAgents.map((agent) => (
                    <OpenBotAgentRow
                      key={agent.id}
                      agent={agent}
                      metric={agentSort}
                      maxVal={maxAgentMetric}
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
                    <span class="px-ob-mini-val ok">
                      {summary.routinesSucceeded}
                    </span>
                    <span class="px-ob-mini-lbl">SUCCEEDED</span>
                  </div>
                  <div>
                    <span
                      class={`px-ob-mini-val ${
                        summary.routinesCancelled > 0 ? "danger" : ""
                      }`}
                    >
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
                  {cancelledRate > 0 && (
                    <div
                      class="px-ob-fill danger"
                      style={{ width: `${cancelledRate}%` }}
                    />
                  )}
                </div>
              </section>

              <section class="px-panel px-ob-models-panel">
                <div class="px-panel-header">
                  <span class="px-panel-title">BY MODEL</span>
                  <span class="px-count-pill">
                    {summary.byModel.length}{" "}
                    {summary.byModel.length === 1 ? "MODEL" : "MODELS"}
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

function OpenBotChart({
  days,
  mode,
  onHoverDay,
}: {
  days: OpenBotDay[];
  mode: "tokens" | "non_cached" | "runs";
  onHoverDay: (d: OpenBotDay | null) => void;
}) {
  if (days.length === 0) {
    return <span class="px-hint">No daily activity.</span>;
  }
  const valueFor = (d: OpenBotDay) =>
    mode === "runs"
      ? d.executions
      : mode === "non_cached"
      ? d.tokensUncachedInput + d.tokensOutput
      : obTotal(d);

  const max = Math.max(1, ...days.map(valueFor));
  const labelEvery = Math.max(1, Math.ceil(days.length / 10));
  return (
    <div
      class="px-ob-chart-scroll"
      onMouseLeave={() => onHoverDay(null)}
    >
      <div class="px-ob-chart">
        {days.map((day, idx) => {
          const val = valueFor(day);
          const heightPct = val > 0 ? Math.max(3, (val / max) * 100) : 1.5;
          const showLabel = idx % labelEvery === 0 || idx === days.length - 1;
          return (
            <div
              class="px-ob-col"
              key={day.day}
              onMouseEnter={() => onHoverDay(day)}
            >
              <div class="px-ob-bar-area">
                <div class="px-ob-bar" style={{ height: `${heightPct}%` }}>
                  {val === 0 ? (
                    <div class="px-ob-seg empty" />
                  ) : mode === "runs" ? (
                    <div class="px-ob-seg output" style={{ flexGrow: 1 }} />
                  ) : (
                    <>
                      {day.tokensUncachedInput > 0 && (
                        <div
                          class="px-ob-seg input"
                          style={{ flexGrow: day.tokensUncachedInput }}
                        />
                      )}
                      {mode === "tokens" && day.tokensCachedInput > 0 && (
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
  metric,
  maxVal,
}: {
  agent: OpenBotAgent;
  metric: "runs" | "tokens";
  maxVal: number;
}) {
  const val = metric === "tokens" ? obTotal(agent) : agent.executions;
  const pct = maxVal > 0 ? Math.max(4, (val / maxVal) * 100) : 0;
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
  const [autostart, setAutostart] = useState<boolean>(false);
  const [autostartBusy, setAutostartBusy] = useState<boolean>(false);
  const [allBranches, setAllBranches] = useState<boolean>(false);
  const [backupMsg, setBackupMsg] = useState<string>("");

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
    invoke<boolean>("get_autostart_enabled")
      .then(setAutostart)
      .catch((e) => console.error(e));
    invoke<GitSettings>("get_git_settings")
      .then((gs) => setAllBranches(gs.allBranches))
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
            Themes, agents, workspaces and AI provider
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

      {/* 1B. SYSTEM & STARTUP */}
      <section class="px-panel">
        <div class="px-panel-header">
          <span class="px-panel-title">SYSTEM &amp; STARTUP</span>
          <span class="px-count-pill">
            {isWindows ? "WINDOWS" : "MACOS / LINUX"}
          </span>
        </div>

        <div class="px-agent-row">
          <div>
            <div style={{ fontWeight: 700, fontSize: "13px" }}>
              Launch Breadcrumbs at login
            </div>
            <span class="px-hint">
              Starts minimized in the {isWindows ? "system tray" : "menu bar"}{" "}
              when you log in.
            </span>
          </div>
          <label class="px-check-toggle" style={{ flexShrink: 0 }}>
            <input
              type="checkbox"
              checked={autostart}
              disabled={autostartBusy}
              onChange={async (e) => {
                const next = (e.target as HTMLInputElement).checked;
                setAutostartBusy(true);
                try {
                  const res = await invoke<boolean>("set_autostart_enabled", {
                    enabled: next,
                  });
                  setAutostart(res);
                } catch (err) {
                  console.error(err);
                } finally {
                  setAutostartBusy(false);
                }
              }}
            />
            <span>{autostartBusy ? "SAVING..." : autostart ? "ON" : "OFF"}</span>
          </label>
        </div>

        <div class="px-agent-row">
          <div>
            <div style={{ fontWeight: 700, fontSize: "13px" }}>
              Scan all Git branches (--all)
            </div>
            <span class="px-hint">
              Includes commits from parallel feature branches and worktrees
              during Git sync.
            </span>
          </div>
          <label class="px-check-toggle" style={{ flexShrink: 0 }}>
            <input
              type="checkbox"
              checked={allBranches}
              onChange={async (e) => {
                const next = (e.target as HTMLInputElement).checked;
                setAllBranches(next);
                try {
                  await invoke("set_git_settings", {
                    settings: { allBranches: next },
                  });
                } catch (err) {
                  console.error(err);
                }
              }}
            />
            <span>{allBranches ? "ON" : "OFF"}</span>
          </label>
        </div>

        <div class="px-agent-row">
          <div>
            <div style={{ fontWeight: 700, fontSize: "13px" }}>
              Backup local diary database
            </div>
            <span class="px-hint">
              {backupMsg ||
                "Creates a consistent SQLite snapshot (VACUUM INTO) inside your app data backups folder."}
            </span>
          </div>
          <button
            type="button"
            class="px-key-btn"
            style={{ flexShrink: 0 }}
            onClick={async () => {
              try {
                const dest = await invoke<string>("backup_diary_db");
                setBackupMsg(`✓ Saved to ${dest}`);
              } catch (err) {
                setBackupMsg(`Failed: ${String(err)}`);
              }
            }}
          >
            BACKUP DB
          </button>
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
