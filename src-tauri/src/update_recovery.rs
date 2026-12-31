use crate::stable_update::stable_version;
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, SystemTime},
};
use tauri::AppHandle;
use todolist_installer::cache::{
    remove_owned_attempt, simple_component, validate_attempt, ValidAttempt, STATE_FILE,
};
#[cfg(test)]
use todolist_installer::cache::{sha256, UpdateStateFile, CACHE_OWNER};

const RETENTION: Duration = Duration::from_secs(30 * 24 * 60 * 60);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateRecoveryStatus {
    attempt_id: String,
    version: String,
    state: String,
    reason: String,
    installer_directory: String,
    explorer_opened: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComponentBuildStatus {
    desktop_build: String,
    mcp_build: Option<String>,
    matches: bool,
    message: String,
}

fn build_identity() -> String {
    let channel = if cfg!(feature = "production") {
        "production"
    } else {
        "development"
    };
    format!("todolist/{}/{channel}", env!("CARGO_PKG_VERSION"))
}

fn current_install_dir(_app: &AppHandle) -> Result<PathBuf, String> {
    std::env::current_exe()
        .map_err(|error| error.to_string())?
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "Could not resolve the TodoList install directory".to_string())
}

// A retained installer can predate a later successful update. Enforce the same
// rule when creating the Settings card and when handling a previously shown card.
fn can_retry(attempt: &ValidAttempt) -> bool {
    if !matches!(attempt.state.state.as_str(), "failed" | "cancelled") {
        return false;
    }
    let Some(target) = stable_version(&attempt.state.version) else {
        return false;
    };
    stable_version(env!("CARGO_PKG_VERSION")).is_some_and(|installed| target > installed)
}

// The main window requests this once when its update manager starts. Use the
// same ownership and installer hash check for maintenance and for the retry card.
fn recover_attempts(temp_root: &Path, install_dir: &Path, now: SystemTime) -> Option<ValidAttempt> {
    fs::read_dir(temp_root)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let leaf = entry.file_name();
            let name = leaf.to_str()?;
            if !name.starts_with("TodoList-") || !name.contains("-updater-") {
                return None;
            }
            let attempt = validate_attempt(&entry.path(), install_dir).ok()?;
            let expired = match attempt.state.state.as_str() {
                "installed" => true,
                "failed" | "cancelled" => {
                    let modified = fs::metadata(attempt.root.join(STATE_FILE))
                        .and_then(|metadata| metadata.modified())
                        .unwrap_or(now);
                    now.duration_since(modified).unwrap_or_default() >= RETENTION
                }
                _ => false,
            };
            if expired && remove_owned_attempt(attempt.clone()).is_ok() {
                return None;
            }
            can_retry(&attempt).then_some(attempt)
        })
        .max_by(|a, b| a.state.updated_at.cmp(&b.state.updated_at))
}

#[tauri::command]
pub async fn component_build_status(app: AppHandle) -> Result<ComponentBuildStatus, String> {
    let desktop_build = build_identity();
    let install_dir = current_install_dir(&app)?;
    let mcp_build = tauri::async_runtime::spawn_blocking(move || {
        todolist_installer::mcp_build_at(&install_dir)
    })
    .await
    .map_err(|error| error.to_string())?
    .ok();
    let matches = mcp_build.as_deref() == Some(desktop_build.as_str());
    let message = if matches {
        "主程序与 MCP 来自同一构建。".to_string()
    } else if mcp_build.is_some() {
        "主程序与 MCP 构建不一致，请重新运行保留的安装包。".to_string()
    } else {
        "无法读取 MCP 构建标识，请重新运行安装包。".to_string()
    };
    Ok(ComponentBuildStatus {
        desktop_build,
        mcp_build,
        matches,
        message,
    })
}

#[tauri::command]
pub async fn update_recovery_status(
    app: AppHandle,
) -> Result<Option<UpdateRecoveryStatus>, String> {
    let install_dir = current_install_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        recover_attempts(&std::env::temp_dir(), &install_dir, SystemTime::now()).map(|attempt| {
            UpdateRecoveryStatus {
                attempt_id: attempt.state.attempt_id,
                version: attempt.state.version,
                state: attempt.state.state,
                reason: attempt.state.reason,
                installer_directory: attempt.root.to_string_lossy().into_owned(),
                explorer_opened: attempt.state.explorer_opened,
            }
        })
    })
    .await
    .map_err(|error| error.to_string())
}

fn selected_attempt(app: &AppHandle, attempt_id: &str) -> Result<ValidAttempt, String> {
    if !simple_component(attempt_id) {
        return Err("Invalid update attempt id".into());
    }
    let install_dir = current_install_dir(app)?;
    validate_attempt(&std::env::temp_dir().join(attempt_id), &install_dir)
}

#[tauri::command]
pub fn retry_update_installer(app: AppHandle, attempt_id: String) -> Result<(), String> {
    let attempt = selected_attempt(&app, &attempt_id)?;
    if !can_retry(&attempt) {
        return Err("这个更新包已不适用，请重新检查更新。".into());
    }
    let mut command = Command::new(&attempt.installer);
    command.args(["/UPDATE", "/P", "/R", "/TODOLIST_AUTO_UPDATE=1"]);
    command.spawn().map_err(|error| error.to_string())?;
    app.exit(0);
    Ok(())
}

#[tauri::command]
pub fn open_update_installer_location(app: AppHandle, attempt_id: String) -> Result<(), String> {
    let attempt = selected_attempt(&app, &attempt_id)?;
    #[cfg(windows)]
    {
        todolist_installer::shell::reveal(&attempt.installer)?;
    }
    #[cfg(not(windows))]
    {
        Command::new("open")
            .arg(&attempt.root)
            .spawn()
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn discard_update_installer(app: AppHandle, attempt_id: String) -> Result<(), String> {
    let attempt = selected_attempt(&app, &attempt_id)?;
    remove_owned_attempt(attempt)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn write_attempt(temp_root: &Path, install_dir: &Path, state: &str) -> PathBuf {
        write_versioned_attempt(temp_root, install_dir, state, "999.0.0")
    }

    fn write_versioned_attempt(
        temp_root: &Path,
        install_dir: &Path,
        state: &str,
        version: &str,
    ) -> PathBuf {
        let root = temp_root.join(format!("TodoList-{version}-updater-test"));
        fs::create_dir_all(&root).unwrap();
        let installer = root.join(format!("TodoList-{version}-installer.exe"));
        fs::write(&installer, b"signed fixture bytes").unwrap();
        let marker = UpdateStateFile {
            owner: CACHE_OWNER.into(),
            attempt_id: root.file_name().unwrap().to_string_lossy().into_owned(),
            version: version.into(),
            installer_file: installer
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            installer_sha256: sha256(&installer).unwrap(),
            install_dir: install_dir.to_string_lossy().into_owned(),
            state: state.into(),
            reason: "fixture failure".into(),
            explorer_opened: true,
            created_at: "2026-09-06T00:00:00Z".into(),
            updated_at: "2026-09-06T00:01:00Z".into(),
        };
        fs::write(root.join(STATE_FILE), serde_json::to_vec(&marker).unwrap()).unwrap();
        root
    }

    #[test]
    fn recovery_requires_owned_marker_hash_and_matching_installation() {
        let temp = tempdir().unwrap();
        let install = tempdir().unwrap();
        let root = write_attempt(temp.path(), install.path(), "failed");
        assert!(recover_attempts(temp.path(), install.path(), SystemTime::now()).is_some());
        assert!(recover_attempts(temp.path(), temp.path(), SystemTime::now()).is_none());
        fs::write(root.join("TodoList-999.0.0-installer.exe"), b"tampered").unwrap();
        assert!(recover_attempts(temp.path(), install.path(), SystemTime::now()).is_none());
    }

    #[test]
    fn cancelled_and_failed_are_recoverable_but_installing_is_not_reported() {
        let temp = tempdir().unwrap();
        let install = tempdir().unwrap();
        let root = write_attempt(temp.path(), install.path(), "cancelled");
        assert_eq!(
            recover_attempts(temp.path(), install.path(), SystemTime::now())
                .unwrap()
                .state
                .state,
            "cancelled"
        );
        let mut marker: UpdateStateFile =
            serde_json::from_slice(&fs::read(root.join(STATE_FILE)).unwrap()).unwrap();
        marker.state = "installing".into();
        fs::write(root.join(STATE_FILE), serde_json::to_vec(&marker).unwrap()).unwrap();
        assert!(recover_attempts(temp.path(), install.path(), SystemTime::now()).is_none());
    }

    #[test]
    fn recovery_never_offers_an_obsolete_or_non_release_installer() {
        let install = tempdir().unwrap();
        for version in [
            "0.0.1",
            env!("CARGO_PKG_VERSION"),
            "999.0.0-rc.1",
            "999.0.0+build",
            "not-a-version",
        ] {
            let temp = tempdir().unwrap();
            let root = write_versioned_attempt(temp.path(), install.path(), "failed", version);
            assert!(
                recover_attempts(temp.path(), install.path(), SystemTime::now()).is_none(),
                "{version}"
            );
            assert!(root
                .join(format!("TodoList-{version}-installer.exe"))
                .exists());
            assert!(root.join(STATE_FILE).exists());
        }
    }

    #[test]
    fn one_scan_cleans_expired_and_installed_packages_and_keeps_the_valid_retry() {
        let temp = tempdir().unwrap();
        let install = tempdir().unwrap();
        let expired = write_versioned_attempt(temp.path(), install.path(), "failed", "998.0.0");
        let installed =
            write_versioned_attempt(temp.path(), install.path(), "installed", "997.0.0");
        let retry = write_attempt(temp.path(), install.path(), "cancelled");
        let now = SystemTime::now();
        fs::File::options()
            .write(true)
            .open(expired.join(STATE_FILE))
            .unwrap()
            .set_modified(now - RETENTION - Duration::from_secs(2))
            .unwrap();
        let selected = recover_attempts(temp.path(), install.path(), now).unwrap();
        assert_eq!(selected.root, retry);
        assert_eq!(selected.state.state, "cancelled");
        assert!(!expired.exists());
        assert!(!installed.exists());
        assert!(retry.join(STATE_FILE).is_file());
        assert_eq!(
            recover_attempts(temp.path(), install.path(), now)
                .unwrap()
                .root,
            retry
        );
    }

    #[test]
    fn installed_attempts_retry_cleanup_without_becoming_install_failures() {
        let temp = tempdir().unwrap();
        let install = tempdir().unwrap();
        let root = write_attempt(temp.path(), install.path(), "installed");
        recover_attempts(temp.path(), install.path(), SystemTime::now());
        assert!(!root.exists());
    }

    #[test]
    fn owned_cleanup_preserves_attempts_with_unrelated_content() {
        let temp = tempdir().unwrap();
        let install = tempdir().unwrap();
        let root = write_attempt(temp.path(), install.path(), "installed");
        fs::write(root.join("keep-me.txt"), b"unrelated").unwrap();
        recover_attempts(temp.path(), install.path(), SystemTime::now());
        assert!(root.join("keep-me.txt").exists());
        assert!(root.join("TodoList-999.0.0-installer.exe").exists());
        assert!(root.join(STATE_FILE).exists());
    }

    #[test]
    fn installed_marker_finishes_cleanup_after_installer_was_already_removed() {
        let temp = tempdir().unwrap();
        let install = tempdir().unwrap();
        let root = write_attempt(temp.path(), install.path(), "installed");
        fs::remove_file(root.join("TodoList-999.0.0-installer.exe")).unwrap();
        recover_attempts(temp.path(), install.path(), SystemTime::now());
        assert!(!root.exists());
    }
}
