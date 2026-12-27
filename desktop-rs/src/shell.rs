use crate::{
    drafts::{Input, Queue},
    storage::Store,
    sync,
};
use serde::Deserialize;
use serde_json::Value;
use std::{
    fs, io,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError, SyncSender},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
    AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_window_state::StateFlags;
use uuid::Uuid;

fn web_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str() != Some("tauri.localhost")
}

fn target(raw: &str) -> io::Result<Url> {
    let mut url = Url::parse(raw.trim()).map_err(|_| io::ErrorKind::InvalidInput)?;
    let loopback = match url.host_str() {
        Some("localhost" | "[::1]") => true,
        Some(host) => host
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|ip| ip.is_loopback()),
        _ => false,
    };
    if !web_url(&url) || (url.scheme() == "http" && !loopback) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

fn resolve(dir: &Path) -> io::Result<Url> {
    for key in ["PINBOARD_WEB_URL", "PINBOARD_URL"] {
        if let Ok(value) = std::env::var(key) {
            if !value.trim().is_empty() {
                return target(&value);
            }
        }
    }
    let path = dir.join("client-config.json");
    if path.try_exists()? {
        let cfg: Value = serde_json::from_slice(&fs::read(path)?)?;
        return target(cfg["url"].as_str().unwrap_or_default());
    }
    target("http://127.0.0.1:7788")
}

fn local(url: &Url) -> bool {
    matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
    ) && url.port().is_none()
}

fn external(url: &Url) {
    if web_url(url) && std::env::var("PINBOARD_NO_OPEN_EXTERNAL").as_deref() != Ok("1") {
        let _ = open::that_detached(url.as_str());
    }
}

struct Desktop {
    queue: Option<Arc<Mutex<Queue>>>,
    wake: SyncSender<()>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
enum Operation {
    Status {
        after: Option<Uuid>,
    },
    Sync,
    Save {
        input: Option<Input>,
        replace: Option<Uuid>,
    },
    RemovePending {
        id: Uuid,
    },
    Hide,
}

#[tauri::command]
async fn drafts(
    window: WebviewWindow,
    state: tauri::State<'_, Desktop>,
    operation: Operation,
) -> Result<Value, ()> {
    let url = window.url().map_err(|_| ())?;
    if window.label() != "quick" || !local(&url) || !matches!(url.path(), "/" | "/index.html") {
        return Err(());
    }
    match operation {
        Operation::Hide => window.hide().map_err(|_| ())?,
        Operation::Sync => {
            let _ = state.wake.try_send(());
        }
        action => {
            let mut q = state.queue.as_ref().ok_or(())?.lock().map_err(|_| ())?;
            match action {
                Operation::Status { after } => return Ok(q.status(after)),
                Operation::Save { input, replace } => {
                    q.save(input, replace, false).map_err(|_| ())?;
                    let _ = state.wake.try_send(());
                }
                Operation::RemovePending { id } => q.save(None, Some(id), true).map_err(|_| ())?,
                _ => return Err(()),
            }
        }
    }
    Ok(Value::Bool(true))
}

// Windows 读取 WebView2 Cookie 不能阻塞 UI 线程。队列只由一个网络线程消费。
fn worker(main: WebviewWindow, site: Url, queue: Option<Arc<Mutex<Queue>>>, rx: Receiver<()>) {
    let base = site.as_str().trim_end_matches('/');
    let auth = Url::parse(&format!("{base}/api/auth/state")).unwrap();
    let mut waiting = true;
    let mut client = None;
    loop {
        if client.is_none() {
            client = sync::client().ok();
        }
        let mut token = None;
        let online = sync::run(queue.as_deref(), &mut |path, body| {
            if path == "auth/state" {
                token = main
                    .cookies_for_url(auth.clone())
                    .ok()?
                    .into_iter()
                    .find(|c| c.name() == "pb_session" && c.http_only() == Some(true))
                    .map(|c| c.value().to_owned());
            }
            sync::request(client.as_ref()?, base, token.as_deref(), path, body)
        });
        if waiting && online && main.navigate(site.clone()).is_ok() {
            waiting = false;
        }
        if matches!(
            rx.recv_timeout(Duration::from_secs(30)),
            Err(RecvTimeoutError::Disconnected)
        ) {
            break;
        }
    }
}

fn show(win: &WebviewWindow) {
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
}

fn toggle(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        if win.is_visible().unwrap_or(false) && !win.is_minimized().unwrap_or(false) {
            let _ = win.hide();
        } else {
            show(&win);
        }
    }
}

fn quick(app: &AppHandle) {
    static OPENING: AtomicBool = AtomicBool::new(false);
    if let Some(win) = app.get_webview_window("quick") {
        if win.is_visible().unwrap_or(false) && win.is_focused().unwrap_or(false) {
            let _ = win.hide();
        } else {
            show(&win);
        }
        return;
    }
    if OPENING.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    thread::spawn(move || {
        let result = WebviewWindowBuilder::new(&app, "quick", WebviewUrl::App("index.html".into()))
            .title("随手记")
            .inner_size(540., 260.)
            .center()
            .decorations(false)
            .resizable(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .visible(false)
            .on_navigation(|url| local(url) && matches!(url.path(), "/" | "/index.html"))
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .build();
        if let Ok(win) = result {
            show(&win);
        }
        OPENING.store(false, Ordering::SeqCst);
    });
}

fn tray(app: &AppHandle, site: Url) -> tauri::Result<()> {
    let item = |id: &str, label: &str| MenuItem::with_id(app, id, label, true, None::<&str>);
    let toggle_item = item("toggle", "显示或隐藏主窗口")?;
    let shortcut = app
        .global_shortcut()
        .on_shortcut("Ctrl+Alt+N", |app, _, event| {
            if event.state == ShortcutState::Pressed {
                quick(app);
            }
        });
    let note = item(
        "note",
        if shortcut.is_ok() {
            "随手记    Ctrl+Alt+N"
        } else {
            "随手记（快捷键不可用）"
        },
    )?;
    let refresh = item("refresh", "刷新页面")?;
    let browser = item("browser", "在浏览器中打开")?;
    let exit = item("exit", "退出 Pinfolio Rust")?;
    let auto = CheckMenuItem::with_id(
        app,
        "auto",
        "开机自启",
        true,
        app.autolaunch().is_enabled().unwrap_or(false),
        None::<&str>,
    )?;
    let menu = Menu::with_items(
        app,
        &[&toggle_item, &note, &refresh, &browser, &auto, &exit],
    )?;
    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("Pinfolio Rust")
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                toggle(tray.app_handle());
            }
        })
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "toggle" => toggle(app),
            "note" => quick(app),
            "browser" => external(&site),
            "refresh" => {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.navigate(site.clone());
                    show(&win);
                }
                let _ = app.state::<Desktop>().wake.try_send(());
            }
            "auto" => {
                let launch = app.autolaunch();
                // 原生菜单可能已翻转勾选。始终以系统状态决定动作，写完再回读。
                if let Ok(enabled) = launch.is_enabled() {
                    let _ = if enabled {
                        launch.disable()
                    } else {
                        launch.enable()
                    };
                    let _ = auto.set_checked(launch.is_enabled().unwrap_or(enabled));
                } else {
                    let _ = auto.set_checked(false);
                }
            }
            "exit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(win) = app.get_webview_window("main") {
                show(&win);
            }
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::Builder::new().build())
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_denylist(&["quick"])
                .with_state_flags(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED)
                .build(),
        )
        .invoke_handler(tauri::generate_handler![drafts])
        .setup(|app| {
            let dir = app.path().app_local_data_dir()?;
            fs::create_dir_all(&dir)?;
            let site = resolve(&dir)?;
            let store = Store::new(&dir, site.as_str().trim_end_matches('/'));
            let queue = Queue::open(store).ok().map(|q| Arc::new(Mutex::new(q)));
            let (wake, rx) = mpsc::sync_channel(1);
            app.manage(Desktop {
                queue: queue.clone(),
                wake: wake.clone(),
            });
            let origin = site.origin();
            let main =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("offline.html".into()))
                    .title("Pinfolio Rust")
                    .inner_size(1280., 860.)
                    .min_inner_size(960., 600.)
                    .on_navigation(move |url| {
                        if local(url) {
                            if url.path() == "/retry" {
                                let _ = wake.try_send(());
                            }
                            return url.path() == "/offline.html";
                        }
                        if web_url(url) && url.origin() == origin {
                            return true;
                        }
                        external(url);
                        false
                    })
                    .on_new_window(|url, _| {
                        external(&url);
                        NewWindowResponse::Deny
                    })
                    .build()?;
            tray(app.handle(), site.clone())?;
            thread::spawn(move || worker(main, site, queue, rx));
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let _ = window.hide();
            }
            WindowEvent::Focused(false) if window.label() == "quick" => {
                let _ = window.hide();
            }
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("Pinfolio Rust startup");
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn service_boundaries() {
        let site = target("https://EXAMPLE.org:443/app///?token=x#anchor").unwrap();
        assert_eq!(
            site.as_str().trim_end_matches('/'),
            "https://example.org/app"
        );
        for valid in ["http://localhost:7788", "http://127.0.0.2", "http://[::1]"] {
            assert!(target(valid).is_ok());
        }
        for invalid in [
            "file:///a",
            "https://user@host/",
            "https://tauri.localhost",
            "http://example.org",
            "http://localhost.example.org",
            "http://192.168.0.1",
            "http://[::2]",
        ] {
            assert!(target(invalid).is_err());
        }
        assert!(!local(&site));
    }
}
