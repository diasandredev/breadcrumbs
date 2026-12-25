import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { invoke } from "@tauri-apps/api/core";
import { ShareReportCardModal } from "../components/ShareReportCardModal";
import { OpenActionMenu } from "../components/OpenActionMenu";
import type { RangeId, ReportFormat, ReportHistoryItem, Session } from "../types";
import { effectiveDeliveryStatus, fmtRelative, fmtTok } from "../lib/format";

type ReportLang = "en" | "pt-br";
type ReportTone = "direct" | "executive" | "technical";

const REPORT_TONES: { id: ReportTone; label: string; guidance: string }[] = [
  {
    id: "direct",
    label: "Direct",
    guidance:
      "Write in clear, direct prose explaining concretely what was built, changed and fixed without fluff.",
  },
  {
    id: "executive",
    label: "Executive",
    guidance:
      "Audience: engineering manager / stakeholders. Focus on outcomes, product impact and blockers; skip low-level code details.",
  },
  {
    id: "technical",
    label: "Technical",
    guidance:
      "Audience: senior engineers. Include concrete architectural decisions, modules touched, refactors and bug root causes.",
  },
];

function renderInlineMarkdown(text: string): (string | JSX.Element)[] {
  const parts: (string | JSX.Element)[] = [];
  const regex = /(\*\*[^*]+\*\*|`[^`]+`|_[^_]+_)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      parts.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("`") && token.endsWith("`")) {
      parts.push(
        <code key={key++} class="px-md-code">
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith("_") && token.endsWith("_")) {
      parts.push(
        <em key={key++} class="px-md-em">
          {token.slice(1, -1)}
        </em>
      );
    }
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

function MarkdownPreview({ content }: { content: string }): JSX.Element {
  const lines = content.split(/\r?\n/);
  return (
    <div class="px-md-view">
      {lines.map((line, idx) => {
        const trimmed = line.trim();
        if (!trimmed) return <div key={idx} class="px-md-spacer" />;
        if (trimmed === "---" || trimmed === "***") {
          return <hr key={idx} class="px-md-hr" />;
        }
        if (trimmed.startsWith("# ")) {
          return (
            <h2 key={idx} class="px-md-h1">
              {renderInlineMarkdown(trimmed.slice(2))}
            </h2>
          );
        }
        if (trimmed.startsWith("## ")) {
          return (
            <h3 key={idx} class="px-md-h2">
              {renderInlineMarkdown(trimmed.slice(3))}
            </h3>
          );
        }
        if (trimmed.startsWith("### ")) {
          return (
            <h4 key={idx} class="px-md-h3">
              {renderInlineMarkdown(trimmed.slice(4))}
            </h4>
          );
        }
        const bulletMatch = line.match(/^(\s*)[-*]\s+(.*)$/);
        if (bulletMatch) {
          const nested = bulletMatch[1].length >= 2;
          let body = bulletMatch[2];
          let checkState: "done" | "pending" | null = null;
          if (body.startsWith("[x] ") || body.startsWith("[X] ")) {
            checkState = "done";
            body = body.slice(4);
          } else if (body.startsWith("[ ] ")) {
            checkState = "pending";
            body = body.slice(4);
          }
          return (
            <div key={idx} class={`px-md-li ${nested ? "nested" : ""}`}>
              <span
                class={`px-md-bullet ${
                  checkState === "done"
                    ? "done"
                    : checkState === "pending"
                    ? "pending"
                    : ""
                }`}
              >
                {checkState === "done"
                  ? "✓"
                  : checkState === "pending"
                  ? "☐"
                  : nested
                  ? "◦"
                  : "•"}
              </span>
              <span class="px-md-li-text">{renderInlineMarkdown(body)}</span>
            </div>
          );
        }
        return (
          <p key={idx} class="px-md-p">
            {renderInlineMarkdown(trimmed)}
          </p>
        );
      })}
    </div>
  );
}

const REPORTS_STORAGE_KEY = "breadcrumbs-reports-state";

interface PersistedReportsState {
  range: RangeId;
  format: ReportFormat;
  reportLang: ReportLang;
  reportTone: ReportTone;
  aiInstructions: string;
  drafts: Record<string, { content: string; isAiRefined: boolean }>;
}

function loadPersistedReports(): PersistedReportsState {
  try {
    const raw = localStorage.getItem(REPORTS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PersistedReportsState>;
      return {
        range: parsed.range || "today",
        format: parsed.format || "standup",
        reportLang: parsed.reportLang === "pt-br" ? "pt-br" : "en",
        reportTone:
          parsed.reportTone === "executive" || parsed.reportTone === "technical"
            ? parsed.reportTone
            : "direct",
        aiInstructions: parsed.aiInstructions || "",
        drafts: parsed.drafts && typeof parsed.drafts === "object" ? parsed.drafts : {},
      };
    }
  } catch {
    // ignore corrupt storage
  }
  return {
    range: "today",
    format: "standup",
    reportLang: "en",
    reportTone: "direct",
    aiInstructions: "",
    drafts: {},
  };
}


export function ReportsStudio({
  sessions,
  projects,
}: {
  sessions: Session[];
  projects: string[];
}): JSX.Element {
  const initial = useRef<PersistedReportsState>(loadPersistedReports()).current;
  const [range, setRange] = useState<RangeId>(initial.range);
  const [format, setFormat] = useState<ReportFormat>(initial.format);
  const [viewMode, setViewMode] = useState<"preview" | "raw">("preview");
  const [baseReport, setBaseReport] = useState<string>("");
  const [drafts, setDrafts] = useState<
    Record<string, { content: string; isAiRefined: boolean }>
  >(initial.drafts);
  const [copied, setCopied] = useState(false);
  const [enhancing, setEnhancing] = useState(false);
  const [aiError, setAiError] = useState<string>("");
  const [reportLang, setReportLang] = useState<ReportLang>(initial.reportLang);
  const [reportTone, setReportTone] = useState<ReportTone>(initial.reportTone);
  const [aiInstructions, setAiInstructions] = useState(initial.aiInstructions);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyItems, setHistoryItems] = useState<ReportHistoryItem[]>([]);
  const [statusNotice, setStatusNotice] = useState("");
  const [payloadOpen, setPayloadOpen] = useState(false);
  const [payloadText, setPayloadText] = useState("");
  const [payloadLoading, setPayloadLoading] = useState(false);
  const [cardOpen, setCardOpen] = useState(false);

  const draftKey = `${range}:${format}`;
  const activeDraft = drafts[draftKey];
  const report = activeDraft ? activeDraft.content : baseReport;
  const isAiRefined = Boolean(activeDraft?.isAiRefined);

  useEffect(() => {
    try {
      const state: PersistedReportsState = {
        range,
        format,
        reportLang,
        reportTone,
        aiInstructions,
        drafts,
      };
      localStorage.setItem(REPORTS_STORAGE_KEY, JSON.stringify(state));
    } catch {
      // ignore quota errors
    }
  }, [range, format, reportLang, reportTone, aiInstructions, drafts]);

  function boundsForRange(r: RangeId): {
    from: number;
    to: number;
    title: string;
  } {
    const now = new Date();
    const to = now.getTime();
    const startOfToday = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate()
    ).getTime();
    const fmt = (d: Date) =>
      d.toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
      });

    switch (r) {
      case "today":
        return {
          from: startOfToday,
          to,
          title: `Daily Report — ${fmt(now)}`,
        };
      case "yesterday": {
        const yStart = startOfToday - 86_400_000;
        return {
          from: yStart,
          to: startOfToday - 1,
          title: `Yesterday's Report — ${fmt(new Date(yStart))}`,
        };
      }
      case "week": {
        const dow = (now.getDay() + 6) % 7;
        const monday = startOfToday - dow * 86_400_000;
        return {
          from: monday,
          to,
          title: `Weekly Recap — ${fmt(new Date(monday))} to ${fmt(now)}`,
        };
      }
      case "lastWeek": {
        const dow = (now.getDay() + 6) % 7;
        const thisMonday = startOfToday - dow * 86_400_000;
        const lastMonday = thisMonday - 7 * 86_400_000;
        const lastSundayEnd = thisMonday - 1;
        return {
          from: lastMonday,
          to: lastSundayEnd,
          title: `Last Week Recap — ${fmt(new Date(lastMonday))} to ${fmt(
            new Date(lastSundayEnd)
          )}`,
        };
      }
      case "last7":
        return {
          from: startOfToday - 6 * 86_400_000,
          to,
          title: `7-Day Recap — ${fmt(
            new Date(startOfToday - 6 * 86_400_000)
          )} to ${fmt(now)}`,
        };
      case "month":
        return {
          from: new Date(now.getFullYear(), now.getMonth(), 1).getTime(),
          to,
          title: `Monthly Chronicle — ${now.toLocaleDateString("en-US", {
            month: "long",
            year: "numeric",
          })}`,
        };
    }
  }

  async function loadReport(r: RangeId, fmt: ReportFormat) {
    const b = boundsForRange(r);
    setAiError("");
    try {
      const baseFmt = fmt === "full_detailed" ? "detailed" : fmt;
      const md = await invoke<string>("generate_report", {
        fromMs: b.from,
        toMs: b.to,
        title: b.title,
        format: baseFmt,
      });
      setBaseReport(md);
    } catch (e) {
      console.error(e);
      setBaseReport("Failed to generate report.");
    }
  }

  useEffect(() => {
    loadReport(range, format);
  }, [range, format]);

  function updateReportDraft(content: string, refined = isAiRefined) {
    setDrafts((prev) => ({
      ...prev,
      [draftKey]: { content, isAiRefined: refined },
    }));
  }

  function resetCurrentDraft() {
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[draftKey];
      return next;
    });
    loadReport(range, format);
  }

  async function copyMarkdown() {
    try {
      await navigator.clipboard.writeText(report);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch (e) {
      console.error(e);
    }
  }

  function buildFinalInstructions(): string {
    const parts: string[] = [];
    if (reportLang === "pt-br") {
      parts.push("Write the entire report in natural Brazilian Portuguese (PT-BR).");
    } else {
      parts.push("Write the entire report in clear, natural English.");
    }
    const toneObj = REPORT_TONES.find((t) => t.id === reportTone);
    if (toneObj) parts.push(toneObj.guidance);
    const custom = aiInstructions.trim();
    if (custom) parts.push(custom);
    return parts.join(" ");
  }

  async function enhance() {
    if (enhancing) return;
    setEnhancing(true);
    setAiError("");
    const targetKey = draftKey;
    try {
      const b = boundsForRange(range);
      const enhancedMd = await invoke<string>("enhance_report", {
        fromMs: b.from,
        toMs: b.to,
        title: b.title,
        format,
        instructions: buildFinalInstructions(),
      });
      if (enhancedMd) {
        setDrafts((prev) => ({
          ...prev,
          [targetKey]: { content: enhancedMd, isAiRefined: true },
        }));
      }
    } catch (e) {
      console.error(e);
      setAiError(String(e));
    } finally {
      setEnhancing(false);
    }
  }

  const wordCount = report.trim() ? report.trim().split(/\s+/).length : 0;
  const isModified = Boolean(activeDraft);
  const isFullDetailed = format === "full_detailed";

  return (
    <div class="px-view">
      <header class="px-header-bar">
        <div>
          <h1 class="px-page-title">Reports</h1>
          <p class="px-page-sub">
            Daily standups, weekly recaps and AI summaries
          </p>
        </div>
      </header>

      <div class="px-filter-bar">
        <div class="px-filter-pills">
          <button
            class={`px-pill-btn ${range === "today" ? "active" : ""}`}
            onClick={() => setRange("today")}
          >
            Today
          </button>
          <button
            class={`px-pill-btn ${range === "yesterday" ? "active" : ""}`}
            onClick={() => setRange("yesterday")}
          >
            Yesterday
          </button>
          <button
            class={`px-pill-btn ${range === "week" ? "active" : ""}`}
            onClick={() => setRange("week")}
          >
            This Week
          </button>
          <button
            class={`px-pill-btn ${range === "lastWeek" ? "active" : ""}`}
            onClick={() => setRange("lastWeek")}
          >
            Last Week
          </button>
          <button
            class={`px-pill-btn ${range === "last7" ? "active" : ""}`}
            onClick={() => setRange("last7")}
          >
            Last 7 Days
          </button>
          <button
            class={`px-pill-btn ${range === "month" ? "active" : ""}`}
            onClick={() => setRange("month")}
          >
            This Month
          </button>
        </div>

        <div class="px-filter-pills">
          <button
            class={`px-key-btn ${format === "standup" ? "active" : ""}`}
            onClick={() => setFormat("standup")}
          >
            Standup
          </button>
          <button
            class={`px-key-btn ${format === "detailed" ? "active" : ""}`}
            onClick={() => setFormat("detailed")}
          >
            Detailed Log
          </button>
          <button
            class={`px-key-btn ${format === "full_detailed" ? "active" : ""}`}
            onClick={() => setFormat("full_detailed")}
            title="Analyzes actual Git commit diffs and writes a direct narrative per project"
          >
            ✦ Full Detailed
          </button>
        </div>
      </div>

      {/* 2-Column Reports Studio: Left = Preview/Edit, Right = AI Options */}
      <div class="px-reports-layout">
        {/* LEFT: REPORT PREVIEW / EDIT */}
        <section class="px-panel px-report-main-panel">
          <div class="px-panel-header">
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <span class="px-panel-title">
                {isFullDetailed ? "FULL DETAILED REPORT" : "REPORT"}
              </span>
              {isAiRefined && (
                <span class="px-count-pill ok">✦ AI GENERATED</span>
              )}
              <span class="px-hint">{wordCount} words</span>
            </div>

            <div class="px-board-actions">
              <button
                type="button"
                class={`px-key-btn ${viewMode === "preview" ? "active" : ""}`}
                onClick={() => setViewMode("preview")}
              >
                Preview
              </button>
              <button
                type="button"
                class={`px-key-btn ${viewMode === "raw" ? "active" : ""}`}
                onClick={() => setViewMode("raw")}
              >
                Edit
              </button>
              <OpenActionMenu
                label="MORE"
                align="right"
                extras={[
                  {
                    label: "Save to history",
                    onSelect: async () => {
                      try {
                        const b = boundsForRange(range);
                        await invoke("save_report_history", {
                          title: b.title,
                          format,
                          fromMs: b.from,
                          toMs: b.to,
                          content: report,
                          aiEnhanced: isAiRefined,
                        });
                        setStatusNotice("✓ Saved to history");
                        setTimeout(() => setStatusNotice(""), 2400);
                        if (historyOpen) {
                          const items = await invoke<ReportHistoryItem[]>(
                            "list_report_history",
                            { limit: 30 }
                          );
                          setHistoryItems(items);
                        }
                      } catch (e) {
                        setStatusNotice(String(e));
                      }
                    },
                  },
                  {
                    label: "Export Markdown (.md)",
                    onSelect: async () => {
                      try {
                        const fname = `breadcrumbs-${range}-${format}-${new Date()
                          .toISOString()
                          .slice(0, 10)}.md`;
                        await invoke<string>("export_report_file", {
                          filename: fname,
                          content: report,
                        });
                        setStatusNotice("✓ Exported .md");
                        setTimeout(() => setStatusNotice(""), 2600);
                      } catch (e) {
                        setStatusNotice(String(e));
                      }
                    },
                  },
                  {
                    label: "Share PNG card",
                    onSelect: () => setCardOpen(true),
                  },
                  {
                    label: historyOpen ? "Hide history" : "View history",
                    dividerBefore: true,
                    onSelect: async () => {
                      const next = !historyOpen;
                      setHistoryOpen(next);
                      if (next) {
                        const items = await invoke<ReportHistoryItem[]>(
                          "list_report_history",
                          { limit: 30 }
                        ).catch(() => [] as ReportHistoryItem[]);
                        setHistoryItems(items);
                      }
                    },
                  },
                  ...(isModified
                    ? [
                        {
                          label: "Reset draft",
                          danger: true,
                          dividerBefore: true,
                          onSelect: resetCurrentDraft,
                        },
                      ]
                    : []),
                ]}
              />
              <button
                type="button"
                class="px-btn-brand"
                onClick={copyMarkdown}
              >
                {copied ? "COPIED ✓" : "COPY"}
              </button>
            </div>
          </div>
          {statusNotice && (
            <div class="px-hint" style={{ padding: "4px 12px" }}>
              {statusNotice}
            </div>
          )}
          {historyOpen && (
            <div class="px-report-history-drawer">
              {historyItems.length === 0 ? (
                <div class="px-hint">No saved reports yet. Click Save to keep a snapshot.</div>
              ) : (
                historyItems.map((h) => (
                  <div key={h.id} class="px-history-row">
                    <div>
                      <strong>{h.title}</strong>
                      <span class="px-hint">
                        {" "}
                        · {h.format} · {h.aiEnhanced ? "AI" : "Base"} ·{" "}
                        {fmtRelative(h.createdAtMs)}
                      </span>
                    </div>
                    <div style={{ display: "flex", gap: "6px" }}>
                      <button
                        type="button"
                        class="px-mini-btn"
                        onClick={() => {
                          updateReportDraft(h.content);
                          setViewMode("preview");
                          setHistoryOpen(false);
                        }}
                      >
                        Load
                      </button>
                      <button
                        type="button"
                        class="px-mini-btn"
                        onClick={async () => {
                          await invoke("delete_report_history", { id: h.id });
                          setHistoryItems((prev) =>
                            prev.filter((item) => item.id !== h.id)
                          );
                        }}
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {isFullDetailed && !isAiRefined && (
            <div class="px-deep-banner">
              <div>
                <strong>DEEP CODE &amp; COMMIT ANALYSIS</strong>
                <span>
                  Inspects actual Git commit diffs, file changes and sessions to
                  write a direct narrative of everything built in each project.
                </span>
              </div>
              <button
                type="button"
                class="px-btn-brand"
                onClick={enhance}
                disabled={enhancing}
              >
                {enhancing ? "ANALYZING COMMITS..." : "✦ GENERATE NOW"}
              </button>
            </div>
          )}

          <div class="px-report-body">
            {viewMode === "preview" ? (
              <MarkdownPreview content={report} />
            ) : (
              <textarea
                class="px-report-editor"
                value={report}
                onInput={(e) =>
                  updateReportDraft((e.target as HTMLTextAreaElement).value)
                }
              />
            )}
          </div>
        </section>

        {/* RIGHT: AI OPTIONS */}
        <aside class="px-panel px-report-ai-panel">
          <div class="px-panel-header">
            <span class="px-panel-title">AI OPTIONS</span>
            {aiInstructions && (
              <button
                type="button"
                class="px-mini-btn"
                onClick={() => setAiInstructions("")}
              >
                Clear
              </button>
            )}
          </div>

          <div class="px-ai-studio-body">
            <div>
              <div class="px-micro-heading" style={{ marginBottom: "7px" }}>
                <span>LANGUAGE</span>
              </div>
              <div class="px-preset-grid">
                <button
                  type="button"
                  class={`px-key-btn ${reportLang === "en" ? "active" : ""}`}
                  onClick={() => setReportLang("en")}
                >
                  English
                </button>
                <button
                  type="button"
                  class={`px-key-btn ${reportLang === "pt-br" ? "active" : ""}`}
                  onClick={() => setReportLang("pt-br")}
                >
                  Português (BR)
                </button>
              </div>
            </div>

            <div>
              <div class="px-micro-heading" style={{ marginBottom: "7px" }}>
                <span>TONE</span>
              </div>
              <div class="px-tone-grid">
                {REPORT_TONES.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    class={`px-key-btn ${reportTone === t.id ? "active" : ""}`}
                    onClick={() => setReportTone(t.id)}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>

            <div class="px-field">
              <label class="px-label" for="ai-instructions">
                EXTRA CONTEXT (OPTIONAL)
              </label>
              <textarea
                id="ai-instructions"
                class="px-textarea"
                style={{ minHeight: "105px" }}
                placeholder="e.g. Emphasize the Windows release and the auth migration. Keep it concise."
                value={aiInstructions}
                onInput={(e) =>
                  setAiInstructions((e.target as HTMLTextAreaElement).value)
                }
              />
              <span class="px-hint">
                {isFullDetailed
                  ? "Includes Git commit diffs + file stats + sessions as facts."
                  : "Uses the deterministic report + session evidence as facts."}
              </span>
            </div>

            {aiError && <div class="px-ai-error">{aiError}</div>}

            <button
              type="button"
              class="px-key-btn"
              style={{ width: "100%" }}
              disabled={payloadLoading}
              onClick={async () => {
                setPayloadLoading(true);
                try {
                  const b = boundsForRange(range);
                  const ev = await invoke<string>("preview_report_evidence", {
                    fromMs: b.from,
                    toMs: b.to,
                    format,
                  });
                  setPayloadText(ev);
                  setPayloadOpen(true);
                } catch (e) {
                  setPayloadText(String(e));
                  setPayloadOpen(true);
                } finally {
                  setPayloadLoading(false);
                }
              }}
            >
              {payloadLoading ? "LOADING PAYLOAD..." : "Inspect AI Payload"}
            </button>

            <button
              type="button"
              class="px-btn-brand px-refine-full-btn"
              onClick={enhance}
              disabled={enhancing}
            >
              {enhancing
                ? isFullDetailed
                  ? "ANALYZING GIT DIFFS..."
                  : "REFINING WITH AI..."
                : isFullDetailed
                ? "✦ GENERATE FULL REPORT"
                : "✦ REFINE WITH AI"}
            </button>
          </div>
        </aside>
      </div>

      {payloadOpen && (
        <div
          class="cmd-palette-backdrop"
          onClick={() => setPayloadOpen(false)}
        >
          <div
            class="share-card-modal"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Inspect AI Payload"
          >
            <div class="share-card-head">
              <span>AI Evidence Payload ({payloadText.length} chars)</span>
              <button
                type="button"
                class="btn-ghost"
                onClick={() => setPayloadOpen(false)}
              >
                Close
              </button>
            </div>
            <pre class="payload-preview-pre">
              {payloadText || "(Empty evidence block)"}
            </pre>
          </div>
        </div>
      )}

      <ShareReportCardModal
        open={cardOpen}
        onClose={() => setCardOpen(false)}
        stats={(() => {
          const b = boundsForRange(range);
          const inRange = sessions.filter(
            (s) => s.endedAtMs >= b.from && s.endedAtMs <= b.to
          );
          const commitsCount = inRange.reduce(
            (acc, s) => acc + s.commits.length,
            0
          );
          const shippedCount = inRange.filter(
            (s) => effectiveDeliveryStatus(s) === "shipped"
          ).length;
          const totalTokens = inRange.reduce(
            (acc, s) =>
              acc + s.tokensInput + s.tokensOutput + s.tokensReasoning,
            0
          );
          const activeRepos = Array.from(
            new Set(inRange.map((s) => s.projectName))
          );
          return {
            title: b.title,
            rangeLabel: `${format.toUpperCase()} · ${reportLang.toUpperCase()}`,
            sessions: inRange.length,
            commits: commitsCount,
            shipped: shippedCount,
            tokensLabel: fmtTok(totalTokens),
            projects: activeRepos.length > 0 ? activeRepos : projects,
          };
        })()}
      />
    </div>
  );
}

