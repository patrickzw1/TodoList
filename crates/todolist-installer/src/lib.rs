//! Shared by the installer and the pre-WebView cleanup entry point.
pub mod cache;
#[cfg(windows)]
mod finish;
#[cfg(windows)]
pub mod native;
#[cfg(windows)]
pub mod shell;
#[cfg(windows)]
pub use finish::{cleanup, finish_from_args, write_json, write_json_in};

use std::{path::Path, process::Command};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const MAIN: &str = "todolist-desktop.exe";
pub const MCP: &str = "todolist-mcp.exe";

pub fn mcp_build_at(install_dir: &Path) -> Result<String, String> {
    let executable = install_dir.join(if cfg!(windows) {
        "todolist-mcp.exe"
    } else {
        "todolist-mcp"
    });
    probe_mcp(&executable)
}

fn probe_mcp(executable: &Path) -> Result<String, String> {
    if !cache::regular_file(executable).map_err(|e| e.to_string())? {
        return Err("TodoList MCP component is missing".into());
    }
    let mut command = Command::new(executable);
    command.arg("--print-build-identity");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let output = command.output().map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err("TodoList MCP component did not report its build identity".into());
    }
    String::from_utf8(output.stdout)
        .map(|value| value.trim().to_string())
        .map_err(|_| "TodoList MCP build identity is not UTF-8".to_string())
}

#[cfg(windows)]
pub fn check_pair(main: &Path, mcp: &Path, production: bool) -> Result<(), String> {
    native::check_version(main)?;
    let channel = if production {
        "production"
    } else {
        "development"
    };
    let expected = format!("todolist/{VERSION}/{channel}");
    if probe_mcp(mcp)? != expected {
        return Err(format!("TodoList MCP 构建校验失败，期望 {expected}。"));
    }
    Ok(())
}

// Test diagnostics and fault injection are not compiled into a release.
#[cfg(windows)]
pub fn fault(_point: &str) -> Result<(), String> {
    #[cfg(feature = "acceptance")]
    if testing() && std::env::var("TODOLIST_INSTALLER_TEST_FAULT").as_deref() == Ok(_point) {
        return Err(format!("Injected installer test fault: {_point}"));
    }
    Ok(())
}

#[cfg(all(windows, feature = "acceptance"))]
pub fn testing() -> bool {
    std::env::var("TODOLIST_INSTALLER_TEST_DEBUG").as_deref() == Ok("1")
}

#[cfg(windows)]
pub fn trace(_event: &str) {
    #[cfg(feature = "acceptance")]
    if testing() {
        use std::io::Write;
        if let Some(path) = std::env::var_os("TODOLIST_INSTALLER_TEST_TRACE_PATH") {
            if let Ok(mut log) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
            {
                let _ = writeln!(log, "{_event}");
            }
        }
    }
}
