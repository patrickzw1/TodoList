use std::path::{Path, PathBuf};

pub const IS_PRODUCTION: bool = cfg!(feature = "production");
pub const APP_IDENTIFIER: &str = if IS_PRODUCTION {
    "app.todolist.desktop"
} else {
    "app.todolist.desktop.dev"
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StorageClient {
    Desktop,
    Mcp,
}

fn default_database_path(data_directory: &Path, production: bool) -> PathBuf {
    data_directory
        .join(if production {
            "app.todolist.desktop"
        } else {
            "app.todolist.desktop.dev"
        })
        .join("todolist.sqlite")
}

#[cfg(windows)]
fn shared_database_path(home_directory: &Path, production: bool) -> PathBuf {
    home_directory
        .join(".todolist")
        .join(if production {
            "app.todolist.desktop"
        } else {
            "app.todolist.desktop.dev"
        })
        .join("todolist.sqlite")
}

#[cfg(windows)]
fn probe_matches_parent(physical: &Path, expected_parent: &Path) -> Result<bool, String> {
    let physical_parent = physical
        .parent()
        .ok_or_else(|| "TodoList storage probe has no parent directory".to_string())?;
    Ok(physical_parent
        .to_string_lossy()
        .eq_ignore_ascii_case(&expected_parent.to_string_lossy()))
}

#[cfg(windows)]
fn legacy_path_is_unredirected(legacy: &Path) -> Result<bool, String> {
    let parent = legacy
        .parent()
        .ok_or_else(|| "TodoList legacy database path has no parent directory".to_string())?;
    let expected_parent = parent.canonicalize().map_err(|error| error.to_string())?;
    // A read of a packaged app's AppData file can fall through to the original
    // file, while a later write is redirected. Probe a fresh, disposable file.
    let probe = tempfile::Builder::new()
        .prefix(".todolist-storage-probe-")
        .tempfile_in(parent)
        .map_err(|error| error.to_string())?;
    let physical = probe
        .path()
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let matches = probe_matches_parent(&physical, &expected_parent)?;
    probe.close().map_err(|error| error.to_string())?;
    Ok(matches)
}

#[cfg(windows)]
fn windows_database_path(
    home_directory: &Path,
    data_directory: &Path,
    production: bool,
    client: StorageClient,
) -> Result<PathBuf, String> {
    let shared = shared_database_path(home_directory, production);
    if shared.is_file() {
        return Ok(shared);
    }
    if shared.exists() {
        return Err("TodoList shared database path is not a regular file".into());
    }
    let legacy = default_database_path(data_directory, production);
    if legacy.is_file() {
        if legacy_path_is_unredirected(&legacy)? {
            return Ok(legacy);
        }
        return Err(
            "TodoList legacy database is redirected to a different physical path; migrate both data stores before using this build"
                .into(),
        );
    }
    if legacy.exists()
        || legacy
            .parent()
            .is_some_and(|parent| parent.join("managed-files").exists())
        || shared.with_extension("sqlite-wal").exists()
        || shared.with_extension("sqlite-shm").exists()
        || shared
            .parent()
            .is_some_and(|parent| parent.join("managed-files").exists())
    {
        return Err(
            "Existing TodoList data needs an explicit migration to shared storage; no database was created"
                .into(),
        );
    }
    if client == StorageClient::Mcp {
        return Err(
            "Open TodoList desktop once to initialize shared storage before using MCP".into(),
        );
    }
    Ok(shared)
}

/// Desktop and MCP use the same build channel, including optimized local builds.
pub fn database_path(client: StorageClient) -> Result<PathBuf, String> {
    if let Some(path) = std::env::var_os("TODOLIST_DB_PATH") {
        return Ok(PathBuf::from(path));
    }
    let data_directory = dirs::data_dir()
        .ok_or_else(|| "Could not locate the application data directory".to_string())?;
    #[cfg(windows)]
    {
        let home_directory = dirs::home_dir()
            .ok_or_else(|| "Could not locate the user profile directory".to_string())?;
        windows_database_path(&home_directory, &data_directory, IS_PRODUCTION, client)
    }
    #[cfg(not(windows))]
    {
        let _ = client;
        Ok(default_database_path(&data_directory, IS_PRODUCTION))
    }
}

pub fn managed_files_path(database: &Path) -> Result<PathBuf, String> {
    let parent = database
        .parent()
        .ok_or_else(|| "TodoList database path has no parent directory".to_string())?;
    Ok(parent.join("managed-files"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SqliteTaskStore;
    use std::{
        fs,
        time::{SystemTime, UNIX_EPOCH},
    };
    use task_core::{Project, Workspace};

    #[cfg(windows)]
    fn short_windows_path(path: &Path) -> Option<PathBuf> {
        use std::ffi::OsString;
        use std::os::windows::ffi::{OsStrExt, OsStringExt};

        #[link(name = "kernel32")]
        extern "system" {
            fn GetShortPathNameW(long: *const u16, short: *mut u16, length: u32) -> u32;
        }

        let long = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>();
        let mut short = vec![0u16; 32768];
        let length = unsafe { GetShortPathNameW(long.as_ptr(), short.as_mut_ptr(), 32768) };
        if length == 0 || length >= short.len() as u32 {
            return None;
        }
        Some(PathBuf::from(OsString::from_wide(
            &short[..length as usize],
        )))
    }

    #[test]
    fn development_writes_leave_the_production_database_unchanged() {
        let root = std::env::temp_dir().join(format!(
            "todolist-isolation-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let production = default_database_path(&root, true);
        let development = default_database_path(&root, false);
        assert_ne!(production, development);
        assert_eq!(
            production,
            root.join("app.todolist.desktop/todolist.sqlite")
        );
        assert_eq!(
            development,
            root.join("app.todolist.desktop.dev/todolist.sqlite")
        );
        for path in [&production, &development] {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
        }
        let production_store = SqliteTaskStore::open(&production).unwrap();
        let workspace = Workspace {
            sticky_task_order: vec![],
            daily_plan: vec![],
            ai_updates: vec![],
            version: 1,
            projects: vec![Project {
                id: "daily".into(),
                name: "Daily work".into(),
                color: "#1264f4".into(),
            }],
            tasks: vec![],
        };
        production_store.save_workspace(&workspace).unwrap();
        let original = fs::read(&production).unwrap();
        let development_store = SqliteTaskStore::open(&development).unwrap();
        assert!(development_store.load_workspace().unwrap().is_none());
        let mut development_workspace = workspace.clone();
        development_workspace.projects[0].name = "Development only".into();
        development_store
            .save_workspace(&development_workspace)
            .unwrap();
        assert_eq!(fs::read(&production).unwrap(), original);
        assert_eq!(
            production_store.load_workspace().unwrap().unwrap().projects[0].name,
            "Daily work"
        );
        assert_eq!(
            development_store
                .load_workspace()
                .unwrap()
                .unwrap()
                .projects[0]
                .name,
            "Development only"
        );
        drop((development_store, production_store));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn build_channel_matches_the_application_identifier() {
        assert_eq!(
            default_database_path(Path::new("data"), IS_PRODUCTION),
            Path::new("data")
                .join(APP_IDENTIFIER)
                .join("todolist.sqlite")
        );
    }

    #[cfg(windows)]
    #[test]
    fn new_windows_store_waits_for_desktop_and_keeps_channels_separate() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("profile");
        let roaming = root.path().join("roaming");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&roaming).unwrap();

        assert!(windows_database_path(&home, &roaming, true, StorageClient::Mcp).is_err());
        let production =
            windows_database_path(&home, &roaming, true, StorageClient::Desktop).unwrap();
        let development =
            windows_database_path(&home, &roaming, false, StorageClient::Desktop).unwrap();
        assert_eq!(
            production,
            home.join(".todolist/app.todolist.desktop/todolist.sqlite")
        );
        assert_eq!(
            development,
            home.join(".todolist/app.todolist.desktop.dev/todolist.sqlite")
        );
        assert_ne!(production, development);
        fs::create_dir_all(production.parent().unwrap()).unwrap();
        let store = SqliteTaskStore::open(&production).unwrap();
        assert_eq!(
            windows_database_path(&home, &roaming, true, StorageClient::Mcp).unwrap(),
            production
        );
        assert_eq!(
            managed_files_path(&production).unwrap(),
            production.parent().unwrap().join("managed-files")
        );
        assert!(store.load_workspace().unwrap().is_none());
    }

    #[cfg(windows)]
    #[test]
    fn existing_windows_store_stays_on_legacy_until_shared_database_is_present() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("profile");
        let roaming = root.path().join("roaming");
        let legacy = default_database_path(&roaming, true);
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        fs::write(&legacy, b"isolated legacy fixture").unwrap();

        for client in [StorageClient::Desktop, StorageClient::Mcp] {
            assert_eq!(
                windows_database_path(&home, &roaming, true, client).unwrap(),
                legacy
            );
        }
        let shared = shared_database_path(&home, true);
        fs::create_dir_all(shared.parent().unwrap()).unwrap();
        fs::write(&shared, b"isolated shared fixture").unwrap();
        for client in [StorageClient::Desktop, StorageClient::Mcp] {
            assert_eq!(
                windows_database_path(&home, &roaming, true, client).unwrap(),
                shared
            );
        }
        assert!(legacy.exists());
    }

    #[cfg(windows)]
    #[test]
    fn legacy_probe_accepts_equivalent_lexical_and_short_paths() {
        let root = tempfile::Builder::new()
            .prefix("todolist-storage-long-path-")
            .tempdir()
            .unwrap();
        let roaming = root.path().join("Long Roaming Directory");
        fs::create_dir_all(&roaming).unwrap();
        fs::create_dir(root.path().join("alias")).unwrap();
        let lexical_alias = root.path().join("alias/../Long Roaming Directory");
        assert_eq!(
            lexical_alias.canonicalize().unwrap(),
            roaming.canonicalize().unwrap()
        );
        assert!(legacy_path_is_unredirected(&lexical_alias.join("todolist.sqlite")).unwrap());

        if let Some(short_alias) = short_windows_path(&roaming) {
            if !short_alias.eq(&roaming) {
                eprintln!("Windows 8.3 short-path regression exercised");
                assert_eq!(
                    short_alias.canonicalize().unwrap(),
                    roaming.canonicalize().unwrap()
                );
                assert!(legacy_path_is_unredirected(&short_alias.join("todolist.sqlite")).unwrap());
            } else {
                eprintln!("Windows 8.3 alias unavailable; lexical alias regression exercised");
            }
        } else {
            eprintln!("Windows 8.3 alias unavailable; lexical alias regression exercised");
        }
    }

    #[cfg(windows)]
    #[test]
    fn physical_probe_in_another_directory_is_rejected() {
        let root = tempfile::tempdir().unwrap();
        let expected = root.path().join("roaming");
        let redirected = root.path().join("package-localcache");
        fs::create_dir(&expected).unwrap();
        fs::create_dir(&redirected).unwrap();
        let new_file = redirected.join("probe");
        fs::write(&new_file, b"isolated probe").unwrap();
        assert!(!probe_matches_parent(
            &new_file.canonicalize().unwrap(),
            &expected.canonicalize().unwrap()
        )
        .unwrap());
    }

    #[cfg(windows)]
    #[test]
    fn orphaned_managed_files_do_not_start_an_empty_database() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("profile");
        let roaming = root.path().join("roaming");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(
            default_database_path(&roaming, true)
                .parent()
                .unwrap()
                .join("managed-files"),
        )
        .unwrap();
        assert!(
            windows_database_path(&home, &roaming, true, StorageClient::Desktop)
                .unwrap_err()
                .contains("explicit migration")
        );
    }
}
