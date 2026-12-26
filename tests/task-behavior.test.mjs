import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MAX_TASK_ACTIVITY_ITEMS, activityItemsForDetail, boundedActivity, taskAuditTimes, completionTime, formatActivityTime, taskDateLabel, taskWithUserActivity } from "../src/task-activity.ts";
import { resolveDefaultProjectId } from "../src/task-creation.ts";
import { filterTaskScope, searchTasks, tasksForView, sortTasks, parseTaskSort, taskListDate } from "../src/task-filtering.ts";
import { applyChecklistEditorEdit, checklistEditorEdit, taskFieldEdits } from "../src/task-checklists.ts";
import { calendarMonthCells, isDueDateOnOrBefore, isValidIsoDate, normalizeOptionalDueDate, shiftIsoDate, shiftIsoMonth, UNSCHEDULED_DUE_DATE } from "../src/date-utils.ts";
import { isPresetProjectColor, normalizeProjectColor, PROJECT_COLORS, PROJECT_COLOR_PRESETS } from "../src/project-colors.ts";

function makeTask(activity = []) {
  return {
    id: "task-1", projectId: "project-1", title: "Task", description: "", status: "todo", priority: "medium",
    dueLabel: "今天", dueDate: "2026-09-04", tags: [], source: "手动创建", archived: false, pinned: false,
    version: 1, subtasks: [], acceptanceCriteria: [], dependencies: [], attachments: [], images: [], activity,
  };
}

test("task editor sends only changed fields, including explicit clears and paired date labels", () => {
  const initial = { ...makeTask(), description: " Notes ", tags: ["one", "two"], dependencies: ["A", "B"] };
  const draft = { ...initial, tags: "one，two", dependencies: ["A", "B"] };
  for (const [change, expected] of [
    [{}, {}],
    [{ title: "  Task  ", description: "Notes", tags: "one, two，one", dependencies: ["A ", " B"] }, {}],
    [{ title: " New " }, { title: "New" }],
    [{ description: "  ", tags: "", dependencies: [] }, { description: "", tags: [], dependencies: [] }],
    [{ priority: "high", status: "blocked", projectId: "p2" }, { priority: "high", status: "blocked", projectId: "p2" }],
    [{ dueDate: "" }, { dueDate: "9999-12-31", dueLabel: "未安排" }],
    [{ dueDate: "2026-10-01" }, { dueDate: "2026-10-01", dueLabel: "2026-10-01" }],
    [{ tags: "a， b,a", dependencies: ["B", "A"] }, { tags: ["a", "b"], dependencies: ["B", "A"] }],
    [{ pinned: true, version: 42, dueLabel: "stale" }, {}],
  ]) {
    assert.deepEqual(taskFieldEdits(initial, { ...draft, ...change }), expected, JSON.stringify(change));
  }
  assert.deepEqual(taskFieldEdits({ ...initial, dueDate: "9999-12-31" }, { ...draft, dueDate: "" }), {});
});

test("due-date sorting exposes the due date of completed rows alongside their completion date", () => {
  const today = new Date(2026, 10, 27, 12);
  const completed = { ...makeTask(), status: "done", dueDate: "2026-12-01", completedAt: new Date(2026, 10, 25, 12).toISOString() };
  const earlier = { ...makeTask(), id: "earlier", dueDate: "2026-11-27" };
  const unknown = { ...completed, id: "unknown", dueDate: "2026-02-30" };
  assert.deepEqual(sortTasks([unknown, completed, earlier], [], { key: "dueDate", direction: "asc" }).map((task) => taskListDate(task, "dueDate", today)), [
    { primary: "11月27日", completed: null },
    { primary: "12月1日", completed: "11月25日完成" },
    { primary: "未安排", completed: "11月25日完成" },
  ]);
  assert.deepEqual(taskListDate(completed, "manual", today), { primary: "11月25日完成", completed: null });
});

test("completion time follows status transitions and survives unrelated edits", () => {
  const first = taskWithUserActivity(makeTask(), "完成任务", { status: "done" }, new Date("2026-10-20T06:12:34Z"));
  assert.equal(first.completedAt, "2026-10-20T06:12:34.000Z");
  assert.equal(taskDateLabel(first), `${new Date(first.completedAt).getFullYear()}-${String(new Date(first.completedAt).getMonth() + 1).padStart(2, "0")}-${String(new Date(first.completedAt).getDate()).padStart(2, "0")} 完成`);
  const edited = taskWithUserActivity(first, "编辑任务", { title: "Edited", dueDate: "2026-01-01" }, new Date("2026-10-21T00:00:00Z"));
  assert.equal(edited.completedAt, first.completedAt);
  assert.equal(taskWithUserActivity(edited, "完成任务", { status: "done" }).completedAt, first.completedAt);
  assert.equal(taskWithUserActivity(edited, "归档任务", { archived: true }).completedAt, first.completedAt);
  assert.equal(edited.dueDate, "2026-01-01");
  assert.doesNotMatch(taskDateLabel(edited), /逾期/);
  const reopened = taskWithUserActivity(edited, "重新打开任务", { status: "todo" });
  assert.equal(reopened.completedAt, null);
  const second = taskWithUserActivity(reopened, "状态更新为已完成", { status: "done" }, new Date("2026-10-22T09:01:02Z"));
  assert.equal(second.completedAt, "2026-10-22T09:01:02.000Z");
});

test("legacy completion recovery requires an explicit current-cycle event with timezone", () => {
  const event = { id: "e", action: "完成任务", actor: "user", at: "2026-10-20T06:12:34Z" };
  const legacy = { ...makeTask([event]), status: "done" };
  assert.equal(completionTime(legacy), event.at);
  assert.equal(completionTime({ ...legacy, activity: [event, { ...event, id: "edit", action: "更新子任务" }] }), event.at);
  assert.equal(completionTime({ ...legacy, activity: [event, { ...event, id: "edit", action: "编辑任务" }] }), null);
  assert.equal(completionTime({ ...legacy, activity: [{ ...event, at: "2026-10-20 14:12" }] }), null);
  assert.equal(completionTime({ ...legacy, activity: [event, { ...event, action: "重新打开任务" }] }), null);
  assert.equal(completionTime({ ...legacy, activity: [event, { ...event, action: "Codex 更新任务" }] }), null);
  assert.equal(completionTime({ ...legacy, activity: [] }), null);
  assert.equal(taskDateLabel({ ...legacy, activity: [] }), "已完成（时间未记录）");
});

test("project colors keep presets, include named bright red, and normalize supported custom HEX values", () => {
  assert.equal(PROJECT_COLORS.length, 7);
  assert.deepEqual(PROJECT_COLOR_PRESETS.at(-1), { value: "#ff0000", label: "大红色" });
  assert.equal(isPresetProjectColor("#ff0000"), true);
  assert.equal(normalizeProjectColor(" #AbC "), "#aabbcc");
  assert.equal(normalizeProjectColor("#12A4f0"), "#12a4f0");
  for (const invalid of ["abc", "#12", "#1234", "#12345g", "red", ""]) assert.equal(normalizeProjectColor(invalid), null);
  assert.equal(isPresetProjectColor(PROJECT_COLORS[0]), true);
  assert.equal(isPresetProjectColor("#aabbcc"), false);
});

test("checklist editor edits preserve stable IDs and replay only explicit item changes", () => {
  const original = [{ id: "a", title: "A", completed: true }, { id: "b", title: "B", completed: false }];
  const edit = checklistEditorEdit(original, [
    { id: "a", title: " A renamed\nwith detail " },
    { id: "new", title: "New\nitem" },
  ]);
  assert.deepEqual(edit, {
    deletedIds: ["b"],
    titleEdits: [{ id: "a", title: "A renamed\nwith detail" }],
    additions: [{ id: "new", title: "New\nitem", completed: false }],
  });

  const latest = [
    { id: "a", title: "A changed elsewhere", completed: false },
    { id: "b", title: "B", completed: true },
    { id: "concurrent", title: "Added concurrently", completed: true },
  ];
  assert.deepEqual(applyChecklistEditorEdit(latest, edit), [
    { id: "a", title: "A renamed\nwith detail", completed: false },
    { id: "concurrent", title: "Added concurrently", completed: true },
    { id: "new", title: "New\nitem", completed: false },
  ]);
});

test("checklist conflict replay does not revive concurrent deletions or overwrite untouched items", () => {
  const original = [{ id: "a", title: "A", completed: false }, { id: "b", title: "B", completed: false }];
  const edit = checklistEditorEdit(original, [
    { id: "a", title: "A renamed" },
    { id: "b", title: "B" },
    { id: "new", title: "New" },
  ]);
  const latest = [{ id: "b", title: "B changed concurrently", completed: true }];
  assert.deepEqual(applyChecklistEditorEdit(latest, edit), [
    { id: "b", title: "B changed concurrently", completed: true },
    { id: "new", title: "New", completed: false },
  ]);
});

test("checklist drafts ignore blank new items but reject blank persisted items", () => {
  const original = [{ id: "a", title: "A", completed: true }];
  assert.equal(checklistEditorEdit(original, [{ id: "a", title: "A" }, { id: "new", title: " \n " }]), undefined);
  assert.throws(() => checklistEditorEdit(original, [{ id: "a", title: " " }]), /empty/);
  assert.throws(() => checklistEditorEdit(original, [{ id: "a", title: "A" }, { id: "a", title: "again" }]), /duplicate/);
});

test("task editor uses item-by-item multiline sections and fixed centered delete controls", () => {
  const dialogs = readFileSync(new URL("../src/dialogs.tsx", import.meta.url), "utf8");
  const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.equal((dialogs.match(/<TaskEntryEditor sectionId=/g) ?? []).length, 3);
  assert.match(dialogs, /window\.requestAnimationFrame\(\(\) => document\.getElementById\(taskEntryControlId\(sectionId, id\)\)\?\.focus\(\)\)/);
  assert.doesNotMatch(dialogs, /每行一个|每行一项/);
  assert.match(styles, /\.task-entry-row \{[^}]*grid-template-columns: 22px minmax\(0, 1fr\) 32px;[^}]*align-items: center;/);
  assert.match(styles, /\.task-entry-delete \{[^}]*align-self: center;[^}]*width: 32px;[^}]*height: 32px;/);
  assert.match(styles, /\.dependency > span \{[^}]*overflow-wrap: anywhere;[^}]*white-space: pre-wrap;/);
});

test("task actions enforce acceptance on latest data and allow unrelated legacy edits", () => {
  const pending = { ...makeTask(), acceptanceCriteria: [{ id: "a", title: "Verify", completed: false }] };
  assert.throws(() => taskWithUserActivity(pending, "完成任务", { status: "done" }), /验收标准/);
  const legacy = { ...pending, status: "done" };
  assert.equal(taskWithUserActivity(legacy, "编辑", { title: "New title" }).status, "done");
  assert.equal(taskWithUserActivity(legacy, "重开", { status: "todo" }).status, "todo");
  assert.throws(() => taskWithUserActivity(legacy, "编辑", { acceptanceCriteria: [...legacy.acceptanceCriteria, { id: "b", title: "New", completed: false }] }), /验收标准/);
});

test("new-task project selection is safe when no project exists", () => {
  assert.equal(resolveDefaultProjectId([]), null);
  assert.equal(resolveDefaultProjectId([{ id: "project-1", name: "One", color: "#fff" }], "missing"), "project-1");
  assert.equal(resolveDefaultProjectId([{ id: "project-1", name: "One", color: "#fff" }], "project-1"), "project-1");
});

test("activity keeps only the newest bounded entries", () => {
  const activity = Array.from({ length: MAX_TASK_ACTIVITY_ITEMS + 5 }, (_, index) => ({ id: String(index), action: "edit", actor: "user", at: "legacy" }));
  const bounded = boundedActivity(activity);
  assert.equal(bounded.length, MAX_TASK_ACTIVITY_ITEMS);
  assert.equal(bounded[0].id, "5");
  assert.equal(bounded.at(-1).id, String(MAX_TASK_ACTIVITY_ITEMS + 4));
});

test("activity detail shows the latest four by default and all entries on request", () => {
  const activity = Array.from({ length: 6 }, (_, index) => ({ id: String(index), action: "edit", actor: "user", at: "legacy" }));
  assert.deepEqual(activityItemsForDetail(activity, false).map((item) => item.id), ["5", "4", "3", "2"]);
  assert.deepEqual(activityItemsForDetail(activity, true).map((item) => item.id), ["5", "4", "3", "2", "1", "0"]);
});

test("user activity records a real timestamp and remains bounded", () => {
  globalThis.crypto ??= { randomUUID: () => "activity-new" };
  const now = new Date("2026-09-04T06:30:00.000Z");
  const updated = taskWithUserActivity(makeTask(Array.from({ length: MAX_TASK_ACTIVITY_ITEMS }, (_, index) => ({ id: String(index), action: "edit", actor: "user", at: "legacy" }))), "编辑任务", { title: "Updated" }, now);
  assert.equal(updated.title, "Updated");
  assert.equal(updated.version, 2);
  assert.equal(updated.activity.length, MAX_TASK_ACTIVITY_ITEMS);
  assert.equal(updated.activity.at(-1).at, now.toISOString());
  assert.notEqual(formatActivityTime(updated.activity.at(-1).at), "刚刚");
  assert.equal(formatActivityTime("刚刚"), "时间未记录");
});

test("all view includes unscheduled work but excludes archived tasks", () => {
  const unscheduled = { ...makeTask(), id: "unscheduled", dueDate: "9999-12-31" };
  const completed = { ...makeTask(), id: "completed", status: "done" };
  const archived = { ...makeTask(), id: "archived", archived: true };

  assert.deepEqual(
    tasksForView([unscheduled, completed, archived], { kind: "all" }, "2026-09-05").map((task) => task.id),
    ["unscheduled", "completed"],
  );
});

test("today includes only valid dates on or before today and leaves unscheduled legacy data in broader views", () => {
  const noDateTasks = [
    { ...makeTask(), id: "empty", dueLabel: "未安排", dueDate: "" },
    { ...makeTask(), id: "whitespace", dueLabel: "未安排", dueDate: "   " },
    { ...makeTask(), id: "sentinel", dueLabel: "未安排", dueDate: UNSCHEDULED_DUE_DATE },
    { ...makeTask(), id: "invalid-format", dueLabel: "未安排", dueDate: "2026-9-8" },
    { ...makeTask(), id: "invalid-calendar", dueLabel: "未安排", dueDate: "2026-02-29" },
  ];
  const datedTasks = [
    { ...makeTask(), id: "overdue", status: "done", priority: "low", dueDate: "2026-09-07" },
    { ...makeTask(), id: "today", status: "blocked", priority: "high", dueDate: "2026-09-08" },
    { ...makeTask(), id: "future", dueDate: "2026-09-09" },
    { ...makeTask(), id: "archived-overdue", dueDate: "2026-09-07", archived: true },
  ];
  const tasks = [...noDateTasks, ...datedTasks];

  assert.deepEqual(
    tasksForView(tasks, { kind: "today" }, "2026-09-08").map((task) => task.id),
    ["overdue", "today"],
  );
  assert.deepEqual(
    tasksForView(tasks, { kind: "all" }, "2026-09-08").map((task) => task.id),
    [...noDateTasks.map((task) => task.id), "overdue", "today", "future"],
  );
  assert.deepEqual(
    tasksForView(tasks, { kind: "project", projectId: "project-1" }, "2026-09-08").map((task) => task.id),
    [...noDateTasks.map((task) => task.id), "overdue", "today", "future"],
  );
});

test("date helpers validate calendar dates and UI clearing uses the unscheduled sentinel", () => {
  assert.equal(isDueDateOnOrBefore("2024-02-29", "2024-02-29"), true);
  assert.equal(isDueDateOnOrBefore("2026-02-29", "2026-09-08"), false);
  assert.equal(isDueDateOnOrBefore("", "2026-09-08"), false);
  assert.equal(isDueDateOnOrBefore(UNSCHEDULED_DUE_DATE, "2026-09-08"), false);
  assert.equal(normalizeOptionalDueDate(""), UNSCHEDULED_DUE_DATE);
  assert.equal(normalizeOptionalDueDate("   "), UNSCHEDULED_DUE_DATE);
  assert.equal(normalizeOptionalDueDate("2026-09-08"), "2026-09-08");
  assert.equal(isValidIsoDate("2024-02-29"), true);
  assert.equal(isValidIsoDate("2026-02-29"), false);
});

test("calendar helpers produce a stable six-week grid and keyboard-safe date movement", () => {
  const september = calendarMonthCells(2026, 9);
  assert.equal(september.length, 42);
  assert.deepEqual(september[0], { date: "2026-08-30", day: 30, inCurrentMonth: false });
  assert.deepEqual(september.at(-1), { date: "2026-10-10", day: 10, inCurrentMonth: false });
  assert.equal(shiftIsoDate("2026-09-01", -1), "2026-08-31");
  assert.equal(shiftIsoDate("2024-02-28", 1), "2024-02-29");
  assert.equal(shiftIsoMonth("2026-01-31", 1), "2026-02-28");
  assert.equal(shiftIsoMonth("2024-01-31", 1), "2024-02-29");
  assert.equal(calendarMonthCells(1, 1)[0].date, null);
  assert.equal(calendarMonthCells(9999, 12).at(-1).date, null);
});

test("task detail tags wrap inside their summary and the editor uses a controllable date picker", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const dialogs = readFileSync(new URL("../src/dialogs.tsx", import.meta.url), "utf8");
  const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(app, /className="tags" aria-label="任务标签"/);
  assert.match(styles, /\.tags \{[^}]*max-width: 100%;[^}]*flex-wrap: wrap;/);
  assert.match(styles, /\.tags span \{[^}]*max-width: 100%;[^}]*overflow-wrap: anywhere;[^}]*white-space: normal;/);
  assert.doesNotMatch(dialogs, /type="date"/);
  assert.match(dialogs, /role="dialog"[\s\S]*aria-label="选择截止日期"/);
  assert.match(dialogs, /aria-label="年份"[\s\S]*aria-label="月份"/);
  assert.match(dialogs, /清除[\s\S]*今天/);
  assert.match(dialogs, /ArrowLeft[\s\S]*ArrowRight[\s\S]*ArrowUp[\s\S]*ArrowDown/);
});

test("list and board render the same filtered visible task collection", () => {
  const appSource = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(appSource, /<ListView[^>]+tasks=\{sortedTasks\}/);
  assert.match(appSource, /<BoardView[^>]+tasks=\{visibleTasks\}/);
});

test("contextual scope narrows the current project without dropping completed due tasks or pulling in archived tasks", () => {
  const today = "2026-11-30";
  const tasks = [
    { ...makeTask(), id: "done", status: "done", dueDate: today },
    { ...makeTask(), id: "active", status: "in_progress", dueDate: "2026-12-01" },
    { ...makeTask(), id: "hidden", projectId: "other", status: "done", dueDate: today },
    { ...makeTask(), id: "archived", archived: true, status: "done", dueDate: today },
  ];
  const projectTasks = tasksForView(tasks, { kind: "project", projectId: "project-1" }, today);
  assert.deepEqual(filterTaskScope(projectTasks, "all", today).map(({ id }) => id), ["done", "active"]);
  assert.deepEqual(filterTaskScope(projectTasks, "today", today).map(({ id }) => id), ["done"]);
  assert.deepEqual(filterTaskScope(projectTasks, "active", today).map(({ id }) => id), ["active"]);
  assert.deepEqual(filterTaskScope(projectTasks, "done", today).map(({ id }) => id), ["done"]);
});

test("search finds checklist entries, dependencies and display names within the supplied tasks", () => {
  const release = {
    ...makeTask(), id: "release",
    subtasks: [{ id: "s1", title: "执行冒烟测试", completed: true }],
    acceptanceCriteria: [{ id: "c1", title: "通过验收", completed: false }],
    dependencies: ["部署发布清单"],
    attachments: [{ originalName: "Release-Notes.PDF", storageKey: "private-key" }],
    images: [{ originalName: "验收截图.PNG", storageKey: "hidden-image" }],
  };
  const other = { ...makeTask(), id: "other", title: "补充验收说明" };
  const tasks = [other, release];
  for (const [query, expected] of [
    [" 冒烟测试 ", ["release"]],
    ["部署发布清单", ["release"]],
    ["notes.pdf", ["release"]],
    ["截图.png", ["release"]],
    ["验收", ["other", "release"]],
    ["private-key", []],
    ["hidden-image", []],
    ["  ", ["other", "release"]],
  ]) {
    assert.deepEqual(searchTasks(tasks, [], query).map((task) => task.id), expected, query);
  }
  assert.deepEqual(searchTasks([other], [], "冒烟测试"), []);
});

test("search filters only the supplied view and matches task and project details", () => {
  const projects = [{ id: "project-1", name: "MCP Todo", color: "#fff" }];
  const tasks = [
    { ...makeTask(), id: "title", title: "Release check" },
    { ...makeTask(), id: "tag", title: "Other", tags: ["联调"] },
  ];

  assert.deepEqual(searchTasks(tasks, projects, "mcp").map((task) => task.id), ["title", "tag"]);
  assert.deepEqual(searchTasks(tasks.slice(1), projects, "release"), []);
  assert.deepEqual(searchTasks(tasks, projects, "联调").map((task) => task.id), ["tag"]);
});


test("display sorting crosses projects, keeps unknown values last and never mutates manual order", () => {
  const projects = [{ id: "b" }, { id: "a" }];
  const tasks = [
    { ...makeTask(), id: "one", projectId: "a", createdAt: "2026-11-10T10:00:00+08:00", dueDate: "2026-11-11" },
    { ...makeTask(), id: "unknown", projectId: "b", dueDate: "9999-12-31" },
    { ...makeTask(), id: "two", projectId: "b", createdAt: "2026-11-12T00:00:00Z", dueDate: "2026-11-10" },
    { ...makeTask(), id: "tie", projectId: "a", createdAt: "2026-11-12T08:00:00+08:00", dueDate: "bad" },
  ];
  const original = structuredClone(tasks);
  const ids = (key, direction = "desc") => sortTasks(tasks, projects, { key, direction }).map(t => t.id);
  assert.deepEqual(ids("createdAt"), ["two", "tie", "one", "unknown"]);
  assert.deepEqual(ids("createdAt", "asc"), ["one", "two", "tie", "unknown"]);
  assert.deepEqual(ids("dueDate", "asc"), ["two", "one", "unknown", "tie"]);
  assert.deepEqual(ids("project"), ["unknown", "two", "one", "tie"]);
  assert.deepEqual(ids("completedAt"), tasks.map(t => t.id));
  assert.strictEqual(sortTasks(tasks, projects, { key: "manual", direction: "asc" }), tasks);
  assert.deepEqual(tasks, original);
  assert.deepEqual(parseTaskSort("garbage"), { key: "manual", direction: "asc" });
  assert.deepEqual(parseTaskSort('{"key":"no-such-key","direction":"desc"}'), { key: "manual", direction: "asc" });
});

test("audit timestamps preserve creation, reject guessed history and ignore no-op user edits", () => {
  const event = (action, at) => ({ id: action, action, at, actor: "user" });
  const created = "2026-11-01T10:00:00+08:00", edited = "2026-11-10T08:00:00Z";
  assert.deepEqual(taskAuditTimes(makeTask([event("编辑任务", edited)])), { createdAt: null, updatedAt: edited });
  assert.deepEqual(taskAuditTimes(makeTask([event("创建任务", "2026-11-01 10:00"), event("未知操作", edited)])), { createdAt: null, updatedAt: null });
  const task = { ...makeTask([event("创建任务", created)]), createdAt: created, updatedAt: created };
  assert.strictEqual(taskWithUserActivity(task, "编辑任务", { title: task.title }), task);
  const next = taskWithUserActivity(task, "编辑任务", { title: "Changed", createdAt: edited }, new Date(edited));
  assert.equal(next.createdAt, created); assert.equal(next.updatedAt, "2026-11-10T08:00:00.000Z");
  const done = taskWithUserActivity(next, "完成任务", { status: "done" }, new Date("2026-11-11T00:00:00Z"));
  assert.equal(done.completedAt, done.updatedAt);
});


test("completed and updated display order use valid timestamps and keep explicit unknowns", () => {
  const older = { ...makeTask(), id:"older", status:"done", completedAt:"2026-11-01T10:00:00+08:00", updatedAt:"2026-11-02T00:00:00Z" };
  const newer = { ...makeTask(), id:"newer", status:"done", completedAt:"2026-11-02T00:00:00Z", updatedAt:"2026-11-03T00:00:00Z" };
  const unknown = { ...makeTask([{id:"event", action:"Codex 添加附件", actor:"codex", at:"2026-11-04T00:00:00Z"}]), id:"unknown", updatedAt:null };
  for (const key of ["completedAt","updatedAt"]) {
    assert.deepEqual(sortTasks([unknown,older,newer],[],{key,direction:"desc"}).map(t=>t.id), ["newer","older","unknown"]);
    assert.deepEqual(sortTasks([unknown,older,newer],[],{key,direction:"asc"}).map(t=>t.id), ["older","newer","unknown"]);
  }
  assert.equal(taskAuditTimes(unknown).updatedAt, null);
  delete unknown.updatedAt;
  assert.equal(taskAuditTimes(unknown).updatedAt,"2026-11-04T00:00:00Z");
});
