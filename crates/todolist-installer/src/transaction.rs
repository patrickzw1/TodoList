use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Path, PathBuf},
    thread,
    time::Duration,
};
use todolist_installer::{
    cache::{self, path_equals, regular_file, sha256},
    fault,
    native::{stop_components, wait_replaceable},
    write_json, MAIN, MCP, VERSION,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const OWNER: &str = "app.todolist.desktop.installer-transaction.v1";
const LOCK: &str = ".todolist-installing.json";
const FOLDER: &str = ".todolist-install-transaction";
const RECORD: &str = "transaction.json";

#[derive(Serialize, Deserialize)]
struct Component {
    name: String,
    existed: bool,
    backup: PathBuf,
    moved: bool,
    #[serde(default)]
    staged_hash: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Transaction {
    owner: String,
    install_dir: PathBuf,
    version: String,
    expected_build: String,
    state: String,
    files: [Component; 2],
}

fn plain_directory(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() && cache::plain(&meta) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        _ => Err("安装路径含有链接或无法确认归属。".into()),
    }
}

pub fn check_root(root: &Path) -> Result<()> {
    if !root.is_absolute()
        || root.parent().is_none()
        || root
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("请选择独立的 TodoList 安装目录。".into());
    }
    plain_directory(root)?;
    plain_directory(&root.join(FOLDER))?;
    let lock = root.join(LOCK);
    if regular_file(&lock)? {
        let marker: serde_json::Value = serde_json::from_slice(&fs::read(&lock)?)?;
        if marker["owner"] != OWNER {
            return Err("存在无法确认归属的安装标记。".into());
        }
    }
    Ok(())
}

fn unlock(root: &Path) -> Result<()> {
    check_root(root)?;
    let lock = root.join(LOCK);
    if regular_file(&lock)? {
        fs::remove_file(lock)?;
    }
    Ok(())
}

fn validate_entries(root: &Path) -> Result<()> {
    for entry in fs::read_dir(root.join(FOLDER))? {
        let entry = entry?;
        if ![
            RECORD,
            "transaction.json.tmp",
            "todolist-desktop.exe.previous",
            "todolist-mcp.exe.previous",
        ]
        .iter()
        .any(|name| entry.file_name() == *name)
            || !regular_file(&entry.path())?
        {
            return Err("安装事务中有未知文件，已保留。".into());
        }
    }
    Ok(())
}

fn read(root: &Path) -> Result<Option<Transaction>> {
    check_root(root)?;
    let dir = root.join(FOLDER);
    if !plain_directory(&dir)? {
        return Ok(None);
    }
    validate_entries(root)?;
    let record = dir.join(RECORD);
    if !regular_file(&record)? {
        if fs::read_dir(&dir)?.next().is_some() {
            return Err("事务缺少记录，已保留备份。".into());
        }
        return Ok(None);
    }
    let tx: Transaction = serde_json::from_slice(&fs::read(record)?)?;
    if tx.owner != OWNER
        || !path_equals(&tx.install_dir, root)
        || !matches!(
            tx.state.as_str(),
            "preparing" | "prepared" | "verified" | "committed"
        )
    {
        return Err("无法确认安装事务的归属或状态。".into());
    }
    // Inspect both records before touching either file. A persisted 'moved'
    // flag can be one step behind the filesystem after a power failure.
    for (file, name) in tx.files.iter().zip([MAIN, MCP]) {
        let backup = dir.join(format!("{name}.previous"));
        if file.name != name || file.backup != backup || (regular_file(&backup)? && !file.existed) {
            return Err("安装事务中的组件或备份路径无效。".into());
        }
        regular_file(&root.join(name))?;
    }
    Ok(Some(tx))
}

fn persist(tx: &Transaction) -> Result<()> {
    // Stage outside the strict backup directory. A power loss during the
    // atomic write must not leave an unknown file blocking rollback.
    todolist_installer::write_json_in(
        &tx.install_dir,
        &tx.install_dir.join(FOLDER).join(RECORD),
        tx,
    )?;
    Ok(())
}

fn remove_artifacts(root: &Path) -> Result<()> {
    validate_entries(root)?;
    let dir = root.join(FOLDER);
    for name in [
        "todolist-desktop.exe.previous",
        "todolist-mcp.exe.previous",
        "transaction.json.tmp",
        RECORD,
    ] {
        let path = dir.join(name);
        if regular_file(&path)? {
            fs::remove_file(path)?;
        }
    }
    fs::remove_dir(dir)?;
    Ok(())
}

pub enum Rollback {
    Restored,
    Unchanged,
    Committed,
}

pub fn rollback(root: &Path) -> Result<Rollback> {
    let Some(mut tx) = read(root)? else {
        unlock(root)?;
        return Ok(Rollback::Unchanged);
    };
    if tx.state == "committed" {
        unlock(root)?;
        remove_artifacts(root)?;
        return Ok(Rollback::Committed);
    }
    stop_components(root)?;
    for index in 0..tx.files.len() {
        let file = &tx.files[index];
        let dest = root.join(&file.name);
        let present = regular_file(&dest)?;
        if regular_file(&file.backup)? {
            wait_replaceable(&file.backup)?;
            if present {
                wait_replaceable(&dest)?;
            }
            fs::rename(&file.backup, &dest)?;
        } else if file.existed && !present {
            return Err("旧组件及备份均不存在，无法恢复。".into());
        } else if !file.existed && present {
            wait_replaceable(&dest)?;
            fs::remove_file(dest)?;
        }
        tx.files[index].moved = false;
        persist(&tx)?;
    }
    remove_artifacts(root)?;
    unlock(root)?;
    Ok(if tx.files.iter().any(|file| file.existed) {
        Rollback::Restored
    } else {
        Rollback::Unchanged
    })
}

pub fn prepare(root: &Path, staged: [&Path; 2], production: bool) -> Result<()> {
    check_root(root)?;
    todolist_installer::check_pair(staged[0], staged[1], production)?;
    fs::create_dir_all(root)?;
    if read(root)?.is_some() {
        rollback(root)?;
    }
    let dir = root.join(FOLDER);
    if !plain_directory(&dir)? {
        fs::create_dir(&dir)?;
    }
    let component = |name: &str, path: &Path| -> Result<Component> {
        Ok(Component {
            name: name.into(),
            existed: regular_file(&root.join(name))?,
            backup: dir.join(format!("{name}.previous")),
            moved: false,
            staged_hash: Some(sha256(path)?),
        })
    };
    let mut tx = Transaction {
        owner: OWNER.into(),
        install_dir: root.to_owned(),
        version: VERSION.into(),
        expected_build: format!(
            "todolist/{VERSION}/{}",
            if production {
                "production"
            } else {
                "development"
            }
        ),
        state: "preparing".into(),
        files: [component(MAIN, staged[0])?, component(MCP, staged[1])?],
    };
    persist(&tx)?;
    write_json(
        &root.join(LOCK),
        &serde_json::json!({"owner":OWNER,"version":VERSION,"createdAt":chrono::Utc::now().to_rfc3339()}),
    )?;
    fault("before-first-backup")?;
    stop_components(root)?;
    for index in 0..tx.files.len() {
        let file = &tx.files[index];
        if !file.existed {
            continue;
        }
        let source = root.join(&file.name);
        if regular_file(&file.backup)? {
            return Err("安装备份已存在，无法覆盖。".into());
        }
        for retry in 0..40 {
            stop_components(root)?;
            wait_replaceable(&source)?;
            match fs::rename(&source, &file.backup) {
                Ok(()) => break,
                Err(e) if retry == 39 => return Err(e.into()),
                Err(_) => thread::sleep(Duration::from_millis(250)),
            }
        }
        if index == 0 {
            fault("after-first-move-before-state")?;
        }
        tx.files[index].moved = true;
        persist(&tx)?;
        if index == 0 {
            fault("between-component-moves")?;
        }
    }
    stop_components(root)?;
    tx.state = "prepared".into();
    persist(&tx)
}

pub fn verify(root: &Path, production: bool, commit: bool) -> Result<()> {
    let mut tx = read(root)?.ok_or("缺少安装记录。")?;
    let required = if commit { "verified" } else { "prepared" };
    if tx.version != VERSION || tx.state != required {
        return Err("安装事务状态无效。".into());
    }
    for file in &tx.files {
        let hash = sha256(&root.join(&file.name))?;
        if file.staged_hash.as_ref() != Some(&hash) {
            return Err(format!("组件与安装包不一致，已停止更新。{}", file.name).into());
        }
    }
    todolist_installer::check_pair(&root.join(MAIN), &root.join(MCP), production)?;
    tx.state = if commit { "committed" } else { "verified" }.into();
    persist(&tx)
}

pub fn finish_commit(root: &Path) -> Result<()> {
    unlock(root)?;
    remove_artifacts(root)
}

pub fn stop_for_uninstall(root: &Path) -> Result<()> {
    check_root(root)?;
    stop_components(root)?;
    for name in [MAIN, MCP] {
        wait_replaceable(&root.join(name))?;
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    // A journal written by the old installer contains no stagedHash. Build it
    // independently of the current serializer so backward compatibility is tested.
    fn legacy(state: &str, main_existed: bool, mcp_existed: bool) -> TempDir {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join(FOLDER);
        fs::create_dir(&dir).unwrap();
        let record = serde_json::json!({
            "owner":"app.todolist.desktop.installer-transaction.v1",
            "installDir":temp.path(),"version":"0.2.27","expectedBuild":"todolist/0.2.27/production","state":state,
            "files":[
                {"name":"todolist-desktop.exe","existed":main_existed,"backup":dir.join("todolist-desktop.exe.previous"),"moved":false},
                {"name":"todolist-mcp.exe","existed":mcp_existed,"backup":dir.join("todolist-mcp.exe.previous"),"moved":false}
            ]
        });
        fs::write(dir.join(RECORD), record.to_string()).unwrap();
        fs::write(
            temp.path().join(LOCK),
            r#"{"owner":"app.todolist.desktop.installer-transaction.v1"}"#,
        )
        .unwrap();
        temp
    }

    #[test]
    fn recovers_legacy_move_before_journal_update_and_keeps_unmoved_original() {
        let temp = legacy("preparing", true, true);
        let root = temp.path();
        fs::write(
            root.join(FOLDER).join("todolist-desktop.exe.previous"),
            b"old gui",
        )
        .unwrap();
        fs::write(root.join(MAIN), b"partial new gui").unwrap();
        fs::write(root.join(MCP), b"untouched").unwrap();
        assert!(matches!(rollback(root).unwrap(), Rollback::Restored));
        assert!(matches!(rollback(root).unwrap(), Rollback::Unchanged));
        assert_eq!(fs::read(root.join(MAIN)).unwrap(), b"old gui");
        assert_eq!(fs::read(root.join(MCP)).unwrap(), b"untouched");
        assert!(!root.join(LOCK).exists());
        assert!(!root.join(FOLDER).exists());
    }

    #[test]
    fn committed_journal_never_restores_previous_bytes() {
        let temp = legacy("committed", true, true);
        let root = temp.path();
        for name in [MAIN, MCP] {
            fs::write(root.join(name), b"committed").unwrap();
            fs::write(root.join(FOLDER).join(format!("{name}.previous")), b"old").unwrap();
        }
        assert!(matches!(rollback(root).unwrap(), Rollback::Committed));
        for name in [MAIN, MCP] {
            assert_eq!(fs::read(root.join(name)).unwrap(), b"committed")
        }
        assert!(!root.join(LOCK).exists());
        assert!(!root.join(FOLDER).exists());
    }

    #[test]
    fn incomplete_first_install_removes_only_new_components() {
        let temp = legacy("prepared", false, false);
        let root = temp.path();
        fs::write(root.join(MAIN), b"incomplete").unwrap();
        fs::write(root.join("notes.txt"), b"keep").unwrap();
        rollback(root).unwrap();
        assert!(!root.join(MAIN).exists());
        assert!(!root.join(MCP).exists());
        assert_eq!(fs::read(root.join("notes.txt")).unwrap(), b"keep");
    }

    #[test]
    fn foreign_or_inconsistent_transaction_is_left_intact() {
        for case in [
            "unknown file",
            "owner",
            "backup path",
            "orphan backup",
            "foreign lock",
            "unowned backup",
        ] {
            let temp = legacy("preparing", true, true);
            let root = temp.path();
            let dir = root.join(FOLDER);
            let journal = dir.join(RECORD);
            let backup = dir.join("todolist-desktop.exe.previous");
            fs::write(&backup, b"keep original").unwrap();
            fs::write(root.join(MAIN), b"keep current").unwrap();
            fs::write(root.join(MCP), b"also keep").unwrap();
            let mut value: serde_json::Value =
                serde_json::from_slice(&fs::read(&journal).unwrap()).unwrap();
            match case {
                "unknown file" => fs::write(dir.join("unknown.txt"), b"other").unwrap(),
                "owner" => value["owner"] = "other".into(),
                "backup path" => value["files"][1]["backup"] = "outside".into(),
                "orphan backup" => fs::remove_file(&journal).unwrap(),
                "foreign lock" => fs::write(root.join(LOCK), r#"{"owner":"other"}"#).unwrap(),
                "unowned backup" => value["files"][0]["existed"] = false.into(),
                _ => unreachable!(),
            }
            if journal.exists() {
                fs::write(&journal, value.to_string()).unwrap()
            }
            assert!(rollback(root).is_err(), "{case}");
            assert_eq!(fs::read(&backup).unwrap(), b"keep original", "{case}");
            assert_eq!(
                fs::read(root.join(MAIN)).unwrap(),
                b"keep current",
                "{case}"
            );
            assert_eq!(fs::read(root.join(MCP)).unwrap(), b"also keep", "{case}");
            assert!(root.join(LOCK).exists(), "{case}");
        }
    }

    #[test]
    fn missing_original_and_backup_does_not_claim_success() {
        let temp = legacy("preparing", true, true);
        fs::write(temp.path().join(MCP), b"other").unwrap();
        assert!(rollback(temp.path()).is_err());
        assert!(temp.path().join(LOCK).exists());
        assert!(temp.path().join(FOLDER).join(RECORD).exists());
    }
}
