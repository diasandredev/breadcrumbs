import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { invoke } from "@tauri-apps/api/core";
import { getPreferredEditorMeta, openInPreferredEditor } from "../lib/editor";

export interface OpenMenuExtraItem {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  dividerBefore?: boolean;
}

export function OpenActionMenu({
  path,
  label = "OPEN",
  compact = false,
  align = "left",
  extras = [],
}: {
  path?: string;
  label?: string;
  compact?: boolean;
  align?: "left" | "right";
  extras?: OpenMenuExtraItem[];
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const editor = getPreferredEditorMeta();

  useEffect(() => {
    if (!open) return;
    function handleOutside(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    function handleEsc(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [open]);

  function openFolder() {
    if (!path) return;
    invoke("open_path_in_os", { path, appMode: "folder" }).catch(console.error);
  }

  function openTerminal() {
    if (!path) return;
    invoke("open_path_in_os", { path, appMode: "terminal" }).catch(console.error);
  }

  function handlePrimary(e: Event) {
    e.stopPropagation();
    if (path) {
      openInPreferredEditor(path).catch(console.error);
    } else if (extras.length > 0) {
      setOpen(!open);
    }
  }

  return (
    <div
      ref={rootRef}
      class={`px-split-btn ${compact ? "compact" : ""} ${open ? "is-open" : ""}`}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        class="px-split-main"
        onClick={handlePrimary}
        title={path ? `Open in ${editor.label}` : "Open actions"}
      >
        {label}
      </button>
      <button
        type="button"
        class="px-split-caret"
        aria-haspopup="menu"
        aria-expanded={open}
        title="More open options"
        onClick={(e) => {
          e.stopPropagation();
          setOpen(!open);
        }}
      >
        ▾
      </button>

      {open && (
        <div
          class={`px-split-menu ${align === "right" ? "align-right" : ""}`}
          role="menu"
        >
          {path && (
            <>
              <button
                type="button"
                class="px-split-item"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  openInPreferredEditor(path).catch(console.error);
                }}
              >
                <span>Open in {editor.label}</span>
              </button>
              <button
                type="button"
                class="px-split-item"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  openFolder();
                }}
              >
                <span>Show in folder</span>
              </button>
              <button
                type="button"
                class="px-split-item"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  openTerminal();
                }}
              >
                <span>Open in terminal</span>
              </button>
            </>
          )}

          {extras.map((item, idx) => (
            <div key={item.label}>
              {(item.dividerBefore || (idx === 0 && Boolean(path))) && (
                <div class="px-split-sep" />
              )}
              <button
                type="button"
                class={`px-split-item ${item.danger ? "danger" : ""}`}
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  item.onSelect();
                }}
              >
                <span>{item.label}</span>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
