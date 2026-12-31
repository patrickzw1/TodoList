use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use task_core::{ActivityItem, ManagedFile, TaskStatus, Workspace, MAX_SAFE_INTEGER};

pub mod managed_files;
pub mod storage_path;
pub mod sync;

const MAX_IDEMPOTENCY_RECORDS: i64 = 1_000;

#[derive(Debug, Clone)]
pub struct SqliteTaskStore {
    database_path: PathBuf,
}

#[derive(Debug)]
pub struct IdempotentMutationResult {
    pub workspace: Workspace,
    pub entity_id: String,
    pub replayed: bool,
}

#[derive(Debug)]
pub struct IdempotentFileImportResult {
    pub workspace: Workspace,
    pub file: ManagedFile,
    pub replayed: bool,
}

#[derive(Debug)]
pub struct OptionalMutationResult {
    pub workspace: Workspace,
    pub changed: bool,
}

// This projection skips descriptions, history and attachments instead of building
// a second full JSON tree just to distinguish absent fields from explicit nulls.
fn restore_legacy_times(payload: &str, workspace: &mut Workspace) -> Result<(), String> {
    use serde::{de::IgnoredAny, Deserialize, Deserializer};

    fn present<'de, D: Deserializer<'de>>(input: D) -> Result<bool, D::Error> {
        IgnoredAny::deserialize(input).map(|_| true)
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct AuditFields {
        #[serde(default, deserialize_with = "present")]
        created_at: bool,
        #[serde(default, deserialize_with = "present")]
        updated_at: bool,
    }
    #[derive(Deserialize)]
    struct Fields {
        tasks: Vec<AuditFields>,
    }

    let fields: Fields = serde_json::from_str(payload).map_err(|error| error.to_string())?;
    for (task, known) in workspace.tasks.iter_mut().zip(fields.tasks) {
        if known.created_at && known.updated_at {
            continue;
        }
        let keep_created_null = known.created_at && task.created_at.is_none();
        let keep_updated_null = known.updated_at && task.updated_at.is_none();
        task.backfill_audit_times();
        if keep_created_null {
            task.created_at = None;
        }
        if keep_updated_null {
            task.updated_at = None;
        }
    }
    Ok(())
}

impl SqliteTaskStore {
    fn reconcile_task_times(updated: &mut Workspace, previous: Option<&Workspace>) {
        let now = chrono::Utc::now().to_rfc3339();
        for task in &mut updated.tasks {
            let old = previous
                .and_then(|workspace| workspace.tasks.iter().find(|item| item.id == task.id));
            if let Some(old) = old {
                task.created_at = old.created_at.clone();
                task.updated_at = if task.same_content(old) {
                    old.updated_at.clone()
                } else {
                    Some(now.clone())
                };
            } else if previous.is_some() {
                task.created_at = Some(now.clone());
                task.updated_at = Some(now.clone());
            } else {
                task.backfill_audit_times();
            }
            match (old.map(|item| &item.status), &task.status) {
                (Some(TaskStatus::Done), TaskStatus::Done) => {
                    task.completed_at = old.and_then(|item| item.completed_at.clone());
                }
                (Some(_), TaskStatus::Done) => {
                    if task.completed_at.is_none() {
                        task.completed_at = Some(chrono::Utc::now().to_rfc3339());
                    }
                }
                (_, TaskStatus::Done) => task.backfill_completed_at(),
                _ => task.completed_at = None,
            }
        }
    }

    pub fn open(database_path: impl AsRef<Path>) -> Result<Self, String> {
        let store = Self {
            database_path: database_path.as_ref().to_path_buf(),
        };
        // WAL setup and VACUUM cannot run in a SQLite transaction. Serialize
        // initialization across desktop/client processes; OS releases this lock
        // on exit. Keep the empty lock file so another process locks the same inode.
        let initialization = std::fs::File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(store.database_path.with_extension("sqlite-init.lock"))
            .map_err(|error| format!("Could not open database initialization lock: {error}"))?;
        initialization
            .lock()
            .map_err(|error| format!("Could not lock database initialization: {error}"))?;
        let connection = store.connection()?;
        connection
            .execute_batch(
                "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 3000;
             CREATE TABLE IF NOT EXISTS workspace_snapshot (
               id INTEGER PRIMARY KEY CHECK (id = 1),
               version INTEGER NOT NULL,
               payload_json TEXT NOT NULL,
               updated_at INTEGER NOT NULL
             );",
            )
            .map_err(|error| error.to_string())?;
        Self::migrate(&connection)?;
        sync::initialize(&connection)?;
        connection
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS managed_file_cleanup (storage_key TEXT PRIMARY KEY);",
            )
            .map_err(|error| error.to_string())?;
        Ok(store)
    }

    fn migrate(connection: &Connection) -> Result<(), String> {
        let mut schema_version: i64 = connection
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .map_err(|error| error.to_string())?;
        if schema_version < 1 {
            // v1 removes an unused table that duplicated the full workspace on every write.
            // VACUUM runs before the version bump so an interrupted compaction is retried.
            connection
                .execute_batch("DROP TABLE IF EXISTS task_event; VACUUM; PRAGMA user_version = 1;")
                .map_err(|error| error.to_string())?;
            schema_version = 1;
        }

        if schema_version < 2 {
            connection
                .execute_batch(
                    "CREATE TABLE IF NOT EXISTS mcp_idempotency (
                       operation TEXT NOT NULL,
                       request_id TEXT NOT NULL,
                       request_fingerprint TEXT NOT NULL,
                       entity_id TEXT NOT NULL,
                       created_at INTEGER NOT NULL,
                       PRIMARY KEY (operation, request_id)
                     );
                     PRAGMA user_version = 2;",
                )
                .map_err(|error| error.to_string())?;
        }
        if schema_version < 3 {
            // One bounded clock survives task deletion and backup restoration.
            // Seed it from existing task versions, including old imported data.
            let highest = Self::load_from_connection(connection)?
                .map(|workspace| {
                    workspace
                        .tasks
                        .iter()
                        .map(|task| task.version)
                        .max()
                        .unwrap_or(0)
                })
                .unwrap_or(0);
            connection
                .execute_batch(
                    "CREATE TABLE IF NOT EXISTS task_version_clock (
                   id INTEGER PRIMARY KEY CHECK (id = 1), high_water INTEGER NOT NULL
                 );",
                )
                .map_err(|error| error.to_string())?;
            connection
                .execute(
                    "INSERT INTO task_version_clock (id, high_water) VALUES (1, ?1)
                 ON CONFLICT(id) DO UPDATE SET high_water = MAX(high_water, excluded.high_water)",
                    params![highest],
                )
                .map_err(|error| error.to_string())?;
            connection
                .pragma_update(None, "user_version", 3)
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    fn connection(&self) -> Result<Connection, String> {
        let connection =
            Connection::open(&self.database_path).map_err(|error| error.to_string())?;
        connection
            .busy_timeout(std::time::Duration::from_secs(3))
            .map_err(|error| error.to_string())?;
        Ok(connection)
    }

    pub fn load_workspace(&self) -> Result<Option<Workspace>, String> {
        let connection = self.connection()?;
        Self::load_from_connection(&connection)
    }

    pub fn managed_files_root(&self) -> PathBuf {
        self.database_path
            .parent()
            .unwrap_or(Path::new("."))
            .join("managed-files")
    }

    /// Stage the file and its task association under the same database write lock.
    pub fn import_task_file(
        &self,
        task_id: &str,
        source: &Path,
        kind: &str,
    ) -> Result<task_core::ManagedFile, String> {
        let root = self.managed_files_root();
        let mut imported = None;
        let result = self.mutate_workspace(|mut workspace| {
            let task = workspace
                .tasks
                .iter_mut()
                .find(|task| task.id == task_id)
                .ok_or("The selected task no longer exists")?;
            let file = managed_files::import_into_root(&root, source, kind)?;
            imported = Some(file.clone());
            if kind == "image" {
                task.images.push(file);
            } else {
                task.attachments.push(file);
            }
            task.version += 1;
            task.activity.push(task_core::ActivityItem {
                id: uuid::Uuid::new_v4().to_string(),
                actor: "user".into(),
                action: if kind == "image" {
                    "添加图片"
                } else {
                    "添加附件"
                }
                .into(),
                at: chrono::Utc::now().to_rfc3339(),
            });
            workspace.version += 1;
            Ok(workspace)
        });
        if let Err(error) = result {
            if let Some(file) = imported {
                if let Ok(path) = managed_files::resolve_storage_key(&root, &file.storage_key) {
                    let _ = std::fs::remove_file(path);
                }
            }
            return Err(error);
        }
        Ok(imported.expect("successful import has metadata"))
    }

    /// Import one local file and associate it with a task exactly once for a
    /// stable MCP request id. The database write lock covers idempotency lookup,
    /// source validation/copying, task mutation, and retry-ledger persistence.
    pub fn import_task_file_idempotent(
        &self,
        operation: &str,
        request_id: &str,
        request_fingerprint: &str,
        task_id: &str,
        expected_version: u64,
        source: &Path,
        kind: &str,
        client: task_core::AiClient,
    ) -> Result<IdempotentFileImportResult, String> {
        if !matches!(kind, "attachment" | "image") {
            return Err("Managed file kind must be attachment or image".to_string());
        }
        let mut connection = self.connection()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let existing: Option<(String, String)> = transaction
            .query_row(
                "SELECT request_fingerprint, entity_id
                 FROM mcp_idempotency
                 WHERE operation = ?1 AND request_id = ?2",
                params![operation, request_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|error| error.to_string())?;

        if let Some((existing_fingerprint, file_id)) = existing {
            if existing_fingerprint != request_fingerprint {
                return Err(format!(
                    "idempotency conflict: request_id '{request_id}' was already used for different {operation} input"
                ));
            }
            let workspace = Self::load_from_connection(&transaction)?.ok_or_else(|| {
                "TodoList workspace is not initialized; open the desktop app once before using MCP"
                    .to_string()
            })?;
            let task = workspace
                .tasks
                .iter()
                .find(|task| task.id == task_id)
                .ok_or_else(|| {
                    "The original task for this request no longer exists; use a new request_id"
                        .to_string()
                })?;
            let files = if kind == "image" {
                &task.images
            } else {
                &task.attachments
            };
            let file = files
                .iter()
                .find(|file| file.id == file_id)
                .cloned()
                .ok_or_else(|| {
                    "The original imported file for this request is no longer attached; use a new request_id"
                        .to_string()
                })?;
            transaction.commit().map_err(|error| error.to_string())?;
            return Ok(IdempotentFileImportResult {
                workspace,
                file,
                replayed: true,
            });
        }

        let current = Self::load_from_connection(&transaction)?.ok_or_else(|| {
            "TodoList workspace is not initialized; open the desktop app once before using MCP"
                .to_string()
        })?;
        let current_task = current
            .tasks
            .iter()
            .find(|task| task.id == task_id)
            .ok_or_else(|| format!("Task '{task_id}' was not found"))?;
        if current_task.version != expected_version {
            return Err(
                serde_json::to_string(&serde_json::json!({
                    "code": "version_conflict",
                    "message": "The task changed after it was read. Read it again and preserve newer user edits.",
                    "expectedVersion": expected_version,
                    "currentVersion": current_task.version,
                }))
                .expect("serialize version conflict"),
            );
        }
        let next_task_version = current_task
            .version
            .checked_add(1)
            .filter(|version| *version <= MAX_SAFE_INTEGER)
            .ok_or_else(|| "Task version limit reached; cannot import a file".to_string())?;
        let next_workspace_version = current
            .version
            .checked_add(1)
            .filter(|version| *version <= MAX_SAFE_INTEGER)
            .ok_or_else(|| "Workspace version limit reached; cannot import a file".to_string())?;

        let root = self.managed_files_root();
        let file = managed_files::import_into_root(&root, source, kind)?;
        let mut updated = current.clone();
        let task = updated
            .tasks
            .iter_mut()
            .find(|task| task.id == task_id)
            .expect("validated task remains in workspace");
        if kind == "image" {
            task.images.push(file.clone());
        } else {
            task.attachments.push(file.clone());
        }
        task.version = next_task_version;
        let activity_id = uuid::Uuid::new_v4().to_string();
        updated.ai_updates.push(task_core::AiUpdate::for_event(
            task_id,
            &activity_id,
            vec![],
        ));
        task.push_activity(ActivityItem {
            id: activity_id,
            actor: client.actor().into(),
            action: format!(
                "{} 添加{}",
                client.label(),
                if kind == "image" { "图片" } else { "附件" }
            ),
            at: chrono::Utc::now().to_rfc3339(),
        });
        updated.version = next_workspace_version;

        let result = (|| {
            updated.trim_activity();
            Self::reconcile_task_times(&mut updated, Some(&current));
            updated.validate()?;
            updated.validate_completion_changes(&current)?;
            Self::persist_transaction(&transaction, &mut updated, Some(&current))?;
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|error| error.to_string())?
                .as_secs() as i64;
            transaction
                .execute(
                    "INSERT INTO mcp_idempotency (
                       operation, request_id, request_fingerprint, entity_id, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![operation, request_id, request_fingerprint, file.id, now],
                )
                .map_err(|error| error.to_string())?;
            transaction
                .execute(
                    "DELETE FROM mcp_idempotency
                     WHERE rowid IN (
                       SELECT rowid FROM mcp_idempotency
                       ORDER BY rowid DESC
                       LIMIT -1 OFFSET ?1
                     )",
                    params![MAX_IDEMPOTENCY_RECORDS],
                )
                .map_err(|error| error.to_string())?;
            transaction.commit().map_err(|error| error.to_string())?;
            Ok::<_, String>(updated)
        })();

        match result {
            Ok(workspace) => Ok(IdempotentFileImportResult {
                workspace,
                file,
                replayed: false,
            }),
            Err(error) => {
                // Delete only this attempt's random destination, and only after
                // rechecking the latest committed snapshot under a write lock.
                match self.remove_import_if_unreferenced(&file) {
                    Ok(()) => Err(error),
                    Err(cleanup_error) => Err(format!(
                        "{error}; the failed import copy could not be cleaned up safely: {cleanup_error}"
                    )),
                }
            }
        }
    }

    fn remove_import_if_unreferenced(&self, file: &ManagedFile) -> Result<(), String> {
        let mut connection = self.connection()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let referenced = Self::load_from_connection(&transaction)?
            .iter()
            .flat_map(|workspace| &workspace.tasks)
            .flat_map(|task| task.attachments.iter().chain(&task.images))
            .any(|candidate| candidate.storage_key == file.storage_key);
        if !referenced {
            let path =
                managed_files::resolve_storage_key(&self.managed_files_root(), &file.storage_key)?;
            if let Err(error) = std::fs::remove_file(path) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    return Err(error.to_string());
                }
            }
        }
        transaction.commit().map_err(|error| error.to_string())
    }

    /// Only reclaim files removed by a committed change. Fresh imports/restores
    /// are not cleanup candidates. Re-read under a write lock across processes.
    pub fn cleanup_managed_files(&self) -> Result<(), String> {
        let mut connection = self.connection()?;
        // Most launches and saves have no queued removals. Keep that case read-only.
        // A writer queuing new work runs cleanup after its own commit.
        if !Self::cleanup_pending(&connection)? {
            return Ok(());
        }
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let workspace = Self::load_from_connection(&transaction)?;
        let referenced: std::collections::HashSet<_> = workspace
            .iter()
            .flat_map(|workspace| &workspace.tasks)
            .flat_map(|task| task.attachments.iter().chain(&task.images))
            .map(|file| file.storage_key.as_str())
            .collect();
        let keys = {
            let mut statement = transaction
                .prepare("SELECT storage_key FROM managed_file_cleanup")
                .map_err(|error| error.to_string())?;
            let values = statement
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(|error| error.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())?;
            values
        };
        for key in keys {
            if !referenced.contains(key.as_str()) {
                let path = managed_files::resolve_storage_key(&self.managed_files_root(), &key)?;
                if let Err(error) = std::fs::remove_file(path) {
                    if error.kind() != std::io::ErrorKind::NotFound {
                        continue;
                    }
                }
            }
            transaction
                .execute(
                    "DELETE FROM managed_file_cleanup WHERE storage_key = ?1",
                    params![key],
                )
                .map_err(|error| error.to_string())?;
        }
        transaction.commit().map_err(|error| error.to_string())
    }

    /// A successful cleanup pass may retain files held open by another process.
    pub fn managed_file_cleanup_pending(&self) -> Result<bool, String> {
        Self::cleanup_pending(&self.connection()?)
    }

    fn cleanup_pending(connection: &Connection) -> Result<bool, String> {
        connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM managed_file_cleanup)",
                [],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())
    }

    pub fn load_workspace_version(&self) -> Result<Option<u64>, String> {
        let connection = self.connection()?;
        connection
            .query_row(
                "SELECT version FROM workspace_snapshot WHERE id = 1",
                [],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map(|version| version.map(|value| value as u64))
            .map_err(|error| error.to_string())
    }

    fn load_from_connection(connection: &Connection) -> Result<Option<Workspace>, String> {
        let payload: Option<String> = connection
            .query_row(
                "SELECT payload_json FROM workspace_snapshot WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        payload
            .map(|value| {
                let mut workspace: Workspace =
                    serde_json::from_str(&value).map_err(|error| error.to_string())?;
                // An absent field in an old snapshot can be recovered from activity.
                // An explicit null, even alongside a missing field, must stay unknown.
                if workspace
                    .tasks
                    .iter()
                    .any(|task| task.created_at.is_none() || task.updated_at.is_none())
                {
                    restore_legacy_times(&value, &mut workspace)?;
                }
                workspace.trim_activity();
                workspace.backfill_completed_at();
                workspace.reconcile_sticky_task_order();
                Ok(workspace)
            })
            .transpose()
    }

    /// Copy selected originals without holding the SQLite write lock. Only the
    /// final save makes the new task and all its file references visible.
    pub fn save_workspace_with_files(
        &self,
        mut workspace: Workspace,
        task_id: &str,
        sources: &[PathBuf],
    ) -> Result<Workspace, String> {
        let root = self.managed_files_root();
        let mut staged = Vec::new();
        let result = (|| {
            let task = workspace
                .tasks
                .iter_mut()
                .find(|task| task.id == task_id)
                .ok_or_else(|| "The capture target no longer exists".to_string())?;
            for source in sources {
                let image = managed_files::media_type(source).starts_with("image/");
                let kind = if image { "image" } else { "attachment" };
                let file = managed_files::import_into_root(&root, source, kind)?;
                staged.push(file.clone());
                if image {
                    task.images.push(file);
                } else {
                    task.attachments.push(file);
                }
            }
            self.save_workspace(&workspace)
        })();
        result.map_err(|mut error| {
            for file in &staged {
                if let Err(cleanup) = self.remove_import_if_unreferenced(file) {
                    error.push_str(&format!(
                        "; could not clean up the failed import: {cleanup}"
                    ));
                }
            }
            error
        })
    }

    pub fn save_workspace(&self, workspace: &Workspace) -> Result<Workspace, String> {
        let mut bounded_workspace = workspace.clone();
        bounded_workspace.trim_activity();
        let mut connection = self.connection()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let current = Self::load_from_connection(&transaction)?;
        if let Some(current) = &current {
            if bounded_workspace.version <= current.version {
                return Err(format!(
                    "workspace version conflict: current={}, attempted={}; reload before saving",
                    current.version, bounded_workspace.version
                ));
            }
            bounded_workspace.validate_completion_changes(&current)?;
            if bounded_workspace.sticky_task_order.is_empty() {
                bounded_workspace
                    .sticky_task_order
                    .clone_from(&current.sticky_task_order);
            }
        }
        Self::reconcile_task_times(&mut bounded_workspace, current.as_ref());
        bounded_workspace.validate()?;
        Self::persist_transaction(&transaction, &mut bounded_workspace, current.as_ref())?;
        transaction.commit().map_err(|error| error.to_string())?;
        Ok(bounded_workspace)
    }

    pub fn restore_workspace(&self, imported: &Workspace) -> Result<Workspace, String> {
        let mut connection = self.connection()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let current = Self::load_from_connection(&transaction)?;
        if let Some(current) = &current {
            if imported.version != current.version + 1 {
                return Err(format!(
                    "workspace version conflict: current={}; reload before restoring",
                    current.version
                ));
            }
        }
        let mut high_water: u64 = transaction
            .query_row(
                "SELECT high_water FROM task_version_clock WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        for task in imported
            .tasks
            .iter()
            .chain(current.iter().flat_map(|workspace| &workspace.tasks))
        {
            high_water = high_water.max(task.version);
        }
        // Versions cross the JS bridge and must remain exact integers.
        let next_version = high_water
            .checked_add(1)
            .filter(|version| *version <= 9_007_199_254_740_991)
            .ok_or_else(|| "Task version limit reached; cannot restore backup".to_string())?;
        let mut restored = imported.clone();
        for task in &mut restored.tasks {
            task.version = next_version;
        }
        restored.trim_activity();
        restored.backfill_completed_at();
        restored.validate()?;
        // Restoring a legacy backup preserves its data; subsequent completion
        // transitions are still checked by every ordinary write path.
        sync::reset(&transaction)?;
        Self::persist_transaction(&transaction, &mut restored, current.as_ref())?;
        transaction.commit().map_err(|error| error.to_string())?;
        Ok(restored)
    }

    pub fn mutate_workspace<F>(&self, mutate: F) -> Result<Workspace, String>
    where
        F: FnOnce(Workspace) -> Result<Workspace, String>,
    {
        let mut connection = self.connection()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let current = Self::load_from_connection(&transaction)?.ok_or_else(|| {
            "TodoList workspace is not initialized; open the desktop app once before using MCP"
                .to_string()
        })?;
        let mut updated = mutate(current.clone())?;
        updated.trim_activity();
        Self::reconcile_task_times(&mut updated, Some(&current));
        updated.validate()?;
        updated.validate_completion_changes(&current)?;
        Self::persist_transaction(&transaction, &mut updated, Some(&current))?;
        transaction.commit().map_err(|error| error.to_string())?;
        Ok(updated)
    }

    /// Apply a mutation atomically while allowing a validated no-op to return
    /// without rewriting the SQLite snapshot or advancing its version.
    pub fn mutate_workspace_if_changed<F>(
        &self,
        mutate: F,
    ) -> Result<OptionalMutationResult, String>
    where
        F: FnOnce(Workspace) -> Result<(Workspace, bool), String>,
    {
        let mut connection = self.connection()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let current = Self::load_from_connection(&transaction)?.ok_or_else(|| {
            "TodoList workspace is not initialized; open the desktop app once before using MCP"
                .to_string()
        })?;
        let (mut updated, changed) = mutate(current.clone())?;
        if !changed {
            transaction.commit().map_err(|error| error.to_string())?;
            return Ok(OptionalMutationResult {
                workspace: current,
                changed: false,
            });
        }
        updated.trim_activity();
        Self::reconcile_task_times(&mut updated, Some(&current));
        updated.validate()?;
        updated.validate_completion_changes(&current)?;
        Self::persist_transaction(&transaction, &mut updated, Some(&current))?;
        transaction.commit().map_err(|error| error.to_string())?;
        Ok(OptionalMutationResult {
            workspace: updated,
            changed: true,
        })
    }

    pub fn mutate_workspace_idempotent<F>(
        &self,
        operation: &str,
        request_id: &str,
        request_fingerprint: &str,
        entity_id: &str,
        mutate: F,
    ) -> Result<IdempotentMutationResult, String>
    where
        F: FnOnce(Workspace) -> Result<Workspace, String>,
    {
        let mut connection = self.connection()?;
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let existing: Option<(String, String)> = transaction
            .query_row(
                "SELECT request_fingerprint, entity_id
                 FROM mcp_idempotency
                 WHERE operation = ?1 AND request_id = ?2",
                params![operation, request_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|error| error.to_string())?;

        if let Some((existing_fingerprint, existing_entity_id)) = existing {
            if existing_fingerprint != request_fingerprint {
                return Err(format!(
                    "idempotency conflict: request_id '{request_id}' was already used for different {operation} input"
                ));
            }
            let workspace = Self::load_from_connection(&transaction)?.ok_or_else(|| {
                "TodoList workspace is not initialized; open the desktop app once before using MCP"
                    .to_string()
            })?;
            transaction.commit().map_err(|error| error.to_string())?;
            return Ok(IdempotentMutationResult {
                workspace,
                entity_id: existing_entity_id,
                replayed: true,
            });
        }

        let current = Self::load_from_connection(&transaction)?.ok_or_else(|| {
            "TodoList workspace is not initialized; open the desktop app once before using MCP"
                .to_string()
        })?;
        let mut updated = mutate(current.clone())?;
        updated.trim_activity();
        Self::reconcile_task_times(&mut updated, Some(&current));
        updated.validate()?;
        updated.validate_completion_changes(&current)?;
        Self::persist_transaction(&transaction, &mut updated, Some(&current))?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_secs() as i64;
        transaction
            .execute(
                "INSERT INTO mcp_idempotency (
                   operation, request_id, request_fingerprint, entity_id, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![operation, request_id, request_fingerprint, entity_id, now],
            )
            .map_err(|error| error.to_string())?;
        transaction
            .execute(
                "DELETE FROM mcp_idempotency
                 WHERE rowid IN (
                   SELECT rowid FROM mcp_idempotency
                   ORDER BY rowid DESC
                   LIMIT -1 OFFSET ?1
                 )",
                params![MAX_IDEMPOTENCY_RECORDS],
            )
            .map_err(|error| error.to_string())?;
        transaction.commit().map_err(|error| error.to_string())?;
        Ok(IdempotentMutationResult {
            workspace: updated,
            entity_id: entity_id.to_string(),
            replayed: false,
        })
    }

    fn persist_transaction(
        transaction: &Transaction<'_>,
        workspace: &mut Workspace,
        previous: Option<&Workspace>,
    ) -> Result<(), String> {
        // Desktop and MCP writers both prune removed pins in the same transaction.
        workspace.reconcile_sticky_task_order();
        let retained: std::collections::HashSet<_> = workspace
            .tasks
            .iter()
            .flat_map(|task| task.attachments.iter().chain(&task.images))
            .map(|file| file.storage_key.as_str())
            .collect();
        for file in previous
            .into_iter()
            .flat_map(|workspace| &workspace.tasks)
            .flat_map(|task| task.attachments.iter().chain(&task.images))
        {
            if !retained.contains(file.storage_key.as_str()) {
                transaction
                    .execute(
                        "INSERT OR IGNORE INTO managed_file_cleanup (storage_key) VALUES (?1)",
                        params![file.storage_key],
                    )
                    .map_err(|error| error.to_string())?;
            }
        }
        // Include removed tasks too: an older still-running MCP may have updated
        // their version without knowing about this clock.
        let high_water = workspace
            .tasks
            .iter()
            .chain(previous.into_iter().flat_map(|workspace| &workspace.tasks))
            .map(|task| task.version)
            .max()
            .unwrap_or(0);
        transaction
            .execute(
                "UPDATE task_version_clock SET high_water = MAX(high_water, ?1) WHERE id = 1",
                params![high_water],
            )
            .map_err(|error| error.to_string())?;
        sync::record(transaction, workspace, previous)?;
        let payload = serde_json::to_string(workspace).map_err(|error| error.to_string())?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_secs() as i64;
        transaction
            .execute(
            "INSERT INTO workspace_snapshot (id, version, payload_json, updated_at)
             VALUES (1, ?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET version = excluded.version, payload_json = excluded.payload_json, updated_at = excluded.updated_at",
            params![workspace.version as i64, payload, now],
        )
            .map_err(|error| error.to_string())?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use task_core::{ActivityItem, Priority, Project, Task, TaskStatus, MAX_TASK_ACTIVITY_ITEMS};

    #[test]
    fn empty_cleanup_queue_needs_no_snapshot_but_pending_cleanup_checks_references() {
        let dir = tempfile::tempdir().unwrap();
        let store = SqliteTaskStore::open(dir.path().join("cleanup.sqlite")).unwrap();
        let db = store.connection().unwrap();
        // A broken snapshot makes any accidental full read observable.
        db.execute(
            "INSERT INTO workspace_snapshot VALUES (1, 1, 'broken', 0)",
            [],
        )
        .unwrap();
        assert!(store.load_workspace().is_err());
        store.cleanup_managed_files().unwrap();
        db.execute("INSERT INTO managed_file_cleanup VALUES ('keep.txt')", [])
            .unwrap();
        assert!(store.cleanup_managed_files().is_err());
        assert!(store.managed_file_cleanup_pending().unwrap());
        assert!(store.load_workspace().is_err());
    }

    #[test]
    fn load_preserves_explicit_null_times_and_recovers_only_omitted_fields() {
        let dir = tempfile::tempdir().unwrap();
        let store = SqliteTaskStore::open(dir.path().join("times.sqlite")).unwrap();
        let created = "2026-12-01T10:00:00+08:00";
        let updated = "2026-12-02T10:00:00+08:00";
        let mut task = serde_json::json!({
            "id":"old","projectId":"p","title":"old","description":"","status":"todo",
            "priority":"medium","dueLabel":"","dueDate":"9999-12-31","tags":[],
            "source":"user","pinned":false,"version":2,"subtasks":[],"dependencies":[],
            "acceptanceCriteria":["legacy"],"activity":[
                {"id":"create","actor":"user","action":"创建任务","at":created},
                {"id":"edit","actor":"user","action":"编辑任务","at":updated}
            ]
        });
        let mut tasks = vec![task.clone()];
        task["id"] = "no-create".into();
        task["createdAt"] = serde_json::Value::Null;
        tasks.push(task.clone());
        task["id"] = "explicit".into();
        task["updatedAt"] = serde_json::Value::Null;
        tasks.push(task.clone());
        task["id"] = "no-update".into();
        task.as_object_mut().unwrap().remove("createdAt");
        tasks.push(task.clone());
        task["id"] = "known".into();
        task["createdAt"] = "2026-11-20T13:00:00Z".into();
        task["updatedAt"] = "2026-11-23T08:00:00Z".into();
        tasks.push(task);
        let value = serde_json::json!({
            "version":4, "projects":[{"id":"p","name":"P","color":"#123456"}], "tasks":tasks
        });
        store
            .connection()
            .unwrap()
            .execute(
                "INSERT INTO workspace_snapshot VALUES (1,4,?1,0)",
                [value.to_string()],
            )
            .unwrap();
        let workspace = store.load_workspace().unwrap().unwrap();
        assert_eq!(workspace.tasks.len(), 5);
        let times = workspace
            .tasks
            .iter()
            .map(|t| (t.created_at.as_deref(), t.updated_at.as_deref()))
            .collect::<Vec<_>>();
        assert_eq!(
            times,
            [
                (Some(created), Some(updated)),
                (None, Some(updated)),
                (None, None),
                (Some(created), None),
                (Some("2026-11-20T13:00:00Z"), Some("2026-11-23T08:00:00Z"))
            ]
        );
        assert_eq!(workspace.tasks[0].acceptance_criteria[0].title, "legacy");
        assert_eq!(store.load_workspace_version().unwrap(), Some(4));
    }

    #[test]
    fn sticky_order_survives_legacy_load_restart_and_pin_lifecycle() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("sticky.sqlite");
        let store = SqliteTaskStore::open(&path).unwrap();
        let task = |id: &str, project_id: &str, pinned: bool| {
            serde_json::json!({
                "id": id, "projectId": project_id, "title": id, "description": "",
                "status": "todo", "priority": "medium", "dueLabel": "", "dueDate": "9999-12-31",
                "tags": [], "source": "user", "archived": false, "pinned": pinned, "version": 3,
                "createdAt": "2026-11-30T03:45:00Z", "updatedAt": "2026-12-01T03:45:00Z",
                "subtasks": [], "acceptanceCriteria": [], "dependencies": [], "activity": []
            })
        };
        let legacy = serde_json::json!({
            "version": 5,
            "projects": [
                {"id": "one", "name": "One", "color": "#a00"},
                {"id": "two", "name": "Two", "color": "#00a"}
            ],
            "tasks": [task("new", "one", false), task("a", "one", true), task("b", "two", true)]
        });
        store.connection().unwrap().execute(
            "INSERT INTO workspace_snapshot (id, version, payload_json, updated_at) VALUES (1, 5, ?1, 0)",
            params![legacy.to_string()],
        ).unwrap();

        let mut reordered = store.load_workspace().unwrap().unwrap();
        assert_eq!(reordered.sticky_task_order, ["a", "b"]);
        let before_tasks = serde_json::to_value(&reordered.tasks).unwrap();
        reordered.version += 1;
        reordered.sticky_task_order.swap(0, 1);
        store.save_workspace(&reordered).unwrap();
        drop(store);

        let store = SqliteTaskStore::open(&path).unwrap();
        let loaded = store.load_workspace().unwrap().unwrap();
        assert_eq!(loaded.sticky_task_order, ["b", "a"]);
        assert_eq!(serde_json::to_value(&loaded.tasks).unwrap(), before_tasks);

        let update_pins = |task_id: &str, pinned: bool, archived: bool| {
            store
                .mutate_workspace(|mut current| {
                    let task = current
                        .tasks
                        .iter_mut()
                        .find(|task| task.id == task_id)
                        .unwrap();
                    task.pinned = pinned;
                    task.archived = archived;
                    task.version += 1;
                    current.version += 1;
                    Ok(current)
                })
                .unwrap()
        };
        assert_eq!(
            update_pins("new", true, false).sticky_task_order,
            ["b", "a", "new"]
        );
        assert_eq!(
            update_pins("b", false, true).sticky_task_order,
            ["a", "new"]
        );
        assert_eq!(
            update_pins("b", true, false).sticky_task_order,
            ["a", "new", "b"]
        );
        assert_eq!(
            store.load_workspace().unwrap().unwrap().sticky_task_order,
            ["a", "new", "b"]
        );
    }

    #[test]
    fn audit_times_cover_new_real_changes_no_ops_old_clients_and_restore() {
        let directory = tempfile::tempdir().unwrap();
        let store = SqliteTaskStore::open(directory.path().join("audit.sqlite")).unwrap();
        let empty = Workspace {
            sticky_task_order: vec![],
            daily_plan: vec![],
            ai_updates: vec![],
            version: 1,
            projects: vec![Project {
                id: "p".into(),
                name: "P".into(),
                color: "#fff".into(),
            }],
            tasks: vec![],
        };
        store.save_workspace(&empty).unwrap();
        let mut next: Workspace = serde_json::from_value(serde_json::json!({
            "version":2,"projects":empty.projects,"tasks":[{"id":"t","projectId":"p","title":"New","description":"","status":"todo","priority":"medium","dueLabel":"","dueDate":"9999-12-31","tags":[],"source":"user","pinned":false,"version":1,"subtasks":[],"acceptanceCriteria":[],"dependencies":[],"activity":[]}]
        })).unwrap();
        next = store.save_workspace(&next).unwrap();
        let created = next.tasks[0].created_at.clone().unwrap();
        assert_eq!(next.tasks[0].updated_at.as_deref(), Some(created.as_str()));
        next.version += 1;
        next.tasks[0].created_at = Some("2000-01-01T00:00:00Z".into());
        next.tasks[0].updated_at = Some("2000-01-01T00:00:00Z".into());
        next.tasks[0].push_activity(ActivityItem {
            id: "no-op".into(),
            action: "编辑任务".into(),
            actor: "user".into(),
            at: "2030-01-01T00:00:00Z".into(),
        });
        next = store.save_workspace(&next).unwrap();
        assert_eq!(next.tasks[0].created_at.as_deref(), Some(created.as_str()));
        assert_eq!(next.tasks[0].updated_at.as_deref(), Some(created.as_str()));
        assert_eq!(next.tasks[0].activity.len(), 1);
        next.version += 1;
        next.tasks[0].created_at = None; // whole-task legacy client
        next.tasks[0].updated_at = None;
        next.tasks[0].title = "Edited".into();
        next = store.save_workspace(&next).unwrap();
        assert_eq!(next.tasks[0].created_at.as_deref(), Some(created.as_str()));
        assert!(next.tasks[0].updated_at.is_some());
        let first_update = next.tasks[0].updated_at.clone();
        let source = directory.path().join("audit.txt");
        std::fs::write(&source, b"isolated file fixture").unwrap();
        let imported = store
            .import_task_file_idempotent(
                "codex:attachment",
                "audit-file",
                "same-input",
                "t",
                next.tasks[0].version,
                &source,
                "attachment",
                task_core::AiClient::Codex,
            )
            .unwrap();
        assert_eq!(
            imported.workspace.tasks[0].created_at.as_deref(),
            Some(created.as_str())
        );
        assert!(imported.workspace.tasks[0].updated_at > first_update);
        let replay = store
            .import_task_file_idempotent(
                "codex:attachment",
                "audit-file",
                "same-input",
                "t",
                next.tasks[0].version,
                &source,
                "attachment",
                task_core::AiClient::Codex,
            )
            .unwrap();
        assert_eq!(
            replay.workspace.tasks[0].updated_at,
            imported.workspace.tasks[0].updated_at
        );
        next = imported.workspace;
        next.tasks[0].activity.clear();
        next.version += 1;
        next.tasks[0].created_at = None;
        next.tasks[0].updated_at = None;
        let restored = store.restore_workspace(&next).unwrap();
        assert!(restored.tasks[0].created_at.is_none());
        assert!(restored.tasks[0].updated_at.is_none());
        assert!(store.load_workspace().unwrap().unwrap().tasks[0]
            .updated_at
            .is_none());
        let connection = store.connection().unwrap();
        let mut raw = serde_json::to_value(&restored).unwrap();
        raw["tasks"][0]["activity"] = serde_json::json!([{"id":"legacy-file","action":"Codex 添加附件","actor":"codex","at":"2026-11-01T10:00:00+08:00"}]);
        connection
            .execute(
                "UPDATE workspace_snapshot SET payload_json=?1 WHERE id=1",
                [raw.to_string()],
            )
            .unwrap();
        assert!(store.load_workspace().unwrap().unwrap().tasks[0]
            .updated_at
            .is_none());
        raw["tasks"][0].as_object_mut().unwrap().remove("updatedAt");
        connection
            .execute(
                "UPDATE workspace_snapshot SET payload_json=?1 WHERE id=1",
                [raw.to_string()],
            )
            .unwrap();
        let legacy = store.load_workspace().unwrap().unwrap();
        assert!(legacy.tasks[0].created_at.is_none());
        assert_eq!(
            legacy.tasks[0].updated_at.as_deref(),
            Some("2026-11-01T10:00:00+08:00")
        );
    }

    #[test]
    fn completion_timestamp_survives_sqlite_edits_and_backup_restore() {
        let directory = tempfile::tempdir().unwrap();
        let store = SqliteTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
        let mut workspace: Workspace = serde_json::from_value(serde_json::json!({
            "version": 1, "projects": [{"id":"p","name":"P","color":"#fff"}],
            "tasks": [{"id":"t","projectId":"p","title":"Task","description":"","status":"todo","priority":"medium",
                "dueLabel":"Due","dueDate":"2026-10-01","tags":[],"source":"user","pinned":false,"version":1,
                "subtasks":[],"acceptanceCriteria":[],"dependencies":[],"activity":[]}]
        })).unwrap();
        store.save_workspace(&workspace).unwrap();
        workspace.version += 1;
        workspace.tasks[0].version += 1;
        workspace.tasks[0].status = TaskStatus::Done;
        store.save_workspace(&workspace).unwrap();
        let mut saved = store.load_workspace().unwrap().unwrap();
        let first = saved.tasks[0]
            .completed_at
            .clone()
            .expect("completion recorded");
        assert!(chrono::DateTime::parse_from_rfc3339(&first).is_ok());
        assert_eq!(saved.tasks[0].due_date, "2026-10-01");
        saved.version += 1;
        saved.tasks[0].version += 1;
        saved.tasks[0].title = "Edited".into();
        saved.tasks[0].archived = true;
        saved.tasks[0].completed_at = None; // An older whole-task client must not erase it.
        store.save_workspace(&saved).unwrap();
        let mut saved = store.load_workspace().unwrap().unwrap();
        assert_eq!(saved.tasks[0].completed_at.as_deref(), Some(first.as_str()));
        let backup = saved.clone();
        saved.version += 1;
        saved.tasks[0].version += 1;
        saved.tasks[0].status = TaskStatus::Todo;
        store.save_workspace(&saved).unwrap();
        assert_eq!(
            store.load_workspace().unwrap().unwrap().tasks[0].completed_at,
            None
        );
        let mut restored = backup;
        restored.version = saved.version + 1;
        let restored = store.restore_workspace(&restored).unwrap();
        assert_eq!(
            restored.tasks[0].completed_at.as_deref(),
            Some(first.as_str())
        );
        assert_eq!(restored.tasks[0].due_date, "2026-10-01");
        let mut legacy_backup = restored;
        legacy_backup.version += 1;
        legacy_backup.tasks[0].completed_at = None;
        let unknown = store.restore_workspace(&legacy_backup).unwrap();
        assert_eq!(unknown.tasks[0].completed_at, None);
    }

    #[test]
    fn restore_clock_migrates_legacy_versions_and_retains_versions_of_removed_tasks() {
        let database_path = std::env::temp_dir().join(format!(
            "todolist-clock-{}-{}.sqlite",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let store = SqliteTaskStore::open(&database_path).unwrap();
        let legacy: Workspace = serde_json::from_value(serde_json::json!({
            "version": 2, "projects": [{"id":"p","name":"P","color":"#fff"}],
            "tasks": [{"id":"t","projectId":"p","title":"Legacy","description":"", "status":"todo", "priority":"medium",
                "dueLabel":"", "dueDate":"", "tags":[], "source":"user", "pinned":false, "version":1000,
                "subtasks":[], "acceptanceCriteria":[], "dependencies":[], "activity":[]}]
        })).unwrap();
        store.save_workspace(&legacy).unwrap();
        let connection = store.connection().unwrap();
        connection
            .execute_batch("DROP TABLE task_version_clock; PRAGMA user_version = 2;")
            .unwrap();
        drop(connection);
        let migrated = SqliteTaskStore::open(&database_path).unwrap();
        assert_eq!(
            migrated.load_workspace().unwrap().unwrap().tasks[0].version,
            1000
        );
        // Simulate an already-running old MCP that does not maintain the new clock.
        let mut externally_updated = legacy.clone();
        externally_updated.tasks[0].version = 1001;
        externally_updated.version += 1;
        migrated
            .connection()
            .unwrap()
            .execute(
                "UPDATE workspace_snapshot SET version = ?1, payload_json = ?2 WHERE id = 1",
                params![
                    externally_updated.version,
                    serde_json::to_string(&externally_updated).unwrap()
                ],
            )
            .unwrap();
        migrated
            .mutate_workspace(|mut current| {
                current.version += 1;
                current.tasks.clear();
                Ok(current)
            })
            .unwrap();
        let mut backup = legacy;
        backup.version = migrated.load_workspace_version().unwrap().unwrap() + 1;
        backup.tasks[0].version = 1;
        assert_eq!(
            migrated.restore_workspace(&backup).unwrap().tasks[0].version,
            1002
        );
        let rows: u64 = migrated
            .connection()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM task_version_clock", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(rows, 1);
        drop(migrated);
        drop(store);
        let _ = std::fs::remove_file(database_path.with_extension("sqlite-shm"));
        let _ = std::fs::remove_file(database_path.with_extension("sqlite-wal"));
        let _ = std::fs::remove_file(database_path);
    }

    #[test]
    fn saves_and_loads_a_workspace_snapshot() {
        let database_path = std::env::temp_dir().join(format!(
            "todolist-store-{}-{}.sqlite",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system time")
                .as_nanos()
        ));
        let store = SqliteTaskStore::open(&database_path).expect("open store");
        let workspace = Workspace {
            sticky_task_order: vec![],
            daily_plan: vec![],
            ai_updates: vec![],
            version: 7,
            projects: vec![Project {
                id: "project-1".into(),
                name: "TodoList".into(),
                color: "#1264f4".into(),
            }],
            tasks: vec![],
        };

        store.save_workspace(&workspace).expect("save workspace");
        let loaded = store
            .load_workspace()
            .expect("load workspace")
            .expect("workspace exists");

        assert_eq!(loaded.version, 7);
        assert_eq!(loaded.projects[0].name, "TodoList");
        assert_eq!(store.load_workspace_version().unwrap(), Some(7));

        let stale_error = store
            .save_workspace(&workspace)
            .expect_err("reject stale save");
        assert!(stale_error.contains("version conflict"));

        drop(store);
        let _ = std::fs::remove_file(database_path.with_extension("sqlite-shm"));
        let _ = std::fs::remove_file(database_path.with_extension("sqlite-wal"));
        let _ = std::fs::remove_file(database_path);
    }

    #[test]
    fn mutates_workspace_atomically() {
        let database_path = std::env::temp_dir().join(format!(
            "todolist-mutate-{}-{}.sqlite",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system time")
                .as_nanos()
        ));
        let store = SqliteTaskStore::open(&database_path).expect("open store");
        store
            .save_workspace(&Workspace {
                sticky_task_order: vec![],
                daily_plan: vec![],
                ai_updates: vec![],
                version: 1,
                projects: vec![Project {
                    id: "project-1".into(),
                    name: "TodoList".into(),
                    color: "#1264f4".into(),
                }],
                tasks: vec![],
            })
            .expect("seed workspace");

        let updated = store
            .mutate_workspace(|mut workspace| {
                workspace.version += 1;
                Ok(workspace)
            })
            .expect("mutate workspace");

        assert_eq!(updated.version, 2);
        assert_eq!(store.load_workspace().unwrap().unwrap().version, 2);

        drop(store);
        let _ = std::fs::remove_file(database_path.with_extension("sqlite-shm"));
        let _ = std::fs::remove_file(database_path.with_extension("sqlite-wal"));
        let _ = std::fs::remove_file(database_path);
    }

    #[test]
    fn optional_no_op_mutation_does_not_rewrite_or_advance_the_snapshot() {
        let database_path = std::env::temp_dir().join(format!(
            "todolist-no-op-{}-{}.sqlite",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let store = SqliteTaskStore::open(&database_path).expect("open store");
        store
            .save_workspace(&Workspace {
                sticky_task_order: vec![],
                daily_plan: vec![],
                ai_updates: vec![],
                version: 1,
                projects: vec![Project {
                    id: "project-1".into(),
                    name: "TodoList".into(),
                    color: "#1264f4".into(),
                }],
                tasks: vec![],
            })
            .expect("seed workspace");
        let before: (i64, String, i64) = store
            .connection()
            .unwrap()
            .query_row(
                "SELECT version, payload_json, updated_at FROM workspace_snapshot WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();

        let result = store
            .mutate_workspace_if_changed(|workspace| Ok((workspace, false)))
            .unwrap();
        let after: (i64, String, i64) = store
            .connection()
            .unwrap()
            .query_row(
                "SELECT version, payload_json, updated_at FROM workspace_snapshot WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert!(!result.changed);
        assert_eq!(result.workspace.version, 1);
        assert_eq!(after, before);

        drop(store);
        let _ = std::fs::remove_file(database_path.with_extension("sqlite-shm"));
        let _ = std::fs::remove_file(database_path.with_extension("sqlite-wal"));
        let _ = std::fs::remove_file(database_path);
    }

    #[test]
    fn failed_idempotent_file_import_removes_only_its_unreferenced_copy() {
        let root = tempfile::tempdir().unwrap();
        let database_path = root.path().join("channel/todolist.sqlite");
        std::fs::create_dir_all(database_path.parent().unwrap()).unwrap();
        let store = SqliteTaskStore::open(&database_path).unwrap();
        let source = root.path().join("source.pdf");
        std::fs::write(&source, b"source stays").unwrap();
        store
            .save_workspace(&Workspace {
                sticky_task_order: vec![],
                daily_plan: vec![],
                ai_updates: vec![],
                version: 1,
                projects: vec![Project {
                    id: "project-1".into(),
                    name: "TodoList".into(),
                    color: "#1264f4".into(),
                }],
                tasks: vec![Task {
                    id: "task-1".into(),
                    project_id: "project-1".into(),
                    title: "Import".into(),
                    description: String::new(),
                    status: TaskStatus::Todo,
                    completed_at: None,
                    created_at: None,
                    updated_at: None,
                    priority: Priority::Medium,
                    color_mark: None,
                    due_label: "未安排".into(),
                    due_date: "9999-12-31".into(),
                    tags: vec![],
                    source: "test".into(),
                    archived: false,
                    pinned: false,
                    version: 1,
                    subtasks: vec![],
                    acceptance_criteria: vec![],
                    attachments: vec![],
                    images: vec![],
                    dependencies: vec![],
                    activity: vec![],
                }],
            })
            .unwrap();
        store
            .connection()
            .unwrap()
            .execute_batch("DROP TABLE task_version_clock")
            .unwrap();

        let error = store
            .import_task_file_idempotent(
                "add_task_attachment",
                "forced-failure",
                "fingerprint",
                "task-1",
                1,
                &source,
                "attachment",
                task_core::AiClient::Codex,
            )
            .expect_err("missing version clock forces persistence failure");
        assert!(error.contains("task_version_clock"));
        assert_eq!(std::fs::read(&source).unwrap(), b"source stays");
        let attachment_directory = store.managed_files_root().join("attachments");
        assert!(
            !attachment_directory.exists()
                || std::fs::read_dir(&attachment_directory)
                    .unwrap()
                    .next()
                    .is_none()
        );
        let workspace = store.load_workspace().unwrap().unwrap();
        assert_eq!(workspace.version, 1);
        assert!(workspace.tasks[0].attachments.is_empty());
    }

    #[test]
    fn bounds_activity_before_persisting_a_workspace() {
        let database_path = std::env::temp_dir().join(format!(
            "todolist-bounded-{}-{}.sqlite",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let store = SqliteTaskStore::open(&database_path).expect("open store");
        let activity = (0..MAX_TASK_ACTIVITY_ITEMS + 5)
            .map(|index| ActivityItem {
                id: index.to_string(),
                action: "edit".into(),
                actor: "user".into(),
                at: "now".into(),
            })
            .collect();
        store
            .save_workspace(&Workspace {
                sticky_task_order: vec![],
                daily_plan: vec![],
                ai_updates: vec![],
                version: 1,
                projects: vec![Project {
                    id: "project-1".into(),
                    name: "TodoList".into(),
                    color: "#1264f4".into(),
                }],
                tasks: vec![Task {
                    id: "task-1".into(),
                    project_id: "project-1".into(),
                    title: "Task".into(),
                    description: String::new(),
                    status: TaskStatus::Todo,
                    completed_at: None,
                    created_at: None,
                    updated_at: None,
                    priority: Priority::Medium,
                    color_mark: None,
                    due_label: "Today".into(),
                    due_date: "2026-09-04".into(),
                    tags: vec![],
                    source: "user".into(),
                    archived: false,
                    pinned: false,
                    version: 1,
                    subtasks: vec![],
                    acceptance_criteria: vec![],
                    attachments: vec![],
                    images: vec![],
                    dependencies: vec![],
                    activity,
                }],
            })
            .expect("save workspace");

        let loaded = store.load_workspace().unwrap().unwrap();
        assert_eq!(loaded.tasks[0].activity.len(), MAX_TASK_ACTIVITY_ITEMS);
        assert_eq!(loaded.tasks[0].activity[0].id, "5");

        drop(store);
        let _ = std::fs::remove_file(database_path.with_extension("sqlite-shm"));
        let _ = std::fs::remove_file(database_path.with_extension("sqlite-wal"));
        let _ = std::fs::remove_file(database_path);
    }

    #[test]
    fn persists_idempotent_replays_and_bounds_the_retry_ledger() {
        let database_path = std::env::temp_dir().join(format!(
            "todolist-idempotency-{}-{}.sqlite",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let store = SqliteTaskStore::open(&database_path).expect("open store");
        store
            .save_workspace(&Workspace {
                sticky_task_order: vec![],
                daily_plan: vec![],
                ai_updates: vec![],
                version: 1,
                projects: vec![],
                tasks: vec![],
            })
            .expect("seed workspace");

        for index in 0..=MAX_IDEMPOTENCY_RECORDS {
            let request_id = format!("request-{index}");
            let entity_id = format!("entity-{index}");
            store
                .mutate_workspace_idempotent(
                    "create_test_item",
                    &request_id,
                    "same-fingerprint",
                    &entity_id,
                    |mut workspace| {
                        workspace.version += 1;
                        Ok(workspace)
                    },
                )
                .expect("record idempotent mutation");
        }

        let newest_request_id = format!("request-{MAX_IDEMPOTENCY_RECORDS}");
        let newest_entity_id = format!("entity-{MAX_IDEMPOTENCY_RECORDS}");
        let replay = store
            .mutate_workspace_idempotent(
                "create_test_item",
                &newest_request_id,
                "same-fingerprint",
                "unused-entity",
                |_| panic!("a replay must not run the mutation"),
            )
            .expect("replay latest request");
        assert!(replay.replayed);
        assert_eq!(replay.entity_id, newest_entity_id);

        let conflict = store
            .mutate_workspace_idempotent(
                "create_test_item",
                &newest_request_id,
                "different-fingerprint",
                "unused-entity",
                |workspace| Ok(workspace),
            )
            .expect_err("reject request id reuse with different input");
        assert!(conflict.contains("idempotency conflict"));

        let connection = Connection::open(&database_path).unwrap();
        let record_count: i64 = connection
            .query_row("SELECT COUNT(*) FROM mcp_idempotency", [], |row| row.get(0))
            .unwrap();
        assert_eq!(record_count, MAX_IDEMPOTENCY_RECORDS);

        drop(connection);
        drop(store);
        let _ = std::fs::remove_file(database_path.with_extension("sqlite-shm"));
        let _ = std::fs::remove_file(database_path.with_extension("sqlite-wal"));
        let _ = std::fs::remove_file(database_path);
    }

    #[test]
    fn removes_legacy_full_snapshot_events_and_compacts_database() {
        let database_path = std::env::temp_dir().join(format!(
            "todolist-migrate-{}-{}.sqlite",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system time")
                .as_nanos()
        ));
        let workspace = Workspace {
            sticky_task_order: vec![],
            daily_plan: vec![],
            ai_updates: vec![],
            version: 3,
            projects: vec![Project {
                id: "project-1".into(),
                name: "TodoList".into(),
                color: "#1264f4".into(),
            }],
            tasks: vec![],
        };
        let payload = serde_json::to_string(&workspace).unwrap();
        let legacy_connection = Connection::open(&database_path).unwrap();
        legacy_connection
            .execute_batch(
                "CREATE TABLE workspace_snapshot (
                   id INTEGER PRIMARY KEY CHECK (id = 1),
                   version INTEGER NOT NULL,
                   payload_json TEXT NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE task_event (
                   change_seq INTEGER PRIMARY KEY AUTOINCREMENT,
                   workspace_version INTEGER NOT NULL,
                   actor TEXT NOT NULL,
                   action TEXT NOT NULL,
                   payload_json TEXT NOT NULL,
                   created_at INTEGER NOT NULL
                 );",
            )
            .unwrap();
        legacy_connection
            .execute(
                "INSERT INTO workspace_snapshot (id, version, payload_json, updated_at) VALUES (1, 3, ?1, 0)",
                params![payload],
            )
            .unwrap();
        legacy_connection
            .execute(
                "INSERT INTO task_event (workspace_version, actor, action, payload_json, created_at) VALUES (3, 'user', 'legacy', ?1, 0)",
                params!["x".repeat(1024 * 1024)],
            )
            .unwrap();
        drop(legacy_connection);

        let store = SqliteTaskStore::open(&database_path).expect("migrate store");
        let migrated_workspace = store.load_workspace().unwrap().unwrap();
        assert_eq!(migrated_workspace.version, workspace.version);
        assert_eq!(
            migrated_workspace.projects[0].name,
            workspace.projects[0].name
        );

        let migrated_connection = Connection::open(&database_path).unwrap();
        let legacy_table_exists: i64 = migrated_connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_event')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let schema_version: i64 = migrated_connection
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        let free_pages: i64 = migrated_connection
            .pragma_query_value(None, "freelist_count", |row| row.get(0))
            .unwrap();
        assert_eq!(legacy_table_exists, 0);
        assert_eq!(schema_version, 3);
        assert_eq!(free_pages, 0);

        drop(migrated_connection);
        drop(store);
        let _ = std::fs::remove_file(database_path.with_extension("sqlite-shm"));
        let _ = std::fs::remove_file(database_path.with_extension("sqlite-wal"));
        let _ = std::fs::remove_file(database_path);
    }
}
