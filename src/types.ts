import type { TaskColorMark } from "./task-color-marks";

export type TaskStatus = "todo" | "in_progress" | "blocked" | "done";
export type Priority = "low" | "medium" | "high";

export interface Project {
  id: string;
  name: string;
  color: string;
}

export interface Subtask {
  id: string;
  title: string;
  completed: boolean;
}

export interface AcceptanceCriterion {
  id: string;
  title: string;
  completed: boolean;
}

export interface ActivityItem {
  id: string;
  action: string;
  actor: "user" | "codex" | "claude_code" | "deepseek_harness" | "ai";
  at: string;
}

export interface ManagedFile {
  id: string;
  originalName: string;
  mediaType: string;
  size: number;
  storageKey: string;
  addedAt: string;
}

export interface Task {
  id: string;
  projectId: string;
  title: string;
  description: string;
  status: TaskStatus;
  completedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  priority: Priority;
  colorMark?: TaskColorMark | null;
  dueLabel: string;
  dueDate: string;
  tags: string[];
  source: "手动创建" | "Codex 创建" | "Claude Code 创建" | "DeepSeek Harness 创建" | "AI 创建";
  archived: boolean;
  pinned: boolean;
  version: number;
  subtasks: Subtask[];
  acceptanceCriteria: AcceptanceCriterion[];
  attachments: ManagedFile[];
  images: ManagedFile[];
  dependencies: string[];
  activity: ActivityItem[];
}

export interface PlanEntry {
  taskId: string;
  date: string;
}

export interface UpdateChange {
  field: string;
  before?: string;
  after?: string;
}

export interface UpdateInfo {
  taskId: string;
  activityId: string;
  unread: boolean;
  changes?: UpdateChange[];
}

export interface Workspace {
  version: number;
  projects: Project[];
  tasks: Task[];
  stickyTaskOrder?: string[];
  dailyPlan?: PlanEntry[];
  aiUpdates?: UpdateInfo[];
}
