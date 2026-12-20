import { useState } from "preact/hooks";
import type { JSX } from "preact";
import { invoke } from "@tauri-apps/api/core";
import { AgentPixelIcon } from "../pixelArt";
import type { Commit, ProjectInfo, RepoGitStatus, Session, TodoItem } from "../types";
import { effectiveDeliveryStatus, fmtRelative, fmtTok, harnessMeta, normalizeHarness } from "../lib/format";

export function ProjectsAndHarnessesView({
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

