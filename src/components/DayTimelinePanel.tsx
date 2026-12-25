import { useState } from "preact/hooks";
import type { JSX } from "preact";
import type { Commit, Session } from "../types";
import { fmtDay, fmtShortDay, fmtTime, ymd } from "../lib/format";
import { PixelSessionCard } from "./PixelSessionCard";

export function DayTimelinePanel({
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
  onOpenProjectNarrative,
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
  onOpenProjectNarrative?: (p: string) => void;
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
              onOpenProjectNarrative={onOpenProjectNarrative}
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


export function SearchResultsPanel({
  query,
  sessions,
  standaloneCommits,
  onChanged,
  onSelectProject,
  onOpenProjectNarrative,
}: {
  query: string;
  sessions: Session[];
  standaloneCommits: Commit[];
  onChanged: () => void;
  onSelectProject: (p: string) => void;
  onOpenProjectNarrative?: (p: string) => void;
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
              onOpenProjectNarrative={onOpenProjectNarrative}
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

