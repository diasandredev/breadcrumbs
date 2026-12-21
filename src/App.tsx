import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import {
  AgentPixelIcon,
  SteamingCoffeeMug,
  ToastLogo,
  type ConcretePaletteId,
  type PaletteId,
} from "./pixelArt";
import {
  CommandPalette,
  type PaletteAction,
} from "./components/CommandPalette";
import type {
  HarnessFilter,
  RepoGitStatus,
  SyncStats,
  Tab,
  TimelineData,
} from "./types";
import {
  addDays,
  currentStreak,
  effectiveDeliveryStatus,
  endOfIsoWeek,
  fmtDay,
  fmtTok,
  fmtWeekTitle,
  normalizeHarness,
  sessionTouchedCode,
  startOfIsoWeek,
  VALID_PALETTES,
  ymd,
} from "./lib/format";
import { HeatmapSection } from "./components/HeatmapSection";
import { DayChecklistPanel } from "./components/DayChecklistPanel";
import { DayTimelinePanel, SearchResultsPanel } from "./components/DayTimelinePanel";
import { AccomplishmentTrackerView } from "./views/AccomplishmentTrackerView";
import { ProjectsAndHarnessesView } from "./views/ProjectsAndHarnessesView";
import { ReportsStudio } from "./views/ReportsStudio";
import { OpenBotView } from "./views/OpenBotView";
import { SettingsView } from "./views/SettingsView";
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
  const [appVersion, setAppVersion] = useState<string>("");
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

  const repoStatusInFlightRef = useRef(false);

  async function refreshRepoStatuses() {
    if (repoStatusInFlightRef.current) return;
    repoStatusInFlightRef.current = true;
    try {
      const list = await invoke<RepoGitStatus[]>("get_repo_statuses");
      const map: Record<string, RepoGitStatus> = {};
      for (const st of list) {
        map[st.projectId] = st;
      }
      setRepoStatuses(map);
    } catch (e) {
      console.error(e);
    } finally {
      repoStatusInFlightRef.current = false;
    }
  }

  useEffect(() => {
    getVersion()
      .then(setAppVersion)
      .catch(() => {});
    load();
    let cancelled = false;
    let unlistenDone: (() => void) | undefined;
    let unlistenStart: (() => void) | undefined;

    listen("sync-started", () => {
      if (!cancelled) setSyncing(true);
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenStart = fn;
    });

    listen("sync-done", () => {
      if (!cancelled) {
        setSyncing(false);
        load();
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenDone = fn;
    });

    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      cancelled = true;
      unlistenDone?.();
      unlistenStart?.();
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  useEffect(() => {
    if (tab === "projects") {
      refreshRepoStatuses();
    }
  }, [tab]);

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

  const syncRef = useRef(sync);
  syncRef.current = sync;

  const projectNamesKey = projectNames.join("\0");
  const paletteActions = useMemo<PaletteAction[]>(() => {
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
          syncRef.current();
          refreshRepoStatuses();
        },
      },
      {
        id: "act-backup",
        group: "Action",
        label: "Back up Database",
        hint: "Local snapshot",
        run: () => {
          invoke<string>("backup_diary_db")
            .then((path) => {
              setSyncToast("✓ Backup saved");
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
  }, [projectNamesKey]);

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
            {appVersion && (
              <div
                style={{
                  fontFamily: '"JetBrains Mono", monospace',
                  fontSize: "10px",
                  color: "var(--text-muted)",
                  letterSpacing: "0.3px",
                  marginTop: "2px",
                }}
              >
                v{appVersion}
              </div>
            )}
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
        actions={paletteActions}
      />
    </div>
  );
}


export default App;
