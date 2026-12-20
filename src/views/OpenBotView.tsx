import { useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import { invoke } from "@tauri-apps/api/core";
import type { OpenBotAgent, OpenBotDay, OpenBotStatus, OpenBotSummary } from "../types";
import { fmtRelative, fmtTok, obTotal } from "../lib/format";

const OPENBOT_PERIODS: { id: "7" | "30" | "all"; label: string }[] = [
  { id: "7", label: "7D" },
  { id: "30", label: "30D" },
  { id: "all", label: "ALL" },
];


export function OpenBotView({
  onOpenSettings,
}: {
  onOpenSettings: () => void;
}): JSX.Element {
  const [status, setStatus] = useState<OpenBotStatus | null>(null);
  const [summary, setSummary] = useState<OpenBotSummary | null>(null);
  const [period, setPeriod] = useState<"7" | "30" | "all">("30");
  const [chartMode, setChartMode] = useState<"tokens" | "non_cached" | "runs">(
    "tokens"
  );
  const [agentSort, setAgentSort] = useState<"runs" | "tokens">("runs");
  const [hoveredDay, setHoveredDay] = useState<OpenBotDay | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  async function refresh() {
    setLoading(true);
    setError("");
    try {
      const st = await invoke<OpenBotStatus>("get_openbot_status");
      setStatus(st);
      if (!st.found || !st.schemaOk) {
        setSummary(null);
        return;
      }
      const days = period === "all" ? null : Number(period);
      const result = await invoke<OpenBotSummary>("get_openbot_summary", {
        days,
      });
      setSummary(result);
    } catch (e) {
      setError(String(e));
      setSummary(null);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period]);

  const totalTokens = summary
    ? summary.tokensUncachedInput +
      summary.tokensCachedInput +
      summary.tokensCacheCreation +
      summary.tokensOutput
    : 0;
  const routineRate =
    summary && summary.routinesTotal > 0
      ? Math.round((summary.routinesSucceeded / summary.routinesTotal) * 100)
      : 0;
  const cancelledRate =
    summary && summary.routinesTotal > 0
      ? Math.round((summary.routinesCancelled / summary.routinesTotal) * 100)
      : 0;

  const sortedAgents = summary
    ? [...summary.byAgent].sort((a, b) =>
        agentSort === "tokens"
          ? obTotal(b) - obTotal(a)
          : b.executions - a.executions
      )
    : [];
  const maxAgentMetric = sortedAgents.length
    ? Math.max(
        1,
        agentSort === "tokens"
          ? obTotal(sortedAgents[0])
          : sortedAgents[0].executions
      )
    : 1;

  return (
    <div class="px-view">
      <header class="px-header-bar">
        <div>
          <h1 class="px-page-title">OpenBot</h1>
          <p class="px-page-sub">
            Automated agent usage and run history
          </p>
        </div>
        <div class="px-day-nav">
          {OPENBOT_PERIODS.map((p) => (
            <button
              key={p.id}
              type="button"
              class={`px-key-btn ${period === p.id ? "active" : ""}`}
              onClick={() => setPeriod(p.id)}
            >
              {p.label}
            </button>
          ))}
          <button
            type="button"
            class="px-key-btn"
            onClick={refresh}
            disabled={loading}
          >
            {loading ? "…" : "↻ Refresh"}
          </button>
        </div>
      </header>

      {(!status || !status.found || !status.schemaOk) && !loading ? (
        <section class="px-panel">
          <div class="px-panel-header">
            <span class="px-panel-title">OPENBOT DATABASE</span>
            <span class={`px-count-pill ${status?.schemaOk ? "ok" : ""}`}>
              {status?.schemaOk ? "DETECTED" : "NOT FOUND"}
            </span>
          </div>
          <p class="px-hint">
            Expected at{" "}
            <code>{status?.defaultPath || status?.dbPath || "..."}</code>
          </p>
          {status?.error && <p class="px-hint">{status.error}</p>}
          {error && <p class="px-hint">{error}</p>}
          <div class="px-board-actions">
            <button type="button" class="px-key-btn" onClick={onOpenSettings}>
              Open Settings
            </button>
            <button type="button" class="px-key-btn" onClick={refresh}>
              Retry
            </button>
          </div>
        </section>
      ) : loading && !summary ? (
        <section class="px-panel">
          <p class="px-hint">Reading OpenBot ledger…</p>
        </section>
      ) : summary ? (
        <>
          <div class="px-ob-kpi-grid">
            <div class="px-kpi-box">
              <span class="px-kpi-val">{summary.executions}</span>
              <span class="px-kpi-lbl">Executions</span>
              <span class="px-ob-kpi-sub">
                {summary.activeDays > 0
                  ? `~${(summary.executions / summary.activeDays).toFixed(
                      1
                    )} / active day`
                  : "0 active days"}
              </span>
            </div>
            <div class="px-kpi-box">
              <span class="px-kpi-val">{summary.conversations}</span>
              <span class="px-kpi-lbl">Conversations</span>
              <span class="px-ob-kpi-sub">
                {summary.conversations > 0
                  ? `~${(summary.executions / summary.conversations).toFixed(
                      1
                    )} exec / conv`
                  : "No threads"}
              </span>
            </div>
            <div class="px-kpi-box">
              <span class="px-kpi-val">{summary.agents}</span>
              <span class="px-kpi-lbl">Agents</span>
              <span class="px-ob-kpi-sub">
                Top: {summary.byAgent[0]?.name || "—"}
              </span>
            </div>
            <div class="px-kpi-box">
              <span class="px-kpi-val">{fmtTok(totalTokens)}</span>
              <span class="px-kpi-lbl">Tokens</span>
              <span class="px-ob-kpi-sub">
                {fmtTok(summary.tokensUncachedInput)} in ·{" "}
                {fmtTok(summary.tokensCachedInput)} cached ·{" "}
                {fmtTok(summary.tokensOutput)} out
              </span>
            </div>
            <div class="px-kpi-box">
              <span class="px-kpi-val">{routineRate}%</span>
              <span class="px-kpi-lbl">Routines OK</span>
              <span class="px-ob-kpi-sub">
                {summary.routinesSucceeded}/{summary.routinesTotal} runs
              </span>
            </div>
          </div>

          <section class="px-panel">
            <div class="px-panel-header">
              <div class="px-heatmap-title-row">
                <span class="px-panel-title">
                  {chartMode === "runs"
                    ? "EXECUTIONS BY DAY"
                    : chartMode === "non_cached"
                    ? "NON-CACHED TOKENS BY DAY"
                    : "TOKEN USAGE BY DAY"}
                </span>
                {hoveredDay ? (
                  <span class="px-heat-hover-pill">
                    {hoveredDay.day.slice(5).replace("-", "/")} ·{" "}
                    {hoveredDay.executions} exec ·{" "}
                    {fmtTok(hoveredDay.tokensUncachedInput)} in ·{" "}
                    {fmtTok(hoveredDay.tokensCachedInput)} cached ·{" "}
                    {fmtTok(hoveredDay.tokensOutput)} out
                  </span>
                ) : (
                  <span class="px-hint">
                    {summary.activeDays} active days · last activity{" "}
                    {fmtRelative(summary.lastActivityMs ?? 0)}
                  </span>
                )}
              </div>

              <div class="px-board-actions">
                <button
                  type="button"
                  class={`px-key-btn ${chartMode === "tokens" ? "active" : ""}`}
                  onClick={() => setChartMode("tokens")}
                >
                  All Tokens
                </button>
                <button
                  type="button"
                  class={`px-key-btn ${
                    chartMode === "non_cached" ? "active" : ""
                  }`}
                  onClick={() => setChartMode("non_cached")}
                  title="Excludes cached input tokens so normal days stay readable"
                >
                  In + Out
                </button>
                <button
                  type="button"
                  class={`px-key-btn ${chartMode === "runs" ? "active" : ""}`}
                  onClick={() => setChartMode("runs")}
                >
                  Runs
                </button>
              </div>
            </div>

            <OpenBotChart
              days={summary.daily}
              mode={chartMode}
              onHoverDay={setHoveredDay}
            />

            <div class="px-ob-legend">
              {chartMode === "runs" ? (
                <span>
                  <i class="px-ob-dot output" /> Executions
                </span>
              ) : (
                <>
                  <span>
                    <i class="px-ob-dot input" /> Input
                  </span>
                  {chartMode === "tokens" && (
                    <span>
                      <i class="px-ob-dot cached" /> Cached
                    </span>
                  )}
                  <span>
                    <i class="px-ob-dot output" /> Output
                  </span>
                </>
              )}
            </div>
          </section>

          <div class="px-ob-split">
            <section class="px-panel">
              <div class="px-panel-header">
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <span class="px-panel-title">BY AGENT</span>
                  <span class="px-count-pill">{summary.agents} AGENTS</span>
                </div>
                <div class="px-board-actions">
                  <button
                    type="button"
                    class={`px-key-btn ${agentSort === "runs" ? "active" : ""}`}
                    onClick={() => setAgentSort("runs")}
                  >
                    By Runs
                  </button>
                  <button
                    type="button"
                    class={`px-key-btn ${
                      agentSort === "tokens" ? "active" : ""
                    }`}
                    onClick={() => setAgentSort("tokens")}
                  >
                    By Tokens
                  </button>
                </div>
              </div>
              {sortedAgents.length === 0 ? (
                <span class="px-hint">No usage recorded in this period.</span>
              ) : (
                <div class="px-ob-agent-list">
                  {sortedAgents.map((agent) => (
                    <OpenBotAgentRow
                      key={agent.id}
                      agent={agent}
                      metric={agentSort}
                      maxVal={maxAgentMetric}
                    />
                  ))}
                </div>
              )}
            </section>

            <div class="px-ob-right-col">
              <section class="px-panel">
                <div class="px-panel-header">
                  <span class="px-panel-title">ROUTINES</span>
                  <span class="px-count-pill ok">{routineRate}% OK</span>
                </div>
                <div class="px-ob-mini-grid">
                  <div>
                    <span class="px-ob-mini-val ok">
                      {summary.routinesSucceeded}
                    </span>
                    <span class="px-ob-mini-lbl">SUCCEEDED</span>
                  </div>
                  <div>
                    <span
                      class={`px-ob-mini-val ${
                        summary.routinesCancelled > 0 ? "danger" : ""
                      }`}
                    >
                      {summary.routinesCancelled}
                    </span>
                    <span class="px-ob-mini-lbl">CANCELLED</span>
                  </div>
                  <div>
                    <span class="px-ob-mini-val">{summary.routinesTotal}</span>
                    <span class="px-ob-mini-lbl">TOTAL</span>
                  </div>
                </div>
                <div class="px-ob-track">
                  <div
                    class="px-ob-fill ok"
                    style={{ width: `${routineRate}%` }}
                  />
                  {cancelledRate > 0 && (
                    <div
                      class="px-ob-fill danger"
                      style={{ width: `${cancelledRate}%` }}
                    />
                  )}
                </div>
              </section>

              <section class="px-panel px-ob-models-panel">
                <div class="px-panel-header">
                  <span class="px-panel-title">BY MODEL</span>
                  <span class="px-count-pill">
                    {summary.byModel.length}{" "}
                    {summary.byModel.length === 1 ? "MODEL" : "MODELS"}
                  </span>
                </div>
                {summary.byModel.length === 0 ? (
                  <span class="px-hint">No usage recorded in this period.</span>
                ) : (
                  summary.byModel.map((model) => (
                    <div
                      class="px-ob-model-row"
                      key={`${model.provider}/${model.model}`}
                    >
                      <code>{model.model || "(unknown)"}</code>
                      <span>{model.executions} exec</span>
                      <span>{fmtTok(obTotal(model))} tok</span>
                    </div>
                  ))
                )}
              </section>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}

function OpenBotChart({
  days,
  mode,
  onHoverDay,
}: {
  days: OpenBotDay[];
  mode: "tokens" | "non_cached" | "runs";
  onHoverDay: (d: OpenBotDay | null) => void;
}) {
  if (days.length === 0) {
    return <span class="px-hint">No daily activity.</span>;
  }
  const valueFor = (d: OpenBotDay) =>
    mode === "runs"
      ? d.executions
      : mode === "non_cached"
      ? d.tokensUncachedInput + d.tokensOutput
      : obTotal(d);

  const max = Math.max(1, ...days.map(valueFor));
  const labelEvery = Math.max(1, Math.ceil(days.length / 10));
  return (
    <div
      class="px-ob-chart-scroll"
      onMouseLeave={() => onHoverDay(null)}
    >
      <div class="px-ob-chart">
        {days.map((day, idx) => {
          const val = valueFor(day);
          const heightPct = val > 0 ? Math.max(3, (val / max) * 100) : 1.5;
          const showLabel = idx % labelEvery === 0 || idx === days.length - 1;
          return (
            <div
              class="px-ob-col"
              key={day.day}
              onMouseEnter={() => onHoverDay(day)}
            >
              <div class="px-ob-bar-area">
                <div class="px-ob-bar" style={{ height: `${heightPct}%` }}>
                  {val === 0 ? (
                    <div class="px-ob-seg empty" />
                  ) : mode === "runs" ? (
                    <div class="px-ob-seg output" style={{ flexGrow: 1 }} />
                  ) : (
                    <>
                      {day.tokensUncachedInput > 0 && (
                        <div
                          class="px-ob-seg input"
                          style={{ flexGrow: day.tokensUncachedInput }}
                        />
                      )}
                      {mode === "tokens" && day.tokensCachedInput > 0 && (
                        <div
                          class="px-ob-seg cached"
                          style={{ flexGrow: day.tokensCachedInput }}
                        />
                      )}
                      {day.tokensOutput > 0 && (
                        <div
                          class="px-ob-seg output"
                          style={{ flexGrow: day.tokensOutput }}
                        />
                      )}
                    </>
                  )}
                </div>
              </div>
              <span class="px-ob-day-lbl">
                {showLabel ? day.day.slice(5).replace("-", "/") : ""}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function OpenBotAgentRow({
  agent,
  metric,
  maxVal,
}: {
  agent: OpenBotAgent;
  metric: "runs" | "tokens";
  maxVal: number;
}) {
  const val = metric === "tokens" ? obTotal(agent) : agent.executions;
  const pct = maxVal > 0 ? Math.max(4, (val / maxVal) * 100) : 0;
  return (
    <div
      class="px-ob-agent-row"
      title={`${agent.name} · ${agent.executions} executions · ${fmtTok(
        obTotal(agent)
      )} tokens`}
    >
      <div class="px-ob-agent-name">
        <span>{agent.name}</span>
        {agent.title && <span class="px-hint">{agent.title}</span>}
      </div>
      <span class="px-ob-agent-stat">{agent.executions} exec</span>
      <span class="px-ob-agent-stat">{fmtTok(obTotal(agent))} tok</span>
      <div class="px-ob-agent-track">
        <div class="px-ob-agent-fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

