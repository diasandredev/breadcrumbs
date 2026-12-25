pub mod agy;
pub mod ai;
pub mod claude;
pub mod commands;
pub mod db;
pub mod git;
pub mod importer;
pub mod models;
pub mod openbot;
pub mod opencode;
pub mod pi;
pub mod reports;

use std::sync::Mutex;

#[cfg(target_os = "macos")]
use tauri::ActivationPolicy;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

const PANEL_LABEL: &str = "panel";
const TRAY_ID: &str = "breadcrumbs-tray";
const PANEL_WIDTH: f64 = 1080.0;
const PANEL_HEIGHT: f64 = 740.0;

fn ensure_panel(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    if let Some(w) = app.get_webview_window(PANEL_LABEL) {
        return Ok(w);
    }
    let mut builder =
        WebviewWindowBuilder::new(app, PANEL_LABEL, WebviewUrl::App("index.html".into()))
            .title("Breadcrumbs")
            .inner_size(PANEL_WIDTH, PANEL_HEIGHT)
            .min_inner_size(680.0, 520.0)
            .decorations(true)
            .transparent(false)
            .resizable(true)
            .visible(false)
            .skip_taskbar(false)
            .always_on_top(false)
            .accept_first_mouse(true);

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon)?;
    }

    let window = builder.build()?;

    #[cfg(target_os = "macos")]
    {
        use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial, NSVisualEffectState};
        apply_vibrancy(
            &window,
            NSVisualEffectMaterial::Popover,
            Some(NSVisualEffectState::FollowsWindowActiveState),
            Some(12.0),
        )
        .map_err(|e| e.to_string())
        .ok();
    }

    Ok(window)
}

fn position_near_tray(window: &WebviewWindow, rect: &tauri::Rect) {
    let scale = window.scale_factor().unwrap_or(1.0);
    let (rx, ry, rw, rh) = match (rect.position, rect.size) {
        (tauri::Position::Physical(p), tauri::Size::Physical(s)) => {
            (p.x as f64, p.y as f64, s.width as f64, s.height as f64)
        }
        (tauri::Position::Logical(p), tauri::Size::Logical(s)) => {
            (p.x * scale, p.y * scale, s.width * scale, s.height * scale)
        }
        _ => return,
    };

    if rw <= 0.0 || rh <= 0.0 {
        window.center().ok();
        return;
    }

    let (panel_w, panel_h) = match window.outer_size() {
        Ok(s) if s.width > 0 && s.height > 0 => (s.width as f64, s.height as f64),
        _ => (PANEL_WIDTH * scale, PANEL_HEIGHT * scale),
    };

    let tray_cx = rx + (rw / 2.0);
    let tray_cy = ry + (rh / 2.0);

    let monitor = window
        .available_monitors()
        .ok()
        .and_then(|mons| {
            mons.into_iter().find(|m| {
                let mp = m.position();
                let ms = m.size();
                let mx = mp.x as f64;
                let my = mp.y as f64;
                let mw = ms.width as f64;
                let mh = ms.height as f64;
                tray_cx >= mx && tray_cx <= mx + mw && tray_cy >= my && tray_cy <= my + mh
            })
        })
        .or_else(|| window.current_monitor().ok().flatten());

    let mut x = tray_cx - (panel_w / 2.0);
    let mut y = ry + rh + (6.0 * scale);

    if let Some(m) = monitor {
        let mx = m.position().x as f64;
        let my = m.position().y as f64;
        let mw = m.size().width as f64;
        let mh = m.size().height as f64;
        let margin = 12.0 * scale;

        // Bottom taskbar (standard on Windows): open above tray icon
        if tray_cy > my + (mh / 2.0) {
            y = ry - panel_h - (8.0 * scale);
        }

        // Clamp inside monitor bounds so the panel never spawns off-screen
        let max_x = (mx + mw - panel_w - margin).max(mx + margin);
        let max_y = (my + mh - panel_h - margin).max(my + margin);
        x = x.clamp(mx + margin, max_x);
        y = y.clamp(my + margin, max_y);
    }

    window
        .set_position(PhysicalPosition::new(x.round() as i32, y.round() as i32))
        .ok();
}

fn show_panel(app: &AppHandle) {
    match ensure_panel(app) {
        Ok(window) => {
            let was_visible = window.is_visible().unwrap_or(false);
            if !was_visible {
                let mut positioned = false;
                if let Some(tray) = app.tray_by_id(TRAY_ID) {
                    if let Ok(Some(rect)) = tray.rect() {
                        position_near_tray(&window, &rect);
                        positioned = true;
                    }
                }
                if !positioned {
                    window.center().ok();
                }
            }
            if window.is_minimized().unwrap_or(false) {
                window.unminimize().ok();
            }
            window.show().ok();
            window.set_focus().ok();
            commands::spawn_sync_throttled(app.clone(), 60_000);
        }
        Err(e) => eprintln!("failed to create panel: {e}"),
    }
}

fn toggle_panel(app: &AppHandle) {
    match app.get_webview_window(PANEL_LABEL) {
        Some(w) if w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false) => {
            w.hide().ok();
        }
        _ => show_panel(app),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_panel(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(ActivationPolicy::Accessory);

            let data_dir = app.path().app_data_dir()?;
            let conn =
                db::open_diary(&data_dir).map_err(|e| format!("failed to open diary.db: {e}"))?;
            app.manage(commands::AppState(Mutex::new(conn)));

            let open_i = MenuItem::with_id(app, "open", "Open Breadcrumbs", true, None::<&str>)?;
            let sync_i = MenuItem::with_id(app, "sync", "Sync now", true, None::<&str>)?;
            let report_i =
                MenuItem::with_id(app, "report", "Copy today's report", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit Breadcrumbs", true, None::<&str>)?;

            let menu = Menu::with_items(
                app,
                &[
                    &open_i,
                    &PredefinedMenuItem::separator(app)?,
                    &sync_i,
                    &report_i,
                    &PredefinedMenuItem::separator(app)?,
                    &quit_i,
                ],
            )?;

            #[cfg(target_os = "macos")]
            let (tray_icon, is_template) = (
                tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png"))
                    .expect("failed to load tray icon"),
                true,
            );

            #[cfg(not(target_os = "macos"))]
            let (tray_icon, is_template) = (
                tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))
                    .expect("failed to load tray icon"),
                false,
            );

            let tray_builder = TrayIconBuilder::with_id(TRAY_ID);
            let tray_builder = if is_template {
                tray_builder.icon_templated(tray_icon)
            } else {
                tray_builder.icon(tray_icon)
            };
            tray_builder
                .tooltip("Breadcrumbs")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "quit" => {
                        let _ = app.remove_tray_by_id(TRAY_ID);
                        app.exit(0);
                    }
                    "open" => show_panel(app),
                    "sync" => commands::spawn_sync(app.clone()),
                    "report" => commands::copy_today_report(app.clone()),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_panel(tray.app_handle());
                    }
                })
                .build(app)?;

            // On Windows/Linux, open the main window centered on startup (unless started hidden)
            // because Windows 11 hides newly installed tray icons inside the overflow chevron.
            #[cfg(not(target_os = "macos"))]
            {
                let start_hidden = std::env::args()
                    .any(|a| a == "--minimized" || a == "--hidden" || a == "--background");
                if !start_hidden {
                    match ensure_panel(app.handle()) {
                        Ok(window) => {
                            window.center().ok();
                            window.show().ok();
                            window.set_focus().ok();
                        }
                        Err(e) => eprintln!("ensure_panel startup error: {e}"),
                    }
                }
            }

            // initial sync at boot so the diary is warm
            commands::spawn_sync(app.handle().clone());

            // periodic background sync every 5 minutes
            let handle = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_secs(300));
                commands::spawn_sync(handle.clone());
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::sync_now,
            commands::get_timeline,
            commands::generate_report,
            commands::get_settings,
            commands::set_ai_settings,
            commands::list_ai_models,
            commands::enhance_report,
            commands::set_note,
            commands::set_session_status,
            commands::add_todo,
            commands::update_todo_status,
            commands::delete_todo,
            commands::carry_over_todos,
            commands::get_agent_status,
            commands::get_openbot_status,
            commands::get_openbot_summary,
            commands::set_openbot_settings,
            commands::get_workspace_roots,
            commands::set_workspace_roots,
            commands::get_hidden_projects,
            commands::set_project_hidden,
            commands::get_autostart_enabled,
            commands::set_autostart_enabled,
            commands::get_git_settings,
            commands::set_git_settings,
            commands::get_repo_statuses,
            commands::link_commit_to_session,
            commands::unlink_commit_session,
            commands::save_report_history,
            commands::list_report_history,
            commands::delete_report_history,
            commands::preview_report_evidence,
            commands::export_report_file,
            commands::backup_diary_db,
            commands::open_path_in_os,
            commands::search_diary
        ])
        .on_window_event(|window, event| {
            if window.label() == PANEL_LABEL {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    // Hide to tray instead of terminating the background diary daemon
                    api.prevent_close();
                    window.hide().ok();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
