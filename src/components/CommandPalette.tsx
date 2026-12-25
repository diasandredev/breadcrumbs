import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { invoke } from "@tauri-apps/api/core";
import { fmtShortDay, ymd } from "../lib/format";

export interface PaletteAction {
  id: string;
  label: string;
  hint?: string;
  group: string;
  run: () => void;
}

interface SearchResultItem {
  kind: string;
  id: string;
  title: string;
  subtitle: string;
  projectName: string;
  timestampMs: number;
}

export function CommandPalette({
  open,
  onClose,
  actions,
  onJumpToHistory,
}: {
  open: boolean;
  onClose: () => void;
  actions: PaletteAction[];
  onJumpToHistory?: (projectName: string, day: string) => void;
}): JSX.Element | null {
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const [historyHits, setHistoryHits] = useState<SearchResultItem[]>([]);
  const [searching, setSearching] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIdx(0);
      setHistoryHits([]);
      setSearching(false);
      setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  // Live FTS5 "Ask My Diary" search against sessions & commits
  useEffect(() => {
    if (!open || !onJumpToHistory) return;
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setHistoryHits([]);
      setSearching(false);
      return;
    }

    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      invoke<SearchResultItem[]>("search_diary", {
        query: trimmed,
        limit: 8,
      })
        .then((res) => {
          if (!cancelled) {
            setHistoryHits(res ?? []);
          }
        })
        .catch(() => {
          if (!cancelled) setHistoryHits([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, onJumpToHistory]);

  const combined = useMemo<PaletteAction[]>(() => {
    const q = query.trim().toLowerCase();
    const matchedActions = !q
      ? actions
      : actions.filter(
          (a) =>
            a.label.toLowerCase().includes(q) ||
            a.group.toLowerCase().includes(q) ||
            (a.hint ?? "").toLowerCase().includes(q)
        );

    const historyActions: PaletteAction[] =
      onJumpToHistory && q.length >= 2
        ? historyHits.map((hit) => {
            const day = hit.timestampMs ? ymd(new Date(hit.timestampMs)) : ymd(new Date());
            return {
              id: `fts-${hit.kind}-${hit.id}`,
              group: hit.kind === "commit" ? "Commit" : "Session",
              label: hit.title || "(untitled)",
              hint: `${hit.projectName || "repo"} · ${fmtShortDay(day)}`,
              run: () => onJumpToHistory(hit.projectName || "", day),
            };
          })
        : [];

    return [...matchedActions, ...historyActions];
  }, [actions, query, historyHits, onJumpToHistory]);

  useEffect(() => {
    if (activeIdx >= combined.length) {
      setActiveIdx(Math.max(0, combined.length - 1));
    }
  }, [combined.length, activeIdx]);

  if (!open) return null;

  return (
    <div
      class="cmd-palette-backdrop"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Command Palette"
    >
      <div
        class="cmd-palette-panel"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            setActiveIdx((i) => Math.min(combined.length - 1, i + 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActiveIdx((i) => Math.max(0, i - 1));
          } else if (e.key === "Enter" && combined[activeIdx]) {
            e.preventDefault();
            combined[activeIdx].run();
            onClose();
          }
        }}
      >
        <div class="cmd-palette-input-wrap">
          <span class="cmd-palette-prompt">&gt;_</span>
          <input
            ref={inputRef}
            class="cmd-palette-input"
            type="text"
            value={query}
            placeholder="Search commands, projects, sessions or commits..."
            onInput={(e) => {
              setQuery((e.target as HTMLInputElement).value);
              setActiveIdx(0);
            }}
          />
          {searching && <span class="cmd-palette-hint">FTS…</span>}
          <kbd class="cmd-palette-kbd">ESC</kbd>
        </div>

        <div class="cmd-palette-list">
          {combined.length === 0 ? (
            <div class="cmd-palette-empty">
              {searching ? "Searching diary history..." : "No matching commands or history"}
            </div>
          ) : (
            combined.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                class={`cmd-palette-item ${idx === activeIdx ? "active" : ""}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => {
                  item.run();
                  onClose();
                }}
              >
                <span class="cmd-palette-group">{item.group}</span>
                <span class="cmd-palette-label">{item.label}</span>
                {item.hint && <span class="cmd-palette-hint">{item.hint}</span>}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
