import { isDueDateOnOrBefore, isValidIsoDate, localIsoDate, normalizeOptionalDueDate, UNSCHEDULED_DUE_DATE } from "./date-utils.ts";
import { completionDate, completionTime, taskAuditTimes } from "./task-activity.ts";
import { searchTasks } from "./task-filtering.ts";
import { moveTaskRelative } from "./workspace-actions.ts";
import type { ActivityItem, Task, Workspace } from "./types";

export function dayOffset(day: string, offset: number) {
  // Local calendar arithmetic keeps midnight and daylight-saving changes out of date comparisons.
  const date = new Date(day + "T12:00:00");
  date.setDate(date.getDate() + offset);
  return localIsoDate(date);
}

export function inboxTasks(workspace: Workspace) {
  const scheduled = new Set(workspace.dailyPlan?.map((entry) => entry.taskId));
  return workspace.tasks.filter((task) => !task.archived && task.status !== "done"
    && normalizeOptionalDueDate(task.dueDate) === UNSCHEDULED_DUE_DATE && !scheduled.has(task.id));
}

export function planForToday(workspace: Workspace, today: string) {
  const plans = new Map(workspace.dailyPlan?.map(({ taskId, date }, index) => [taskId, { date, index }]));
  const focus: Task[] = [], previous: Task[] = [], due: Task[] = [], waiting: Task[] = [], done: Task[] = [];
  for (const task of workspace.tasks) {
    if (task.archived) continue;
    const planned = plans.get(task.id)?.date;
    if (task.status === "done") {
      const completed = completionTime(task);
      if (completed && completionDate(completed) === today) done.push(task);
    } else if (task.status === "blocked" && (!planned || planned <= today || isDueDateOnOrBefore(task.dueDate, today))) {
      waiting.push(task);
    } else if (planned === today) focus.push(task);
    else if (planned && planned < today) previous.push(task);
    else if (isDueDateOnOrBefore(task.dueDate, today)) due.push(task);
  }
  focus.sort((a, b) => plans.get(a.id)!.index - plans.get(b.id)!.index);
  previous.sort((a, b) => plans.get(b.id)!.date.localeCompare(plans.get(a.id)!.date));
  due.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  return { focus, previous, due, waiting, done };
}

function checkDate(day: string | null) {
  if (day !== null && (!isValidIsoDate(day) || day === UNSCHEDULED_DUE_DATE)) throw new Error("请选择有效的计划日期");
}

export function scheduleTask(workspace: Workspace, taskId: string, date: string | null, expectedDate?: string | null) {
  checkDate(date);
  const task = workspace.tasks.find((item) => item.id === taskId);
  const plan = workspace.dailyPlan ?? [];
  const oldDate = plan.find((item) => item.taskId === taskId)?.date ?? null;
  if (!task || task.archived || task.status === "done" || date === oldDate
    || (expectedDate !== undefined && oldDate !== expectedDate)) return workspace;
  const dailyPlan = plan.filter((entry) => entry.taskId !== taskId);
  if (date) dailyPlan.push({ taskId, date });
  return { ...workspace, version: workspace.version + 1, dailyPlan };
}

export function movePlannedTask(
  workspace: Workspace, today: string, visible: string[], taskId: string, targetId: string, position: "before" | "after",
  filter?: { projectId: string; query: string },
) {
  // A concurrent edit can remove a displayed row from either filter before we replay the move.
  const ids = new Set(visible);
  const eligible = planForToday(workspace, today).focus.filter((task) =>
    ids.has(task.id) && (!filter?.projectId || task.projectId === filter.projectId));
  const order = searchTasks(eligible, workspace.projects, filter?.query ?? "").map((task) => task.id);
  const next = moveTaskRelative(order, taskId, targetId, position);
  if (order === next) return workspace;
  const slots = new Set(order);
  let index = 0;
  const dailyPlan = workspace.dailyPlan!.map((entry) => slots.has(entry.taskId)
    ? { taskId: next[index++], date: today } : entry);
  return { ...workspace, version: workspace.version + 1, dailyPlan };
}

function normalizedTitle(title: string) {
  return title.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

export function findDuplicate(workspace: Workspace, projectId: string, title: string) {
  const key = normalizedTitle(title);
  return workspace.tasks.find((task) => !task.archived && task.status !== "done"
    && task.projectId === projectId && normalizedTitle(task.title) === key);
}

export type SidebarTask = { task: Task; updated: string | null; time: number };

export function recentByProject(tasks: Task[]) {
  const grouped = new Map<string, SidebarTask[]>();
  for (const task of tasks) {
    if (task.archived) continue;
    const { updatedAt, createdAt } = taskAuditTimes(task);
    const updated = updatedAt ?? createdAt;
    const item = { task, updated, time: updated ? Date.parse(updated) : 0 };
    const list = grouped.get(task.projectId);
    if (list) list.push(item);
    else grouped.set(task.projectId, [item]);
  }
  for (const list of grouped.values()) {
    list.sort((a, b) => Number(a.task.status === "done") - Number(b.task.status === "done") || b.time - a.time);
  }
  return grouped;
}

export function splitCapture(value: string) {
  const [title, ...lines] = value.trim().split(/\r\n?|\n/);
  return { title: title.trim(), description: lines.join("\n").trim() };
}

export interface IdeaInput {
  id: string;
  projectId: string;
  title: string;
  date: string | null;
  at: string;
  description?: string;
  attachments?: Task["attachments"];
  images?: Task["images"];
  allowDuplicate?: boolean;
}

export function captureIdea(workspace: Workspace, input: IdeaInput) {
  const { id, projectId, date, at } = input;
  const title = input.title.trim();
  if (!title) throw new Error("请写下任务标题");
  if (!workspace.projects.some((project) => project.id === projectId)) throw new Error("项目已不存在，请重新选择");
  if (workspace.tasks.some((task) => task.id === id)
    || (!input.allowDuplicate && findDuplicate(workspace, projectId, title))) return workspace;
  checkDate(date);
  const task: Task = {
    id, projectId, title, description: input.description ?? "", status: "todo", priority: "medium", dueLabel: "未安排",
    dueDate: UNSCHEDULED_DUE_DATE, tags: [], source: "手动创建", archived: false, pinned: false, version: 1,
    subtasks: [], acceptanceCriteria: [], attachments: input.attachments ?? [], images: input.images ?? [],
    dependencies: [], createdAt: at, updatedAt: at,
    activity: [{ id: "created-" + id, action: "创建任务", actor: "user", at }],
  };
  return {
    ...workspace, version: workspace.version + 1, tasks: [...workspace.tasks, task],
    ...(date ? { dailyPlan: [...(workspace.dailyPlan ?? []), { taskId: id, date }] } : {}),
  };
}

export const aiNames = { codex: "Codex", claude_code: "Claude Code", deepseek_harness: "DeepSeek Harness", ai: "AI" };

export function isAIActivity(item: ActivityItem) {
  return Object.hasOwn(aiNames, item.actor);
}

export function updateKey(taskId: string, activityId: string) {
  return JSON.stringify([taskId, activityId]);
}

export function aiUpdates(workspace: Workspace) {
  const metadata = new Map(workspace.aiUpdates?.map((item) => [updateKey(item.taskId, item.activityId), item]));
  return workspace.tasks.flatMap((task) => task.activity.filter(isAIActivity).reverse().map((activity) => {
    const key = updateKey(task.id, activity.id);
    const info = metadata.get(key);
    return {
      key, task, activity, actor: aiNames[activity.actor as keyof typeof aiNames],
      unread: info?.unread ?? false, changes: info?.changes ?? [],
      time: Date.parse(activity.at) || 0,
    };
  })).sort((a, b) => b.time - a.time);
}

export type UpdateRow = ReturnType<typeof aiUpdates>[number];

export function markUpdatesRead(workspace: Workspace, rows: UpdateRow[]) {
  // Keep the exact event keys the user saw, including across a version-conflict retry.
  const seen = new Set(rows.filter((row) => row.unread).map((row) => row.key));
  let changed = false;
  const aiUpdates = workspace.aiUpdates?.map((item) => {
    if (!item.unread || !seen.has(updateKey(item.taskId, item.activityId))) return item;
    changed = true;
    return { ...item, unread: false };
  });
  return changed ? { ...workspace, version: workspace.version + 1, aiUpdates } : workspace;
}

export function reconcileDailyState(workspace: Workspace): Workspace {
  if (!workspace.dailyPlan?.length && !workspace.aiUpdates?.length) return workspace;
  const tasks = new Map(workspace.tasks.map((task) => [task.id, task]));
  const dailyPlan = workspace.dailyPlan?.filter(({ taskId }) => tasks.get(taskId)?.archived === false);
  const aiUpdates = workspace.aiUpdates?.filter(({ taskId, activityId }) => tasks.get(taskId)?.activity
    .some((item) => item.id === activityId && isAIActivity(item)));
  if (dailyPlan?.length === workspace.dailyPlan?.length && aiUpdates?.length === workspace.aiUpdates?.length) return workspace;
  return { ...workspace, dailyPlan, aiUpdates };
}
