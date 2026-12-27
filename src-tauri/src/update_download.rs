//! A single, locked prefix of the checked release. It is never an installer.
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use reqwest::{header, Client, StatusCode};
use semver::Version;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{ipc::Channel, Manager, ResourceId, Runtime, Url, Webview};
use tauri_plugin_updater::Update;
use tokio::sync::Mutex;

const CACHE_NAME: &str = "todolist-update-v1.part";
const MARKER: &[u8; 16] = b"TodoList-PART-1\n";
const HEADER: usize = MARKER.len() + 3 * 8 + 32;
const MAX_SIZE: u64 = 512 * 1024 * 1024;
const RETRIES: u8 = 2;
const INVALID_SIGNATURE: &str = "update signature verification failed";
const INVALID_SOURCE: &str = "更新包来源或大小不匹配，请重新检查更新。";
const CACHE_ERROR: &str = "无法写入更新缓存，请检查磁盘空间和目录权限。";
const BUSY: &str = "已有窗口正在下载更新，请稍后重试。";

#[derive(Debug, Serialize)]
#[serde(tag = "event", content = "data", rename_all_fields = "camelCase")]
pub(crate) enum DownloadEvent {
    Started {
        content_length: u64,
        resumed_bytes: u64,
        restarted: bool,
    },
    Progress {
        chunk_length: u64,
    },
    Retrying {
        attempt: u8,
        resumed_bytes: u64,
    },
    Finished,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub(crate) enum DownloadError {
    Interrupted {
        kind: &'static str,
        downloaded: u64,
        total: u64,
    },
    Message(&'static str),
}

impl From<io::Error> for DownloadError {
    fn from(_: io::Error) -> Self {
        Self::Message(CACHE_ERROR)
    }
}

struct Package<'a> {
    version: &'a Version,
    url: &'a Url,
    signature: &'a str,
    size: u64,
}

impl Package<'_> {
    fn header(&self) -> [u8; HEADER] {
        let mut result = [0; HEADER];
        result[..16].copy_from_slice(MARKER);
        result[16..24].copy_from_slice(&self.version.major.to_le_bytes());
        result[24..32].copy_from_slice(&self.version.minor.to_le_bytes());
        result[32..40].copy_from_slice(&self.version.patch.to_le_bytes());
        let digest = Sha256::new()
            .chain_update(self.size.to_le_bytes())
            .chain_update(self.url.as_str())
            .chain_update([0])
            .chain_update(self.signature)
            .finalize();
        result[40..].copy_from_slice(&digest);
        result
    }
}

fn regular_file(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if metadata.file_attributes() & 0x400 != 0 {
                    return Err(io::Error::other("reparse point"));
                }
            }
            if !metadata.is_file() {
                return Err(io::Error::other("not a regular file"));
            }
            Ok(true)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

struct Partial {
    file: File,
    written: u64,
}

impl Partial {
    fn open(
        path: &Path,
        create: Option<&[u8; HEADER]>,
    ) -> Result<(Self, [u8; HEADER]), DownloadError> {
        if !regular_file(path)? {
            let header = create.ok_or(DownloadError::Message(CACHE_ERROR))?;
            let mut new_file = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
            new_file.write_all(header)?;
            new_file.as_file().sync_data()?;
            // Even an interrupted first download must leave a complete ownership header.
            if let Err(error) = new_file.persist_noclobber(path) {
                if error.error.kind() != io::ErrorKind::AlreadyExists {
                    return Err(error.error.into());
                }
            }
        }
        let mut options = OpenOptions::new();
        options.read(true).write(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
        }
        let mut file = options.open(path)?;
        file.try_lock().map_err(|_| DownloadError::Message(BUSY))?;
        let mut header = [0; HEADER];
        file.read_exact(&mut header)?;
        if !header.starts_with(MARKER) {
            return Err(DownloadError::Message(CACHE_ERROR));
        }
        let written = file
            .seek(SeekFrom::End(0))?
            .checked_sub(HEADER as u64)
            .ok_or(DownloadError::Message(CACHE_ERROR))?;
        Ok((Self { file, written }, header))
    }

    fn reset(&mut self, header: &[u8; HEADER]) -> io::Result<()> {
        self.file.set_len(HEADER as u64)?;
        self.file.rewind()?;
        self.file.write_all(header)?;
        self.file.sync_data()?;
        self.written = 0;
        Ok(())
    }

    fn saved(path: &Path, package: &Package<'_>) -> u64 {
        match Self::open(path, None) {
            Ok((part, header)) if header == package.header() && part.written <= package.size => {
                part.written
            }
            _ => 0,
        }
    }

    fn verified_bytes(
        &mut self,
        size: u64,
        key: &PublicKey,
        signature: &Signature,
    ) -> Result<Vec<u8>, DownloadError> {
        self.file.sync_data()?;
        self.file.seek(SeekFrom::Start(HEADER as u64))?;
        let mut bytes = Vec::with_capacity(size as usize + 1);
        (&self.file).take(size + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 != size || key.verify(&bytes, signature, true).is_err() {
            self.file.set_len(HEADER as u64)?;
            return Err(DownloadError::Message(INVALID_SIGNATURE));
        }
        Ok(bytes)
    }
}

fn cleanup_cache(path: &Path, installed: &Version) {
    if let Ok((_locked, header)) = Partial::open(path, None) {
        let number = |start| u64::from_le_bytes(header[start..start + 8].try_into().unwrap());
        if &Version::new(number(16), number(24), number(32)) <= installed {
            let _ = fs::remove_file(path);
        }
    }
}

pub(crate) fn cleanup_installed<R: Runtime>(app: &tauri::AppHandle<R>) {
    if cfg!(feature = "production") && app.config().identifier == "app.todolist.desktop" {
        if let Ok(root) = app.path().app_local_data_dir() {
            cleanup_cache(&root.join(CACHE_NAME), &app.package_info().version);
        }
    }
}

// Only append the requested representation, at exactly the first missing byte.
fn response_range(
    status: StatusCode,
    headers: &header::HeaderMap,
    start: u64,
    size: u64,
) -> Option<(u64, u64)> {
    if headers
        .get_all(header::CONTENT_ENCODING)
        .iter()
        .any(|v| !v.as_bytes().eq_ignore_ascii_case(b"identity"))
    {
        return None;
    }
    let range = headers.get(header::CONTENT_RANGE);
    let (offset, end) = match status {
        StatusCode::OK if range.is_none() => (0, size),
        StatusCode::PARTIAL_CONTENT => {
            let (unit, values) = range?.to_str().ok()?.split_once(' ')?;
            let (span, total) = values.split_once('/')?;
            let (a, b) = span.split_once('-')?;
            let end = b.parse::<u64>().ok()?.checked_add(1)?;
            if !unit.eq_ignore_ascii_case("bytes")
                || a.parse::<u64>().ok()? != start
                || total.parse::<u64>().ok()? != size
                || end <= start
                || end > size
                || headers.get_all(header::CONTENT_RANGE).iter().count() != 1
            {
                return None;
            }
            (start, end)
        }
        _ => return None,
    };
    if let Some(value) = headers.get(header::CONTENT_LENGTH) {
        if value.to_str().ok()?.parse::<u64>().ok()? != end - offset {
            return None;
        }
    }
    Some((offset, end))
}

fn signing_keys(
    public_key: &str,
    signature: &str,
) -> Result<(PublicKey, Signature), DownloadError> {
    // Match Tauri's Minisign wire format. Only the compiled updater config supplies the key.
    let decode = |s: &str| {
        STANDARD
            .decode(s)
            .ok()
            .and_then(|b| String::from_utf8(b).ok())
    };
    let key = decode(public_key).and_then(|p| PublicKey::decode(&p).ok());
    let sig = decode(signature).and_then(|s| Signature::decode(&s).ok());
    key.zip(sig)
        .ok_or(DownloadError::Message(INVALID_SIGNATURE))
}

async fn download(
    client: &Client,
    path: &Path,
    package: &Package<'_>,
    public_key: &str,
    retry_delay: Duration,
    mut send: impl FnMut(DownloadEvent),
) -> Result<Vec<u8>, DownloadError> {
    let size = package.size;
    if !(1..=MAX_SIZE).contains(&size) {
        return Err(DownloadError::Message(INVALID_SOURCE));
    }
    let (key, signature) = signing_keys(public_key, package.signature)?;
    let header = package.header();
    let (mut part, previous) = Partial::open(path, Some(&header))?;
    let mut restart = header != previous || part.written > size;
    if restart {
        part.reset(&header)?;
    }
    let mut attempts = 0;
    let mut segments = 0;
    let mut force_full = false;
    send(DownloadEvent::Started {
        content_length: size,
        resumed_bytes: part.written,
        restarted: restart,
    });
    while part.written < size {
        let offset = if force_full { 0 } else { part.written };
        let mut request = client
            .get(package.url.clone())
            .header(header::ACCEPT, "application/octet-stream")
            .header(header::ACCEPT_ENCODING, "identity");
        if offset > 0 {
            request = request.header(header::RANGE, format!("bytes={offset}-"));
        }
        match request.send().await {
            Ok(mut response) if response.status().is_success() => {
                let Some((begin, end)) =
                    response_range(response.status(), response.headers(), offset, size)
                else {
                    if offset > 0 && response.status() == StatusCode::PARTIAL_CONTENT {
                        force_full = true;
                        continue;
                    }
                    return Err(DownloadError::Message(INVALID_SOURCE));
                };
                restart = begin == 0 && part.written != 0;
                if restart {
                    part.reset(&header)?;
                }
                if restart || attempts > 0 {
                    send(DownloadEvent::Started {
                        content_length: size,
                        resumed_bytes: part.written,
                        restarted: restart,
                    });
                }
                force_full = false;
                let mut shown = part.written;
                while let Ok(Some(chunk)) = response.chunk().await {
                    if chunk.len() as u64 > end - part.written {
                        return Err(DownloadError::Message(INVALID_SOURCE));
                    }
                    part.file.write_all(&chunk)?;
                    part.written += chunk.len() as u64;
                    // Limit IPC to roughly one event per percent, even on slow fragmented links.
                    if part.written == size || part.written - shown >= (size / 100).max(1) {
                        send(DownloadEvent::Progress {
                            chunk_length: part.written - shown,
                        });
                        shown = part.written;
                    }
                }
                if shown != part.written {
                    send(DownloadEvent::Progress {
                        chunk_length: part.written - shown,
                    });
                }
                if part.written == end {
                    segments += 1;
                    if segments > 128 && part.written < size {
                        return Err(DownloadError::Message(INVALID_SOURCE));
                    }
                    continue;
                }
            }
            Ok(response)
                if response.status() == StatusCode::RANGE_NOT_SATISFIABLE && offset > 0 =>
            {
                // Preserve the prefix until the server supplies a valid full response.
                force_full = true;
                continue;
            }
            Ok(response)
                if response.status() == StatusCode::TOO_MANY_REQUESTS
                    || response.headers().contains_key(header::RETRY_AFTER) =>
            {
                return Err(DownloadError::Message(
                    "更新服务器要求稍后重试，已下载的部分会保留。",
                ));
            }
            Ok(response)
                if !response.status().is_server_error()
                    && response.status() != StatusCode::REQUEST_TIMEOUT =>
            {
                return Err(DownloadError::Message(INVALID_SOURCE));
            }
            _ => {}
        }
        part.file.sync_data()?;
        if attempts == RETRIES {
            return Err(DownloadError::Interrupted {
                kind: "interrupted",
                downloaded: part.written,
                total: size,
            });
        }
        attempts += 1;
        send(DownloadEvent::Retrying {
            attempt: attempts,
            resumed_bytes: part.written,
        });
        tokio::time::sleep(retry_delay * attempts as u32).await;
    }
    let bytes = part.verified_bytes(size, &key, &signature)?;
    send(DownloadEvent::Finished);
    Ok(bytes)
}

pub(crate) struct CheckedUpdate {
    update: Update,
    target: Version,
    path: PathBuf,
    size: u64,
    verified: Mutex<Option<Vec<u8>>>,
}
impl tauri::Resource for CheckedUpdate {}

impl CheckedUpdate {
    pub(crate) fn new(update: Update, target: Version, root: PathBuf, size: u64) -> Self {
        Self {
            update,
            target,
            path: root.join(CACHE_NAME),
            size,
            verified: Mutex::new(None),
        }
    }
    fn package(&self) -> Package<'_> {
        Package {
            version: &self.target,
            url: &self.update.download_url,
            signature: &self.update.signature,
            size: self.size,
        }
    }
    pub(crate) fn resume_bytes(&self) -> u64 {
        Partial::saved(&self.path, &self.package())
    }
}

fn checked<R: Runtime>(
    view: &Webview<R>,
    rid: ResourceId,
) -> Result<std::sync::Arc<CheckedUpdate>, &'static str> {
    if !cfg!(feature = "production")
        || view.config().identifier != "app.todolist.desktop"
        || view.label() != "main"
    {
        return Err("当前窗口不支持软件更新。");
    }
    let resource = view
        .resources_table()
        .get::<CheckedUpdate>(rid)
        .map_err(|_| INVALID_SOURCE)?;
    if resource.target <= view.package_info().version {
        return Err(INVALID_SOURCE);
    }
    Ok(resource)
}

#[tauri::command]
pub(crate) async fn download_stable_update<R: Runtime>(
    webview: Webview<R>,
    rid: ResourceId,
    on_event: Channel<DownloadEvent>,
) -> Result<(), DownloadError> {
    let resource = checked(&webview, rid).map_err(DownloadError::Message)?;
    let mut verified = resource
        .verified
        .try_lock()
        .map_err(|_| DownloadError::Message(BUSY))?;
    *verified = None;
    let public_key = webview
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config["pubkey"].as_str())
        .ok_or(DownloadError::Message(INVALID_SIGNATURE))?;
    let client = Client::builder()
        .https_only(true)
        .user_agent(concat!("TodoList/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|_| DownloadError::Message("无法初始化安全下载连接。"))?;
    let bytes = download(
        &client,
        &resource.path,
        &resource.package(),
        public_key,
        Duration::from_secs(1),
        |event| {
            let _ = on_event.send(event);
        },
    )
    .await?;
    *verified = Some(bytes);
    Ok(())
}

#[tauri::command]
pub(crate) async fn install_stable_update<R: Runtime>(
    webview: Webview<R>,
    rid: ResourceId,
) -> Result<(), String> {
    let resource = checked(&webview, rid)?;
    let mut verified = resource.verified.try_lock().map_err(|_| BUSY)?;
    // Install exactly the in-memory bytes verified for this handle. Never reopen a caller-supplied file.
    let bytes = verified.take().ok_or("更新包尚未通过签名验证。")?;
    resource
        .update
        .clone()
        .restart_after_install(true)
        .install(&bytes)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests;
