import type { Commit, RepoGitStatus, Session, TodoItem } from "../types";
import { effectiveDeliveryStatus, fmtDur, fmtRelative, harnessMeta } from "./format";

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      return true;
    } catch {
      return false;
    }
  }
}

export function buildSessionHandoffPrompt(
  session: Session,
  gitStatus?: RepoGitStatus
): string {
  const agent = harnessMeta(session.agent).label;
  const eff = effectiveDeliveryStatus(session);
  const lines: string[] = [
    `I'm resuming work on **${session.projectName}**${
      gitStatus?.branch ? ` (branch \`${gitStatus.branch}\`)` : ""
    }.`,
    "",
    "### Previous Session Context",
    `- **Title:** ${session.title || "(untitled session)"}`,
    `- **Agent / Model:** ${agent}${session.modelId ? ` · ${session.modelId}` : ""}`,
    `- **Last active:** ${fmtRelative(session.endedAtMs)} (${fmtDur(
      Math.max(0, session.endedAtMs - session.startedAtMs)
    )})`,
    `- **Status:** ${eff.toUpperCase()}`,
  ];

  if (session.filesChanged > 0 || session.additions + session.deletions > 0) {
    lines.push(
      `- **Scope touched:** ${session.filesChanged} file(s)` +
        (session.additions + session.deletions > 0
          ? ` (+${session.additions} / -${session.deletions})`
          : "")
    );
  }

  if (gitStatus && gitStatus.dirtyFiles + gitStatus.untrackedFiles > 0) {
    lines.push(
      `- **Working tree:** ${gitStatus.dirtyFiles} modified, ${gitStatus.untrackedFiles} untracked file(s) uncommitted`
    );
  }

  if (session.note && session.note.trim()) {
    lines.push("", "### Notes / Decisions", session.note.trim());
  }

  if (session.commits.length > 0) {
    lines.push("", "### Commits Already Landed");
    for (const c of session.commits.slice(0, 6)) {
      lines.push(`- \`${c.hash.slice(0, 7)}\` ${c.message}`);
    }
  } else {
    lines.push("", "### Next Step", "No commit landed from the previous session yet.");
  }

  lines.push(
    "",
    "Please inspect the current git status and diff, summarize what is still pending, and let's continue from where we left off."
  );

  return lines.join("\n");
}

export function buildProjectHandoffPrompt(params: {
  projectName: string;
  projectPath?: string;
  sessions: Session[];
  commits: Commit[];
  todos: TodoItem[];
  gitStatus?: RepoGitStatus;
}): string {
  const { projectName, projectPath, sessions, commits, todos, gitStatus } = params;
  const recentSessions = [...sessions]
    .filter((s) => effectiveDeliveryStatus(s) !== "ignored")
    .sort((a, b) => b.endedAtMs - a.endedAtMs)
    .slice(0, 3);
  const pendingTodos = todos
    .filter((t) => t.status === "pending")
    .slice(0, 5);
  const recentCommits = [...commits]
    .sort((a, b) => b.committedAtMs - a.committedAtMs)
    .slice(0, 5);

  const lines: string[] = [
    `I'm picking up work on **${projectName}**${
      gitStatus?.branch ? ` (branch \`${gitStatus.branch}\`)` : ""
    }.`,
  ];

  if (projectPath) {
    lines.push(`Workspace: \`${projectPath}\``);
  }

  if (gitStatus && gitStatus.dirtyFiles + gitStatus.untrackedFiles > 0) {
    lines.push(
      `Current git state: **${gitStatus.dirtyFiles} modified, ${gitStatus.untrackedFiles} untracked** file(s).`
    );
  }

  if (recentSessions.length > 0) {
    lines.push("", "### Recent Agent Sessions");
    for (const s of recentSessions) {
      const status = effectiveDeliveryStatus(s).toUpperCase();
      lines.push(
        `- [${status}] ${s.title || "(untitled)"} (${harnessMeta(s.agent).short}, ${fmtRelative(
          s.endedAtMs
        )}, ${s.filesChanged}f, ${s.commits.length}c)`
      );
      if (s.note?.trim()) {
        lines.push(`  - Note: ${s.note.trim()}`);
      }
    }
  }

  if (recentCommits.length > 0) {
    lines.push("", "### Recent Commits");
    for (const c of recentCommits) {
      lines.push(`- \`${c.hash.slice(0, 7)}\` ${c.message}`);
    }
  }

  if (pendingTodos.length > 0) {
    lines.push("", "### Pending Tasks");
    for (const t of pendingTodos) {
      lines.push(`- [ ] ${t.title}`);
    }
  }

  lines.push(
    "",
    "Review the repo state (git status / diff) and help me decide the cleanest next step."
  );

  return lines.join("\n");
}
