use crate::transaction::{self, Rollback};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use todolist_installer::{
    cache::{self, UpdateStateFile, CACHE_OWNER, STATE_FILE},
    fault, shell, trace, write_json_in, MAIN, MCP, VERSION,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const PRODUCTION: bool = cfg!(feature = "production");

struct Request {
    mode: String,
    dir: PathBuf,
    stage: PathBuf,
    installer: PathBuf,
    automatic: bool,
    pid: u32,
}

impl Request {
    fn parse() -> Result<Self> {
        let mut args = env::args_os().skip(1);
        let mut next = |key: &str| -> Result<String> {
            if args.next().as_deref() != Some(std::ffi::OsStr::new(key)) {
                return Err(format!("缺少参数 {key}").into());
            }
            Ok(args
                .next()
                .ok_or("缺少参数值")?
                .into_string()
                .map_err(|_| "参数编码无效")?)
        };
        let mode = next("-Mode")?;
        let dir = PathBuf::from(next("-InstallDir")?);
        if next("-Version")? != VERSION {
            return Err("安装器组件版本不一致。".into());
        }
        let installer = PathBuf::from(next("-InstallerPath")?);
        let automatic = matches!(next("-AutoUpdateFlag")?.as_str(), "1" | "legacy");
        let pid = next("-InstallerPid")?.parse::<u32>()?;
        if args.next().is_some() {
            return Err("未知安装参数。".into());
        }
        let stage = env::current_exe()?
            .parent()
            .ok_or("找不到安装暂存目录。")?
            .to_owned();
        transaction::check_root(&dir)?;
        Ok(Self {
            mode,
            dir,
            stage,
            installer,
            automatic,
            pid,
        })
    }

    fn error_file(&self) -> PathBuf {
        self.stage.join("todolist-install-error.txt")
    }

    fn attempt(&self) -> Result<Option<(PathBuf, UpdateStateFile)>> {
        let Some(root) = self.installer.parent() else {
            return Ok(None);
        };
        let Some(id) = root.file_name().and_then(|s| s.to_str()) else {
            return Ok(None);
        };
        let prefix = format!("TodoList-{VERSION}-updater-");
        let expected = format!("TodoList-{VERSION}-installer.exe");
        if !id.starts_with(&prefix)
            || id.len() == prefix.len()
            || self.installer.file_name() != Some(expected.as_ref())
            || !root
                .parent()
                .is_some_and(|p| cache::path_equals(p, &env::temp_dir()))
        {
            return Ok(None);
        }
        let meta = fs::symlink_metadata(root)?;
        if !meta.is_dir() || !cache::plain(&meta) {
            return Ok(None);
        }
        let state = root.join(STATE_FILE);
        if cache::regular_file(&state)? {
            // Never replace an invalid or foreign marker, even with the updater flag.
            return Ok(cache::validate_attempt(root, &self.dir)
                .ok()
                .map(|v| (state, v.state)));
        }
        if !self.automatic || !cache::regular_file(&self.installer)? {
            return Ok(None);
        }
        let now = chrono::Utc::now().to_rfc3339();
        Ok(Some((
            state,
            UpdateStateFile {
                owner: CACHE_OWNER.into(),
                attempt_id: id.into(),
                version: VERSION.into(),
                installer_file: expected,
                installer_sha256: cache::sha256(&self.installer)?,
                install_dir: self.dir.to_string_lossy().into_owned(),
                state: "installing".into(),
                reason: String::new(),
                explorer_opened: false,
                created_at: now.clone(),
                updated_at: now,
            },
        )))
    }

    fn record(&self, status: &str, reason: &str) -> Result<Option<String>> {
        let Some((path, mut entry)) = self.attempt()? else {
            return Ok(None);
        };
        // A repeated failure callback after a successful commit cannot turn
        // cleanup into a reinstall prompt. Only a new Prepare starts a retry.
        if entry.state == "installed" && matches!(status, "failed" | "cancelled") {
            return Ok(Some(entry.attempt_id));
        }
        if status == "installing" {
            entry.explorer_opened = false
        }
        let show = status == "failed" && !entry.explorer_opened && self.installer.is_file();
        entry.explorer_opened |= show;
        entry.state = status.into();
        entry.reason = reason.into();
        entry.updated_at = chrono::Utc::now().to_rfc3339();
        write_json_in(&env::temp_dir(), &path, &entry)?;
        if show {
            show_failure(&self.installer)?;
        }
        Ok(Some(entry.attempt_id))
    }

    fn start_cleanup(&self, id: &str) -> Result<()> {
        fault("cleanup-launch")?;
        if self.pid == 0 {
            #[cfg(feature = "acceptance")]
            if todolist_installer::testing() {
                todolist_installer::cleanup(&self.dir, id, 0, PRODUCTION)?;
                return Ok(());
            }
            return Err("缺少安装器进程号。".into());
        }
        // The already verified desktop program handles only this cache entry and
        // exits before opening a window or database. No script or second temp helper.
        let child = Command::new(self.dir.join(MAIN))
            .arg("--todolist-finish-update")
            .arg(id)
            .arg(self.pid.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        trace(&format!(
            "cleanup-started|workerPid={}|installerPid={}",
            child.id(),
            self.pid
        ));
        Ok(())
    }

    fn commit(&self) -> Result<()> {
        transaction::verify(&self.dir, PRODUCTION, true)?;
        // The committed journal is the point of no return. Housekeeping errors
        // can only defer cleanup; they must never request a rollback or reinstall.
        let finish = transaction::finish_commit(&self.dir);
        let state = self.record("installed", "");
        let result = (|| -> Result<()> {
            finish?;
            if let Some(id) = state? {
                self.start_cleanup(&id)?;
            }
            Ok(())
        })();
        if let Err(e) = result {
            let detail = format!("更新已安装，后台清理暂未完成。下次启动将重试。{e}");
            if !matches!(self.record("installed", &detail), Ok(Some(_))) {
                eprintln!("{detail}")
            }
        }
        Ok(())
    }

    fn on_failure(&self, cancelled: bool) -> Result<()> {
        let mut detail = if cancelled {
            "取消安装".to_owned()
        } else {
            fs::read(self.error_file())
                .map(|bytes| {
                    String::from_utf16_lossy(
                        &bytes
                            .chunks_exact(2)
                            .map(|b| u16::from_le_bytes([b[0], b[1]]))
                            .collect::<Vec<_>>(),
                    )
                })
                .unwrap_or_else(|_| "安装程序未能完成文件写入。".to_owned())
        };
        match transaction::rollback(&self.dir) {
            Ok(Rollback::Committed) => return Ok(()),
            Ok(_) if cancelled => {
                self.record("cancelled", "用户取消了安装，更新包已保留，可稍后重试。")?;
                return Ok(());
            }
            Ok(Rollback::Restored) => detail.push_str(" 原版本已恢复。"),
            Ok(Rollback::Unchanged) => {}
            Err(error) => detail.push_str(&format!(" 原版本自动恢复未完成。{error}")),
        }
        self.record("failed", &detail)?;
        Ok(())
    }

    fn execute(&self) -> Result<()> {
        match self.mode.as_str() {
            "Prepare" => {
                self.record("installing", "")?;
                transaction::prepare(
                    &self.dir,
                    [
                        &self.stage.join("todolist-new-main.exe"),
                        &self.stage.join("todolist-new-mcp.exe"),
                    ],
                    PRODUCTION,
                )
            }
            "Verify" => transaction::verify(&self.dir, PRODUCTION, false),
            "Commit" => self.commit(),
            "Fail" => self.on_failure(false),
            "Cancel" => self.on_failure(true),
            "StopOnly" => transaction::stop_for_uninstall(&self.dir),
            #[cfg(feature = "acceptance")]
            "Rollback" if todolist_installer::testing() => {
                transaction::rollback(&self.dir).map(|_| ())
            }
            #[cfg(feature = "acceptance")]
            "Cleanup" if todolist_installer::testing() => {
                if let Some((_, state)) = self.attempt()? {
                    let _ = todolist_installer::cleanup(
                        &self.dir,
                        &state.attempt_id,
                        self.pid,
                        PRODUCTION,
                    );
                }
                Ok(())
            }
            _ => Err("未知安装模式。".into()),
        }
    }
}

fn show_failure(installer: &Path) -> Result<()> {
    #[cfg(feature = "acceptance")]
    if todolist_installer::testing() {
        use std::io::Write;
        let log =
            env::var_os("TODOLIST_INSTALLER_TEST_EXPLORER_LOG").ok_or("缺少测试日志路径。")?;
        writeln!(
            fs::OpenOptions::new().create(true).append(true).open(log)?,
            "{}",
            installer.display()
        )?;
        return Ok(());
    }
    shell::reveal(installer)?;
    Ok(())
}

pub fn run() -> Result<()> {
    #[cfg(feature = "acceptance")]
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--test-holder"))
        && todolist_installer::testing()
    {
        std::thread::sleep(std::time::Duration::from_secs(120));
        return Ok(());
    }
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--verify-release-payload")) {
        if !PRODUCTION || cfg!(feature = "acceptance") {
            return Err("Expected a release coordinator".into());
        }
        let exe = env::current_exe()?;
        let root = exe.parent().ok_or("缺少构建目录。")?;
        todolist_installer::check_pair(&root.join(MAIN), &root.join(MCP), true)?;
        println!("{VERSION}");
        return Ok(());
    }
    let req = Request::parse()?;
    trace(&format!(
        "mode={}|processPid={}|installerPid={}|stage={}",
        req.mode,
        std::process::id(),
        req.pid,
        req.stage.display()
    ));
    if let Err(e) = req.execute() {
        let mut detail = e.to_string();
        if matches!(req.mode.as_str(), "Prepare" | "Verify" | "Commit") {
            match transaction::rollback(&req.dir) {
                Ok(Rollback::Restored) => detail.push_str(" 原版本已恢复。"),
                Err(err) => detail.push_str(&format!(" 恢复尚未完成。{err}")),
                _ => {}
            }
        }
        if let Ok(mut output) = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(req.error_file())
        {
            use std::io::Write;
            // NSIS FileReadUTF16LE must not depend on the system ANSI code page.
            let bytes: Vec<_> = detail.encode_utf16().flat_map(u16::to_le_bytes).collect();
            let _ = output.write_all(&bytes);
        }
        #[cfg(feature = "acceptance")]
        if todolist_installer::testing() {
            if let Some(path) = env::var_os("TODOLIST_INSTALLER_TEST_ERROR_PATH") {
                if !Path::new(&path).exists() {
                    let _ = fs::write(path, &detail);
                }
            }
        }
        return Err(detail.into());
    }
    Ok(())
}
