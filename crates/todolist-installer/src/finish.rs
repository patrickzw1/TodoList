use crate::{
    cache::{self, STATE_FILE},
    check_pair, fault, native, trace, MAIN, MCP, VERSION,
};
use serde::Serialize;
use std::{env, io::Write, path::Path};

// State and transaction files are replace-on-success. Never follow an existing
// .tmp file or destroy the previous valid state on a short write.
pub fn write_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let parent = path.parent().ok_or("无效的记录路径")?;
    write_json_in(parent, path, value)
}

pub fn write_json_in(stage: &Path, path: &Path, value: &impl Serialize) -> Result<(), String> {
    cache::regular_file(path).map_err(|e| e.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(stage).map_err(|e| e.to_string())?;
    let data = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    file.write_all(&data)
        .and_then(|_| file.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn cleanup(install: &Path, id: &str, pid: u32, production: bool) -> Result<(), String> {
    if !cache::simple_component(id) || !id.starts_with(&format!("TodoList-{VERSION}-updater-")) {
        return Err("无效的更新记录。".into());
    }
    let root = env::temp_dir().join(id);
    let attempt = cache::validate_attempt(&root, install)?;
    if attempt.state.state != "installed" || attempt.state.version != VERSION {
        return Err("安装尚未成功，已保留更新包。".into());
    }
    trace(&format!(
        "mode=Cleanup|processPid={}|installerPid={pid}",
        std::process::id()
    ));
    let remove = || -> Result<(), String> {
        if pid != 0 {
            native::wait_for_installer(pid, &attempt.installer)?;
        }
        check_pair(&install.join(MAIN), &install.join(MCP), production)?;
        let current = cache::validate_attempt(&root, install)?;
        if current.state.state != "installed"
            || current.state.installer_sha256 != attempt.state.installer_sha256
        {
            return Err("更新缓存已变化。".into());
        }
        fault("cleanup-delete")?;
        cache::remove_owned_attempt(current)?;
        trace(&format!(
            "cache-removed|root={}|installerPid={pid}",
            root.display()
        ));
        Ok(())
    };
    if let Err(error) = remove() {
        // Startup may have finished cleanup while we waited. Never recreate an
        // attempt or overwrite a new retry's state.
        if let Ok(mut current) = cache::validate_attempt(&root, install) {
            if current.state.state == "installed"
                && current.state.installer_sha256 == attempt.state.installer_sha256
            {
                current.state.reason =
                    format!("更新已安装，缓存清理暂未完成。下次启动将重试。{error}");
                current.state.updated_at = chrono::Utc::now().to_rfc3339();
                write_json_in(&env::temp_dir(), &root.join(STATE_FILE), &current.state)?;
            }
        }
        return Err(error);
    }
    Ok(())
}

// This entry point runs before WebView/SQLite initialization. Only the name of
// an owned temp attempt is accepted. Neither executable nor install paths come
// from the command line.
pub fn finish_from_args(production: bool) -> Option<i32> {
    let mut args = env::args_os().skip(1);
    if args.next()?.as_os_str() != "--todolist-finish-update" {
        return None;
    }
    let mut run = || -> Result<(), String> {
        let id = args
            .next()
            .and_then(|a| a.into_string().ok())
            .ok_or("缺少更新记录")?;
        let pid = args
            .next()
            .and_then(|a| a.to_str()?.parse::<u32>().ok())
            .ok_or("缺少安装器进程")?;
        if args.next().is_some() || pid == 0 {
            return Err("参数无效".into());
        }
        let exe = env::current_exe().map_err(|e| e.to_string())?;
        if !exe.ends_with(MAIN) {
            return Err("程序路径不匹配".into());
        }
        let install = exe.parent().ok_or("安装路径无效")?;
        cleanup(install, &id, pid, production)
    };
    Some(if run().is_ok() { 0 } else { 1 })
}
