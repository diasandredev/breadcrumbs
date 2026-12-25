import { useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { AgentPixelIcon } from "../pixelArt";
import { ProjectNarrativePanel } from "../components/ProjectNarrativePanel";
import { OpenActionMenu } from "../components/OpenActionMenu";
import type { Commit, ProjectInfo, RepoGitStatus, Session, TodoItem } from "../types";
import {
  effectiveDeliveryStatus,
  fmtRelative,
  fmtTok,
  harnessMeta,
  normalizeHarness,
} from "../lib/format";
import { buildProjectHandoffPrompt, copyToClipboard } from "../lib/handoff";

type HarnessKey = "opencode" | "claude-code" | "pi" | "agy";
type HealthFilter = "all" | "active" | "wip" | "dormant" | "hidden";
type SortKey = "recent" | "activity" | "commits" | "tokens" | "name";
type ViewMode = "grid" | "list";

interface EnrichedProject {
  name: string;
  path: string;
  shortLoc: string;
  sessions: Session[];
  totalTokens: number;
  totalCommits: number;
  activityScore: number;
  lastActiveMs: number;
  harnesses: Set<string>;
  hasUncommittedWip: boolean;
  pendingTasks: number;
  branch: string | null;
  dirtyFiles: number;
  untrackedFiles: number;
  totalDirty: number;
  health: "active" | "wip" | "dormant";
  isHidden: boolean;
}

function shortPath(fullPath: string): string {
  if (!fullPath) return "";
  const normalized = fullPath.replace(/\//g, "\\").replace(/\\+$/, "");
  const parts = normalized.split("\\").filter(Boolean);
  if (parts.length <= 2) return normalized;
  const last = parts[parts.length - 1];
  const prev = parts[parts.length - 2];
  // Hide verbose C:\Users\<name>\Documents prefix
  const lower = normalized.toLowerCase();
  const docsIdx = lower.indexOf("\\documents\\");
  if (docsIdx !== -1) {
    return normalized.slice(docsIdx + "\\documents\\".length).replace(/\\/g, "/");
  }
  if (lower.endsWith("\\documents")) {
    return "~/Documents";
  }
  return `${prev}/${last}`;
}

export function ProjectsAndHarnessesView({
  sessions,
  projects,
  repoStatuses,
  standaloneCommits,
  todos,
  hiddenProjects,
  onSetProjectHidden,
  onWorkspacesChanged,
  onChanged,
  onSelectProject,
  initialNarrativeProject,
  onConsumeInitialNarrative,
}: {
  sessions: Session[];
  projects: ProjectInfo[];
  repoStatuses: Record<string, RepoGitStatus>;
  standaloneCommits: Commit[];
  todos: TodoItem[];
  hiddenProjects: string[];
  onSetProjectHidden: (projectName: string, hidden: boolean) => void;
  onWorkspacesChanged: () => void;
  onChanged: () => void;
  onSelectProject: (p: string) => void;
  initialNarrativeProject?: string | null;
  onConsumeInitialNarrative?: () => void;
}): JSX.Element {
  const [selectedNarrative, setSelectedNarrative] = useState<string | null>(null);

  useEffect(() => {
    if (initialNarrativeProject) {
      setSelectedNarrative(initialNarrativeProject);
      onConsumeInitialNarrative?.();
    }
  }, [initialNarrativeProject, onConsumeInitialNarrative]);
  const [copiedCard, setCopiedCard] = useState<string | null>(null);
  const [healthFilter, setHealthFilter] = useState<HealthFilter>("all");
  const [agentFilter, setAgentFilter] = useState<HarnessKey | null>(null);
  const [sortBy, setSortBy] = useState<SortKey>("recent");
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    try {
      const saved = localStorage.getItem("breadcrumbs.projects.viewMode");
      return saved === "list" ? "list" : "grid";
    } catch {
      return "grid";
    }
  });
  const [dormantCollapsed, setDormantCollapsed] = useState(false);
  const [repoSearch, setRepoSearch] = useState("");
  const [confirmingHide, setConfirmingHide] = useState<string | null>(null);
  const [showAddDrawer, setShowAddDrawer] = useState(false);
  const [newFolderPath, setNewFolderPath] = useState("");
  const [addingFolder, setAddingFolder] = useState(false);
  const [addFolderMsg, setAddFolderMsg] = useState("");

  function updateViewMode(next: ViewMode) {
    setViewMode(next);
    try {
      localStorage.setItem("breadcrumbs.projects.viewMode", next);
    } catch {
      // ignore storage errors
    }
  }

  const hiddenSet = new Set(hiddenProjects.map((p) => p.toLowerCase()));
  const visibleSessionsForStats = sessions.filter(
    (s) => !hiddenSet.has(s.projectName.toLowerCase())
  );

  async function addFolderPath(trimmed: string) {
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

  async function handleAddFolder(e: Event) {
    e.preventDefault();
    const trimmed = newFolderPath.trim();
    if (!trimmed) {
      try {
        const picked = await openDialog({
          directory: true,
          multiple: false,
          title: "Select Workspace Folder",
        });
        if (typeof picked === "string" && picked.trim()) {
          await addFolderPath(picked.trim());
        }
      } catch (err) {
        setAddFolderMsg(`✗ Could not open folder picker: ${err}`);
      }
      return;
    }
    await addFolderPath(trimmed);
  }

  const harnesses: HarnessKey[] = ["opencode", "claude-code", "pi", "agy"];

  const harnessStats = harnesses.map((hk) => {
    const list = visibleSessionsForStats.filter(
      (s) => normalizeHarness(s.agent) === hk
    );
    const nonIgnored = list.filter(
      (s) => effectiveDeliveryStatus(s) !== "ignored"
    );
    const shippedCount = nonIgnored.filter(
      (s) =>
        effectiveDeliveryStatus(s) === "shipped" || s.commits.length > 0
    ).length;
    const shipRate =
      nonIgnored.length > 0
        ? Math.round((shippedCount / nonIgnored.length) * 100)
        : 0;
    const tokens = list.reduce(
      (acc, s) => acc + s.tokensInput + s.tokensOutput,
      0
    );
    const files = list.reduce((acc, s) => acc + s.filesChanged, 0);
    const tokPerShip = shippedCount > 0 ? Math.round(tokens / shippedCount) : 0;
    const modelFreq: Record<string, number> = {};
    for (const s of list) {
      if (s.modelId) modelFreq[s.modelId] = (modelFreq[s.modelId] || 0) + 1;
    }
    const topModel =
      Object.entries(modelFreq).sort((a, b) => b[1] - a[1])[0]?.[0] || "—";
    return {
      key: hk,
      meta: harnessMeta(hk),
      count: list.length,
      shippedCount,
      shipRate,
      tokens,
      tokPerShip,
      files,
      topModel,
    };
  });

  const totalSess = Math.max(1, visibleSessionsForStats.length);

  // Pre-index git status by lowercase project name for O(1) lookup
  const statusByName = new Map<string, RepoGitStatus>();
  for (const p of projects) {
    const st = repoStatuses[p.id];
    if (st) statusByName.set(p.name.toLowerCase(), st);
  }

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

  const now = Date.now();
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
      s.endedAtMs >= now - 14 * 86_400_000 &&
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

  const enrichedProjects: EnrichedProject[] = Object.values(map).map((p) => {
    const st = statusByName.get(p.name.toLowerCase());
    const dirtyFiles = st?.dirtyFiles ?? 0;
    const untrackedFiles = st?.untrackedFiles ?? 0;
    const totalDirty = dirtyFiles + untrackedFiles;
    const daysSince = p.lastActiveMs
      ? (now - p.lastActiveMs) / 86_400_000
      : 999;
    const health: "active" | "wip" | "dormant" =
      p.hasUncommittedWip || totalDirty > 0
        ? "wip"
        : daysSince <= 10
        ? "active"
        : "dormant";
    const isHidden = hiddenSet.has(p.name.toLowerCase());
    return {
      ...p,
      shortLoc: shortPath(p.path),
      activityScore: p.sessions.length * 2 + p.totalCommits,
      branch: st?.branch ?? null,
      dirtyFiles,
      untrackedFiles,
      totalDirty,
      health,
      isHidden,
    };
  });

  const maxActivity = Math.max(
    1,
    ...enrichedProjects.filter((p) => !p.isHidden).map((p) => p.activityScore)
  );

  function sortList(list: EnrichedProject[]): EnrichedProject[] {
    const copy = [...list];
    switch (sortBy) {
      case "activity":
        return copy.sort(
          (a, b) =>
            b.activityScore - a.activityScore || b.lastActiveMs - a.lastActiveMs
        );
      case "commits":
        return copy.sort(
          (a, b) =>
            b.totalCommits - a.totalCommits || b.lastActiveMs - a.lastActiveMs
        );
      case "tokens":
        return copy.sort(
          (a, b) =>
            b.totalTokens - a.totalTokens || b.lastActiveMs - a.lastActiveMs
        );
      case "name":
        return copy.sort((a, b) => a.name.localeCompare(b.name));
      case "recent":
      default:
        return copy.sort((a, b) => {
          // Dirty git repos float slightly ahead of equal-age clean items
          if (b.lastActiveMs !== a.lastActiveMs) {
            return b.lastActiveMs - a.lastActiveMs;
          }
          return b.totalDirty - a.totalDirty;
        });
    }
  }

  const nonHiddenProjects = enrichedProjects.filter((p) => !p.isHidden);
  const hiddenList = sortList(enrichedProjects.filter((p) => p.isHidden));

  const repoQ = repoSearch.trim().toLowerCase();
  const baseFiltered = (
    healthFilter === "hidden"
      ? hiddenList
      : nonHiddenProjects.filter(
          (p) => healthFilter === "all" || p.health === healthFilter
        )
  ).filter((p) => {
    if (agentFilter && !p.harnesses.has(agentFilter)) return false;
    if (
      repoQ &&
      !p.name.toLowerCase().includes(repoQ) &&
      !p.path.toLowerCase().includes(repoQ)
    ) {
      return false;
    }
    return true;
  });

  const visibleProjects = sortList(baseFiltered);

  const counts = {
    all: nonHiddenProjects.length,
    active: nonHiddenProjects.filter((p) => p.health === "active").length,
    wip: nonHiddenProjects.filter((p) => p.health === "wip").length,
    dormant: nonHiddenProjects.filter((p) => p.health === "dormant").length,
    hidden: hiddenList.length,
  };

  // Group into momentum bands when showing "All" without an active search query
  const showGrouped =
    healthFilter === "all" && !repoQ && sortBy === "recent";

  const wipGroup = visibleProjects.filter((p) => p.health === "wip");
  const activeGroup = visibleProjects.filter((p) => p.health === "active");
  const dormantGroup = visibleProjects.filter((p) => p.health === "dormant");

  function renderActionButtons(info: EnrichedProject) {
    if (info.isHidden) {
      return (
        <button
          type="button"
          class="px-btn-brand px-card-restore-btn"
          onClick={(e) => {
            e.stopPropagation();
            onSetProjectHidden(info.name, false);
            if (counts.hidden <= 1) setHealthFilter("all");
          }}
        >
          + RESTORE
        </button>
      );
    }

    if (confirmingHide === info.name) {
      return (
        <span class="px-confirm-pair">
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
        </span>
      );
    }

    return (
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
    );
  }

  function renderCard(info: EnrichedProject, index: number, compact = false) {
    const pct = Math.min(
      100,
      info.activityScore > 0
        ? Math.max(6, Math.round((info.activityScore / maxActivity) * 100))
        : 0
    );
    const totalSignals = Math.max(1, info.sessions.length + info.totalCommits);
    const sessShare = (info.sessions.length / totalSignals) * 100;
    const isGitRepo = Boolean(info.branch);

    return (
      <article
        key={info.name}
        class={`px-proj-card ${info.health} ${compact ? "compact" : ""} ${
          info.totalDirty > 0 ? "is-dirty" : ""
        }`}
        style={{ animationDelay: `${Math.min(index, 12) * 24}ms` }}
        onClick={() => !info.isHidden && setSelectedNarrative(info.name)}
      >
        <div class="px-proj-card-top">
          <div class="px-proj-card-title-wrap">
            <strong class="px-proj-card-name" title={info.name}>
              {info.name}
            </strong>
            {info.branch && (
              <span class="px-git-branch-pill">{info.branch}</span>
            )}
            {!isGitRepo && !info.isHidden && (
              <span class="px-folder-tag" title="No git branch detected">
                DIR
              </span>
            )}
          </div>
          <span class="px-proj-card-time">
            {info.lastActiveMs ? fmtRelative(info.lastActiveMs) : "—"}
          </span>
        </div>

        <div class="px-proj-card-sub" title={info.path}>
          <span class="px-proj-card-loc">{info.shortLoc || "—"}</span>
          {(info.totalDirty > 0 || info.pendingTasks > 0) && (
            <span class="px-proj-card-flags">
              {info.totalDirty > 0 && (
                <span
                  class="px-flag-chip dirty"
                  title={`${info.dirtyFiles} modified, ${info.untrackedFiles} untracked`}
                >
                  {info.totalDirty} DIRTY
                </span>
              )}
              {info.pendingTasks > 0 && (
                <span class="px-flag-chip pending">
                  {info.pendingTasks} TODO
                </span>
              )}
            </span>
          )}
        </div>

        {!compact && (
          <div class="px-proj-meter-wrap">
            <div
              class="px-proj-meter-track"
              title={`${info.sessions.length} sessions · ${info.totalCommits} commits`}
            >
              {info.activityScore > 0 && (
                <div class="px-proj-meter-fill" style={{ width: `${pct}%` }}>
                  <span
                    class="px-proj-meter-sess"
                    style={{ width: `${sessShare}%` }}
                  />
                  <span
                    class="px-proj-meter-comm"
                    style={{ width: `${100 - sessShare}%` }}
                  />
                </div>
              )}
            </div>
            <div class="px-proj-metrics">
              <span>
                <strong>{info.sessions.length}</strong> sess
              </span>
              <span class="px-metric-dot">·</span>
              <span>
                <strong>{info.totalCommits}</strong> commits
              </span>
              {info.totalTokens > 0 && (
                <>
                  <span class="px-metric-dot">·</span>
                  <span>{fmtTok(info.totalTokens)} tok</span>
                </>
              )}
            </div>
          </div>
        )}

        <div class="px-proj-card-foot">
          <div class="px-proj-card-agents">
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

          <div class="px-proj-card-actions">
            {compact && (
              <span class="px-proj-compact-num">
                {info.sessions.length}s · {info.totalCommits}c
              </span>
            )}
            {info.path && confirmingHide !== info.name && !info.isHidden && (
              <span class="px-card-quick-open">
                <OpenActionMenu
                  path={info.path}
                  compact
                  align="right"
                  extras={[
                    {
                      label:
                        copiedCard === info.name
                          ? "✓ Handoff copied"
                          : "Copy handoff prompt",
                      onSelect: async () => {
                        const pCommits = standaloneCommits.filter(
                          (c) =>
                            (c.projectName || "").toLowerCase() ===
                            info.name.toLowerCase()
                        );
                        const pTodos = todos.filter(
                          (t) =>
                            (t.projectName || "").toLowerCase() ===
                            info.name.toLowerCase()
                        );
                        const ok = await copyToClipboard(
                          buildProjectHandoffPrompt({
                            projectName: info.name,
                            projectPath: info.path,
                            sessions: info.sessions,
                            commits: pCommits,
                            todos: pTodos,
                            gitStatus: statusByName.get(info.name.toLowerCase()),
                          })
                        );
                        if (ok) {
                          setCopiedCard(info.name);
                          setTimeout(
                            () =>
                              setCopiedCard((cur) =>
                                cur === info.name ? null : cur
                              ),
                            1600
                          );
                        }
                      },
                    },
                  ]}
                />
              </span>
            )}
            {renderActionButtons(info)}
          </div>
        </div>
      </article>
    );
  }

  function renderListRow(info: EnrichedProject) {
    return (
      <div
        key={info.name}
        class={`px-repo-row ${info.health === "dormant" ? "dormant" : ""}`}
        onClick={() => !info.isHidden && setSelectedNarrative(info.name)}
      >
        <div class="px-repo-col-main">
          <div class="px-repo-name-line">
            <strong class="px-repo-row-name">{info.name}</strong>
            {info.branch && (
              <span class="px-git-branch-pill">{info.branch}</span>
            )}
            {info.totalDirty > 0 && (
              <span
                class="px-prio-tag"
                title={`${info.dirtyFiles} modified, ${info.untrackedFiles} untracked`}
              >
                {info.totalDirty} DIRTY
              </span>
            )}
            {info.pendingTasks > 0 && (
              <span class="px-prio-tag">{info.pendingTasks} PENDING</span>
            )}
          </div>
          <div class="px-repo-path-row">
            <span class="px-repo-path" title={info.path}>
              {info.shortLoc || info.path}
            </span>
            {info.path && (
              <span class="px-repo-quick-actions">
                <OpenActionMenu path={info.path} compact align="right" />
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
          {info.harnesses.size === 0 && <span class="px-hint">Git only</span>}
        </div>

        <div class="px-repo-col-num">
          {info.sessions.length} sess · {info.totalCommits} commits
        </div>

        <div class="px-repo-col-num">
          {info.lastActiveMs ? fmtRelative(info.lastActiveMs) : "—"}
        </div>

        <div class="px-repo-col-act">{renderActionButtons(info)}</div>
      </div>
    );
  }

  if (selectedNarrative) {
    const pInfo = projects.find(
      (p) => p.name.toLowerCase() === selectedNarrative.toLowerCase()
    );
    const gStatus = pInfo ? repoStatuses[pInfo.id] : undefined;
    return (
      <ProjectNarrativePanel
        projectName={selectedNarrative}
        projectInfo={pInfo}
        gitStatus={gStatus}
        sessions={sessions}
        standaloneCommits={standaloneCommits}
        todos={todos}
        onBack={() => setSelectedNarrative(null)}
        onChanged={onChanged}
        onOpenInJournal={(proj) => {
          setSelectedNarrative(null);
          onSelectProject(proj);
        }}
      />
    );
  }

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
            <button type="submit" class="px-btn-brand" disabled={addingFolder}>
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
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            {agentFilter && (
              <button
                type="button"
                class="px-mini-btn"
                onClick={() => setAgentFilter(null)}
              >
                Clear {harnessMeta(agentFilter).short} filter ✕
              </button>
            )}
            <span class="px-count-pill">
              {visibleSessionsForStats.length} SESSIONS
            </span>
          </div>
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
          {harnessStats.map((hs) => {
            const isSelected = agentFilter === hs.key;
            return (
              <button
                type="button"
                key={hs.meta.key}
                class={`px-agent-stat-card px-agent-stat-btn ${
                  isSelected ? "selected" : ""
                }`}
                title={`Click to filter projects using ${hs.meta.label}`}
                onClick={() => setAgentFilter(isSelected ? null : hs.key)}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "6px",
                    width: "100%",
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
                <div class="px-roi-bar-wrap" title={`${hs.shippedCount} sessions shipped (${hs.shipRate}%)`}>
                  <div class="px-roi-track">
                    <div
                      class="px-roi-fill"
                      style={{ width: `${hs.shipRate}%` }}
                    />
                  </div>
                  <span class="px-roi-label">{hs.shipRate}% SHIP</span>
                </div>
                <span class="px-hint">
                  {fmtTok(hs.tokens)} tok
                  {hs.tokPerShip > 0 ? ` · ${fmtTok(hs.tokPerShip)}/ship` : ""}
                  {" · "}
                  {hs.topModel}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      <div class="px-workbench-toolbar">
        <div class="px-filter-pills">
          <button
            class={`px-pill-btn ${healthFilter === "all" ? "active" : ""}`}
            onClick={() => setHealthFilter("all")}
          >
            All ({counts.all})
          </button>
          <button
            class={`px-pill-btn ${healthFilter === "wip" ? "active" : ""}`}
            onClick={() => setHealthFilter("wip")}
          >
            ◐ WIP ({counts.wip})
          </button>
          <button
            class={`px-pill-btn ${healthFilter === "active" ? "active" : ""}`}
            onClick={() => setHealthFilter("active")}
          >
            ● Active ({counts.active})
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

        <div class="px-workbench-controls">
          <label class="px-sort-wrap" title="Sort projects">
            <span class="px-sort-label">SORT</span>
            <select
              class="px-sort-select"
              value={sortBy}
              onChange={(e) =>
                setSortBy((e.target as HTMLSelectElement).value as SortKey)
              }
            >
              <option value="recent">Recent</option>
              <option value="activity">Most Active</option>
              <option value="commits">Commits</option>
              <option value="tokens">Tokens</option>
              <option value="name">A – Z</option>
            </select>
          </label>

          <div class="px-view-toggle" role="group" aria-label="View mode">
            <button
              type="button"
              class={`px-view-btn ${viewMode === "grid" ? "active" : ""}`}
              onClick={() => updateViewMode("grid")}
              title="Card workbench view"
            >
              GRID
            </button>
            <button
              type="button"
              class={`px-view-btn ${viewMode === "list" ? "active" : ""}`}
              onClick={() => updateViewMode("list")}
              title="Compact list view"
            >
              LIST
            </button>
          </div>

          <div class="px-search-wrap">
            <input
              type="text"
              class="px-search-input"
              style={{ width: "180px" }}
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
      </div>

      {visibleProjects.length === 0 ? (
        <section class="px-panel">
          <div class="px-empty-box">
            <strong>NO PROJECTS FOUND</strong>
            Try switching filters, clearing the agent filter, or adjusting your
            search query.
          </div>
        </section>
      ) : viewMode === "grid" ? (
        showGrouped ? (
          <div class="px-proj-bands">
            {wipGroup.length > 0 && (
              <section class="px-proj-band wip">
                <header class="px-proj-band-head">
                  <span class="px-band-dot wip" />
                  <h2 class="px-band-title">NEEDS ATTENTION</h2>
                  <span class="px-band-count">{wipGroup.length}</span>
                  <span class="px-band-desc">
                    Dirty git tree or uncommitted recent sessions
                  </span>
                </header>
                <div class="px-proj-grid">
                  {wipGroup.map((p, i) => renderCard(p, i))}
                </div>
              </section>
            )}

            {activeGroup.length > 0 && (
              <section class="px-proj-band active">
                <header class="px-proj-band-head">
                  <span class="px-band-dot active" />
                  <h2 class="px-band-title">IN FLOW</h2>
                  <span class="px-band-count">{activeGroup.length}</span>
                  <span class="px-band-desc">Active in the last 10 days</span>
                </header>
                <div class="px-proj-grid">
                  {activeGroup.map((p, i) => renderCard(p, i))}
                </div>
              </section>
            )}

            {dormantGroup.length > 0 && (
              <section class="px-proj-band dormant">
                <header
                  class="px-proj-band-head clickable"
                  onClick={() => setDormantCollapsed(!dormantCollapsed)}
                >
                  <span class="px-band-dot dormant" />
                  <h2 class="px-band-title">ARCHIVE · DORMANT</h2>
                  <span class="px-band-count">{dormantGroup.length}</span>
                  <span class="px-band-desc">Quiet for over 10 days</span>
                  <button type="button" class="px-band-toggle">
                    {dormantCollapsed ? "SHOW ▸" : "HIDE ▾"}
                  </button>
                </header>
                {!dormantCollapsed && (
                  <div class="px-proj-grid compact">
                    {dormantGroup.map((p, i) => renderCard(p, i, true))}
                  </div>
                )}
              </section>
            )}
          </div>
        ) : (
          <div class="px-proj-grid">
            {visibleProjects.map((p, i) =>
              renderCard(p, i, healthFilter === "dormant")
            )}
          </div>
        )
      ) : (
        <section class="px-panel px-repos-panel">
          <div class="px-repos-head">
            <span>PROJECT</span>
            <span>STATUS</span>
            <span>AGENTS</span>
            <span class="px-col-right">ACTIVITY</span>
            <span class="px-col-right">LAST ACTIVE</span>
            <span class="px-col-right">ACTION</span>
          </div>

          <div class="px-repos-list">
            {showGrouped ? (
              <>
                {wipGroup.length > 0 && (
                  <>
                    <div class="px-list-group-sep wip">
                      <span>NEEDS ATTENTION</span>
                      <span>{wipGroup.length}</span>
                    </div>
                    {wipGroup.map(renderListRow)}
                  </>
                )}
                {activeGroup.length > 0 && (
                  <>
                    <div class="px-list-group-sep active">
                      <span>IN FLOW</span>
                      <span>{activeGroup.length}</span>
                    </div>
                    {activeGroup.map(renderListRow)}
                  </>
                )}
                {dormantGroup.length > 0 && (
                  <>
                    <div
                      class="px-list-group-sep dormant clickable"
                      onClick={() => setDormantCollapsed(!dormantCollapsed)}
                    >
                      <span>ARCHIVE · DORMANT</span>
                      <span>
                        {dormantGroup.length}{" "}
                        {dormantCollapsed ? "▸" : "▾"}
                      </span>
                    </div>
                    {!dormantCollapsed && dormantGroup.map(renderListRow)}
                  </>
                )}
              </>
            ) : (
              visibleProjects.map(renderListRow)
            )}
          </div>
        </section>
      )}
    </div>
  );
}
