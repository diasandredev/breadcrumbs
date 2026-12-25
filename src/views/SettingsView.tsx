import { useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { AgentPixelIcon, PALETTE_OPTIONS, type PaletteId } from "../pixelArt";
import type { AgentStatus, AiSettings, GitSettings, OpenBotStatus } from "../types";
import { PROVIDER_DEFAULT_URLS } from "../lib/format";
import {
  EDITOR_OPTIONS,
  getCustomEditorCmd,
  getPreferredEditorId,
  setCustomEditorCmd,
  setPreferredEditorId,
  type EditorId,
} from "../lib/editor";
import {
  checkForAppUpdate,
  installAppUpdate,
  type UpdateCheckResult,
} from "../lib/updater";

export function SettingsView({
  palette,
  onSelectPalette,
  onWorkspacesChanged,
}: {
  palette: PaletteId;
  onSelectPalette: (next: PaletteId) => void;
  onWorkspacesChanged: () => void;
}): JSX.Element {
  const [cfg, setCfg] = useState<AiSettings | null>(null);
  const [agentStatus, setAgentStatus] = useState<AgentStatus | null>(null);
  const [roots, setRoots] = useState<string[]>([]);
  const [newRoot, setNewRoot] = useState<string>("");
  const [rootsBusy, setRootsBusy] = useState(false);
  const [rootsMsg, setRootsMsg] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string>("");
  const [obStatus, setObStatus] = useState<OpenBotStatus | null>(null);
  const [obPath, setObPath] = useState<string>("");
  const [obRoots, setObRoots] = useState<string[]>([]);
  const [newObRoot, setNewObRoot] = useState<string>("");
  const [treatAcp, setTreatAcp] = useState<boolean>(false);
  const [autostart, setAutostart] = useState<boolean>(false);
  const [autostartBusy, setAutostartBusy] = useState<boolean>(false);
  const [editorId, setEditorId] = useState<EditorId>(() => getPreferredEditorId());
  const [customEditor, setCustomEditor] = useState<string>(() => getCustomEditorCmd());
  const [allBranches, setAllBranches] = useState<boolean>(false);
  const [backupMsg, setBackupMsg] = useState<string>("");
  const [updateState, setUpdateState] = useState<
    "idle" | "checking" | "available" | "installing" | "upToDate" | "error"
  >("idle");
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [updateMsg, setUpdateMsg] = useState<string>("");
  const [appVersion, setAppVersion] = useState<string>("");

  useEffect(() => {
    getVersion()
      .then(setAppVersion)
      .catch(() => {});
    invoke<AiSettings>("get_settings")
      .then(setCfg)
      .catch((e) => console.error(e));
    invoke<AgentStatus>("get_agent_status")
      .then(setAgentStatus)
      .catch((e) => console.error(e));
    invoke<string[]>("get_workspace_roots")
      .then(setRoots)
      .catch((e) => console.error(e));
    invoke<boolean>("get_autostart_enabled")
      .then(setAutostart)
      .catch((e) => console.error(e));
    invoke<GitSettings>("get_git_settings")
      .then((gs) => setAllBranches(gs.allBranches))
      .catch((e) => console.error(e));
    invoke<OpenBotStatus>("get_openbot_status")
      .then((st) => {
        setObStatus(st);
        setObPath(st.dbPath);
        setObRoots(st.automationRoots);
        setTreatAcp(st.treatAcpAsAutomation);
      })
      .catch((e) => console.error(e));
  }, []);

  function handleProviderChange(nextProvider: string) {
    if (!cfg) return;
    const knownDefaults = Object.values(PROVIDER_DEFAULT_URLS);
    const currentTrimmed = (cfg.url || "").trim().replace(/\/+$/, "");
    const shouldReplaceUrl =
      !currentTrimmed ||
      knownDefaults.some((d) => currentTrimmed.startsWith(d)) ||
      currentTrimmed.includes("opencode.ai/inference");

    const nextUrl = shouldReplaceUrl
      ? nextProvider === "gateway"
        ? ""
        : PROVIDER_DEFAULT_URLS[nextProvider] || cfg.url
      : cfg.url;

    let nextAuthMode = cfg.auth_mode || "api_key";
    if (
      nextProvider === "opencode_go" ||
      nextProvider === "opencode_console"
    ) {
      if (nextAuthMode === "token_file" && !cfg.api_key) {
        nextAuthMode = agentStatus?.opencodeHasLocalKey
          ? "opencode_auto"
          : "api_key";
      }
    } else if (nextProvider === "gateway" && nextAuthMode === "opencode_auto") {
      nextAuthMode = "token_file";
    }

    setModels([]);
    setTestResult("");
    setCfg({
      ...cfg,
      provider: nextProvider,
      url: nextUrl,
      auth_mode: nextAuthMode,
    });
  }

  async function persistWorkspaceRoots(next: string[], feedback: string) {
    setRootsBusy(true);
    setRootsMsg("");
    try {
      const updated = await invoke<string[]>("set_workspace_roots", {
        roots: next,
      });
      setRoots(updated);
      onWorkspacesChanged();
      setRootsMsg(feedback);
      setTimeout(() => setRootsMsg(""), 2500);
    } catch (e) {
      console.error(e);
      setRootsMsg(`✗ ${e}`);
    } finally {
      setRootsBusy(false);
    }
  }

  async function pickWorkspaceFolder() {
    try {
      const picked = await openDialog({
        directory: true,
        multiple: false,
        title: "Select Git Workspace Folder",
      });
      if (typeof picked === "string" && picked.trim()) {
        const trimmed = picked.trim();
        const next = roots.includes(trimmed) ? roots : [...roots, trimmed];
        await persistWorkspaceRoots(next, "✓ Folder added & scanned");
        setNewRoot("");
      }
    } catch (e) {
      console.error(e);
      setRootsMsg(`✗ Could not open folder picker: ${e}`);
    }
  }

  async function addWorkspaceRoot() {
    const trimmed = newRoot.trim();
    if (!trimmed) {
      await pickWorkspaceFolder();
      return;
    }
    const next = roots.includes(trimmed) ? roots : [...roots, trimmed];
    setNewRoot("");
    await persistWorkspaceRoots(next, "✓ Folder added & scanned");
  }

  async function removeWorkspaceRoot(target: string) {
    const next = roots.filter((r) => r !== target);
    await persistWorkspaceRoots(
      next,
      next.length === 0 ? "✓ Reset to defaults" : "✓ Folder removed"
    );
  }

  async function resetDefaultRoots() {
    await persistWorkspaceRoots([], "✓ Restored default folders");
  }

  function addOpenBotRoot() {
    const trimmed = newObRoot.trim();
    if (!trimmed) return;
    if (!obRoots.includes(trimmed)) {
      setObRoots([...obRoots, trimmed]);
    }
    setNewObRoot("");
  }

  function removeOpenBotRoot(target: string) {
    setObRoots(obRoots.filter((r) => r !== target));
  }

  function resetOpenBotAuto() {
    setObPath("");
    setObRoots([]);
    setTreatAcp(false);
  }

  async function saveSettings() {
    if (!cfg) return;
    try {
      await invoke("set_ai_settings", { settings: cfg });
      const updatedRoots = await invoke<string[]>("set_workspace_roots", {
        roots,
      });
      setRoots(updatedRoots);
      const updatedOpenBot = await invoke<OpenBotStatus>(
        "set_openbot_settings",
        {
          settings: {
            db_path: obPath.trim() ? obPath.trim() : null,
            automation_roots: obRoots,
            treat_acp_as_automation: treatAcp,
          },
        }
      );
      setObStatus(updatedOpenBot);
      setObRoots(updatedOpenBot.automationRoots);
      setObPath(updatedOpenBot.found ? updatedOpenBot.dbPath : "");
      setTreatAcp(updatedOpenBot.treatAcpAsAutomation);
      // Re-run sync immediately so newly ignored/automation roots are pruned.
      try {
        await invoke("sync_now");
      } catch (e) {
        console.error(e);
      }
      onWorkspacesChanged();
      setSaved(true);
      setTimeout(() => setSaved(false), 1600);
    } catch (e) {
      console.error(e);
    }
  }

  async function testConnection() {
    if (!cfg) return;
    setTesting(true);
    setTestResult("");
    try {
      const res = await invoke<string[]>("list_ai_models", { settings: cfg });
      setModels(res);
      const nextCfg =
        !cfg.model && res.length > 0 ? { ...cfg, model: res[0] } : cfg;
      if (nextCfg !== cfg) {
        setCfg(nextCfg);
      }
      setTestResult(
        `✓ Connected successfully (${res.length} models available)`
      );
    } catch (e) {
      setTestResult(`✗ Connection failed: ${e}`);
    } finally {
      setTesting(false);
    }
  }

  const isWindows = agentStatus?.platform === "windows";
  const isOpenCodeProvider =
    cfg?.provider === "opencode_go" || cfg?.provider === "opencode_console";
  const workspacePlaceholder = isWindows
    ? "e.g. C:\\Users\\you\\Documents\\Projects"
    : "e.g. ~/Git or ~/Projects";
  const tokenFilePlaceholder = isWindows
    ? "%USERPROFILE%\\.config\\breadcrumbs\\gateway_token"
    : "~/.config/breadcrumbs/gateway_token";

  return (
    <div class="px-view">
      <header class="px-header-bar">
        <div>
          <h1 class="px-page-title">Settings</h1>
          <p class="px-page-sub">
            Themes, agents, workspaces and AI provider
          </p>
        </div>
      </header>

      {/* 1. THEME & COLOR PALETTE SELECTOR (ALL 5 THEMES + AUTO) */}
      <section class="px-panel">
        <div class="px-panel-header">
          <span class="px-panel-title">APPEARANCE &amp; COLOR THEME</span>
          <span class="px-count-pill ok">
            {PALETTE_OPTIONS.find((p) => p.id === palette)?.label ?? "Espresso"}
          </span>
        </div>

        <div class="px-theme-grid">
          {PALETTE_OPTIONS.map((opt) => {
            const isActive = palette === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                class={`px-theme-card ${isActive ? "active" : ""}`}
                onClick={() => onSelectPalette(opt.id)}
              >
                <div class="px-theme-card-top">
                  <span class="px-swatch-dots">
                    {opt.swatches.map((hex, idx) => (
                      <i
                        key={idx}
                        class="px-swatch-dot"
                        style={{ background: hex }}
                      />
                    ))}
                  </span>
                  {isActive && <span class="px-count-pill ok">ACTIVE ✓</span>}
                </div>
                <span class="px-theme-name">{opt.label}</span>
                <span class="px-theme-desc">{opt.description}</span>
              </button>
            );
          })}
        </div>
      </section>

      {/* 1B. SYSTEM & STARTUP */}
      <section class="px-panel">
        <div class="px-panel-header">
          <span class="px-panel-title">SYSTEM &amp; STARTUP</span>
          <span class="px-count-pill">
            {isWindows ? "WINDOWS" : "MACOS / LINUX"}
          </span>
        </div>

        <div class="px-agent-row">
          <div>
            <div style={{ fontWeight: 700, fontSize: "13px" }}>
              Launch Breadcrumbs at login
            </div>
            <span class="px-hint">
              Starts minimized in the {isWindows ? "system tray" : "menu bar"}{" "}
              when you log in.
            </span>
          </div>
          <label class="px-check-toggle" style={{ flexShrink: 0 }}>
            <input
              type="checkbox"
              checked={autostart}
              disabled={autostartBusy}
              onChange={async (e) => {
                const next = (e.target as HTMLInputElement).checked;
                setAutostartBusy(true);
                try {
                  const res = await invoke<boolean>("set_autostart_enabled", {
                    enabled: next,
                  });
                  setAutostart(res);
                } catch (err) {
                  console.error(err);
                } finally {
                  setAutostartBusy(false);
                }
              }}
            />
            <span>{autostartBusy ? "SAVING..." : autostart ? "ON" : "OFF"}</span>
          </label>
        </div>

        <div class="px-agent-row" style={{ flexWrap: "wrap", gap: "8px" }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: "13px" }}>
              Preferred Editor
            </div>
            <span class="px-hint">
              Used by quick-open buttons on Morning Brief and Projects.
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <select
              class="px-select"
              value={editorId}
              onChange={(e) => {
                const next = (e.target as HTMLSelectElement).value as EditorId;
                setEditorId(next);
                setPreferredEditorId(next);
              }}
            >
              {EDITOR_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
            {editorId === "custom" && (
              <input
                type="text"
                class="px-input"
                style={{ width: "170px" }}
                placeholder="e.g. nvim, subl, zed"
                value={customEditor}
                onInput={(e) => {
                  const val = (e.target as HTMLInputElement).value;
                  setCustomEditor(val);
                  setCustomEditorCmd(val);
                }}
              />
            )}
          </div>
        </div>

        <div class="px-agent-row">
          <div>
            <div style={{ fontWeight: 700, fontSize: "13px" }}>
              Scan all Git branches (--all)
            </div>
            <span class="px-hint">
              Includes commits from parallel feature branches and worktrees
              during Git sync.
            </span>
          </div>
          <label class="px-check-toggle" style={{ flexShrink: 0 }}>
            <input
              type="checkbox"
              checked={allBranches}
              onChange={async (e) => {
                const next = (e.target as HTMLInputElement).checked;
                setAllBranches(next);
                try {
                  await invoke("set_git_settings", {
                    settings: { allBranches: next },
                  });
                } catch (err) {
                  console.error(err);
                }
              }}
            />
            <span>{allBranches ? "ON" : "OFF"}</span>
          </label>
        </div>

        <div class="px-agent-row">
          <div>
            <div style={{ fontWeight: 700, fontSize: "13px" }}>
              Backup local diary database
            </div>
            <span class="px-hint">
              {backupMsg ||
                "Creates a local backup snapshot inside your app data backups folder."}
            </span>
          </div>
          <button
            type="button"
            class="px-key-btn"
            style={{ flexShrink: 0 }}
            onClick={async () => {
              try {
                const dest = await invoke<string>("backup_diary_db");
                setBackupMsg(`✓ Saved to ${dest}`);
              } catch (err) {
                setBackupMsg(`Failed: ${String(err)}`);
              }
            }}
          >
            BACKUP DB
          </button>
        </div>

        <div class="px-agent-row">
          <div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                fontWeight: 700,
                fontSize: "13px",
              }}
            >
              <span>Software updates</span>
              {appVersion && (
                <span class="px-git-branch-pill">v{appVersion}</span>
              )}
            </div>
            <span class="px-hint">
              {updateMsg ||
                "Checks GitHub Releases for a newer signed version of Breadcrumbs."}
            </span>
          </div>
          <div style={{ display: "flex", gap: "8px", flexShrink: 0 }}>
            {updateState === "available" && updateInfo?.update ? (
              <button
                type="button"
                class="px-btn-brand"
                onClick={async () => {
                  if (!updateInfo.update) return;
                  setUpdateState("installing");
                  setUpdateMsg(`Downloading v${updateInfo.version}...`);
                  try {
                    await installAppUpdate(
                      updateInfo.update,
                      (done, total) => {
                        if (total && total > 0) {
                          const pct = Math.min(
                            100,
                            Math.round((done / total) * 100)
                          );
                          setUpdateMsg(
                            `Downloading v${updateInfo.version}... ${pct}%`
                          );
                        }
                      }
                    );
                  } catch (err) {
                    setUpdateState("error");
                    setUpdateMsg(`Update failed: ${String(err)}`);
                  }
                }}
              >
                INSTALL v{updateInfo.version}
              </button>
            ) : (
              <button
                type="button"
                class="px-key-btn"
                disabled={
                  updateState === "checking" || updateState === "installing"
                }
                onClick={async () => {
                  setUpdateState("checking");
                  setUpdateMsg("Checking for updates...");
                  try {
                    const res = await checkForAppUpdate();
                    setUpdateInfo(res);
                    if (res.available && res.version) {
                      setUpdateState("available");
                      setUpdateMsg(`Update available: v${res.version}`);
                    } else {
                      setUpdateState("upToDate");
                      setUpdateMsg("✓ You're on the latest version.");
                    }
                  } catch (err) {
                    setUpdateState("error");
                    setUpdateMsg(`Could not check updates: ${String(err)}`);
                  }
                }}
              >
                {updateState === "checking"
                  ? "CHECKING..."
                  : updateState === "installing"
                  ? "INSTALLING..."
                  : "CHECK UPDATES"}
              </button>
            )}
          </div>
        </div>
      </section>

      {/* 2. CONNECTED CODING HARNESSES */}
      <section class="px-panel">
        <div class="px-panel-header">
          <span class="px-panel-title">
            CONNECTED HARNESSES (READ-ONLY WATCHERS)
          </span>
          <span class="px-count-pill">4 AGENTS</span>
        </div>

        <div class="px-agent-row">
          <div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                fontWeight: 700,
                fontSize: "13px",
              }}
            >
              <AgentPixelIcon agent="opencode" />
              <span>OpenCode</span>
            </div>
            <span class="px-hint">
              {agentStatus?.opencodePath ||
                "~/.local/share/opencode/opencode.db"}
            </span>
          </div>
          <span
            class={`px-count-pill ${agentStatus?.opencodeFound ? "ok" : ""}`}
          >
            {agentStatus
              ? agentStatus.opencodeFound
                ? `DETECTED · ${agentStatus.opencodeSessions} SESS`
                : "NOT FOUND"
              : "CHECKING..."}
          </span>
        </div>

        <div class="px-agent-row">
          <div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                fontWeight: 700,
                fontSize: "13px",
              }}
            >
              <AgentPixelIcon agent="claude-code" />
              <span>Claude Code</span>
            </div>
            <span class="px-hint">
              {agentStatus?.claudePath || "~/.claude/projects"}
            </span>
          </div>
          <span class={`px-count-pill ${agentStatus?.claudeFound ? "ok" : ""}`}>
            {agentStatus
              ? agentStatus.claudeFound
                ? `DETECTED · ${agentStatus.claudeSessions} SESS`
                : "NOT FOUND"
              : "CHECKING..."}
          </span>
        </div>

        <div class="px-agent-row">
          <div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                fontWeight: 700,
                fontSize: "13px",
              }}
            >
              <AgentPixelIcon agent="pi" />
              <span>Pi Coding Agent (π)</span>
            </div>
            <span class="px-hint">
              {agentStatus?.piPath || "~/.pi/agent/sessions"}
            </span>
          </div>
          <span class={`px-count-pill ${agentStatus?.piFound ? "ok" : ""}`}>
            {agentStatus
              ? agentStatus.piFound
                ? `DETECTED · ${agentStatus.piSessions} SESS`
                : "NOT FOUND"
              : "CHECKING..."}
          </span>
        </div>

        <div class="px-agent-row">
          <div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                fontWeight: 700,
                fontSize: "13px",
              }}
            >
              <AgentPixelIcon agent="agy" />
              <span>AGY (Antigravity IDE &amp; CLI)</span>
            </div>
            <span class="px-hint">
              {agentStatus?.agyPath || "~/.gemini/antigravity"}
            </span>
          </div>
          <span class={`px-count-pill ${agentStatus?.agyFound ? "ok" : ""}`}>
            {agentStatus
              ? agentStatus.agyFound
                ? `DETECTED · ${agentStatus.agySessions} SESS`
                : "NOT FOUND"
              : "CHECKING..."}
          </span>
        </div>
      </section>

      {/* 3. GIT WORKSPACE FOLDERS */}
      <section class="px-panel">
        <div class="px-panel-header">
          <span class="px-panel-title">GIT DIRECTORIES (WORKSPACES)</span>
          <button
            type="button"
            class="px-mini-btn"
            onClick={resetDefaultRoots}
          >
            Restore Defaults
          </button>
        </div>

        <div class="px-roots-wrap">
          {roots.length === 0 ? (
            <span class="px-hint">
              Using default directories detected automatically when saving.
            </span>
          ) : (
            roots.map((r) => (
              <div key={r} class="px-root-chip">
                <code>{r}</code>
                <button
                  type="button"
                  class="px-del-btn"
                  title="Remove directory"
                  onClick={() => removeWorkspaceRoot(r)}
                >
                  ✕
                </button>
              </div>
            ))
          )}
        </div>

        <div class="px-add-row">
          <input
            type="text"
            class="px-input"
            placeholder={workspacePlaceholder}
            value={newRoot}
            disabled={rootsBusy}
            onInput={(e) => setNewRoot((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addWorkspaceRoot();
              }
            }}
          />
          <button
            type="button"
            class="px-mini-btn"
            disabled={rootsBusy}
            title="Choose folder from disk"
            onClick={pickWorkspaceFolder}
          >
            Browse
          </button>
          <button
            type="button"
            class="px-key-btn"
            disabled={rootsBusy}
            onClick={addWorkspaceRoot}
          >
            {rootsBusy ? "Scanning..." : "+ Add Folder"}
          </button>
        </div>
        {rootsMsg && (
          <div class="px-hint" style={{ marginTop: "6px" }}>
            {rootsMsg}
          </div>
        )}
      </section>

      {/* 4. OPENBOT AUTOMATION LEDGER */}
      <section class="px-panel">
        <div class="px-panel-header">
          <span class="px-panel-title">OPENBOT AUTOMATION</span>
          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <span
              class={`px-count-pill ${obStatus?.schemaOk ? "ok" : ""}`}
            >
              {obStatus
                ? obStatus.schemaOk
                  ? "DETECTED"
                  : "NOT FOUND"
                : "CHECKING..."}
            </span>
            <button
              type="button"
              class="px-mini-btn"
              onClick={resetOpenBotAuto}
            >
              Auto-detect
            </button>
          </div>
        </div>

        <div class="px-form-grid">
          <div class="px-field">
            <label class="px-label">OPENBOT DATABASE (READ-ONLY)</label>
            <input
              type="text"
              class="px-input"
              placeholder={
                obStatus?.defaultPath || "%APPDATA%\\OpenBot\\openbot.db"
              }
              value={obPath}
              onInput={(e) =>
                setObPath((e.target as HTMLInputElement).value)
              }
            />
            <span class="px-hint">
              Leave empty to auto-detect the Electron userData path.
            </span>
          </div>
        </div>

        <div class="px-roots-wrap">
          {obRoots.length === 0 ? (
            <span class="px-hint">
              Using auto-detected automation roots (~/OpenBot).
            </span>
          ) : (
            obRoots.map((r) => (
              <div key={r} class="px-root-chip">
                <code>{r}</code>
                <button
                  type="button"
                  class="px-del-btn"
                  title="Remove automation root"
                  onClick={() => removeOpenBotRoot(r)}
                >
                  ✕
                </button>
              </div>
            ))
          )}
        </div>

        <div class="px-add-row">
          <input
            type="text"
            class="px-input"
            placeholder={
              isWindows
                ? "e.g. C:\\Users\\you\\OpenBot"
                : "e.g. ~/OpenBot"
            }
            value={newObRoot}
            onInput={(e) =>
              setNewObRoot((e.target as HTMLInputElement).value)
            }
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addOpenBotRoot();
              }
            }}
          />
          <button
            type="button"
            class="px-key-btn"
            onClick={addOpenBotRoot}
          >
            + Add Root
          </button>
        </div>

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "flex-start",
            gap: "6px",
            marginTop: "10px",
          }}
        >
          <label class="px-check-toggle">
            <input
              type="checkbox"
              checked={treatAcp}
              onChange={(e) =>
                setTreatAcp((e.target as HTMLInputElement).checked)
              }
            />
            <span>Treat ACP sessions as automation (fallback)</span>
          </label>

          <span class="px-hint" style={{ display: "block" }}>
            Sessions under these roots are classified as automation and removed
            from the diary. The OpenBot screen reads its ledger directly from
            this database. Path matching is the primary rule; ACP metadata is an
            optional fallback.
          </span>
        </div>
      </section>

      {/* 5. AI REPORT ENHANCEMENTS */}
      {cfg && (
        <section class="px-panel">
          <div class="px-panel-header">
            <span class="px-panel-title">
              AI REPORT SYNTHESIS (OPENCODE GO / GATEWAY / OLLAMA)
            </span>
            <label class="px-check-toggle">
              <input
                type="checkbox"
                checked={cfg.enabled}
                onChange={(e) =>
                  setCfg({
                    ...cfg,
                    enabled: (e.target as HTMLInputElement).checked,
                  })
                }
              />
              <span>{cfg.enabled ? "ENABLED" : "DISABLED"}</span>
            </label>
          </div>

          {cfg.enabled && (
            <div class="px-form-grid">
              <div class="px-field">
                <label class="px-label">PROVIDER</label>
                <select
                  class="px-input"
                  value={cfg.provider}
                  onChange={(e) =>
                    handleProviderChange((e.target as HTMLSelectElement).value)
                  }
                >
                  <option value="opencode_go">
                    OpenCode Go (Subscription Inference — Multi-Model)
                  </option>
                  <option value="opencode_console">
                    OpenCode Console / Zen (Workspace Credits API)
                  </option>
                  <option value="gateway">
                    Custom AI Gateway (OpenAI-compatible)
                  </option>
                  <option value="ollama">Ollama (Local / Private)</option>
                </select>
              </div>

              <div class="px-field">
                <label class="px-label">
                  {isOpenCodeProvider
                    ? "OPENCODE INFERENCE BASE URL"
                    : cfg.provider === "gateway"
                    ? "GATEWAY ENDPOINT BASE URL"
                    : "OLLAMA URL"}
                </label>
                <input
                  type="text"
                  class="px-input"
                  placeholder={
                    cfg.provider === "gateway"
                      ? "https://gateway.example.com/v1"
                      : PROVIDER_DEFAULT_URLS[cfg.provider] ||
                        "https://opencode.ai/inference/go"
                  }
                  value={cfg.url}
                  onChange={(e) =>
                    setCfg({
                      ...cfg,
                      url: (e.target as HTMLInputElement).value,
                    })
                  }
                />
                {isOpenCodeProvider && (
                  <span class="px-hint">
                    Automatic per-model protocol routing
                    (Chat Completions, Responses, Messages or Gemini) with the{" "}
                    <code>x-opencode-session</code> header.
                  </span>
                )}
              </div>

              {isOpenCodeProvider && (
                <>
                  <div class="px-field">
                    <label class="px-label">AUTHENTICATION</label>
                    <select
                      class="px-input"
                      value={cfg.auth_mode || "api_key"}
                      onChange={(e) =>
                        setCfg({
                          ...cfg,
                          auth_mode: (e.target as HTMLSelectElement).value,
                        })
                      }
                    >
                      <option value="api_key">
                        OpenCode Console API Key (oc_sk_...)
                      </option>
                      <option value="opencode_auto">
                        Auto-Detect Local Key (OPENCODE_API_KEY / auth.json)
                        {agentStatus?.opencodeHasLocalKey
                          ? " — Found ✓"
                          : ""}
                      </option>
                      <option value="token_file">
                        Dynamic Token File
                      </option>
                    </select>
                  </div>

                  {cfg.auth_mode === "token_file" ? (
                    <div class="px-field">
                      <label class="px-label">TOKEN PATH</label>
                      <input
                        type="text"
                        class="px-input"
                        placeholder={tokenFilePlaceholder}
                        value={cfg.token_file || ""}
                        onChange={(e) =>
                          setCfg({
                            ...cfg,
                            token_file: (e.target as HTMLInputElement).value,
                          })
                        }
                      />
                    </div>
                  ) : cfg.auth_mode === "opencode_auto" ? (
                    <span class="px-hint">
                      {agentStatus?.opencodeHasLocalKey
                        ? "✓ Local OpenCode credential detected automatically."
                        : "No OPENCODE_API_KEY or auth.json found — provide an oc_sk_... key or export OPENCODE_API_KEY."}
                    </span>
                  ) : (
                    <div class="px-field">
                      <label class="px-label">OPENCODE API KEY</label>
                      <input
                        type="password"
                        class="px-input"
                        placeholder="oc_sk_..."
                        value={cfg.api_key || ""}
                        onChange={(e) =>
                          setCfg({
                            ...cfg,
                            api_key: (e.target as HTMLInputElement).value,
                          })
                        }
                      />
                    </div>
                  )}
                </>
              )}

              {cfg.provider === "gateway" && (
                <>
                  <div class="px-field">
                    <label class="px-label">AUTHENTICATION</label>
                    <select
                      class="px-input"
                      value={cfg.auth_mode || "token_file"}
                      onChange={(e) =>
                        setCfg({
                          ...cfg,
                          auth_mode: (e.target as HTMLSelectElement).value,
                        })
                      }
                    >
                      <option value="token_file">
                        Dynamic Token File (Rotated by daemon)
                      </option>
                      <option value="api_key">
                        Manual API Key / Bearer Token
                      </option>
                    </select>
                  </div>

                  {cfg.auth_mode !== "api_key" ? (
                    <div class="px-field">
                      <label class="px-label">TOKEN PATH</label>
                      <input
                        type="text"
                        class="px-input"
                        placeholder={tokenFilePlaceholder}
                        value={
                          cfg.token_file || "~/.config/breadcrumbs/gateway_token"
                        }
                        onChange={(e) =>
                          setCfg({
                            ...cfg,
                            token_file: (e.target as HTMLInputElement).value,
                          })
                        }
                      />
                    </div>
                  ) : (
                    <div class="px-field">
                      <label class="px-label">API KEY / BEARER TOKEN</label>
                      <input
                        type="password"
                        class="px-input"
                        placeholder="Paste your gateway key"
                        value={cfg.api_key || ""}
                        onChange={(e) =>
                          setCfg({
                            ...cfg,
                            api_key: (e.target as HTMLInputElement).value,
                          })
                        }
                      />
                    </div>
                  )}
                </>
              )}

              <div class="px-field">
                <label class="px-label">MODEL</label>
                {models.length > 0 ? (
                  <select
                    class="px-input"
                    value={cfg.model}
                    onChange={(e) =>
                      setCfg({
                        ...cfg,
                        model: (e.target as HTMLSelectElement).value,
                      })
                    }
                  >
                    {!models.includes(cfg.model) && cfg.model && (
                      <option value={cfg.model}>{cfg.model}</option>
                    )}
                    <option value="" disabled>
                      Select a model...
                    </option>
                    {models.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    class="px-input"
                    placeholder={
                      isOpenCodeProvider
                        ? "e.g. glm-5.4, kimi-k3.1-pro, claude-haiku-5-5 (click Test Connection)"
                        : "e.g. claude-3-7-sonnet, gpt-4o, llama3.3"
                    }
                    value={cfg.model}
                    onChange={(e) =>
                      setCfg({
                        ...cfg,
                        model: (e.target as HTMLInputElement).value,
                      })
                    }
                  />
                )}
              </div>

              <div class="px-field">
                <label class="px-label">REASONING EFFORT (OPTIONAL)</label>
                <select
                  class="px-input"
                  value={cfg.reasoning || "none"}
                  onChange={(e) =>
                    setCfg({
                      ...cfg,
                      reasoning: (e.target as HTMLSelectElement).value,
                    })
                  }
                >
                  <option value="none">Off</option>
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                  <option value="xhigh">Extra High (xhigh)</option>
                </select>
              </div>

              <div class="px-board-actions">
                <button
                  type="button"
                  class="px-key-btn"
                  onClick={testConnection}
                  disabled={testing}
                >
                  {testing ? "Testing..." : "Test Connection & Load Models"}
                </button>
                {testResult && (
                  <span
                    class="px-hint"
                    style={{
                      color: testResult.startsWith("✓")
                        ? "var(--ok-color)"
                        : "var(--danger-color)",
                    }}
                  >
                    {testResult}
                  </span>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      <div class="px-board-actions">
        <button type="button" class="px-btn-brand" onClick={saveSettings}>
          {saved ? "SAVED ✓" : "SAVE SETTINGS"}
        </button>
      </div>
    </div>
  );
}

