import { useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { invoke } from "@tauri-apps/api/core";
import { AgentPixelIcon } from "../pixelArt";
import type { Commit, ProjectInfo, RepoGitStatus, Session, TodoItem } from "../types";
import {
  effectiveDeliveryStatus,
  fmtDur,
  fmtRelative,
  fmtShortDay,
  fmtTime,
  fmtTok,
  harnessMeta,
  ymd,
} from "../lib/format";
import { buildProjectHandoffPrompt, buildSessionHandoffPrompt, copyToClipboard } from "../lib/handoff";
import { OpenActionMenu } from "./OpenActionMenu";

type NarrativeItem =
  | { kind: "session"; day: string; ts: number; session: Session }
  | { kind: "commit"; day: string; ts: number; commit: Commit }
  | { kind: "todo"; day: string; ts: number; todo: TodoItem };

export function ProjectNarrativePanel({
  projectName,
  projectInfo,
  gitStatus,
  sessions,
  standaloneCommits,
  todos,
  onBack,
  onChanged,
  onOpenInJournal,
}: {
  projectName: string;
  projectInfo?: ProjectInfo;
  gitStatus?: RepoGitStatus;
  sessions: Session[];
  standaloneCommits: Commit[];
  todos: TodoItem[];
  onBack: () => void;
  onChanged: () => void;
  onOpenInJournal: (projectName: string) => void;
}): JSX.Element {
  const [copiedProject, setCopiedProject] = useState(false);
  const [copiedSessionId, setCopiedSessionId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const projSessions = useMemo(
    () =>
      sessions
        .filter((s) => s.projectName.toLowerCase() === projectName.toLowerCase())
        .sort((a, b) => b.endedAtMs - a.endedAtMs),
    [sessions, projectName]
  );

  const projCommits = useMemo(() => {
    const byHash = new Map<string, Commit>();
    for (const s of projSessions) {
      for (const c of s.commits) byHash.set(c.hash, c);
    }
    for (const c of standaloneCommits) {
      if ((c.projectName || "").toLowerCase() === projectName.toLowerCase()) {
        byHash.set(c.hash, c);
      }
    }
    return Array.from(byHash.values()).sort(
      (a, b) => b.committedAtMs - a.committedAtMs
    );
  }, [projSessions, standaloneCommits, projectName]);

  const projStandaloneCommits = useMemo(
    () =>
      standaloneCommits.filter(
        (c) => (c.projectName || "").toLowerCase() === projectName.toLowerCase()
      ),
    [standaloneCommits, projectName]
  );

  const projTodos = useMemo(
    () =>
      todos.filter(
        (t) => (t.projectName || "").toLowerCase() === projectName.toLowerCase()
      ),
    [todos, projectName]
  );

  // Metrics & ROI
  const stats = useMemo(() => {
    const nonIgnored = projSessions.filter(
      (s) => effectiveDeliveryStatus(s) !== "ignored"
    );
    const shipped = nonIgnored.filter(
      (s) =>
        effectiveDeliveryStatus(s) === "shipped" || s.commits.length > 0
    ).length;
    const shipRate =
      nonIgnored.length > 0
        ? Math.round((shipped / nonIgnored.length) * 100)
        : 0;
    const totalTokens = projSessions.reduce(
      (acc, s) => acc + s.tokensInput + s.tokensOutput,
      0
    );
    const totalCommits = Math.max(
      projectInfo?.totalCommits ?? 0,
      projCommits.length
    );
    const pendingTodos = projTodos.filter((t) => t.status === "pending").length;
    const uncommittedCount = nonIgnored.filter(
      (s) =>
        s.commits.length === 0 &&
        s.filesChanged > 0 &&
        effectiveDeliveryStatus(s) !== "shipped"
    ).length;
    return {
      nonIgnoredCount: nonIgnored.length,
      shipped,
      shipRate,
      totalTokens,
      totalCommits,
      pendingTodos,
      uncommittedCount,
    };
  }, [projSessions, projCommits, projTodos, projectInfo]);

  // Unified chronological timeline grouped by day
  const groupedDays = useMemo(() => {
    const items: NarrativeItem[] = [];
    for (const s of projSessions) {
      items.push({
        kind: "session",
        day: s.endedDate || ymd(new Date(s.endedAtMs)),
        ts: s.endedAtMs,
        session: s,
      });
    }
    for (const c of projStandaloneCommits) {
      const day = ymd(new Date(c.committedAtMs));
      items.push({ kind: "commit", day, ts: c.committedAtMs, commit: c });
    }
    for (const t of projTodos) {
      const ts = t.createdAtMs || new Date(`${t.day}T12:00:00`).getTime();
      items.push({ kind: "todo", day: t.day, ts, todo: t });
    }
    items.sort((a, b) => b.ts - a.ts);

    const groups: { day: string; items: NarrativeItem[] }[] = [];
    const byDay = new Map<string, NarrativeItem[]>();
    for (const it of items) {
      const arr = byDay.get(it.day);
      if (arr) {
        arr.push(it);
      } else {
        const next = [it];
        byDay.set(it.day, next);
        groups.push({ day: it.day, items: next });
      }
    }
    return groups;
  }, [projSessions, projStandaloneCommits, projTodos]);

  const dirtyTotal = gitStatus
    ? gitStatus.dirtyFiles + gitStatus.untrackedFiles
    : 0;

  async function handleCopyProjectHandoff() {
    const prompt = buildProjectHandoffPrompt({
      projectName,
      projectPath: projectInfo?.path,
      sessions: projSessions,
      commits: projCommits,
      todos: projTodos,
      gitStatus,
    });
    const ok = await copyToClipboard(prompt);
    if (ok) {
      setCopiedProject(true);
      setTimeout(() => setCopiedProject(false), 1800);
    }
  }

  async function handleCopySessionHandoff(s: Session) {
    const ok = await copyToClipboard(buildSessionHandoffPrompt(s, gitStatus));
    if (ok) {
      setCopiedSessionId(s.id);
      setTimeout(
        () => setCopiedSessionId((cur) => (cur === s.id ? null : cur)),
        1800
      );
    }
  }

  async function handleSetSessionStatus(
    id: string,
    status: "shipped" | "wip" | "ignored"
  ) {
    setBusyId(id);
    try {
      await invoke("set_session_status", { sessionId: id, status });
      onChanged();
    } catch (e) {
      console.error(e);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div class="px-view px-narrative-view">
      <div class="px-narrative-top">
        <button type="button" class="px-key-btn" onClick={onBack}>
          ← PROJECTS
        </button>

        <div class="px-narrative-actions">
          <button
            type="button"
            class={`px-btn-brand ${copiedProject ? "active" : ""}`}
            onClick={handleCopyProjectHandoff}
          >
            {copiedProject ? "✓ HANDOFF COPIED" : "COPY HANDOFF"}
          </button>
          <OpenActionMenu
            path={projectInfo?.path}
            align="right"
            extras={[
              {
                label: "Filter in Journal",
                onSelect: () => onOpenInJournal(projectName),
              },
            ]}
          />
        </div>
      </div>

      <section class="px-panel px-narrative-hero">
        <div class="px-narrative-hero-row">
          <div>
            <div class="px-narrative-title-line">
              <h1 class="px-page-title">{projectName}</h1>
              {gitStatus?.branch && (
                <span class="px-git-branch-pill">{gitStatus.branch}</span>
              )}
              {dirtyTotal > 0 && (
                <span class="px-flag-chip dirty">{dirtyTotal} DIRTY</span>
              )}
              {stats.uncommittedCount > 0 && (
                <span class="px-flag-chip pending">
                  {stats.uncommittedCount} UNCOMMITTED SESS
                </span>
              )}
            </div>
            {projectInfo?.path && (
              <p class="px-repo-path" style={{ marginTop: "4px" }}>
                {projectInfo.path}
              </p>
            )}
          </div>
        </div>

        <div class="px-narrative-stats">
          <div class="px-narr-stat">
            <span class="px-narr-label">SHIP RATE</span>
            <strong class="px-narr-val ok">{stats.shipRate}%</strong>
            <span class="px-hint">
              {stats.shipped}/{stats.nonIgnoredCount} sessions
            </span>
          </div>
          <div class="px-narr-stat">
            <span class="px-narr-label">COMMITS</span>
            <strong class="px-narr-val">{stats.totalCommits}</strong>
            <span class="px-hint">total in repo</span>
          </div>
          <div class="px-narr-stat">
            <span class="px-narr-label">TOKENS</span>
            <strong class="px-narr-val">{fmtTok(stats.totalTokens)}</strong>
            <span class="px-hint">
              {stats.totalCommits > 0
                ? `${fmtTok(Math.round(stats.totalTokens / stats.totalCommits))}/commit`
                : "no commits"}
            </span>
          </div>
          <div class="px-narr-stat">
            <span class="px-narr-label">OPEN TODOS</span>
            <strong class="px-narr-val">{stats.pendingTodos}</strong>
            <span class="px-hint">linked to project</span>
          </div>
        </div>
      </section>

      <section class="px-panel">
        <div class="px-panel-header">
          <span class="px-panel-title">UNIFIED TIMELINE</span>
          <span class="px-count-pill">
            {groupedDays.length} DAY{groupedDays.length === 1 ? "" : "S"}
          </span>
        </div>

        {groupedDays.length === 0 ? (
          <div class="px-empty-box">
            <strong>NO ACTIVITY RECORDED YET</strong>
            Sessions, commits, and todos for this project will appear here in
            chronological order.
          </div>
        ) : (
          <div class="px-narr-timeline">
            {groupedDays.map((group) => (
              <div key={group.day} class="px-narr-day">
                <div class="px-narr-day-head">
                  <span>{fmtShortDay(group.day)}</span>
                  <span class="px-hint">{group.day}</span>
                </div>

                <div class="px-narr-day-items">
                  {group.items.map((it) => {
                    if (it.kind === "session") {
                      const s = it.session;
                      const hm = harnessMeta(s.agent);
                      const eff = effectiveDeliveryStatus(s);
                      const hasGap =
                        s.commits.length === 0 &&
                        s.filesChanged > 0 &&
                        eff !== "shipped" &&
                        eff !== "ignored";
                      const busy = busyId === s.id;
                      return (
                        <div
                          key={`s-${s.id}`}
                          class={`px-narr-item session ${eff} ${
                            hasGap ? "has-gap" : ""
                          }`}
                        >
                          <div class="px-narr-item-top">
                            <span class="px-narr-dot session" />
                            <AgentPixelIcon agent={hm.key} />
                            <strong class="px-narr-item-title">
                              {s.title || "(untitled session)"}
                            </strong>
                            <span class={`px-status-btn ${eff} active`}>
                              {eff.toUpperCase()}
                            </span>
                            <span class="px-narr-time">
                              {fmtTime(s.endedAtMs)} ·{" "}
                              {fmtDur(Math.max(0, s.endedAtMs - s.startedAtMs))}
                            </span>
                          </div>

                          <div class="px-narr-item-meta">
                            <span>{hm.label}</span>
                            {s.modelId && <span>· {s.modelId}</span>}
                            <span>· {s.filesChanged}f</span>
                            <span>
                              · {fmtTok(s.tokensInput + s.tokensOutput)} tok
                            </span>
                            <span>· {fmtRelative(s.endedAtMs)}</span>
                            {hasGap && (
                              <span class="px-narr-gap-tag">
                                ⚠ No commit linked
                              </span>
                            )}
                          </div>

                          {s.note && (
                            <div class="px-narr-note">📌 {s.note}</div>
                          )}

                          {s.commits.length > 0 && (
                            <div class="px-narr-subcommits">
                              {s.commits.map((c) => (
                                <div key={c.hash} class="px-commit-row">
                                  <span class="px-commit-hash">
                                    {c.hash.slice(0, 7)}
                                  </span>
                                  <span>{c.message}</span>
                                </div>
                              ))}
                            </div>
                          )}

                          <div class="px-narr-item-actions">
                            <button
                              type="button"
                              class="px-mini-btn"
                              onClick={() => handleCopySessionHandoff(s)}
                            >
                              {copiedSessionId === s.id
                                ? "✓ COPIED"
                                : "HANDOFF"}
                            </button>
                            {eff !== "shipped" && (
                              <button
                                type="button"
                                class="px-status-btn shipped"
                                disabled={busy}
                                onClick={() =>
                                  handleSetSessionStatus(s.id, "shipped")
                                }
                              >
                                ✓ SHIP
                              </button>
                            )}
                            {eff !== "ignored" && (
                              <button
                                type="button"
                                class="px-status-btn ignored"
                                disabled={busy}
                                onClick={() =>
                                  handleSetSessionStatus(s.id, "ignored")
                                }
                              >
                                IGNORE
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    }

                    if (it.kind === "commit") {
                      const c = it.commit;
                      return (
                        <div key={`c-${c.hash}`} class="px-narr-item commit">
                          <div class="px-narr-item-top">
                            <span class="px-narr-dot commit" />
                            <span class="px-commit-hash">
                              {c.hash.slice(0, 7)}
                            </span>
                            <span class="px-narr-item-title">{c.message}</span>
                            <span class="px-narr-time">
                              {fmtTime(c.committedAtMs)}
                            </span>
                          </div>
                        </div>
                      );
                    }

                    const t = it.todo;
                    return (
                      <div key={`t-${t.id}`} class={`px-narr-item todo ${t.status}`}>
                        <div class="px-narr-item-top">
                          <span class="px-narr-dot todo" />
                          <span class="px-folder-tag">
                            {t.status === "done" ? "DONE" : "TODO"}
                          </span>
                          <span class="px-narr-item-title">{t.title}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
