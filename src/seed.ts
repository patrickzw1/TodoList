import { localIsoDate, UNSCHEDULED_DUE_DATE } from "./date-utils";
import { dayOffset } from "./daily-planning";
import type { Task, Workspace } from "./types";

// These examples are used only in an explicitly requested browser demo.
const today = localIsoDate();
const yesterday = dayOffset(today, -1);
function at(time: string, day = today) {
  return new Date(day + "T" + time + ":00").toISOString();
}

function demoTask(id: string, projectId: string, title: string, updatedAt: string, patch: Partial<Task> = {}): Task {
  const createdAt = at("09:20", dayOffset(today, -7));
  return {
    id, projectId, title, description: "", status: "todo", priority: "medium",
    dueLabel: "未安排", dueDate: UNSCHEDULED_DUE_DATE, tags: [], source: "手动创建",
    archived: false, pinned: false, version: 2, subtasks: [], acceptanceCriteria: [],
    attachments: [], images: [], dependencies: [], createdAt, updatedAt,
    activity: [{ id: id + "-create", actor: "user", action: "创建任务", at: createdAt }], ...patch,
  };
}

export const seedWorkspace: Workspace = {
  version: 18,
  projects: [
    { id: "mobile", name: "移动端", color: "#494949" },
    { id: "site", name: "个人网站", color: "#535353" },
    { id: "desk", name: "任务台", color: "#515151" },
  ],
  dailyPlan: [
    { taskId: "login", date: today },
    { taskId: "screens", date: today },
    { taskId: "search", date: today },
    { taskId: "notes", date: yesterday },
    { taskId: "payment", date: today },
  ],
  aiUpdates: [
    { taskId: "screens", activityId: "screens-v2", unread: true, changes: [{ field: "子任务", before: "0/3", after: "1/3" }] },
    { taskId: "payment", activityId: "payment-v2", unread: true, changes: [{ field: "状态", before: "进行中", after: "已阻塞" }, { field: "依赖" }] },
  ],
  tasks: [
    demoTask("login", "mobile", "修复登录后白屏", at("10:24"), {
      description: "从后台切回应用后重新登录，检查首页是否正确加载。", status: "in_progress",
      priority: "high", dueDate: today, dueLabel: "今天", tags: ["登录", "回归"],
      acceptanceCriteria: [{ id: "home", title: "重新登录后能正常看到首页", completed: false }],
    }),
    demoTask("startup", "mobile", "优化启动耗时", at("12:30", yesterday), { description: "记录冷启动时长，检查首屏加载顺序。" }),
    demoTask("screens", "site", "更新网站截图", at("11:03"), {
      description: "替换产品页中已经过期的截图。", status: "in_progress",
      subtasks: ["桌面首页", "任务详情", "移动端首页"].map((title, i) => ({ id: "s" + i, title, completed: i === 0 })),
      activity: [{ id: "screens-v2", action: "Codex 更新任务", actor: "codex", at: at("11:03") }],
    }),
    demoTask("home", "site", "调整首页文案", at("14:15", dayOffset(today, -2))),
    demoTask("search", "desk", "整理搜索交互", at("09:41"), {
      description: "搜索时保留当前项目范围，清空后回到原来的任务列表。",
    }),
    demoTask("filters", "desk", "优化筛选逻辑", at("09:30", dayOffset(today, -3))),
    demoTask("notes", "site", "补充发布说明", at("13:00", dayOffset(today, -4))),
    demoTask("payment", "mobile", "确认支付回调", at("09:18", yesterday), {
      description: "拿到测试账号后验证支付成功与取消两条路径。", status: "blocked", priority: "high",
      dependencies: ["等沙盒账号"],
      activity: [{ id: "payment-v2", action: "Claude Code 更新任务", actor: "claude_code", at: at("09:18", yesterday) }],
    }),
    demoTask("shortcuts", "desk", "增加批量录入快捷键", at("11:20", dayOffset(today, -4)), {
      source: "Codex 创建", activity: [{ id: "shortcuts-v1", action: "Codex 创建任务", actor: "codex", at: at("11:20", dayOffset(today, -4)) }],
    }),
    demoTask("release", "site", "检查发布链接", at("09:15"), { status: "done", completedAt: at("09:15") }),
    demoTask("cache", "mobile", "清理测试缓存", at("08:23"), { status: "done", completedAt: at("08:23") }),
  ],
};
