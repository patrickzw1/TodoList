//! The updater, installer and startup recovery must agree on ownership before changing a cache.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read},
    path::{Component, Path, PathBuf},
};

pub const CACHE_OWNER: &str = "app.todolist.desktop.updater-cache.v1";
pub const STATE_FILE: &str = ".todolist-update-state.json";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStateFile {
    pub owner: String,
    pub attempt_id: String,
    pub version: String,
    pub installer_file: String,
    pub installer_sha256: String,
    pub install_dir: String,
    pub state: String,
    pub reason: String,
    pub explorer_opened: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug)]
pub struct ValidAttempt {
    pub root: PathBuf,
    pub installer: PathBuf,
    pub state: UpdateStateFile,
}

pub fn plain(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes()
            & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            != 0
        {
            return false;
        }
    }
    !metadata.file_type().is_symlink()
}

pub fn regular_file(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) if plain(&meta) && meta.is_file() => Ok(true),
        Ok(_) => Err(io::Error::other("Expected a regular file")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

pub fn path_equals(left: &Path, right: &Path) -> bool {
    let left = left.canonicalize().unwrap_or_else(|_| left.to_path_buf());
    let right = right.canonicalize().unwrap_or_else(|_| right.to_path_buf());
    if cfg!(windows) {
        left.to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
    } else {
        left == right
    }
}

pub fn simple_component(value: &str) -> bool {
    let mut components = Path::new(value).components();
    matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none()
}

pub fn sha256(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut digest = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        digest.update(&buffer[..read]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

pub fn validate_attempt(root: &Path, install_dir: &Path) -> Result<ValidAttempt, String> {
    let metadata = fs::symlink_metadata(root).map_err(|error| error.to_string())?;
    if !plain(&metadata) || !metadata.is_dir() {
        return Err("Update cache entry is not a regular directory".into());
    }
    let state_path = root.join(STATE_FILE);
    let state_metadata = fs::symlink_metadata(&state_path).map_err(|error| error.to_string())?;
    if !plain(&state_metadata) || !state_metadata.is_file() {
        return Err("Update cache marker is not a regular file".into());
    }
    let state: UpdateStateFile =
        serde_json::from_slice(&fs::read(&state_path).map_err(|error| error.to_string())?)
            .map_err(|error| error.to_string())?;
    if state.owner != CACHE_OWNER
        || state.installer_sha256.len() != 64
        || !state
            .installer_sha256
            .bytes()
            .all(|ch| ch.is_ascii_hexdigit())
        || state.attempt_id == format!("TodoList-{}-updater-", state.version)
        || !simple_component(&state.attempt_id)
        || !simple_component(&state.installer_file)
        || root.file_name().and_then(|name| name.to_str()) != Some(&state.attempt_id)
        || !state
            .attempt_id
            .starts_with(&format!("TodoList-{}-updater-", state.version))
        || state.installer_file != format!("TodoList-{}-installer.exe", state.version)
        || !path_equals(Path::new(&state.install_dir), install_dir)
    {
        return Err("Update cache ownership does not match this installation".into());
    }
    let installer = root.join(&state.installer_file);
    match fs::symlink_metadata(&installer) {
        Ok(installer_metadata) => {
            if !plain(&installer_metadata) || !installer_metadata.is_file() {
                return Err("Retained update installer is unavailable".into());
            }
            if sha256(&installer)? != state.installer_sha256.to_ascii_lowercase() {
                return Err("Retained update installer failed its ownership hash check".into());
            }
        }
        Err(error)
            if error.kind() == std::io::ErrorKind::NotFound && state.state == "installed" =>
        {
            // Cleanup deletes the verified installer before its marker. If the
            // process is interrupted between those operations, the owned
            // installed marker remains sufficient to finish deleting the now
            // non-retryable cache on the next startup.
        }
        Err(error) => return Err(error.to_string()),
    }
    Ok(ValidAttempt {
        root: root.to_path_buf(),
        installer,
        state,
    })
}

pub fn remove_owned_attempt(attempt: ValidAttempt) -> Result<(), String> {
    let state_path = attempt.root.join(STATE_FILE);
    for entry in fs::read_dir(&attempt.root).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name();
        if name != std::ffi::OsStr::new(STATE_FILE)
            && name != std::ffi::OsStr::new(&attempt.state.installer_file)
        {
            return Err(format!(
                "Update cache contains unowned content and was retained: {}",
                entry.path().display()
            ));
        }
        let metadata = fs::symlink_metadata(entry.path()).map_err(|error| error.to_string())?;
        if !plain(&metadata) || !metadata.is_file() {
            return Err("Update cache contains a non-regular entry and was retained".into());
        }
    }
    if regular_file(&attempt.installer).map_err(|e| e.to_string())? {
        ensure_installer_not_running(&attempt.installer)?;
        fs::remove_file(&attempt.installer).map_err(|error| error.to_string())?;
        #[cfg(windows)]
        crate::fault("cleanup-after-installer-delete")?;
    }
    fs::remove_file(state_path).map_err(|error| error.to_string())?;
    fs::remove_dir(attempt.root).map_err(|error| error.to_string())
}

#[cfg(windows)]
fn ensure_installer_not_running(path: &Path) -> Result<(), String> {
    use std::os::windows::fs::OpenOptionsExt;
    let result = fs::OpenOptions::new().write(true).share_mode(0).open(path);
    result
        .map(|_| ())
        .map_err(|_| "安装程序仍在运行，当前不能清理更新包。".to_string())
}

#[cfg(not(windows))]
fn ensure_installer_not_running(_path: &Path) -> Result<(), String> {
    Ok(())
}
