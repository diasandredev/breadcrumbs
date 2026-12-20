import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";

export interface ReportCardStats {
  title: string;
  rangeLabel: string;
  sessions: number;
  commits: number;
  shipped: number;
  tokensLabel: string;
  projects: string[];
}

export function ShareReportCardModal({
  open,
  onClose,
  stats,
}: {
  open: boolean;
  onClose: () => void;
  stats: ReportCardStats;
}): JSX.Element | null {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [savedMsg, setSavedMsg] = useState("");

  useEffect(() => {
    if (!open || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const styles = getComputedStyle(document.documentElement);
    const bg = styles.getPropertyValue("--bg-inset").trim() || "#171412";
    const card = styles.getPropertyValue("--bg-panel").trim() || "#211d1a";
    const border = styles.getPropertyValue("--border-px").trim() || "#3a322d";
    const text = styles.getPropertyValue("--text-primary").trim() || "#f2eae2";
    const muted = styles.getPropertyValue("--text-muted").trim() || "#a99b8e";
    const accent = styles.getPropertyValue("--accent-primary").trim() || "#e3a857";

    const w = 960;
    const h = 500;
    canvas.width = w;
    canvas.height = h;

    // Background + subtle dot grid
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = border;
    for (let x = 24; x < w; x += 32) {
      for (let y = 24; y < h; y += 32) {
        ctx.fillRect(x, y, 2, 2);
      }
    }

    // Outer pixel card
    ctx.fillStyle = card;
    ctx.fillRect(48, 44, w - 96, h - 88);
    ctx.strokeStyle = border;
    ctx.lineWidth = 4;
    ctx.strokeRect(48, 44, w - 96, h - 88);

    // Accent top stripe
    ctx.fillStyle = accent;
    ctx.fillRect(48, 44, w - 96, 10);

    // Header
    ctx.fillStyle = accent;
    ctx.font = "bold 20px 'JetBrains Mono', monospace";
    ctx.fillText("BREADCRUMBS // ENGINEERING REPORT", 86, 104);

    ctx.fillStyle = text;
    ctx.font = "bold 36px 'Plus Jakarta Sans', system-ui, sans-serif";
    ctx.fillText(stats.title.slice(0, 38), 86, 158);

    ctx.fillStyle = muted;
    ctx.font = "18px 'JetBrains Mono', monospace";
    ctx.fillText(stats.rangeLabel, 86, 192);

    // KPI boxes
    const kpis = [
      { label: "SESSIONS", value: String(stats.sessions) },
      { label: "COMMITS", value: String(stats.commits) },
      { label: "SHIPPED", value: String(stats.shipped) },
      { label: "TOKENS", value: stats.tokensLabel },
    ];
    const boxW = 180;
    const gap = 22;
    kpis.forEach((k, i) => {
      const bx = 86 + i * (boxW + gap);
      const by = 228;
      ctx.fillStyle = bg;
      ctx.fillRect(bx, by, boxW, 110);
      ctx.strokeStyle = border;
      ctx.lineWidth = 2;
      ctx.strokeRect(bx, by, boxW, 110);

      ctx.fillStyle = muted;
      ctx.font = "bold 13px 'JetBrains Mono', monospace";
      ctx.fillText(k.label, bx + 18, by + 34);

      ctx.fillStyle = i === 2 ? accent : text;
      ctx.font = "bold 34px 'JetBrains Mono', monospace";
      ctx.fillText(k.value, bx + 18, by + 84);
    });

    // Projects list
    const projLine =
      stats.projects.length > 0
        ? stats.projects.slice(0, 5).join("  ·  ")
        : "No active projects";
    ctx.fillStyle = muted;
    ctx.font = "bold 13px 'JetBrains Mono', monospace";
    ctx.fillText("ACTIVE REPOS", 86, 384);
    ctx.fillStyle = text;
    ctx.font = "17px 'JetBrains Mono', monospace";
    ctx.fillText(projLine.slice(0, 68), 86, 412);

    // Footer badge
    ctx.fillStyle = muted;
    ctx.font = "13px 'JetBrains Mono', monospace";
    ctx.fillText("LOCAL-FIRST ENGINEERING DIARY", 620, 412);
  }, [open, stats]);

  if (!open) return null;

  function handleDownload() {
    if (!canvasRef.current) return;
    const link = document.createElement("a");
    link.download = `breadcrumbs-card-${new Date()
      .toISOString()
      .slice(0, 10)}.png`;
    link.href = canvasRef.current.toDataURL("image/png");
    link.click();
    setSavedMsg("✓ PNG downloaded");
    setTimeout(() => setSavedMsg(""), 2200);
  }

  return (
    <div class="cmd-palette-backdrop" onClick={onClose}>
      <div
        class="share-card-modal"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Shareable Report Card"
      >
        <div class="share-card-head">
          <span>Shareable Report Card</span>
          <button type="button" class="btn-ghost" onClick={onClose}>
            Close
          </button>
        </div>
        <canvas ref={canvasRef} class="share-card-canvas" />
        <div class="share-card-actions">
          <span class="muted">{savedMsg}</span>
          <button type="button" class="btn-primary" onClick={handleDownload}>
            Download PNG
          </button>
        </div>
      </div>
    </div>
  );
}
