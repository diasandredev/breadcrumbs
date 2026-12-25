import { invoke } from "@tauri-apps/api/core";

export type EditorId =
  | "zed"
  | "vscode"
  | "cursor"
  | "windsurf"
  | "intellij"
  | "webstorm"
  | "terminal"
  | "custom";

export interface EditorOption {
  id: EditorId;
  label: string;
  shortLabel: string;
}

export const EDITOR_OPTIONS: EditorOption[] = [
  { id: "zed", label: "Zed", shortLabel: "ZED" },
  { id: "vscode", label: "VS Code", shortLabel: "CODE" },
  { id: "cursor", label: "Cursor", shortLabel: "CURSOR" },
  { id: "windsurf", label: "Windsurf", shortLabel: "SURF" },
  { id: "intellij", label: "IntelliJ IDEA", shortLabel: "IDEA" },
  { id: "webstorm", label: "WebStorm", shortLabel: "WS" },
  { id: "terminal", label: "Terminal", shortLabel: "TERM" },
  { id: "custom", label: "Custom CLI…", shortLabel: "EDIT" },
];

const ID_KEY = "breadcrumbs.editor.id";
const CUSTOM_KEY = "breadcrumbs.editor.custom";

export function getPreferredEditorId(): EditorId {
  try {
    const raw = localStorage.getItem(ID_KEY) as EditorId | null;
    if (raw && EDITOR_OPTIONS.some((o) => o.id === raw)) return raw;
  } catch {
    // ignore storage errors
  }
  return "zed";
}

export function setPreferredEditorId(id: EditorId): void {
  try {
    localStorage.setItem(ID_KEY, id);
  } catch {
    // ignore storage errors
  }
}

export function getCustomEditorCmd(): string {
  try {
    return localStorage.getItem(CUSTOM_KEY) || "";
  } catch {
    return "";
  }
}

export function setCustomEditorCmd(cmd: string): void {
  try {
    localStorage.setItem(CUSTOM_KEY, cmd.trim());
  } catch {
    // ignore storage errors
  }
}

export function getPreferredEditorMeta(): {
  id: EditorId;
  label: string;
  shortLabel: string;
  appMode: string;
} {
  const id = getPreferredEditorId();
  if (id === "custom") {
    const cmd = getCustomEditorCmd();
    return {
      id,
      label: cmd || "Custom Editor",
      shortLabel: cmd ? cmd.split(/[\\/]/).pop()?.slice(0, 6).toUpperCase() || "EDIT" : "EDIT",
      appMode: cmd ? `custom:${cmd}` : "folder",
    };
  }
  const found = EDITOR_OPTIONS.find((o) => o.id === id) ?? EDITOR_OPTIONS[0];
  return { ...found, appMode: found.id };
}

export function openInPreferredEditor(path: string): Promise<unknown> {
  const { appMode } = getPreferredEditorMeta();
  return invoke("open_path_in_os", { path, appMode });
}
