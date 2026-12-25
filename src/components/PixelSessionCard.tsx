import { useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import { invoke } from "@tauri-apps/api/core";
import { AgentPixelIcon } from "../pixelArt";
import type { Session } from "../types";
import { effectiveDeliveryStatus, fmtDur, fmtShortDay, fmtTime, fmtTok, harnessMeta, ymd } from "../lib/format";
import { buildSessionHandoffPrompt, copyToClipboard } from "../lib/handoff";
import { OpenActionMenu } from "./OpenActionMenu";

export function PixelSessionCard({
  session: s,
  currentDay,
  showDateBadge,
  forceExpanded = false,
  onChanged,
  onSelectProject,
  onOpenProjectNarrative,
}: {
  session: Session;
  currentDay: string;
  showDateBadge?: boolean;
  forceExpanded?: boolean;
  onChanged: () => void;
  onSelectProject: (p: string) => void;
  onOpenProjectNarrative?: (p: string) => void;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const [editingNote, setEditingNote] = useState(false);
  const [noteText, setNoteText] = useState(s.note || "");
  const [savingNote, setSavingNote] = useState(false);
  const [taskCreated, setTaskCreated] = useState(false);
  const [copiedHandoff, setCopiedHandoff] = useState(false);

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

  async function copyHandoff() {
    const prompt = buildSessionHandoffPrompt(s);
    const ok = await copyToClipboard(prompt);
    if (ok) {
      setCopiedHandoff(true);
      setTimeout(() => setCopiedHandoff(false), 1800);
    }
  }

  const statusLabel =
    effStatus === "shipped"
      ? "✓ SHIPPED"
      : effStatus === "blocked"
      ? "⚠ BLOCKED"
      : effStatus === "ignored"
      ? "IGNORED"
      : "◐ WIP";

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
          {onOpenProjectNarrative && (
            <button
              type="button"
              class="px-proj-jump"
              onClick={(e) => {
                e.stopPropagation();
                onOpenProjectNarrative(s.projectName);
              }}
              title={`Open ${s.projectName} timeline & Ship Rate`}
            >
              ↗
            </button>
          )}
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
                  ◐ WIP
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
                class={`px-mini-btn ${copiedHandoff ? "px-handoff-ok" : ""}`}
                onClick={copyHandoff}
                title="Copy a continuation prompt for your next coding agent session"
              >
                {copiedHandoff ? "✓ COPIED" : "HANDOFF"}
              </button>
              <OpenActionMenu
                label="MORE"
                compact
                align="right"
                extras={[
                  ...(onOpenProjectNarrative
                    ? [
                        {
                          label: "View project timeline",
                          onSelect: () => onOpenProjectNarrative(s.projectName),
                        },
                      ]
                    : []),
                  {
                    label: taskCreated ? "✓ Task created" : "Create follow-up task",
                    onSelect: createFollowUpTask,
                  },
                  {
                    label: s.note ? "Edit note" : "Add note",
                    onSelect: () => setEditingNote(!editingNote),
                  },
                ]}
              />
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

