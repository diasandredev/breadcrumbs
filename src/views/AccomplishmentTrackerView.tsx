import { useState } from "preact/hooks";
import type { JSX } from "preact";
import { invoke } from "@tauri-apps/api/core";
import { AgentPixelIcon } from "../pixelArt";
import type { Session, TodoItem } from "../types";
import { effectiveDeliveryStatus, fmtShortDay, harnessMeta, sessionTouchedCode } from "../lib/format";

export function AccomplishmentTrackerView({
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

