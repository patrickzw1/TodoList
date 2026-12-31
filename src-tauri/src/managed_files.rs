use crate::AppState;
use base64::{engine::general_purpose::STANDARD, Engine as _};
#[cfg(not(windows))]
use std::process::Command;
use std::{collections::HashMap, fs, path::Path};
use task_core::ManagedFile;
use task_store_sqlite::managed_files::{
    media_type, resolve_storage_key, restore_payloads, RestoredStorageKey, MAX_MANAGED_FILE_BYTES,
};
pub use task_store_sqlite::managed_files::{payloads_for_workspace, ManagedFilePayload};

#[tauri::command]
pub fn import_managed_file(
    state: tauri::State<'_, AppState>,
    task_id: String,
    source_path: String,
    kind: String,
) -> Result<ManagedFile, String> {
    state
        .store
        .import_task_file(&task_id, Path::new(&source_path), &kind)
}

#[tauri::command]
pub fn read_managed_image(
    state: tauri::State<'_, AppState>,
    storage_key: String,
) -> Result<String, String> {
    let path = resolve_storage_key(&state.managed_files_root, &storage_key)?;
    let metadata =
        fs::symlink_metadata(&path).map_err(|_| "Image file is unavailable".to_string())?;
    if metadata.file_type().is_symlink()
        || !metadata.is_file()
        || metadata.len() > MAX_MANAGED_FILE_BYTES
    {
        return Err("Image file is unavailable".to_string());
    }
    let mime = media_type(&path);
    if !mime.starts_with("image/") {
        return Err("Managed file is not a supported image".to_string());
    }
    Ok(format!(
        "data:{mime};base64,{}",
        STANDARD.encode(fs::read(path).map_err(|error| error.to_string())?)
    ))
}

#[tauri::command]
pub fn open_managed_file(
    state: tauri::State<'_, AppState>,
    storage_key: String,
) -> Result<&'static str, String> {
    let path = available_managed_file(&state.managed_files_root, &storage_key)?;
    #[cfg(windows)]
    if !document_attachment(&path) {
        reveal_in_file_manager(&path)?;
        return Ok("revealed");
    }
    open_with_default_application(&path)?;
    Ok("opened")
}

#[tauri::command]
pub fn reveal_managed_file(
    state: tauri::State<'_, AppState>,
    storage_key: String,
) -> Result<(), String> {
    let path = available_managed_file(&state.managed_files_root, &storage_key)
        .map_err(|_| "Managed file is unavailable".to_string())?;
    reveal_in_file_manager(&path)
}

fn available_managed_file(root: &Path, storage_key: &str) -> Result<std::path::PathBuf, String> {
    let path = resolve_storage_key(root, storage_key)?;
    let metadata =
        fs::symlink_metadata(&path).map_err(|_| "Managed file is unavailable".to_string())?;
    if !todolist_installer::cache::plain(&metadata) || !metadata.is_file() {
        return Err("Managed file is unavailable".to_string());
    }
    Ok(path)
}

#[tauri::command]
pub fn restore_managed_files(
    state: tauri::State<'_, AppState>,
    files: Vec<ManagedFilePayload>,
) -> Result<Vec<RestoredStorageKey>, String> {
    let unique: HashMap<_, _> = files.iter().map(|file| (&file.storage_key, ())).collect();
    if unique.len() != files.len() {
        return Err("Backup contains duplicate managed file keys".to_string());
    }
    restore_payloads(&state.managed_files_root, &files)
}

// A managed copy is not permission to run a program. Unknown formats and
// executable/script associations are shown in Explorer instead.
#[cfg(any(windows, test))]
fn document_attachment(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    if name.contains(':') || name.ends_with(['.', ' ']) {
        return false;
    }
    let ext = path
        .extension()
        .and_then(|x| x.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "txt"
            | "md"
            | "log"
            | "json"
            | "csv"
            | "pdf"
            | "rtf"
            | "doc"
            | "docx"
            | "xls"
            | "xlsx"
            | "ppt"
            | "pptx"
            | "odt"
            | "ods"
            | "odp"
            | "png"
            | "jpg"
            | "jpeg"
            | "bmp"
            | "webp"
            | "gif"
            | "tif"
            | "tiff"
            | "heic"
            | "avif"
            | "mp3"
            | "aac"
            | "wav"
            | "ogg"
            | "flac"
            | "m4a"
            | "mp4"
            | "mov"
            | "mkv"
            | "avi"
            | "webm"
            | "zip"
            | "7z"
            | "rar"
    )
}

#[cfg(windows)]
use todolist_installer::shell::{
    open as open_with_default_application, reveal as reveal_in_file_manager,
};

#[cfg(target_os = "macos")]
fn reveal_in_file_manager(path: &Path) -> Result<(), String> {
    Command::new("open")
        .arg("-R")
        .arg(path)
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn reveal_in_file_manager(path: &Path) -> Result<(), String> {
    Command::new("xdg-open")
        .arg(
            path.parent()
                .ok_or("Managed file has no parent directory")?,
        )
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "macos")]
fn open_with_default_application(path: &Path) -> Result<(), String> {
    Command::new("open")
        .arg(path)
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn open_with_default_application(path: &Path) -> Result<(), String> {
    Command::new("xdg-open")
        .arg(path)
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::available_managed_file;
    use std::fs;

    #[test]
    fn windows_documents_open_but_scripts_and_disguised_executables_only_reveal() {
        use super::document_attachment;
        use std::path::Path;
        for file in [
            "复现 & 排查 (1).txt",
            "a.b.PDF",
            "plan.xlsx",
            "photo.JpEg",
            "含空格 $%.md",
            "archive.zip",
        ] {
            assert!(document_attachment(Path::new(file)), "{file}");
        }
        for file in [
            "script.ps1",
            "go.cmd",
            "x.bat",
            "file.JS",
            "x.wsf",
            "q.hta",
            "test.vbs",
            "1.exe",
            "file.pdf.LnK",
            "test.url",
            "a.msi",
            "document.txt.scr",
            "photo.bat:decoy.txt",
            "a.txt ",
            "noextension",
            "a.unknown",
        ] {
            assert!(!document_attachment(Path::new(file)), "{file}");
        }
    }

    #[test]
    fn reveal_uses_only_an_existing_regular_managed_copy() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("attachments")).unwrap();
        let managed = root.path().join("attachments").join("copy.txt");
        fs::write(&managed, b"managed").unwrap();
        fs::create_dir(root.path().join("attachments").join("directory")).unwrap();

        assert_eq!(
            available_managed_file(root.path(), "attachments/copy.txt").unwrap(),
            managed
        );
        assert!(available_managed_file(root.path(), "attachments/missing.txt").is_err());
        assert!(available_managed_file(root.path(), "attachments/directory").is_err());
        assert!(available_managed_file(root.path(), "attachments/../outside.txt").is_err());

        #[cfg(windows)]
        {
            let extended_root = std::path::PathBuf::from(format!(r"\\?\{}", root.path().display()));
            assert_eq!(
                available_managed_file(&extended_root, "attachments/copy.txt").unwrap(),
                extended_root.join("attachments/copy.txt")
            );
        }
    }
}
