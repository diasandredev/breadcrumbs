import { useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { invoke } from "@tauri-apps/api/core";
import { AgentPixelIcon } from "../pixelArt";
import type { ProjectInfo, RepoGitStatus, Session, TodoItem } from "../types";
import {
  effectiveDeliveryStatus,
  fmtDur,
  fmtRelative,
  harnessMeta,
  ymd,
} from "../lib/format";
import { buildSessionHandoffPrompt, copyToClipboard } from "../lib/handoff";
import { OpenActionMenu } from "./OpenActionMenu";

export function MorningBriefPanel({
  sessions,
  projects,
  repoStatuses,
  todos,
  onChanged,
  onOpenProject,
  onJumpToDay,
}: {
  sessions: Session[];
  projects: ProjectInfo[];
  repoStatuses: Record<string, RepoGitStatus>;
  todos: TodoItem[];
  onChanged: () => void;
  onOpenProject: (projectName: string) => void;
  onJumpToDay: (day: string) => void;
}): JSX.Element | null {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem("breadcrumbs.morningBrief.collapsed") === "1";
    } catch {
      return false;
    }
  });
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  function toggleCollapsed() {
    const next = !collapsed;
    setCollapsed(next);
    try {
      localStorage.setItem("breadcrumbs.morningBrief.collapsed", next ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }

  const projectByName = useMemo(() => {
    const map = new Map<string, ProjectInfo>();
    for (const p of projects) {
      map.set(p.name.toLowerCase(), p);
    }
    return map;
  }, [projects]);

  const { hotSession, looseEnds, overdueTodos } = useMemo(() => {
    const now = Date.now();
    const active = [...sessions]
      .filter((s) => effectiveDeliveryStatus(s) !== "ignored")
      .sort((a, b) => b.endedAtMs - a.endedAtMs);

    const hot = active[0] ?? null;

    // Loose ends: sessions in the last 21 days that touched files or are WIP/blocked
    // with zero landed commits, excluding the single "hot" session already featured.
    const loose = active
      .filter((s) => {
        if (hot && s.id === hot.id) return false;
        const ageMs = now - s.endedAtMs;
        if (ageMs > 21 * 86_400_000) return false;
        const eff = effectiveDeliveryStatus(s);
        if (eff === "shipped" || eff === "ignored") return false;
        return s.commits.length === 0 && (s.filesChanged > 0 || eff === "blocked");
      })
      .slice(0, 4);

    const today = ymd(new Date());
    const overdue = todos
      .filter((t) => t.status === "pending" && t.day <= today)
      .sort((a, b) => a.day.localeCompare(b.day))
      .slice(0, 3);

    return { hotSession: hot, looseEnds: loose, overdueTodos: overdue };
  }, [sessions, todos]);

  if (!hotSession && looseEnds.length === 0 && overdueTodos.length === 0) {
    return null;
  }

  const hotProject = hotSession
    ? projectByName.get(hotSession.projectName.toLowerCase())
    : undefined;
  const hotGit = hotProject ? repoStatuses[hotProject.id] : undefined;
  const hotDirty = hotGit ? hotGit.dirtyFiles + hotGit.untrackedFiles : 0;

  async function handleHandoff(s: Session, gitStatus?: RepoGitStatus) {
    const prompt = buildSessionHandoffPrompt(s, gitStatus);
    const ok = await copyToClipboard(prompt);
    if (ok) {
      setCopiedId(s.id);
      setTimeout(() => setCopiedId((cur) => (cur === s.id ? null : cur)), 1800);
    }
  }

  async function handleSetStatus(s: Session, status: "shipped" | "ignored") {
    setBusyId(s.id);
    try {
      await invoke("set_session_status", { sessionId: s.id, status });
      onChanged();
    } catch (e) {
      console.error(e);
    } finally {
      setBusyId(null);
    }
  }

  async function handleCreateTodo(s: Session) {
    setBusyId(s.id);
    try {
      await invoke("add_todo", {
        day: ymd(new Date()),
        title: `Wrap up: ${s.title}`,
        projectName: s.projectName,
        priority: effectiveDeliveryStatus(s) === "blocked" ? "high" : "normal",
        linkedSessionId: s.id,
      });
      onChanged();
    } catch (e) {
      console.error(e);
    } finally {
      setBusyId(null);
    }
  }

  const looseBadge = looseEnds.length;

  return (
    <section class="px-panel px-brief-panel">
      <div class="px-panel-header px-brief-head" onClick={toggleCollapsed}>
        <div class="px-brief-head-left">
          <span class="px-panel-title">WHERE YOU LEFT OFF</span>
          {looseBadge > 0 && (
            <span class="px-flag-chip dirty">
              {looseBadge} UNCOMMITTED
            </span>
          )}
          {overdueTodos.length > 0 && (
            <span class="px-flag-chip pending">
              {overdueTodos.length} OPEN TODO{overdueTodos.length > 1 ? "S" : ""}
            </span>
          )}
        </div>
        <button type="button" class="px-band-toggle">
          {collapsed ? "SHOW ▸" : "HIDE ▾"}
        </button>
      </div>

      {!collapsed && (
        <div class="px-brief-grid">
          {hotSession && (
            <div class="px-brief-card hot">
              <div class="px-brief-card-kicker">
                <span>LATEST ACTIVE SESSION</span>
                <span>{fmtRelative(hotSession.endedAtMs)}</span>
              </div>
              <div class="px-brief-title-row">
                <AgentPixelIcon agent={harnessMeta(hotSession.agent).key} />
                <button
                  type="button"
                  class="px-proj-tag"
                  onClick={() => onOpenProject(hotSession.projectName)}
                  title={`Open ${hotSession.projectName} narrative`}
                >
                  {hotSession.projectName}
                </button>
                {hotGit?.branch && (
                  <span class="px-git-branch-pill">{hotGit.branch}</span>
                )}
                {hotDirty > 0 && (
                  <span class="px-flag-chip dirty">{hotDirty} DIRTY</span>
                )}
              </div>
              <div class="px-brief-sess-title" title={hotSession.title}>
                {hotSession.title || "(untitled session)"}
              </div>
              <div class="px-brief-meta">
                <span>{fmtDur(Math.max(0, hotSession.endedAtMs - hotSession.startedAtMs))}</span>
                <span>·</span>
                <span>{hotSession.filesChanged} files</span>
                <span>·</span>
                <span>
                  {hotSession.commits.length === 1
                    ? "1 commit"
                    : hotSession.commits.length > 1
                    ? `${hotSession.commits.length} commits`
                    : "no commit yet"}
                </span>
              </div>
              <div class="px-brief-actions">
                <button
                  type="button"
                  class={`px-btn-brand px-brief-cta ${
                    copiedId === hotSession.id ? "active" : ""
                  }`}
                  onClick={() => handleHandoff(hotSession, hotGit)}
                  title="Copy continuation prompt to resume in any agent"
                >
                  {copiedId === hotSession.id ? "✓ PROMPT COPIED" : "COPY HANDOFF"}
                </button>
                <OpenActionMenu
                  path={hotProject?.path}
                  extras={[
                    {
                      label: "View project timeline",
                      onSelect: () => onOpenProject(hotSession.projectName),
                    },
                    {
                      label: "Jump to session day",
                      onSelect: () => onJumpToDay(hotSession.endedDate),
                    },
                  ]}
                />
              </div>
            </div>
          )}

          {looseEnds.length > 0 && (
            <div class="px-brief-card loose">
              <div class="px-brief-card-kicker">
                <span>UNCOMMITTED DECISIONS</span>
                <span>{looseEnds.length} OPEN</span>
              </div>
              <div class="px-loose-list">
                {looseEnds.map((s) => {
                  const p = projectByName.get(s.projectName.toLowerCase());
                  const st = p ? repoStatuses[p.id] : undefined;
                  const busy = busyId === s.id;
                  return (
                    <div key={s.id} class="px-loose-row">
                      <div class="px-loose-main">
                        <span class="px-loose-proj">{s.projectName}</span>
                        <span class="px-loose-title" title={s.title}>
                          {s.title}
                        </span>
                        <span class="px-loose-age">
                          {fmtRelative(s.endedAtMs)} · {s.filesChanged}f
                        </span>
                      </div>
                      <div class="px-loose-btns">
                        <button
                          type="button"
                          class="px-mini-btn"
                          disabled={busy}
                          onClick={() => handleHandoff(s, st)}
                          title="Copy handoff prompt"
                        >
                          {copiedId === s.id ? "✓" : "HO"}
                        </button>
                        <button
                          type="button"
                          class="px-status-btn shipped"
                          disabled={busy}
                          onClick={() => handleSetStatus(s, "shipped")}
                          title="Mark as shipped"
                        >
                          ✓
                        </button>
                        <button
                          type="button"
                          class="px-mini-btn"
                          disabled={busy}
                          onClick={() => handleCreateTodo(s)}
                          title="Turn into TODO"
                        >
                          +
                        </button>
                        <button
                          type="button"
                          class="px-status-btn ignored"
                          disabled={busy}
                          onClick={() => handleSetStatus(s, "ignored")}
                          title="Dismiss / ignore"
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {overdueTodos.length > 0 && looseEnds.length === 0 && (
            <div class="px-brief-card loose">
              <div class="px-brief-card-kicker">
                <span>OPEN TASKS</span>
                <span>{overdueTodos.length}</span>
              </div>
              <div class="px-loose-list">
                {overdueTodos.map((t) => (
                  <div key={t.id} class="px-loose-row">
                    <div class="px-loose-main">
                      {t.projectName && (
                        <span class="px-loose-proj">{t.projectName}</span>
                      )}
                      <span class="px-loose-title" title={t.title}>
                        {t.title}
                      </span>
                      <span class="px-loose-age">{t.day}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
