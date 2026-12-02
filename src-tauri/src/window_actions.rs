use std::sync::LazyLock;
use tauri::{async_runtime::Mutex, Manager};

static STICKY_WINDOW_OPEN: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

#[tauri::command]
pub async fn open_sticky_window<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    minimize_main: bool,
) -> Result<(), String> {
    // Serialize the lookup and creation while keeping the WebView2 builder
    // inside an async command. Passive pins leave an existing window alone.
    let _opening = STICKY_WINDOW_OPEN.lock().await;
    let sticky = match app.get_webview_window("sticky-note") {
        Some(_) if !minimize_main => return Ok(()),
        Some(sticky) => sticky,
        None => tauri::WebviewWindowBuilder::new(
            &app,
            "sticky-note",
            tauri::WebviewUrl::App("index.html?mode=sticky".into()),
        )
        .title("TodoList 桌面便签")
        .inner_size(360.0, 330.0)
        .min_inner_size(320.0, 220.0)
        .resizable(true)
        .maximizable(!cfg!(windows))
        .decorations(false)
        // Keep the window and WebView opaque so horizontal resize cannot expose
        // WebView2's gray transparent-composition frame between layout paints.
        .transparent(false)
        .background_color(tauri::window::Color(255, 254, 248, 255))
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .build()
        .map_err(|error| error.to_string())?,
    };
    if minimize_main {
        if sticky.is_minimized().map_err(|error| error.to_string())? {
            sticky.unminimize().map_err(|error| error.to_string())?;
        }
        sticky.show().map_err(|error| error.to_string())?;
        sticky.set_focus().map_err(|error| error.to_string())?;
        if let Some(main) = app.get_webview_window("main") {
            main.minimize().map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn open_main_window<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Result<(), String> {
    let main = match app.get_webview_window("main") {
        Some(main) => main,
        None => {
            let config = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .ok_or("TodoList main window configuration is missing")?;
            // Creating a WebView2 window must stay in an async command on Windows.
            tauri::WebviewWindowBuilder::from_config(&app, config)
                .and_then(|builder| builder.build())
                .map_err(|error| error.to_string())?
        }
    };
    if main.is_minimized().map_err(|error| error.to_string())? {
        main.unminimize().map_err(|error| error.to_string())?;
    }
    main.show().map_err(|error| error.to_string())?;
    main.set_focus().map_err(|error| error.to_string())?;
    Ok(())
}
