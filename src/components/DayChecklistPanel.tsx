import { useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import { invoke } from "@tauri-apps/api/core";
import type { Session, TodoItem } from "../types";
import { fmtShortDay } from "../lib/format";

export function DayChecklistPanel({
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
          <strong>◐ {recentWipSessions.length} SESSION(S) WITHOUT COMMIT</strong>
          Recent AI work in{" "}
          <code>{wipRepos.join(", ")}</code> has no linked{" "}
          <code>git commit</code> yet. Click to review.
        </div>
      )}
    </section>
  );
}

