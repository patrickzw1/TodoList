import { taskWithUserActivity } from "./task-activity.ts";
import { checklistEditsOnLatest, type TaskEditorPatch } from "./task-checklists.ts";
import { visibleTasksForList, type TaskListFilter } from "./task-filtering.ts";
import type { TaskColorMark } from "./task-color-marks";
import type { ManagedFile, Project, Task, Workspace } from "./types";

function changedWorkspace(workspace: Workspace, tasks: Task[], projects = workspace.projects): Workspace {
  return { ...workspace, version: workspace.version + 1, projects, tasks };
}

export function getStickyTaskOrder(workspace: Workspace) {
  const pinned = new Set(workspace.tasks.filter((task) => task.pinned && !task.archived).map((task) => task.id));
  return [...(workspace.stickyTaskOrder ?? []), ...pinned].filter((taskId) => pinned.delete(taskId));
}

export function moveTaskRelative(order: string[], taskId: string, targetId: string, position: "before" | "after") {
  const from = order.indexOf(taskId);
  const target = order.indexOf(targetId);
  if (from === -1 || target === -1 || from === target) return order;
  const to = target + (position === "after" ? 1 : 0) - (from < target ? 1 : 0);
  if (from === to) return order;
  const next = [...order];
  next.splice(from, 1);
  next.splice(to, 0, taskId);
  return next;
}

export function moveStickyTask(workspace: Workspace, taskId: string, targetId: string, position: "before" | "after") {
  const order = getStickyTaskOrder(workspace);
  // Reapply only this move against the current pins when another window saves first.
  const stickyTaskOrder = moveTaskRelative(order, taskId, targetId, position);
  return stickyTaskOrder === order ? workspace : { ...workspace, version: workspace.version + 1, stickyTaskOrder };
}

export function setTaskColorMark(workspace: Workspace, taskId: string, colorMark: TaskColorMark | null) {
  const task = workspace.tasks.find((item) => item.id === taskId);
  if (!task || (task.colorMark ?? null) === colorMark) return workspace;
  return changedWorkspace(workspace, workspace.tasks.map((item) => item === task
    ? taskWithUserActivity(task, colorMark ? "设置颜色标注" : "清除颜色标注", { colorMark })
    : item));
}

export function setTaskPinned(workspace: Workspace, taskId: string, pinned: boolean) {
  const task = workspace.tasks.find((item) => item.id === taskId);
  if (!task || task.archived || task.pinned === pinned) return workspace;
  return changedWorkspace(workspace, workspace.tasks.map((item) => item === task
    ? taskWithUserActivity(task, pinned ? "置顶到桌面" : "取消桌面置顶", { pinned })
    : item));
}

export function editTask(workspace: Workspace, taskId: string, edits: TaskEditorPatch) {
  const task = workspace.tasks.find((item) => item.id === taskId);
  if (!task) return workspace;
  const updated = taskWithUserActivity(task, "编辑任务", checklistEditsOnLatest(task, edits));
  if (updated === task) return workspace;
  return changedWorkspace(workspace, workspace.tasks.map((item) => item === task ? updated : item));
}

export function applyTaskBatch(workspace: Workspace, ids: string[], filter: TaskListFilter, action: "archive" | "delete") {
  if ((action === "delete") !== (filter.view.kind === "archived")) return workspace;
  // Re-evaluate the original selection on each retry, including after an external edit.
  const visible = visibleTasksForList(workspace, filter);
  const selected = reconcileSelectedTaskIds(ids, visible.map((task) => task.id));
  if (!selected.size) return workspace;
  return action === "delete" ? deleteArchivedTasksById(workspace, selected) : archiveTasksById(workspace, selected);
}

export function archiveTasksById(workspace: Workspace, taskIds: Iterable<string>) {
  const selected = new Set(taskIds);
  return changedWorkspace(workspace, workspace.tasks.map((task) => selected.has(task.id) && !task.archived
    ? taskWithUserActivity(task, "批量归档任务", { archived: true, pinned: false })
    : task));
}

export function deleteArchivedTasksById(workspace: Workspace, taskIds: Iterable<string>) {
  const selected = new Set(taskIds);
  return changedWorkspace(workspace, workspace.tasks.filter((task) => !(selected.has(task.id) && task.archived)));
}

export function moveProjectTasks(
  workspace: Workspace,
  sourceProjectId: string,
  targetProjectId: string,
) {
  if (sourceProjectId === targetProjectId) throw new Error("承接项目不能是待删除项目");
  if (!workspace.projects.some((project) => project.id === targetProjectId)) throw new Error("承接项目不存在");
  const projects = workspace.projects.filter((project) => project.id !== sourceProjectId);
  const tasks = workspace.tasks.map((task) => task.projectId === sourceProjectId
    ? taskWithUserActivity(task, "项目删除前转移任务", { projectId: targetProjectId })
    : task);
  return changedWorkspace(workspace, tasks, projects);
}

export function moveProjectTasksToNewProject(
  workspace: Workspace,
  sourceProjectId: string,
  target: Project,
) {
  if (workspace.projects.some((project) => project.id === target.id)) throw new Error("承接项目 ID 已存在");
  if (workspace.projects.some((project) => project.name.trim().toLocaleLowerCase() === target.name.trim().toLocaleLowerCase())) {
    throw new Error("已经存在同名项目");
  }
  const projects = [...workspace.projects.filter((project) => project.id !== sourceProjectId), target];
  const tasks = workspace.tasks.map((task) => task.projectId === sourceProjectId
    ? taskWithUserActivity(task, "项目删除前转移任务", { projectId: target.id })
    : task);
  return changedWorkspace(workspace, tasks, projects);
}

export function deleteProjectWithTasks(workspace: Workspace, projectId: string) {
  return changedWorkspace(
    workspace,
    workspace.tasks.filter((task) => task.projectId !== projectId),
    workspace.projects.filter((project) => project.id !== projectId),
  );
}

export function addManagedFile(workspace: Workspace, taskId: string, kind: "attachments" | "images", file: ManagedFile) {
  return changedWorkspace(workspace, workspace.tasks.map((task) => {
    if (task.id !== taskId || task[kind].some((item) => item.id === file.id)) return task;
    return taskWithUserActivity(task, kind === "images" ? "添加图片" : "添加附件", { [kind]: [...task[kind], file] });
  }));
}

export function removeManagedFile(workspace: Workspace, taskId: string, kind: "attachments" | "images", fileId: string) {
  return changedWorkspace(workspace, workspace.tasks.map((task) => task.id === taskId
    ? taskWithUserActivity(task, kind === "images" ? "移除图片" : "移除附件", { [kind]: task[kind].filter((item) => item.id !== fileId) })
    : task));
}

export function reconcileSelectedTaskIds(selected: Iterable<string>, visibleTaskIds: Iterable<string>) {
  const visible = new Set(visibleTaskIds);
  return new Set([...selected].filter((taskId) => visible.has(taskId)));
}

export function reorderTaskSubset(
  workspace: Workspace,
  projectId: string,
  archived: boolean,
  visibleTaskIds: readonly string[],
  orderedTaskIds: readonly string[],
) {
  if (visibleTaskIds.length !== orderedTaskIds.length) throw new Error("排序任务集合不一致，请刷新后重试");
  const visible = new Set(visibleTaskIds);
  const ordered = new Set(orderedTaskIds);
  if (visible.size !== visibleTaskIds.length || ordered.size !== orderedTaskIds.length || ordered.size !== visible.size) {
    throw new Error("排序任务包含重复或缺失项，请刷新后重试");
  }
  if (orderedTaskIds.some((taskId) => !visible.has(taskId))) throw new Error("排序任务集合不一致，请刷新后重试");

  const tasksById = new Map(workspace.tasks.map((task) => [task.id, task]));
  for (const taskId of visibleTaskIds) {
    const task = tasksById.get(taskId);
    if (!task || task.projectId !== projectId || task.archived !== archived) {
      throw new Error("任务列表已变化，请刷新后重试排序");
    }
  }

  const currentOrder = workspace.tasks.filter((task) => visible.has(task.id)).map((task) => task.id);
  if (currentOrder.every((taskId, index) => taskId === orderedTaskIds[index])) return workspace;

  let orderedIndex = 0;
  const tasks = workspace.tasks.map((task) => visible.has(task.id)
    ? tasksById.get(orderedTaskIds[orderedIndex++])!
    : task);
  return changedWorkspace(workspace, tasks);
}
