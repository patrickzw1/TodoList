use crate::*;
use rmcp::schemars;
use std::collections::HashSet;

pub(crate) const MAX_BATCH_TASKS: usize = 50;
pub(crate) const MAX_BATCH_PROJECTS: usize = 20;
const MAX_CHECKLIST_EDITS: usize = 50;
const MAX_DEPENDENCY_EDITS: usize = 50;
const MAX_DESCRIPTION_EDIT_BYTES: usize = 64 * 1024;
const LOCAL_RETRY_FIELDS: &[&str] = &[
    "description_edit",
    "subtask_edits",
    "criterion_edits",
    "dependency_edits",
    "tags_add",
    "tags_remove",
];

#[derive(Debug, Clone, Default, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct LocalEdits {
    /// Edit the current description. Do not also supply description.
    pub description_edit: Option<DescriptionEdit>,
    /// Edit existing items by stable ID. Do not also supply subtasks.
    #[schemars(length(max = MAX_CHECKLIST_EDITS))]
    pub subtask_edits: Option<Vec<ItemEdit>>,
    /// Edit existing items by stable ID. Do not also supply acceptance_criteria.
    #[schemars(length(max = MAX_CHECKLIST_EDITS))]
    pub criterion_edits: Option<Vec<ItemEdit>>,
    /// Edit dependencies by exact text. Do not also supply dependencies.
    #[schemars(length(max = MAX_DEPENDENCY_EDITS))]
    pub dependency_edits: Option<Vec<DependencyEdit>>,
    /// Add to current tags. May be combined with tags_remove, but not tags.
    pub tags_add: Option<Vec<String>>,
    /// Remove exact tag values. Do not also supply tags.
    pub tags_remove: Option<Vec<String>>,
    /// Destination project ID, if moving the task.
    pub project_id: Option<String>,
    /// Archive or restore the task. Archiving clears its pin.
    pub archived: Option<bool>,
}
impl LocalEdits {
    pub fn needs_receipt(&self) -> bool {
        self.description_edit.is_some()
            || self.subtask_edits.is_some()
            || self.criterion_edits.is_some()
            || self.dependency_edits.is_some()
            || self.tags_add.is_some()
            || self.tags_remove.is_some()
    }
}
#[derive(Debug, Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DescriptionAction {
    Append,
    Prepend,
    Replace,
    Delete,
}
#[derive(Debug, Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(transform = description_edit_contract)]
pub struct DescriptionEdit {
    pub action: DescriptionAction,
    #[schemars(extend("description" = format!("Insert or replacement text up to {MAX_DESCRIPTION_EDIT_BYTES} UTF-8 bytes. Omission acts as empty text.")))]
    pub text: Option<String>,
    /// Required for replace/delete. Exact old text must occur once, counting overlapping occurrences.
    pub old: Option<String>,
}
fn description_edit_contract(schema: &mut schemars::Schema) {
    schema.insert("if".into(), json!({"properties":{"action":{"enum":[DescriptionAction::Replace, DescriptionAction::Delete]}}}));
    schema.insert(
        "then".into(),
        present("old", json!({"type":"string", "minLength":1})),
    );
}
#[derive(Debug, Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ItemAction {
    Add,
    Rename,
    SetCompleted,
    Remove,
}
#[derive(Debug, Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(transform = item_edit_contract)]
pub struct ItemEdit {
    pub action: ItemAction,
    /// Required beyond add. Use an existing item ID for rename, set_completed or remove.
    pub item_id: Option<String>,
    /// Nonblank title required for add and rename.
    pub title: Option<String>,
    /// Required for set_completed. Defaults to false for a new item.
    pub completed: Option<bool>,
}
fn item_edit_contract(schema: &mut schemars::Schema) {
    schema.insert(
        "allOf".into(),
        json!([
            {"if":{"properties":{"action":{"const":ItemAction::Add}}},
             "else":present("item_id", json!({"type":"string"}))},
            {"if":{"properties":{"action":{"enum":[ItemAction::Add, ItemAction::Rename]}}},
             "then":present("title", json!({"type":"string", "minLength":1}))},
            {"if":{"properties":{"action":{"const":ItemAction::SetCompleted}}},
             "then":present("completed", json!({"type":"boolean"}))}
        ]),
    );
}
#[derive(Debug, Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DependencyAction {
    Add,
    Replace,
    Remove,
}
#[derive(Debug, Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(transform = dependency_edit_contract)]
pub struct DependencyEdit {
    pub action: DependencyAction,
    /// Required for replace and remove. Identifies exactly one existing dependency by text.
    pub old: Option<String>,
    /// Nonblank dependency text required for add and replace.
    pub text: Option<String>,
}
fn dependency_edit_contract(schema: &mut schemars::Schema) {
    schema.insert("allOf".into(), json!([
        {"if":{"properties":{"action":{"enum":[DependencyAction::Replace, DependencyAction::Remove]}}},
         "then":present("old", json!({"type":"string"}))},
        {"if":{"properties":{"action":{"enum":[DependencyAction::Add, DependencyAction::Replace]}}},
         "then":present("text", json!({"type":"string", "minLength":1}))}
    ]));
}

#[derive(Debug, Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[schemars(extend("anyOf" = [
    present("name", json!({"type":"string", "minLength":1})),
    present("color", json!({"type":"string", "minLength":1}))
]))]
pub struct ProjectEdit {
    pub project_id: String,
    /// Nonblank unique project name if changing it. Supply name or color.
    pub name: Option<String>,
    /// #RGB or #RRGGBB if changing the color. Supply name or color.
    pub color: Option<String>,
}
#[derive(Debug, Deserialize, Serialize, schemars::JsonSchema)]
#[schemars(transform = batch_contract)]
pub struct BatchInput {
    #[schemars(extend("description" = retry_key_description("Required retry key for the entire batch.")))]
    pub request_id: String,
    /// Required for a batch containing projects. If supplied, must match the current workspace version.
    #[schemars(range(max = MAX_SAFE_INTEGER))]
    pub expected_workspace_version: Option<u64>,
    /// Explicit versioned edits with distinct task IDs. Provide at least one task or project edit.
    #[serde(default)]
    #[schemars(length(max = MAX_BATCH_TASKS))]
    pub tasks: Vec<UpdateTaskInput>,
    /// Explicit project edits with distinct project IDs. Provide at least one task or project edit.
    #[serde(default)]
    #[schemars(length(max = MAX_BATCH_PROJECTS))]
    pub projects: Vec<ProjectEdit>,
}

fn batch_contract(schema: &mut schemars::Schema) {
    let projects = present("projects", json!({"minItems":1}));
    schema.insert(
        "anyOf".into(),
        json!([present("tasks", json!({"minItems":1})), projects]),
    );
    schema.insert("if".into(), projects);
    schema.insert(
        "then".into(),
        present("expected_workspace_version", json!({"type":"integer"})),
    );
}

fn non_null(field: &str) -> serde_json::Value {
    present(field, json!({"not":{"type":"null"}}))
}

pub(crate) fn task_edit_contract(schema: &mut schemars::Schema) {
    let replacements = [
        ("description", "description_edit"),
        ("subtasks", "subtask_edits"),
        ("acceptance_criteria", "criterion_edits"),
        ("dependencies", "dependency_edits"),
        ("tags", "tags_add"),
        ("tags", "tags_remove"),
    ];
    schema.insert(
        "allOf".into(),
        json!(replacements
            .map(|(whole, edits)| { json!({"not":{"allOf":[non_null(whole), non_null(edits)]}}) })),
    );
    let whole_fields = [
        "title",
        "description",
        "status",
        "priority",
        "due_date",
        "tags",
        "subtasks",
        "acceptance_criteria",
        "dependencies",
        "project_id",
        "archived",
    ];
    schema.insert(
        "anyOf".into(),
        json!(whole_fields
            .into_iter()
            .chain(LOCAL_RETRY_FIELDS.iter().copied())
            .map(non_null)
            .collect::<Vec<_>>()),
    );
}

pub(crate) fn standalone_update_schema() -> Arc<rmcp::model::JsonObject> {
    let mut root = rmcp::handler::server::common::schema_for_input::<UpdateTaskInput>()
        .expect("task input schema");
    let schema = Arc::make_mut(&mut root);
    schema.insert("if".into(), json!({"anyOf":LOCAL_RETRY_FIELDS.iter().map(|field| non_null(field)).collect::<Vec<_>>() }));
    schema.insert(
        "then".into(),
        present("request_id", json!({"type":"string", "minLength":1})),
    );
    root
}

fn required_text(value: Option<&str>) -> Result<String, String> {
    let v = value.unwrap_or("").trim();
    if v.is_empty() {
        Err("nonempty text is required".into())
    } else {
        Ok(v.into())
    }
}
fn unique_occurrence(text: &str, old: &str) -> Result<(), String> {
    if old.is_empty() {
        return Err("old text must not be empty".into());
    }
    // Count overlapping matches too: replacing 'aa' in 'aaa' is ambiguous.
    if text
        .char_indices()
        .filter(|(i, _)| text[*i..].starts_with(old))
        .take(2)
        .count()
        != 1
    {
        return Err("old text must match exactly once (zero or multiple matches rejected)".into());
    }
    Ok(())
}
fn edit_description(current: &str, edit: &DescriptionEdit) -> Result<String, String> {
    let text = edit.text.as_deref().unwrap_or("");
    if text.len() > MAX_DESCRIPTION_EDIT_BYTES {
        return Err("description edit text exceeds 64 KiB".into());
    }
    match edit.action {
        DescriptionAction::Append => Ok(format!("{current}{text}")),
        DescriptionAction::Prepend => Ok(format!("{text}{current}")),
        DescriptionAction::Replace | DescriptionAction::Delete => {
            let old = edit.old.as_deref().ok_or("old text is required")?;
            unique_occurrence(current, old)?;
            Ok(current.replacen(
                old,
                if matches!(edit.action, DescriptionAction::Delete) {
                    ""
                } else {
                    text
                },
                1,
            ))
        }
    }
}
fn item_edits(
    items: &mut Vec<Subtask>,
    edits: &[ItemEdit],
) -> Result<Vec<serde_json::Value>, String> {
    if edits.len() > MAX_CHECKLIST_EDITS {
        return Err(format!(
            "at most {MAX_CHECKLIST_EDITS} checklist edits per list"
        ));
    }
    let mut result = Vec::new();
    for edit in edits {
        let id = if matches!(edit.action, ItemAction::Add) {
            edit.item_id
                .clone()
                .unwrap_or_else(|| Uuid::new_v4().to_string())
        } else {
            edit.item_id.clone().ok_or("item_id is required")?
        };
        if matches!(edit.action, ItemAction::Add) {
            if items.iter().any(|s| s.id == id) {
                return Err("checklist item id already exists".into());
            }
            items.push(Subtask {
                id: id.clone(),
                title: required_text(edit.title.as_deref())?,
                completed: edit.completed.unwrap_or(false),
            });
        } else {
            let index = items
                .iter()
                .position(|s| s.id == id)
                .ok_or("checklist item id not found; re-read latest items")?;
            match edit.action {
                ItemAction::Rename => items[index].title = required_text(edit.title.as_deref())?,
                ItemAction::SetCompleted => {
                    items[index].completed = edit.completed.ok_or("completed is required")?
                }
                ItemAction::Remove => {
                    items.remove(index);
                }
                ItemAction::Add => unreachable!(),
            }
        }
        result.push(json!({"itemId":id,"action":edit.action}));
    }
    Ok(result)
}
fn activity_changes(old: &Task, new: &Task, projects: &[Project]) -> Vec<task_core::UpdateChange> {
    use task_core::UpdateChange;
    fn values(field: &str, before: &str, after: &str) -> UpdateChange {
        let changed = before != after;
        UpdateChange {
            field: field.into(),
            before: changed.then(|| before.chars().take(60).collect()),
            after: changed.then(|| after.chars().take(60).collect()),
        }
    }
    let status = |v: &TaskStatus| match v {
        TaskStatus::Todo => "待开始",
        TaskStatus::InProgress => "进行中",
        TaskStatus::Blocked => "已阻塞",
        TaskStatus::Done => "已完成",
    };
    let priority = |v: &Priority| match v {
        Priority::High => "高",
        Priority::Medium => "中",
        Priority::Low => "低",
    };
    let project = |id: &str| {
        projects
            .iter()
            .find(|p| p.id == id)
            .map_or("原项目", |p| p.name.as_str())
    };
    fn date(v: &str) -> &str {
        if v == "9999-12-31" {
            "未安排"
        } else {
            v
        }
    }
    let mut changes = Vec::new();
    if old.status != new.status {
        changes.push(values("状态", status(&old.status), status(&new.status)));
    }
    if old.priority != new.priority {
        changes.push(values(
            "优先级",
            priority(&old.priority),
            priority(&new.priority),
        ));
    }
    if old.due_date != new.due_date {
        changes.push(values("截止日", date(&old.due_date), date(&new.due_date)));
    }
    if old.project_id != new.project_id {
        changes.push(values(
            "项目",
            project(&old.project_id),
            project(&new.project_id),
        ));
    }
    if old.archived != new.archived {
        let label = |archived| if archived { "已归档" } else { "未归档" };
        changes.push(values("归档", label(old.archived), label(new.archived)));
    }
    if old.subtasks != new.subtasks {
        let progress = |t: &Task| {
            format!(
                "{}/{}",
                t.subtasks.iter().filter(|s| s.completed).count(),
                t.subtasks.len()
            )
        };
        changes.push(values("子任务", &progress(old), &progress(new)));
    }
    if old.acceptance_criteria != new.acceptance_criteria {
        let progress = |t: &Task| {
            format!(
                "{}/{}",
                t.acceptance_criteria.iter().filter(|s| s.completed).count(),
                t.acceptance_criteria.len()
            )
        };
        changes.push(values("验收标准", &progress(old), &progress(new)));
    }
    // Record which free-text sections changed without retaining deleted text.
    for (changed, field) in [
        (old.title != new.title, "标题"),
        (old.description != new.description, "描述"),
        (old.dependencies != new.dependencies, "依赖"),
        (old.tags != new.tags, "标签"),
    ] {
        if changed {
            changes.push(values(field, "", ""));
        }
    }
    changes
}

pub fn apply(
    workspace: &mut Workspace,
    input: &UpdateTaskInput,
    client: AiClient,
) -> Result<serde_json::Value, String> {
    if input.expected_version > MAX_SAFE_INTEGER {
        return Err("expected_version exceeds exact integer range".into());
    }
    if let Some(project) = &input.edits.project_id {
        if !workspace.projects.iter().any(|p| p.id == *project) {
            return Err("destination project_id not found".into());
        }
    }
    let task = workspace
        .tasks
        .iter_mut()
        .find(|t| t.id == input.task_id)
        .ok_or("task_id not found")?;
    if task.version != input.expected_version {
        return Err(serde_json::to_string(&json!({"code":"version_conflict","taskId":task.id,"expectedVersion":input.expected_version,"currentVersion":task.version,"message":"re-read required fields and preserve newer user changes"})).unwrap());
    }
    let old = task.clone();
    let mut changed = false;
    let mut items = json!({});
    if let Some(status) = input.status {
        let status: TaskStatus = status.into();
        if old.status == TaskStatus::Done
            && status != TaskStatus::Done
            && !input.allow_reopen_completed.unwrap_or(false)
        {
            return Err(
                "completed task requires explicit user reopen and allow_reopen_completed=true"
                    .into(),
            );
        }
        task.status = status;
        changed = true;
    }
    if let Some(title) = &input.title {
        task.title = required_text(Some(title))?;
        changed = true;
    }
    if input.description.is_some() && input.edits.description_edit.is_some() {
        return Err("description and description_edit are mutually exclusive".into());
    }
    if let Some(description) = &input.description {
        task.description = description.clone();
        changed = true;
    }
    if let Some(edit) = &input.edits.description_edit {
        task.description = edit_description(&task.description, edit)?;
        changed = true;
    }
    if let Some(priority) = input.priority {
        task.priority = priority.into();
        changed = true;
    }
    if let Some(due) = &input.due_date {
        task.due_date = normalize_due_date(Some(due))?;
        task.due_label = due_label(&task.due_date);
        changed = true;
    }
    if input.tags.is_some() && (input.edits.tags_add.is_some() || input.edits.tags_remove.is_some())
    {
        return Err("tags replacement and tag edits are mutually exclusive".into());
    }
    if let Some(tags) = &input.tags {
        task.tags = tags.clone();
        changed = true;
    }
    if let Some(tags) = &input.edits.tags_remove {
        task.tags.retain(|t| !tags.contains(t));
        changed = true;
    }
    if let Some(tags) = &input.edits.tags_add {
        for t in tags {
            let t = required_text(Some(t))?;
            if !task.tags.contains(&t) {
                task.tags.push(t);
            }
        }
        changed = true;
    }
    if input.subtasks.is_some() && input.edits.subtask_edits.is_some() {
        return Err("subtasks replacement and edits are mutually exclusive".into());
    }
    if input.acceptance_criteria.is_some() && input.edits.criterion_edits.is_some() {
        return Err("criteria replacement and edits are mutually exclusive".into());
    }
    if let Some(subtasks) = &input.subtasks {
        task.subtasks = make_subtasks(subtasks.clone());
        changed = true;
    }
    if let Some(criteria) = &input.acceptance_criteria {
        task.acceptance_criteria = make_acceptance_criteria(criteria.clone());
        changed = true;
    }
    if let Some(edits) = &input.edits.subtask_edits {
        items["subtasks"] = json!(item_edits(&mut task.subtasks, edits)?);
        changed = true;
    }
    if let Some(edits) = &input.edits.criterion_edits {
        let mut converted = task
            .acceptance_criteria
            .iter()
            .map(|c| Subtask {
                id: c.id.clone(),
                title: c.title.clone(),
                completed: c.completed,
            })
            .collect();
        items["acceptanceCriteria"] = json!(item_edits(&mut converted, edits)?);
        task.acceptance_criteria = converted
            .into_iter()
            .map(|c| AcceptanceCriterion {
                id: c.id,
                title: c.title,
                completed: c.completed,
            })
            .collect();
        changed = true;
    }
    if input.dependencies.is_some() && input.edits.dependency_edits.is_some() {
        return Err("dependencies replacement and edits are mutually exclusive".into());
    }
    if let Some(dependencies) = &input.dependencies {
        task.dependencies = dependencies.clone();
        changed = true;
    }
    if let Some(edits) = &input.edits.dependency_edits {
        if edits.len() > MAX_DEPENDENCY_EDITS {
            return Err(format!("at most {MAX_DEPENDENCY_EDITS} dependency edits"));
        }
        for edit in edits {
            match edit.action {
                DependencyAction::Add => {
                    task.dependencies.push(required_text(edit.text.as_deref())?)
                }
                DependencyAction::Remove | DependencyAction::Replace => {
                    let old = edit.old.as_deref().ok_or("dependency old text required")?;
                    let indexes: Vec<_> = task
                        .dependencies
                        .iter()
                        .enumerate()
                        .filter(|(_, t)| t.as_str() == old)
                        .map(|(i, _)| i)
                        .collect();
                    if indexes.len() != 1 {
                        return Err("dependency old text must identify exactly one item".into());
                    }
                    if matches!(edit.action, DependencyAction::Remove) {
                        task.dependencies.remove(indexes[0]);
                    } else {
                        task.dependencies[indexes[0]] = required_text(edit.text.as_deref())?;
                    }
                }
            }
        }
        changed = true;
    }
    if let Some(project) = &input.edits.project_id {
        task.project_id = project.clone();
        changed = true;
    }
    if let Some(archived) = input.edits.archived {
        task.archived = archived;
        if archived {
            task.pinned = false;
        }
        changed = true;
    }
    if !changed {
        return Err("No task fields were provided to update".into());
    }
    if task.same_content(&old) {
        return Ok(json!({"id":task.id,"version":task.version,"changedItems":items}));
    }
    if task.status == TaskStatus::Done
        && (old.status != TaskStatus::Done || input.acceptance_criteria.is_some())
        && task.acceptance_criteria.iter().any(|c| !c.completed)
    {
        return Err(
            "A task cannot be completed until all acceptance criteria are confirmed".into(),
        );
    }
    task.completed_at = if task.status != TaskStatus::Done {
        None
    } else if old.status == TaskStatus::Done {
        old.completed_at.clone()
    } else {
        Some(chrono::Utc::now().to_rfc3339())
    };
    task.version = task
        .version
        .checked_add(1)
        .filter(|v| *v <= MAX_SAFE_INTEGER)
        .ok_or("task version limit reached")?;
    let activity_id = Uuid::new_v4().to_string();
    workspace.ai_updates.push(task_core::AiUpdate::for_event(
        &task.id,
        &activity_id,
        activity_changes(&old, task, &workspace.projects),
    ));
    task.push_activity(ActivityItem {
        id: activity_id,
        action: format!("{} 更新任务", client.label()),
        actor: client.actor().into(),
        at: chrono::Utc::now().to_rfc3339(),
    });
    Ok(json!({"id":task.id,"version":task.version,"changedItems":items}))
}

pub fn batch(
    workspace: &mut Workspace,
    input: &BatchInput,
    client: AiClient,
) -> Result<serde_json::Value, String> {
    if input.tasks.len() > MAX_BATCH_TASKS
        || input.projects.len() > MAX_BATCH_PROJECTS
        || (input.tasks.is_empty() && input.projects.is_empty())
    {
        return Err(format!(
            "batch requires 1..{MAX_BATCH_TASKS} tasks and/or 1..{MAX_BATCH_PROJECTS} projects"
        ));
    }
    if !input.projects.is_empty() && input.expected_workspace_version.is_none() {
        return Err("workspace_version_conflict: expected_workspace_version is required for project edits; read workspace_info".into());
    }
    if input
        .expected_workspace_version
        .is_some_and(|v| v != workspace.version)
    {
        return Err("workspace_version_conflict: re-read workspace version".into());
    }
    let mut ids = HashSet::new();
    let mut tasks = Vec::new();
    for edit in &input.tasks {
        if !ids.insert(edit.task_id.clone()) {
            return Err("duplicate task id in batch".into());
        }
        tasks.push(apply(workspace, edit, client)?);
    }
    ids.clear();
    let mut projects = Vec::new();
    for edit in &input.projects {
        if !ids.insert(edit.project_id.clone()) {
            return Err("duplicate project id in batch".into());
        }
        if let Some(name) = &edit.name {
            let name = required_text(Some(name))?;
            if workspace.projects.iter().any(|p| {
                p.id != edit.project_id && query::normalized(&p.name) == query::normalized(&name)
            }) {
                return Err("project name is ambiguous or already exists".into());
            }
        }
        let project = workspace
            .projects
            .iter_mut()
            .find(|p| p.id == edit.project_id)
            .ok_or("project_id not found")?;
        if edit.name.is_none() && edit.color.is_none() {
            return Err("project patch is empty".into());
        }
        if let Some(name) = &edit.name {
            project.name = required_text(Some(name))?;
        }
        if let Some(color) = &edit.color {
            let c = color.trim();
            if !c.starts_with('#')
                || ![4, 7].contains(&c.len())
                || !c[1..].chars().all(|c| c.is_ascii_hexdigit())
            {
                return Err("project color must be #RGB or #RRGGBB".into());
            }
            project.color = c.to_ascii_lowercase();
        }
        projects.push(json!({"id":project.id,"updated":true}));
    }
    workspace.version = workspace
        .version
        .checked_add(1)
        .filter(|v| *v <= MAX_SAFE_INTEGER)
        .ok_or("workspace version limit reached")?;
    Ok(json!({"atomic":true,"tasks":tasks,"projects":projects}))
}
