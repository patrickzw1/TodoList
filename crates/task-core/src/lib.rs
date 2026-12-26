use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub const MAX_TASK_ACTIVITY_ITEMS: usize = 100;
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub color: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Todo,
    InProgress,
    Blocked,
    Done,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Priority {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Subtask {
    pub id: String,
    pub title: String,
    pub completed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptanceCriterion {
    pub id: String,
    pub title: String,
    pub completed: bool,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum StoredAcceptanceCriterion {
    Text(String),
    Detailed(AcceptanceCriterion),
}

fn deserialize_acceptance_criteria<'de, D>(
    deserializer: D,
) -> Result<Vec<AcceptanceCriterion>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let stored = Vec::<StoredAcceptanceCriterion>::deserialize(deserializer)?;
    Ok(stored
        .into_iter()
        .enumerate()
        .map(|(index, criterion)| match criterion {
            StoredAcceptanceCriterion::Text(title) => AcceptanceCriterion {
                id: format!("legacy-criterion-{index}"),
                title,
                completed: false,
            },
            StoredAcceptanceCriterion::Detailed(criterion) => criterion,
        })
        .collect())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityItem {
    pub id: String,
    pub action: String,
    pub actor: String,
    pub at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedFile {
    pub id: String,
    pub original_name: String,
    pub media_type: String,
    pub size: u64,
    pub storage_key: String,
    pub added_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskColorMark {
    Coral,
    Sky,
    Amber,
    Forest,
    Violet,
    Slate,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub description: String,
    pub status: TaskStatus,
    #[serde(default)]
    pub completed_at: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    pub priority: Priority,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color_mark: Option<TaskColorMark>,
    pub due_label: String,
    pub due_date: String,
    pub tags: Vec<String>,
    pub source: String,
    #[serde(default)]
    pub archived: bool,
    pub pinned: bool,
    pub version: u64,
    pub subtasks: Vec<Subtask>,
    #[serde(default, deserialize_with = "deserialize_acceptance_criteria")]
    pub acceptance_criteria: Vec<AcceptanceCriterion>,
    #[serde(default)]
    pub attachments: Vec<ManagedFile>,
    #[serde(default)]
    pub images: Vec<ManagedFile>,
    pub dependencies: Vec<String>,
    pub activity: Vec<ActivityItem>,
}

impl Task {
    pub fn same_content(&self, other: &Self) -> bool {
        let content = |task: &Self| {
            let mut task = task.clone();
            task.version = 0;
            task.activity.clear();
            task.created_at = None;
            task.updated_at = None;
            task.completed_at = None;
            task
        };
        content(self) == content(other)
    }

    /// Recover only named write events. A retained event is never implicitly a creation.
    pub fn backfill_audit_times(&mut self) {
        let creation = |action: &str| {
            matches!(
                action,
                "创建任务"
                    | "Codex 创建任务"
                    | "Claude Code 创建任务"
                    | "DeepSeek Harness 创建任务"
                    | "AI 创建任务"
            )
        };
        let timestamp = |item: &ActivityItem| {
            chrono::DateTime::parse_from_rfc3339(&item.at)
                .ok()
                .map(|time| time.to_rfc3339())
        };
        let file_event = |action: &str| {
            ["Codex", "Claude Code", "DeepSeek Harness", "AI"]
                .iter()
                .any(|client| {
                    action
                        .strip_prefix(&format!("{client} "))
                        .is_some_and(|action| {
                            matches!(action, "添加附件" | "添加图片" | "移除托管文件关联")
                        })
                })
        };
        if self.created_at.is_none() {
            self.created_at = self
                .activity
                .iter()
                .find(|item| creation(&item.action) && timestamp(item).is_some())
                .and_then(timestamp);
        }
        if self.updated_at.is_none() {
            self.updated_at = self
                .activity
                .last()
                .filter(|item| {
                    creation(&item.action)
                        || file_event(&item.action)
                        || matches!(
                            item.action.as_str(),
                            "编辑任务"
                                | "更新子任务"
                                | "更新验收标准"
                                | "置顶到桌面"
                                | "取消桌面置顶"
                                | "设置颜色标注"
                                | "清除颜色标注"
                                | "归档任务"
                                | "恢复归档任务"
                                | "批量归档任务"
                                | "项目删除前转移任务"
                                | "添加图片"
                                | "添加附件"
                                | "移除图片"
                                | "移除附件"
                                | "完成任务"
                                | "重新打开任务"
                                | "取消验收并重新打开任务"
                                | "状态更新为待开始"
                                | "状态更新为进行中"
                                | "状态更新为已阻塞"
                                | "状态更新为已完成"
                                | "从便签完成任务"
                                | "Codex 更新任务"
                                | "Claude Code 更新任务"
                                | "DeepSeek Harness 更新任务"
                                | "AI 更新任务"
                        )
                })
                .and_then(timestamp);
        }
    }
    /// Only an explicit completion event with an offset can date a legacy
    /// completed task. An unknown event may hide a later status cycle.
    pub fn backfill_completed_at(&mut self) {
        if self.status != TaskStatus::Done {
            self.completed_at = None;
            return;
        }
        if self.completed_at.is_some() {
            return;
        }
        for item in self.activity.iter().rev() {
            match item.action.as_str() {
                "完成任务" | "状态更新为已完成" | "从便签完成任务" => {
                    self.completed_at = chrono::DateTime::parse_from_rfc3339(&item.at)
                        .ok()
                        .map(|time| time.to_rfc3339());
                    return;
                }
                "创建任务"
                | "更新子任务"
                | "更新验收标准"
                | "置顶到桌面"
                | "取消桌面置顶"
                | "设置颜色标注"
                | "清除颜色标注"
                | "归档任务"
                | "恢复归档任务"
                | "批量归档任务"
                | "项目删除前转移任务"
                | "添加图片"
                | "添加附件"
                | "移除图片"
                | "移除附件" => {}
                _ => return,
            }
        }
    }

    pub fn push_activity(&mut self, item: ActivityItem) {
        self.activity.push(item);
        self.trim_activity();
    }

    pub fn trim_activity(&mut self) {
        if self.activity.len() > MAX_TASK_ACTIVITY_ITEMS {
            self.activity
                .drain(..self.activity.len() - MAX_TASK_ACTIVITY_ITEMS);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanEntry {
    pub task_id: String,
    pub date: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateChange {
    pub field: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
}

/// The activity itself stays on the task. Reading it only changes workspace metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiUpdate {
    pub task_id: String,
    pub activity_id: String,
    pub unread: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changes: Vec<UpdateChange>,
}

impl PlanEntry {
    fn is_active(&self, tasks: &HashMap<&str, &Task>) -> bool {
        tasks
            .get(self.task_id.as_str())
            .is_some_and(|t| !t.archived)
    }
}

impl AiUpdate {
    fn is_retained(&self, tasks: &HashMap<&str, &Task>) -> bool {
        tasks.get(self.task_id.as_str()).is_some_and(|task| {
            task.activity.iter().any(|event| {
                event.id == self.activity_id
                    && matches!(
                        event.actor.as_str(),
                        "ai" | "codex" | "claude_code" | "deepseek_harness"
                    )
            })
        })
    }

    pub fn for_event(task_id: &str, activity_id: &str, changes: Vec<UpdateChange>) -> Self {
        Self {
            task_id: task_id.to_owned(),
            activity_id: activity_id.to_owned(),
            unread: true,
            changes,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub version: u64,
    pub projects: Vec<Project>,
    pub tasks: Vec<Task>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sticky_task_order: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub daily_plan: Vec<PlanEntry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ai_updates: Vec<AiUpdate>,
}

impl Workspace {
    fn reconcile_daily_state(&mut self) {
        if self.daily_plan.is_empty() && self.ai_updates.is_empty() {
            return;
        }
        let tasks: HashMap<_, _> = self.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
        self.daily_plan.retain(|entry| entry.is_active(&tasks));
        self.ai_updates.retain(|row| row.is_retained(&tasks));
    }

    pub fn validate_daily_state(&self) -> Result<(), String> {
        if self.daily_plan.is_empty() && self.ai_updates.is_empty() {
            return Ok(());
        }
        let tasks: HashMap<_, _> = self.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
        let mut plans = HashSet::new();
        for entry in &self.daily_plan {
            let valid_date = chrono::NaiveDate::parse_from_str(&entry.date, "%Y-%m-%d")
                .is_ok_and(|date| date.to_string() == entry.date);
            if !valid_date
                || entry.date.len() != 10
                || entry.date.starts_with("0000")
                || entry.date == "9999-12-31"
                || !plans.insert(&entry.task_id)
                || !entry.is_active(&tasks)
            {
                return Err("Invalid daily plan entry".into());
            }
        }
        let mut updates = HashSet::new();
        for row in &self.ai_updates {
            if !updates.insert((&row.task_id, &row.activity_id)) || !row.is_retained(&tasks) {
                return Err("Invalid AI update reference".into());
            }
        }
        Ok(())
    }

    /// Keep pinned tasks in their saved note order, then append new pins in
    /// snapshot order. Legacy workspaces start with an empty saved order.
    pub fn reconcile_sticky_task_order(&mut self) {
        let mut pinned: HashSet<_> = self
            .tasks
            .iter()
            .filter(|task| task.pinned && !task.archived)
            .map(|task| task.id.as_str())
            .collect();
        self.sticky_task_order
            .retain(|id| pinned.remove(id.as_str()));
        self.sticky_task_order.extend(
            self.tasks
                .iter()
                .filter(|task| pinned.remove(task.id.as_str()))
                .map(|task| task.id.clone()),
        );
    }

    /// Reorder one complete project/archive group while leaving every other
    /// task in its existing slot. Task contents and task versions are untouched.
    pub fn reorder_tasks(
        &mut self,
        project_id: &str,
        archived: bool,
        ordered_task_ids: &[String],
    ) -> Result<bool, String> {
        if !self.projects.iter().any(|project| project.id == project_id) {
            return Err(format!("Project '{project_id}' was not found"));
        }
        let ordered_set: HashSet<_> = ordered_task_ids.iter().map(String::as_str).collect();
        if ordered_set.len() != ordered_task_ids.len() {
            return Err("task_ids contains duplicate task ids".to_string());
        }
        for task_id in ordered_task_ids {
            let task = self
                .tasks
                .iter()
                .find(|task| task.id == *task_id)
                .ok_or_else(|| format!("Task '{task_id}' was not found"))?;
            if task.project_id != project_id {
                return Err(format!("Task '{task_id}' belongs to a different project"));
            }
            if task.archived != archived {
                return Err(format!("Task '{task_id}' has a different archived state"));
            }
        }

        let current_order: Vec<_> = self
            .tasks
            .iter()
            .filter(|task| task.project_id == project_id && task.archived == archived)
            .map(|task| task.id.clone())
            .collect();
        if current_order.len() != ordered_task_ids.len()
            || current_order
                .iter()
                .any(|task_id| !ordered_set.contains(task_id.as_str()))
        {
            return Err("task_ids must contain every task in the requested project and archived state exactly once".to_string());
        }
        if current_order == ordered_task_ids {
            return Ok(false);
        }

        let next_workspace_version = self
            .version
            .checked_add(1)
            .filter(|version| *version <= MAX_SAFE_INTEGER)
            .ok_or_else(|| "Workspace version limit reached; cannot reorder tasks".to_string())?;

        let tasks_by_id: HashMap<_, _> = self
            .tasks
            .iter()
            .filter(|task| task.project_id == project_id && task.archived == archived)
            .map(|task| (task.id.clone(), task.clone()))
            .collect();
        let mut ordered = ordered_task_ids.iter();
        for task in &mut self.tasks {
            if task.project_id == project_id && task.archived == archived {
                let task_id = ordered.next().expect("validated order length");
                *task = tasks_by_id.get(task_id).expect("validated task id").clone();
            }
        }
        self.version = next_workspace_version;
        Ok(true)
    }

    pub fn validate_completion_changes(&self, previous: &Workspace) -> Result<(), String> {
        for task in &self.tasks {
            if task.status != TaskStatus::Done {
                continue;
            }
            let old = previous.tasks.iter().find(|old| old.id == task.id);
            for criterion in task
                .acceptance_criteria
                .iter()
                .filter(|item| !item.completed)
            {
                // Keep legacy done tasks usable, but never add an unconfirmed
                // requirement or newly complete a task with pending criteria.
                let unchanged_legacy = old.is_some_and(|old| {
                    old.status == TaskStatus::Done
                        && old.acceptance_criteria.iter().any(|item| {
                            item.id == criterion.id
                                && item.title == criterion.title
                                && !item.completed
                        })
                });
                if !unchanged_legacy {
                    return Err(format!(
                        "任务“{}”尚有未确认的验收标准，请逐项确认后再完成",
                        task.title
                    ));
                }
            }
        }
        Ok(())
    }

    pub fn trim_activity(&mut self) {
        for task in &mut self.tasks {
            task.trim_activity();
        }
        self.reconcile_daily_state();
    }

    pub fn backfill_completed_at(&mut self) {
        for task in &mut self.tasks {
            task.backfill_completed_at();
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        self.validate_daily_state()?;
        for task in &self.tasks {
            for (name, timestamp) in [
                ("createdAt", &task.created_at),
                ("updatedAt", &task.updated_at),
            ] {
                if timestamp
                    .as_ref()
                    .is_some_and(|value| chrono::DateTime::parse_from_rfc3339(value).is_err())
                {
                    return Err(format!("task {} has an invalid {name}", task.id));
                }
            }
            if task
                .completed_at
                .as_ref()
                .is_some_and(|value| chrono::DateTime::parse_from_rfc3339(value).is_err())
            {
                return Err(format!("task {} has an invalid completedAt", task.id));
            }
            if !self
                .projects
                .iter()
                .any(|project| project.id == task.project_id)
            {
                return Err(format!("task {} references an unknown project", task.id));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_tasks_that_reference_missing_projects() {
        let workspace = Workspace {
            sticky_task_order: vec![],
            daily_plan: vec![],
            ai_updates: vec![],
            version: 1,
            projects: vec![],
            tasks: vec![Task {
                id: "task-1".into(),
                project_id: "missing".into(),
                title: "Task".into(),
                description: String::new(),
                status: TaskStatus::Todo,
                completed_at: None,
                created_at: None,
                updated_at: None,
                priority: Priority::Medium,
                color_mark: None,
                due_label: "Today".into(),
                due_date: "2026-09-01".into(),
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
                activity: vec![],
            }],
        };

        assert!(workspace.validate().is_err());
    }

    #[test]
    fn reads_legacy_acceptance_text_and_missing_archive_flag() {
        let workspace: Workspace = serde_json::from_str(
            r##"{
              "version": 1,
              "projects": [{"id":"project-1","name":"TodoList","color":"#1264f4"}],
              "tasks": [{
                "id":"task-1","projectId":"project-1","title":"Task","description":"",
                "status":"todo","priority":"medium","dueLabel":"Today","dueDate":"2026-09-01",
                "tags":[],"source":"user","pinned":false,"version":1,"subtasks":[],
                "acceptanceCriteria":["Legacy criterion"],"dependencies":[],"activity":[]
              }]
            }"##,
        )
        .expect("deserialize legacy workspace");

        assert!(!workspace.tasks[0].archived);
        assert_eq!(
            workspace.tasks[0].acceptance_criteria[0].title,
            "Legacy criterion"
        );
        assert!(!workspace.tasks[0].acceptance_criteria[0].completed);
        assert!(workspace.tasks[0].attachments.is_empty());
        assert!(workspace.tasks[0].images.is_empty());
    }

    #[test]
    fn task_activity_keeps_only_the_newest_items() {
        let mut task = Task {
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
            activity: vec![],
        };
        for index in 0..(MAX_TASK_ACTIVITY_ITEMS + 5) {
            task.push_activity(ActivityItem {
                id: index.to_string(),
                action: "edit".into(),
                actor: "user".into(),
                at: "now".into(),
            });
        }
        assert_eq!(task.activity.len(), MAX_TASK_ACTIVITY_ITEMS);
        assert_eq!(task.activity[0].id, "5");
        assert_eq!(task.activity.last().unwrap().id, "104");
    }

    #[test]
    fn legacy_audit_times_require_explicit_offset_aware_events() {
        let mut task = task("t", "p", false);
        let event = |action: &str, at: &str| ActivityItem {
            id: action.into(),
            action: action.into(),
            actor: "user".into(),
            at: at.into(),
        };
        task.activity = vec![event("编辑任务", "2026-11-10T00:00:00Z")];
        task.backfill_audit_times();
        assert!(task.created_at.is_none());
        assert!(task.updated_at.is_some());
        task.updated_at = None;
        task.activity = vec![
            event("创建任务", "2026-11-01 10:00"),
            event("未知操作", "2026-11-11T00:00:00Z"),
        ];
        task.backfill_audit_times();
        assert!(task.created_at.is_none());
        assert!(task.updated_at.is_none());
        task.activity = vec![event("Codex 创建任务", "2026-11-01T10:00:00+08:00")];
        task.backfill_audit_times();
        assert_eq!(task.created_at, task.updated_at);
        assert!(task.created_at.is_some());
    }

    fn task(id: &str, project_id: &str, archived: bool) -> Task {
        Task {
            id: id.into(),
            project_id: project_id.into(),
            title: id.into(),
            description: String::new(),
            status: TaskStatus::Todo,
            completed_at: None,
            created_at: None,
            updated_at: None,
            priority: Priority::Medium,
            color_mark: None,
            due_label: "Today".into(),
            due_date: "2026-09-07".into(),
            tags: vec![],
            source: "user".into(),
            archived,
            pinned: false,
            version: 1,
            subtasks: vec![],
            acceptance_criteria: vec![],
            attachments: vec![],
            images: vec![],
            dependencies: vec![],
            activity: vec![],
        }
    }

    #[test]
    fn daily_state_is_optional_validated_and_pruned_with_its_owners() {
        let mut workspace: Workspace = serde_json::from_value(serde_json::json!({
            "version": 1, "projects": [], "tasks": []
        }))
        .unwrap();
        assert!(workspace.daily_plan.is_empty() && workspace.ai_updates.is_empty());
        let mut item = task("t", "p", false);
        item.push_activity(ActivityItem {
            id: "event".into(),
            actor: "codex".into(),
            action: "Codex 更新任务".into(),
            at: "2026-12-26T10:00:00Z".into(),
        });
        workspace.tasks.push(item);
        workspace
            .ai_updates
            .push(AiUpdate::for_event("t", "event", vec![]));
        workspace.daily_plan.push(PlanEntry {
            task_id: "t".into(),
            date: "2024-02-29".into(),
        });
        assert!(workspace.validate_daily_state().is_ok());
        let json = serde_json::to_value(&workspace).unwrap();
        assert_eq!(json["aiUpdates"][0]["activityId"], "event");
        assert_eq!(json["dailyPlan"][0]["taskId"], "t");
        for date in ["2026-02-29", "2026-1-1", "9999-12-31", "0000-01-01"] {
            workspace.daily_plan[0].date = date.into();
            assert!(workspace.validate_daily_state().is_err(), "{date}");
        }
        workspace.daily_plan[0].date = "2026-12-26".into();
        workspace.daily_plan.push(workspace.daily_plan[0].clone());
        assert!(workspace.validate_daily_state().is_err());
        workspace.tasks[0].archived = true;
        workspace.trim_activity();
        assert!(workspace.daily_plan.is_empty());
        assert_eq!(workspace.ai_updates.len(), 1);
        workspace.tasks[0].activity.clear();
        assert!(workspace.validate_daily_state().is_err());
        workspace.trim_activity();
        assert!(workspace.ai_updates.is_empty());
    }

    #[test]
    fn reorders_only_the_requested_group_without_changing_task_versions() {
        let mut workspace = Workspace {
            sticky_task_order: vec![],
            daily_plan: vec![],
            ai_updates: vec![],
            version: 7,
            projects: vec![
                Project {
                    id: "p1".into(),
                    name: "One".into(),
                    color: "#111111".into(),
                },
                Project {
                    id: "p2".into(),
                    name: "Two".into(),
                    color: "#222222".into(),
                },
            ],
            tasks: vec![
                task("a", "p1", false),
                task("x", "p2", false),
                task("b", "p1", false),
                task("z", "p1", true),
                task("c", "p1", false),
            ],
        };

        assert!(workspace
            .reorder_tasks("p1", false, &["c".into(), "a".into(), "b".into()])
            .unwrap());
        assert_eq!(workspace.version, 8);
        assert_eq!(
            workspace
                .tasks
                .iter()
                .map(|task| task.id.as_str())
                .collect::<Vec<_>>(),
            vec!["c", "x", "a", "z", "b"]
        );
        assert!(workspace.tasks.iter().all(|task| task.version == 1));
        assert!(!workspace
            .reorder_tasks("p1", false, &["c".into(), "a".into(), "b".into()])
            .unwrap());
        assert_eq!(workspace.version, 8);
    }

    #[test]
    fn rejects_incomplete_duplicate_and_cross_group_orders_without_partial_changes() {
        let workspace = Workspace {
            sticky_task_order: vec![],
            daily_plan: vec![],
            ai_updates: vec![],
            version: 3,
            projects: vec![
                Project {
                    id: "p1".into(),
                    name: "One".into(),
                    color: "#111111".into(),
                },
                Project {
                    id: "p2".into(),
                    name: "Two".into(),
                    color: "#222222".into(),
                },
            ],
            tasks: vec![
                task("a", "p1", false),
                task("b", "p1", false),
                task("x", "p2", false),
                task("z", "p1", true),
            ],
        };
        for order in [
            vec!["a".into()],
            vec!["a".into(), "a".into()],
            vec!["a".into(), "x".into()],
            vec!["a".into(), "z".into()],
        ] {
            let mut candidate = workspace.clone();
            assert!(candidate.reorder_tasks("p1", false, &order).is_err());
            assert_eq!(candidate.version, workspace.version);
            assert_eq!(
                candidate
                    .tasks
                    .iter()
                    .map(|task| &task.id)
                    .collect::<Vec<_>>(),
                workspace
                    .tasks
                    .iter()
                    .map(|task| &task.id)
                    .collect::<Vec<_>>()
            );
        }
    }

    #[test]
    fn rejects_reorder_when_workspace_version_cannot_increment_safely() {
        let mut workspace = Workspace {
            sticky_task_order: vec![],
            daily_plan: vec![],
            ai_updates: vec![],
            version: MAX_SAFE_INTEGER,
            projects: vec![Project {
                id: "p1".into(),
                name: "One".into(),
                color: "#111111".into(),
            }],
            tasks: vec![task("a", "p1", false), task("b", "p1", false)],
        };
        assert!(workspace
            .reorder_tasks("p1", false, &["b".into(), "a".into()])
            .is_err());
        assert_eq!(
            workspace
                .tasks
                .iter()
                .map(|task| task.id.as_str())
                .collect::<Vec<_>>(),
            vec!["a", "b"]
        );
    }
    #[test]
    fn legacy_completion_requires_explicit_current_cycle_event_with_offset() {
        let mut task = task("t", "p", false);
        task.status = TaskStatus::Done;
        task.backfill_completed_at();
        assert_eq!(task.completed_at, None);
        task.activity.push(ActivityItem {
            id: "done".into(),
            action: "完成任务".into(),
            actor: "user".into(),
            at: "2026-10-20T14:12:34+08:00".into(),
        });
        task.backfill_completed_at();
        assert_eq!(
            task.completed_at.as_deref(),
            Some("2026-10-20T14:12:34+08:00")
        );
        task.completed_at = None;
        task.activity.push(ActivityItem {
            id: "edit".into(),
            action: "编辑任务".into(),
            actor: "user".into(),
            at: "2026-10-21T00:00:00Z".into(),
        });
        task.backfill_completed_at();
        assert_eq!(task.completed_at, None);
        task.activity.pop();
        task.activity[0].at = "2026-10-20 14:12".into();
        task.backfill_completed_at();
        assert_eq!(task.completed_at, None);
    }
}
/// Origin is selected by the local MCP launcher, never by tool input or clientInfo.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum AiClient {
    Codex,
    ClaudeCode,
    DeepSeekHarness,
    #[default]
    Unknown,
}

impl AiClient {
    pub fn from_argument(value: &str) -> Result<Self, String> {
        match value {
            "codex" => Ok(Self::Codex),
            "claude_code" => Ok(Self::ClaudeCode),
            "deepseek_harness" => Ok(Self::DeepSeekHarness),
            _ => Err("--client must be codex, claude_code, or deepseek_harness".into()),
        }
    }

    pub fn actor(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::ClaudeCode => "claude_code",
            Self::DeepSeekHarness => "deepseek_harness",
            Self::Unknown => "ai",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Codex => "Codex",
            Self::ClaudeCode => "Claude Code",
            Self::DeepSeekHarness => "DeepSeek Harness",
            Self::Unknown => "AI",
        }
    }

    // Keep the original Codex retry keys compatible with already persisted requests.
    pub fn operation(self, operation: &str) -> String {
        if self == Self::Codex {
            operation.into()
        } else {
            format!("{}:{operation}", self.actor())
        }
    }
}
