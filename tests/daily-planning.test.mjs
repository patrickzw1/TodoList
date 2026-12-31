import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aiUpdates, captureIdea, dayOffset, findDuplicate, inboxTasks, markUpdatesRead,
  movePlannedTask, planForToday, recentByProject, scheduleTask, splitCapture,
} from "../src/daily-planning.ts";
import { validateWorkspace } from "../src/workspace-backup.ts";

const today = "2026-12-31";
const id = (task) => task.id;
const entry = (taskId, date = today) => ({ taskId, date });
function task(id, patch = {}) {
  return {
    id, title: id, projectId: "a", description: "", status: "todo", priority: "medium", dueLabel: "未安排",
    dueDate: "9999-12-31", tags: [], source: "手动创建", archived: false, pinned: false,
    version: 5, subtasks: [], acceptanceCriteria: [], dependencies: [], activity: [], images: [], attachments: [],
    ...patch,
  };
}
function workspace(tasks, dailyPlan = []) {
  return {
    version: 7, projects: [{ id: "a", name: "甲", color: "#222" }, { id: "b", name: "乙", color: "#444" }],
    tasks, dailyPlan,
  };
}

test("quick notes split after the first nonempty line and keep paragraph breaks", () => {
  for (const [value, title, description] of [
    ["", "", ""], ["  \n\t", "", ""], ["  随手记  ", "随手记", ""],
    ["\n\r\n  标题 \r\n第二行\r\n\r\n第四行\r\n", "标题", "第二行\n\n第四行"],
    ["题目\r描述", "题目", "描述"],
  ]) assert.deepEqual(splitCapture(value), { title, description }, JSON.stringify(value));
});

test("sidebar groups every unarchived task, open before done, preserving ties per project", () => {
  const latest = "2026-12-27T12:00:00Z", older = "2026-12-26T12:00:00Z";
  const items = [task("initial"), task("old", { updatedAt: older }), task("a1", { updatedAt: latest }),
    task("archived", { archived: true, updatedAt: latest }), task("done", { status: "done", updatedAt: latest }),
    task("a2", { createdAt: latest }), task("a3", { updatedAt: latest }),
    task("b1", { projectId: "b" }), task("b2", { projectId: "b", updatedAt: older })];
  const grouped = recentByProject(items);
  assert.deepEqual(grouped.get("a").map((x) => x.task.id), ["a1", "a2", "a3", "old", "initial", "done"]);
  assert.deepEqual(grouped.get("b").map((x) => x.task.id), ["b2", "b1"]);
  assert.equal(grouped.get("b")[1].updated, null);
});

test("sidebar keeps all project sizes including a completed-only project without changing workspace order", () => {
  for (const count of [0, 1, 2, 3, 4, 5, 6, 60]) {
    const list = Array.from({ length: count }, (_, n) => task("t" + n, { status: "done" }));
    const original = list.map(id);
    const grouped = recentByProject([...list, task("hidden", { projectId: "b", archived: true })]);
    assert.deepEqual((grouped.get("a") ?? []).map((row) => row.task.id), original, "count=" + count);
    assert.equal(grouped.has("b"), false);
    assert.deepEqual(list.map(id), original);
  }
});

test("capture keeps a multiline description and both file sections in one planned task", () => {
  const file = { id: "doc", originalName: "note.txt", addedAt: "2026-12-31T12:00:00Z", storageKey: "data:text/plain;base64,QQ==", mediaType: "text/plain", size: 1 };
  const image = { ...file, id: "photo", originalName: "screen.png", mediaType: "image/png", storageKey: "data:image/png;base64,QQ==" };
  const original = workspace([]);
  const next = captureIdea(original, { id: "n", projectId: "b", title: " 标题 ", date: today, at: "2026-12-31T12:00:00Z",
    description: "步骤 1\n\n步骤 2", attachments: [file], images: [image] });
  assert.equal(original.tasks.length, 0);
  assert.equal(next.version, 8);
  assert.equal(next.tasks[0].title, "标题");
  assert.equal(next.tasks[0].description, "步骤 1\n\n步骤 2");
  assert.deepEqual(next.tasks[0].attachments, [file]);
  assert.deepEqual(next.tasks[0].images, [image]);
  assert.deepEqual(next.dailyPlan, [entry("n")]);
});

test("inbox includes all projects and legacy work, except archived, done, scheduled and dated tasks", () => {
  const w = workspace([
    task("old"), task("idea", { projectId: "b", source: "Codex 创建" }), task("waiting", { status: "blocked" }),
    task("empty", { dueDate: "" }), task("blank", { dueDate: "  " }),
    task("dated", { dueDate: "2027-01-02" }), task("old-plan"), task("future"), task("today"),
    task("done", { status: "done" }), task("archived", { archived: true }),
  ], [entry("old-plan", "2026-12-01"), entry("future", "2027-01-01"), entry("today")]);
  assert.deepEqual(inboxTasks(w).map(id), ["old", "idea", "waiting", "empty", "blank"]);
  assert.equal(inboxTasks(w)[1], w.tasks[1]);
});

test("a plan changes only the schedule and works across year and leap day boundaries", () => {
  const w = workspace([task("early", { dueDate: "2026-12-30" }), task("other")]);
  assert.equal(dayOffset(today, 1), "2027-01-01");
  assert.equal(dayOffset("2024-03-01", -1), "2024-02-29");
  assert.equal(dayOffset("2025-03-01", -1), "2025-02-28");
  const first = scheduleTask(w, "early", today);
  assert.deepEqual(first.dailyPlan, [entry("early")]);
  assert.equal(first.version, 8);
  assert.equal(first.tasks, w.tasks);
  assert.equal(scheduleTask(first, "early", today), first);
  const later = scheduleTask(first, "early", "2027-01-01");
  assert.deepEqual(later.dailyPlan, [entry("early", "2027-01-01")]);
  assert.deepEqual(planForToday(later, today).due.map(id), ["early"]);
  assert.deepEqual(scheduleTask(later, "early", null).dailyPlan, []);
  for (const date of ["2025-02-29", "9999-12-31", ""]) assert.throws(() => scheduleTask(w, "early", date));
  for (const t of [task("x", { archived: true }), task("x", { status: "done" }), task("lost")]) {
    const changed = workspace([t]);
    assert.equal(scheduleTask(changed, "x", today), changed);
  }
});

test("today groups once by task, shows overdue unscheduled work, waiting and prior plans", () => {
  const w = workspace([
    task("later"), task("first", { dueDate: today }), task("old", { dueDate: "2026-12-30" }),
    task("long"), task("waiting", { status: "blocked", dueDate: today }), task("late", { dueDate: "2026-11-20" }),
    task("due", { dueDate: today }), task("future", { dueDate: "2027-01-01" }), task("archived", { archived: true, dueDate: today }),
    task("yesterday-done", { status: "done", completedAt: "2026-12-29T12:00:00Z" }),
    task("done", { status: "done", completedAt: new Date(2026, 11, 31, 2, 5).toISOString() }),
  ], [entry("first"), entry("later"), entry("old", "2026-12-30"), entry("long", "2026-10-01"), entry("waiting")]);
  const groups = planForToday(w, today);
  assert.deepEqual(groups.focus.map(id), ["first", "later"]);
  assert.deepEqual(groups.previous.map(id), ["old", "long"]);
  assert.deepEqual(groups.due.map(id), ["late", "due"]);
  assert.deepEqual(groups.waiting.map(id), ["waiting"]);
  assert.deepEqual(groups.done.map(id), ["done"]);
  assert.deepEqual(planForToday(scheduleTask(w, "old", today), today).focus.map(id), ["first", "later", "old"]);
  assert.deepEqual(planForToday(w, "2027-01-01").focus, []);
});

test("plan reorder replays the relative move only, preserving hidden slots, deadlines, list and pins", () => {
  const w = workspace([task("a"), task("b", { projectId: "b" }), task("new"), task("h"), task("d")],
    [entry("a"), entry("d", "2027-01-01"), entry("h"), entry("b"), entry("new")]);
  w.stickyTaskOrder = ["a", "b"];
  const move = (source) => movePlannedTask(source, today, ["a", "b"], "b", "a", "before");
  const next = move(w);
  assert.deepEqual(next.dailyPlan.map((p) => p.taskId), ["b", "d", "h", "a", "new"]);
  assert.equal(next.stickyTaskOrder, w.stickyTaskOrder);
  assert.equal(next.tasks, w.tasks);
  assert.equal(move(next), next);
  const stale = scheduleTask(w, "a", "2027-01-01");
  assert.equal(move(stale), stale);
});

test("filtered plan moves recheck a renamed or transferred task during conflict replay", () => {
  const move = (w) => movePlannedTask(w, today, ["x", "y"], "y", "x", "before", { query: "Search", projectId: "a" });
  const make = (patch) => workspace([task("x", { title: "Search UI" }), task("y", { title: "Search API", ...patch })],
    [entry("x"), entry("y")]);
  assert.deepEqual(move(make({})).dailyPlan, [entry("y"), entry("x")]);
  for (const change of [{ projectId: "b" }, { title: "Other" }]) {
    const latest = make(change);
    assert.equal(move(latest), latest);
  }
});

test("quick capture keeps the original project, prevents duplicate submissions and never invents a due date", () => {
  const w = workspace([task("old", { title: "  Search   UI  " })]);
  assert.equal(findDuplicate(w, "a", "search ui")?.id, "old");
  assert.equal(findDuplicate(w, "b", "search ui"), undefined);
  const input = { id: "new", projectId: "b", title: "   Search UI  ", date: today, at: "2026-12-31T10:00:00Z" };
  const next = captureIdea(w, input);
  assert.equal(next.version, 8);
  assert.equal(next.tasks[1].title, "Search UI");
  assert.equal(next.tasks[1].projectId, "b");
  assert.equal(next.tasks[1].dueDate, "9999-12-31");
  assert.deepEqual(next.dailyPlan, [entry("new")]);
  assert.equal(captureIdea(next, input), next);
  assert.equal(captureIdea(next, { ...input, id: "dup" }), next);
  assert.equal(captureIdea(next, { ...input, id: "dup", allowDuplicate: true }).tasks.length, 3);
  assert.deepEqual(inboxTasks(captureIdea(w, { ...input, date: null })).map(id), ["old", "new"]);
  assert.throws(() => captureIdea(w, { ...input, title: " " }));
  assert.throws(() => captureIdea(w, { ...input, projectId: "lost" }));
});

const event = (id, actor, at) => ({ id, actor, at, action: "更新任务" });
const info = (taskId, activityId) => ({ taskId, activityId, unread: true });
test("updates use the actor, handle old events, and mark only the exact visible events read on replay", () => {
  const first = event("same", "codex", "2026-12-31T08:00:00+08:00");
  const second = event("same", "claude_code", "2026-12-31T05:00:00Z");
  const legacy = { id: "legacy", actor: "ai", at: "刚刚", action: "AI 创建任务" };
  const w = workspace([
    task("manual", { activity: [first] }),
    task("created", { source: "Codex 创建", activity: [legacy, event("user", "user", "2026-12-31T08:30:00Z")] }),
    task("archived", { archived: true, projectId: "b", activity: [second] }),
  ]);
  w.aiUpdates = [info("manual", first.id), info("archived", second.id)];
  const rows = aiUpdates(w);
  assert.deepEqual(rows.map((x) => x.task.id), ["archived", "manual", "created"]);
  assert.equal(rows.filter((x) => x.unread).length, 2);
  const latest = structuredClone(w);
  latest.tasks[0].activity.push(event("new", "deepseek_harness", "2026-12-31T10:00:00Z"));
  latest.aiUpdates.push(info("manual", "new"));
  const next = markUpdatesRead(latest, [rows[1]]);
  assert.equal(next.version, 8);
  assert.equal(next.tasks[0].version, 5);
  assert.equal(next.tasks[0].activity.length, 2);
  assert.equal(next.tasks, latest.tasks);
  assert.equal(next.aiUpdates[0].unread, false);
  assert.equal(latest.aiUpdates[0].unread, true);
  assert.deepEqual(aiUpdates(next).filter((x) => x.unread).map((x) => x.activity.id), ["new", "same"]);
  assert.equal(markUpdatesRead(next, [rows[1]]), next);
});

test("backup retains valid plan and AI metadata, accepts legacy files and rejects broken plan references", () => {
  const item = event("a", "codex", "2026-12-31T12:00:00Z");
  const metadata = { ...info("todo", item.id), changes: [{ field: "子任务", before: "1/3", after: "2/3" }] };
  const w = workspace([task("todo", { activity: [item] })], [entry("todo")]);
  w.aiUpdates = [metadata];
  const result = validateWorkspace(w);
  assert.deepEqual(result.aiUpdates, [metadata]);
  assert.deepEqual(result.dailyPlan, [entry("todo")]);
  assert.deepEqual(result.tasks[0].activity[0], item);
  assert.equal(validateWorkspace({ ...w, dailyPlan: undefined }).dailyPlan, undefined);
  for (const dailyPlan of [[entry("missing")], [entry("todo"), entry("todo")], [entry("todo", "2026-02-29")], null]) {
    assert.throws(() => validateWorkspace({ ...w, dailyPlan }));
  }
  assert.throws(() => validateWorkspace({ ...w, aiUpdates: [{ ...metadata, unread: 1 }] }));
});
