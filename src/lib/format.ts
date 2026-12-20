import type { PaletteId } from "../pixelArt";
import type { Session } from "../types";

export const VALID_PALETTES: PaletteId[] = [
  "espresso",
  "nordic",
  "carbon",
  "matcha",
  "latte",
  "auto",
];

export const PROVIDER_DEFAULT_URLS: Record<string, string> = {
  opencode_go: "https://opencode.ai/inference/go",
  opencode_console: "https://opencode.ai/inference",
  gateway: "",
  ollama: "http://localhost:11434",
};

export const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

export function normalizeHarness(
  agent?: string
): "opencode" | "claude-code" | "pi" | "agy" {
  if (agent === "claude-code") return "claude-code";
  if (agent === "pi") return "pi";
  if (agent === "agy") return "agy";
  return "opencode";
}

export function harnessMeta(agent?: string): {
  key: "opencode" | "claude-code" | "pi" | "agy";
  css: "oc" | "cc" | "pi" | "agy";
  label: string;
  short: string;
} {
  switch (normalizeHarness(agent)) {
    case "claude-code":
      return {
        key: "claude-code",
        css: "cc",
        label: "Claude Code",
        short: "CC",
      };
    case "pi":
      return { key: "pi", css: "pi", label: "Pi", short: "π" };
    case "agy":
      return { key: "agy", css: "agy", label: "AGY", short: "AGY" };
    default:
      return { key: "opencode", css: "oc", label: "OpenCode", short: "OC" };
  }
}

export function effectiveDeliveryStatus(
  s: Session
): "shipped" | "wip" | "blocked" | "ignored" {
  if (s.status === "shipped") return "shipped";
  if (s.status === "blocked") return "blocked";
  if (s.status === "ignored") return "ignored";
  if (s.status === "wip") return "wip";
  return s.commits.length > 0 ? "shipped" : "wip";
}

export function sessionTouchedCode(s: Session): boolean {
  return s.filesChanged > 0 || s.additions + s.deletions > 0;
}

export function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(
    2,
    "0"
  )}-${String(d.getDate()).padStart(2, "0")}`;
}

export function parseYmd(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
}

export function addDays(s: string, n: number): string {
  const d = parseYmd(s);
  d.setDate(d.getDate() + n);
  return ymd(d);
}

export function fmtDay(s: string): string {
  return parseYmd(s).toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export function startOfIsoWeek(s: string): string {
  const d = parseYmd(s);
  const diffToMon = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - diffToMon);
  return ymd(d);
}

export function endOfIsoWeek(monday: string): string {
  return addDays(monday, 6);
}

export function fmtShortDay(s: string): string {
  return parseYmd(s).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

export function fmtWeekTitle(
  monday: string,
  sunday: string,
  todayYmd: string
): string {
  const thisMon = startOfIsoWeek(todayYmd);
  const lastMon = addDays(thisMon, -7);
  const prefix =
    monday === thisMon
      ? "This Week"
      : monday === lastMon
      ? "Last Week"
      : "Week";
  return `${prefix} · ${fmtShortDay(monday)} – ${fmtShortDay(sunday)}`;
}

export function fmtTime(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function fmtRelative(ms: number): string {
  if (!ms) return "No activity";
  const diff = Date.now() - ms;
  const mins = Math.floor(diff / 60_000);
  if (mins < 2) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(ms).toLocaleDateString("en-US");
}

export function fmtDur(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`;
}

export function fmtTok(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function obTotal(t: {
  tokensUncachedInput: number;
  tokensCachedInput: number;
  tokensOutput: number;
}): number {
  return t.tokensUncachedInput + t.tokensCachedInput + t.tokensOutput;
}

export function level(n: number): number {
  if (n <= 0) return 0;
  if (n <= 1) return 1;
  if (n <= 3) return 2;
  if (n <= 6) return 3;
  return 4;
}

export function currentStreak(counts: Record<string, number>): number {
  let n = 0;
  let cur = ymd(new Date());
  if (!counts[cur]) cur = addDays(cur, -1);
  while (counts[cur]) {
    n++;
    cur = addDays(cur, -1);
  }
  return n;
}
