import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { boundedActivity, taskAuditTimes, completionTime, taskWithUserActivity } from "../src/task-activity.ts";
import { aiUpdates, captureIdea, markUpdatesRead, reconcileDailyState, scheduleTask } from "../src/daily-planning.ts";
import { validateWorkspaceCompletion } from "../src/task-validation.ts";
import { importedWorkspaceForSave } from "../src/workspace-backup.ts";
import { checklistEditorEdit, checklistEditsOnLatest, taskFieldEdits } from "../src/task-checklists.ts";
import { applyTaskBatch, editTask, getStickyTaskOrder, moveStickyTask, setTaskColorMark, setTaskPinned } from "../src/workspace-actions.ts";

function fixture(version = 10) {
  return { version, projects: [{ id: "p", name: "P", color: "#fff" }], tasks: [{
    id: "t", projectId: "p", title: "Task", description: "", status: "todo", priority: "medium",
    dueLabel: "", dueDate: "9999-12-31", tags: [], source: "手动创建", archived: false, pinned: true,
    version: 1, subtasks: [], acceptanceCriteria: [], dependencies: [], activity: [],
  }] };
}

// Run the real hook with in-memory React hooks, storage and IPC. No user database,
// timers or browser profile are involved, and all queued operations are flushed.
function driver({ desktop = true, desktopHostWithoutBridge = false, cacheFails = false, readFails = false, loadFails = false, loadPending = false, versionFails = false, versionPending = false, beforeSave, initialDatabase, initialCache, search = "" } = {}) {
  let database = initialDatabase === undefined ? fixture(11) : initialDatabase;
  let versionOverride = null;
  const storageWrites = [], saves = [];
  let cached = initialCache === undefined ? fixture() : initialCache;
  let slot = 0, first = true;
  const states = [], effects = [], listeners = new Map(), timers = [], timeouts = [], calls = [], diagnostics = [];
  const react = {
    useState(initial) {
      const index = slot++;
      if (first) states[index] = typeof initial === "function" ? initial() : initial;
      return [states[index], (value) => { states[index] = typeof value === "function" ? value(states[index]) : value; }];
    },
    useRef(initial) { const index = slot++; if (first) states[index] = { current: initial }; return states[index]; },
    useCallback(callback) { return callback; },
    useEffect(effect) { if (first) effects.push(effect); },
  };
  const window = {
    ...(desktop ? { __TAURI_INTERNALS__: {} } : {}),
    localStorage: {
      getItem() { if (readFails) throw new Error("SecurityError"); return cached === null ? null : JSON.stringify(cached); },
      setItem(key, value) {
        if (cacheFails) throw cacheFails === true ? new Error("QuotaExceededError") : cacheFails;
        storageWrites.push({ key, bytes: Buffer.byteLength(value) });
        if (key !== "todolist-workspace-version-v1") cached = JSON.parse(value);
      },
    },
    addEventListener(name, callback) { listeners.set(name, callback); },
    removeEventListener() {},
    dispatchEvent(event) { listeners.get(event.type)?.(); },
    setInterval(callback) { timers.push(callback); return timers.length; },
    clearInterval() {},
    setTimeout(callback) { timeouts.push(callback); return timeouts.length; },
    clearTimeout(id) { timeouts[id - 1] = null; },
    location: { search, hostname: desktopHostWithoutBridge ? "tauri.localhost" : "localhost", protocol: "http:" },
  };
  const invoke = async (command, args) => {
    calls.push(command);
    if (command === "record_frontend_diagnostic") { diagnostics.push(args.diagnostic); return; }
    if (command === "load_workspace") {
      if (loadFails) throw new Error("SQLite unavailable");
      if (loadPending) return new Promise(() => {});
      return structuredClone(database);
    }
    if (command === "load_workspace_version") {
      if (versionFails) throw new Error("SQLite poll unavailable");
      if (versionPending) return new Promise(() => {});
      return versionOverride ?? database?.version ?? null;
    }
    saves.push(structuredClone(args));
    if (beforeSave) { const hook = beforeSave; beforeSave = undefined; hook(database); }
    if (database && args.workspace.version <= database.version) throw new Error("workspace version conflict");
    database = structuredClone(args.workspace);
    if (command === "restore_workspace") {
      for (const task of database.tasks) task.version = 500;
      return structuredClone(database);
    }
    return structuredClone(database);
  };
  const dependencies = {
    react, "@tauri-apps/api/core": { invoke }, "./seed": { seedWorkspace: fixture() },
    "./task-activity": { boundedActivity, taskAuditTimes, completionTime }, "./task-validation": { validateWorkspaceCompletion },
    "./workspace-actions": { getStickyTaskOrder },
    "./daily-planning": { reconcileDailyState },
  };
  const exports = {};
  const source = ts.transpileModule(readFileSync(new URL("../src/workspace-store.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(source, { exports, require: (name) => {
    assert.ok(dependencies[name], `Unexpected import ${name}`); return dependencies[name];
  }, window, structuredClone, console: { info() {}, warn() {}, error() {} }, URLSearchParams, CustomEvent: class { constructor(type) { this.type = type; } } });
  const render = () => { slot = 0; const hook = exports.useWorkspace(true); first = false; return hook; };
  render();
  return {
    render, calls, diagnostics, saves, storageWrites, get database() { return database; }, get cached() { return cached; },
    async flush() { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)); return render(); },
    async mount() { for (const effect of effects) effect(); return this.flush(); },
    async poll() { for (const timer of timers) timer(); return this.flush(); },
    async timeout() { for (const callback of [...timeouts]) callback?.(); return this.flush(); },
    failCache(value) { cacheFails = value; },
    failLoad(value) { loadFails = value; },
    hangLoad(value) { loadPending = value; },
    failVersion(value) { versionFails = value; },
    hangVersion(value) { versionPending = value; },
    reportVersion(value) { versionOverride = value; },
    replaceBrowserCache(value) { cached = value; },
  };
}

test("desktop waits for SQLite before showing any cached workspace or saved status", async () => {
  const run = driver({ initialDatabase: fixture(101), initialCache: fixture(1) });
  const before = run.render();
  assert.equal(before.ready, false);
  assert.equal(before.loaded, false);
  assert.equal(before.storageState, "loading");
  assert.equal(before.workspace.projects.length, 0);
  const after = await run.mount();
  assert.equal(after.ready, true);
  assert.equal(after.loaded, true);
  assert.equal(after.workspace.version, 101);
  assert.equal(after.storageState, "saved");
  assert.equal(after.readTrace.version, 101);
  assert.equal(after.readTrace.projects, 1);
  assert.deepEqual(run.diagnostics.map((entry) => entry.event), ["bridge_ready", "initial_read_started", "workspace_applied"]);
  assert.equal(run.diagnostics.at(-1).tasks, 1);
  assert.equal(JSON.stringify(run.diagnostics).includes("Task"), false);
});

test("failed desktop load stays distinct from a valid empty library and blocks writes", async () => {
  const run = driver({ loadFails: true, initialCache: fixture(10) });
  const failed = await run.mount();
  assert.equal(failed.ready, true);
  assert.equal(failed.loaded, false);
  assert.equal(failed.storageState, "error");
  assert.match(failed.storageMessage, /SQLite unavailable/);
  assert.equal(failed.readTrace.status, "error");
  failed.commit(update({ title: "Must not save" }));
  assert.equal(run.calls.includes("save_workspace"), false);
  run.failLoad(false);
  const recovered = await (failed.refresh(), run.flush());
  assert.equal(recovered.loaded, true);
  assert.equal(recovered.workspace.version, 11);
});

test("hanging first read times out instead of showing the first-use empty state", async () => {
  const run = driver({ loadPending: true, initialCache: fixture(10) });
  const loading = await run.mount();
  assert.equal(loading.storageState, "loading");
  const failed = await run.timeout();
  assert.equal(failed.loaded, false);
  assert.equal(failed.ready, true);
  assert.equal(failed.storageState, "error");
  assert.match(failed.storageMessage, /读取超时/);
});

test("desktop host without Tauri bridge reports failure instead of reading browser cache", async () => {
  const run = driver({ desktop: false, desktopHostWithoutBridge: true, initialCache: fixture(10) });
  const failed = await run.mount();
  assert.equal(failed.loaded, false);
  assert.equal(failed.workspace.projects.length, 0);
  assert.match(failed.storageMessage, /桌面桥接不可用/);
});

test("poll errors are visible and a later successful poll applies MCP changes", async () => {
  const run = driver();
  const initial = await run.mount();
  assert.equal(initial.workspace.version, 11);
  run.failVersion(true);
  const failed = await run.poll();
  assert.equal(failed.storageState, "error");
  assert.match(failed.storageMessage, /同步检查失败/);
  run.failVersion(false);
  run.database.version++;
  run.database.tasks[0].title = "MCP";
  const recovered = await run.poll();
  assert.equal(recovered.workspace.tasks[0].title, "MCP");
  assert.equal(recovered.storageState, "saved");
});

test("hanging version poll times out and reports a synchronization error", async () => {
  const run = driver();
  await run.mount();
  run.hangVersion(true);
  await run.poll();
  const failed = await run.timeout();
  assert.equal(failed.storageState, "error");
  assert.match(failed.storageMessage, /同步检查失败.*读取超时/);
  assert.equal(failed.workspace.version, 11);
});

test("poll refuses a snapshot older than its reported version", async () => {
  const run = driver();
  await run.mount();
  run.reportVersion(12);
  const failed = await run.poll();
  assert.equal(failed.workspace.version, 11);
  assert.equal(failed.storageState, "error");
  assert.match(failed.storageMessage, /快照与版本不一致/);
});

test("new desktop and browser workspaces start empty while the browser demo remains explicit", async () => {
  const desktop = driver({ initialDatabase: null, initialCache: null });
  const desktopHook = await desktop.mount();
  assert.deepEqual(desktopHook.workspace.projects, []);
  assert.deepEqual(desktopHook.workspace.tasks, []);
  assert.deepEqual(desktop.database.tasks, []);

  const browser = driver({ desktop: false, initialCache: null });
  assert.deepEqual((await browser.mount()).workspace.tasks, []);
  const demo = driver({ desktop: false, initialCache: null, search: "?demo=1" });
  assert.equal((await demo.mount()).workspace.tasks[0].title, "Task");
});

const update = (patch) => (current) => ({ ...current, version: current.version + 1,
  tasks: current.tasks.map((task) => taskWithUserActivity(task, "用户操作", patch)),
});

test("desktop only announces the persisted version once, even in a large workspace", async () => {
  const initialDatabase = fixture();
  const base = initialDatabase.tasks[0];
  initialDatabase.tasks = Array.from({ length: 4000 }, (_, i) => ({ ...base, id: "t-" + i, title: "Task " + i, pinned: false }));
  const run = driver({ initialDatabase });
  const hook = await run.mount();
  const atMount = run.storageWrites.length;
  hook.commit((w) => ({ ...w, version: w.version + 1,
    tasks: [{ ...w.tasks[0], version: 2, title: "Saved" }, ...w.tasks.slice(1)] }));
  await run.flush();
  assert.equal(run.database.tasks[0].title, "Saved");
  assert.deepEqual({ atMount, writes: run.storageWrites }, { atMount: 0, writes: [{ key: "todolist-workspace-version-v1", bytes: 2 }] });
  run.database.version++;
  await run.poll();
  assert.equal(run.storageWrites.length, 1);
});

const note = { id: "new", title: "A note", description: "Repro", projectId: "p", date: null, at: "2026-12-27T00:00:00Z" };
const selection = { taskId: note.id, paths: ["C:/examples/note.md"] };
test("a capture replays file selection on conflict without persisting source paths", async () => {
  const run = driver({ beforeSave(db) { db.version++; db.tasks[0].title = "MCP"; } });
  const hook = await run.mount();
  const saved = await hook.saveCapture((w) => captureIdea(w, note), selection);
  assert.equal(saved.tasks[0].title, "MCP");
  assert.equal(saved.tasks[1].description, "Repro");
  assert.deepEqual(run.saves.map((save) => save.captureFiles), [selection, selection]);
  assert.ok(run.saves.every((save) => !JSON.stringify(save.workspace).includes("C:/examples")));
  assert.equal(run.database.tasks.length, 2);
  assert.equal((await run.flush()).storageState, "merged");
});

test("capture waits for its managed copies before showing the task", async () => {
  const run = driver();
  const hook = await run.mount();
  const submitted = hook.saveCapture((w) => captureIdea(w, note), selection);
  assert.equal(run.render().storageState, "saving");
  assert.equal(run.render().workspace.tasks.length, 1);
  await submitted;
  assert.equal((await run.flush()).workspace.tasks.length, 2);
});

test("a browser quota error explains how to retry without exposing storage internals", async () => {
  const run = driver({ desktop: false });
  const hook = await run.mount();
  run.failCache(new DOMException("Failed to execute setItem for private storage key", "QuotaExceededError"));
  assert.equal(await hook.saveCapture((w) => captureIdea(w, note)), null);
  const after = await run.flush();
  assert.match(after.storageMessage, /空间不足/);
  assert.doesNotMatch(after.storageMessage, /setItem|private storage/);
  assert.equal(after.workspace.tasks.length, 1);
});

test("a failed attachment save cannot report success or leave a phantom task", async () => {
  const run = driver({ beforeSave() { throw new Error("selected file unavailable"); } });
  const hook = await run.mount();
  assert.equal(await hook.saveCapture((w) => captureIdea(w, note), selection), null);
  const reloaded = await run.flush();
  assert.equal(reloaded.storageState, "error");
  assert.equal(reloaded.workspace.tasks.length, 1);
  assert.equal(run.database.tasks.length, 1);
  assert.equal(run.storageWrites.length, 0);
  assert.equal((await reloaded.saveCapture((w) => captureIdea(w, note), selection)).tasks.length, 2);
});

test("a browser capture confirms the actual write and reports quota failure", async () => {
  const run = driver({ desktop: false });
  const hook = await run.mount();
  run.failCache(true);
  assert.equal(await hook.saveCapture((w) => captureIdea(w, note)), null);
  assert.equal(run.cached.tasks.length, 1);
  run.failCache(false);
  const saved = await hook.saveCapture((w) => captureIdea(w, note));
  assert.equal(saved.tasks.length, 2);
  assert.equal(run.cached.tasks[1].description, "Repro");
  assert.equal(await hook.saveCapture((w) => captureIdea(w, note)), null);
});

test("desktop cache quota cannot hide a loaded workspace or turn a saved database write into failure", async () => {
  const run = driver({ cacheFails: true });
  let hook = await run.mount();
  assert.equal(hook.workspace.version, 11);
  assert.equal(hook.storageState, "saved");
  hook.commit(update({ title: "Saved" }));
  hook = await run.flush();
  assert.equal(run.database.tasks[0].title, "Saved");
  assert.equal(hook.workspace.version, run.database.version);
  assert.equal(hook.storageState, "saved");
  run.database.version++;
  run.database.tasks[0].title = "MCP";
  hook = await run.poll();
  assert.equal(hook.workspace.tasks[0].title, "MCP");
  const reads = run.calls.filter((command) => command === "load_workspace").length;
  await run.poll();
  assert.equal(run.calls.filter((command) => command === "load_workspace").length, reads);
});

test("desktop still loads SQLite when reading localStorage is prohibited", async () => {
  const run = driver({ readFails: true, cacheFails: true });
  assert.equal((await run.mount()).workspace.version, 11);
});

test("a no-op workspace action does not save or increment the revision", async () => {
  const run = driver();
  const hook = await run.mount();
  const beforeVersion = hook.workspace.version;
  const beforeSaves = run.calls.filter((command) => command === "save_workspace").length;
  hook.commit((current) => current);
  const after = await run.flush();
  assert.equal(after.workspace.version, beforeVersion);
  assert.equal(run.database.version, beforeVersion);
  assert.equal(run.calls.filter((command) => command === "save_workspace").length, beforeSaves);
});

test("browser persistence failure is visible, rolls back and permits the next save", async () => {
  const run = driver({ desktop: false });
  let hook = await run.mount();
  run.failCache(true);
  hook.commit(update({ title: "Unsaved" }));
  hook = await run.flush();
  assert.equal(hook.storageState, "error");
  assert.match(hook.storageMessage, /QuotaExceededError/);
  assert.equal(hook.workspace.tasks[0].title, "Task");
  assert.equal(run.cached.tasks[0].title, "Task");
  run.failCache(false);
  hook.commit(update({ title: "Retry" }));
  hook = await run.flush();
  assert.equal(hook.storageState, "saved");
  assert.equal(run.cached.tasks[0].title, "Retry");
});

for (const action of ["完成任务", "状态更新为已完成", "从便签完成任务"]) {
  test(`${action} rejects completion when MCP adds an unconfirmed criterion before save`, async () => {
    const run = driver({ beforeSave(database) {
      database.version++;
      database.tasks[0].version++;
      database.tasks[0].acceptanceCriteria.push({ id: "new", title: "MCP criterion", completed: false });
    } });
    let hook = await run.mount();
    hook.commit((current) => ({ ...current, version: current.version + 1,
      tasks: current.tasks.map((task) => taskWithUserActivity(task, action, { status: "done" })),
    }));
    hook = await run.flush();
    assert.equal(hook.storageState, "error");
    assert.match(hook.storageMessage, /验收标准/);
    assert.equal(run.database.tasks[0].status, "todo");
    assert.equal(hook.workspace.tasks[0].acceptanceCriteria.length, 1);
    assert.equal(run.calls.filter((command) => command === "save_workspace").length, 1);
  });
}

test("GUI conflict replay preserves a newer MCP completion while editing another field", async () => {
  const completedAt = "2026-10-20T08:12:34Z";
  const run = driver({ beforeSave(database) {
    database.version++;
    database.tasks[0].version++;
    database.tasks[0].status = "done";
    database.tasks[0].completedAt = completedAt;
  } });
  const hook = await run.mount();
  hook.commit((current) => ({ ...current, version: current.version + 1,
    tasks: current.tasks.map((task) => taskWithUserActivity(task, "编辑任务", { description: "GUI edit" })),
  }));
  const saved = await run.flush();
  assert.equal(saved.storageState, "merged");
  assert.equal(run.database.tasks[0].status, "done");
  assert.equal(run.database.tasks[0].completedAt, completedAt);
  assert.equal(run.database.tasks[0].description, "GUI edit");
});

test("conflict replay still preserves unrelated MCP changes when acceptance is confirmed", async () => {
  const run = driver({ beforeSave(database) {
    database.version++;
    database.tasks[0].description = "MCP description";
    database.tasks[0].acceptanceCriteria.push({ id: "a", title: "Verified", completed: true });
  } });
  const hook = await run.mount();
  hook.commit(update({ status: "done" }));
  const saved = await run.flush();
  assert.equal(saved.storageState, "merged");
  assert.equal(saved.workspace.tasks[0].status, "done");
  assert.equal(saved.workspace.tasks[0].description, "MCP description");
});

test("an action queued behind a rejected completion preserves the latest MCP criteria", async () => {
  const run = driver({ beforeSave(database) {
    database.version++;
    database.tasks[0].version++;
    database.tasks[0].acceptanceCriteria.push({ id: "new", title: "MCP criterion", completed: false });
  } });
  const hook = await run.mount();
  hook.commit(update({ status: "done" }));
  hook.commit(update({ title: "Queued title" }));
  const saved = await run.flush();
  assert.equal(run.database.tasks[0].status, "todo");
  assert.equal(run.database.tasks[0].acceptanceCriteria[0].title, "MCP criterion");
  assert.equal(run.database.tasks[0].title, "Queued title");
  assert.equal(saved.workspace.version, run.database.version);
});

test("restore retries on a concurrent MCP write and queued UI actions use authoritative restored versions", async () => {
  const run = driver({ beforeSave(database) { database.version++; database.tasks[0].version = 90; } });
  const hook = await run.mount();
  hook.commit((current) => importedWorkspaceForSave(fixture(), current), true);
  hook.commit(update({ title: "After restore" }));
  const saved = await run.flush();
  assert.equal(run.calls.filter((command) => command === "restore_workspace").length, 2);
  assert.equal(saved.workspace.tasks[0].version, 501);
  assert.equal(run.database.tasks[0].title, "After restore");
});

test("an editor title change survives a conflict without reverting MCP fields or checkboxes", async () => {
  const external = {
    description: "Progress from AI", status: "in_progress", priority: "high", tags: ["ai"],
    dueDate: "2026-12-28", dueLabel: "2026-12-28", dependencies: ["Approval"],
    acceptanceCriteria: [{ id: "confirm", title: "Check", completed: true }],
    subtasks: [{ id: "s", title: "New step", completed: false }],
  };
  const run = driver({ beforeSave(database) {
    database.version++;
    Object.assign(database.tasks[0], external, { version: 2 });
  } });
  const hook = await run.mount();
  const initial = hook.workspace.tasks[0];
  const draft = { ...initial, tags: "", dueDate: "" };
  assert.equal(hook.commit((current) => editTask(current, "t", taskFieldEdits(initial, draft))), false);
  assert.ok(!run.calls.includes("save_workspace"));
  const patch = taskFieldEdits(initial, { ...draft, title: "My title" });
  hook.commit((current) => editTask(current, "t", patch));
  const saved = await run.flush();
  assert.equal(saved.storageState, "merged");
  const task = run.database.tasks[0];
  assert.equal(task.title, "My title");
  for (const [key, value] of Object.entries(external)) assert.deepEqual(task[key], value, key);
  assert.equal(task.version, 3);
  assert.equal(task.activity.length, 1);
  assert.equal(run.calls.filter((command) => command === "save_workspace").length, 2);
});

test("a batch retry with no remaining visible selections does not write a second time", async () => {
  for (const action of ["archive", "delete"]) {
    const archived = action === "delete";
    const run = driver({ beforeSave(database) {
      database.version++;
      database.tasks[0].title = "Renamed by AI";
    } });
    Object.assign(run.database.tasks[0], { archived, pinned: false, attachments: [], images: [] });
    const hook = await run.mount();
    const filter = { view: { kind: archived ? "archived" : "all" }, scope: "all", searchQuery: "Task", today: "2026-12-26" };
    hook.commit((current) => applyTaskBatch(current, ["t"], filter, action));
    const saved = await run.flush();
    assert.equal(saved.storageState, "merged", action);
    assert.equal(run.calls.filter((command) => command === "save_workspace").length, 1, action);
    assert.equal(run.database.tasks[0].title, "Renamed by AI", action);
    assert.equal(run.database.tasks[0].archived, archived, action);
    assert.deepEqual(run.database.tasks[0].activity, [], action);
  }
});

test("an editor retry preserves latest checkbox state instead of re-confirming an MCP change", async () => {
  const run = driver({ beforeSave(database) {
    database.version++;
    database.tasks[0].acceptanceCriteria[0].completed = false;
  } });
  run.database.tasks[0].acceptanceCriteria = [
    { id: "a", title: "A", completed: true }, { id: "b", title: "B", completed: true },
  ];
  const hook = await run.mount();
  const acceptanceCriteria = checklistEditorEdit(hook.workspace.tasks[0].acceptanceCriteria, hook.workspace.tasks[0].acceptanceCriteria.map((item) => ({
    id: item.id,
    title: item.id === "a" ? "A renamed" : item.title,
  })));
  const edits = { status: "done", acceptanceCriteria };
  hook.commit((current) => ({ ...current, version: current.version + 1,
    tasks: current.tasks.map((task) => taskWithUserActivity(task, "编辑任务", checklistEditsOnLatest(task, edits))),
  }));
  const saved = await run.flush();
  assert.equal(saved.storageState, "error");
  assert.equal(saved.workspace.tasks[0].status, "todo");
  assert.equal(saved.workspace.tasks[0].acceptanceCriteria[0].completed, false);
});

test("sticky moves replay against current pins and preserve all task records", async () => {
  const initialCache = fixture();
  initialCache.projects.push({ id: "other-project", name: "Other", color: "#a33" });
  const base = initialCache.tasks[0];
  initialCache.tasks.push({ ...base, id: "other", projectId: "other-project" });
  const run = driver({ desktop: false, initialCache });
  const state = await run.mount();
  assert.deepEqual(state.workspace.stickyTaskOrder, ["t", "other"]);

  const concurrent = structuredClone(run.cached);
  concurrent.tasks.push({ ...concurrent.tasks[0], id: "concurrent" });
  concurrent.tasks[0].title = "Edited in the other window";
  concurrent.tasks[0].version = 3;
  concurrent.tasks[0].updatedAt = "2026-12-01T14:20:00Z";
  concurrent.version += 1;
  concurrent.stickyTaskOrder.push("concurrent");
  run.replaceBrowserCache(concurrent);
  state.commit((current) => moveStickyTask(current, "other", "t", "before"));
  assert.deepEqual(run.cached.stickyTaskOrder, ["other", "t", "concurrent"]);
  assert.deepEqual(run.cached.tasks, concurrent.tasks);
  assert.equal(run.cached.version, concurrent.version + 1);

  state.commit((current) => setTaskPinned(current, "other", false));
  assert.deepEqual(run.cached.stickyTaskOrder, ["t", "concurrent"]);
  state.commit((current) => setTaskPinned(current, "other", true));
  assert.deepEqual(run.cached.stickyTaskOrder, ["t", "concurrent", "other"]);

  const beforeNoOp = run.cached;
  assert.equal(state.commit((current) => moveStickyTask(current, "other", "removed", "before")), false);
  assert.equal(run.cached, beforeNoOp);
});

test("native sticky rebase leaves a concurrently archived target out of the order", async () => {
  const initialDatabase = fixture();
  initialDatabase.tasks.push({ ...initialDatabase.tasks[0], id: "other" });
  initialDatabase.stickyTaskOrder = ["t", "other"];
  const run = driver({ initialDatabase, beforeSave(latest) {
    latest.version += 1;
    latest.tasks[0].archived = true;
    latest.tasks[0].pinned = false;
    latest.stickyTaskOrder.shift();
  } });
  const state = await run.mount();
  state.commit((current) => moveStickyTask(current, "other", "t", "before"));
  await run.flush();
  assert.deepEqual(run.database.stickyTaskOrder, ["other"]);
  assert.equal(run.database.version, initialDatabase.version);
  assert.equal(run.render().workspace.tasks[0].archived, true);
});

test("a read and a queued daily plan survive a new MCP event at exactly the same timestamp", async () => {
  const initialDatabase = fixture();
  const event = { id: "old", action: "Codex 更新任务", actor: "codex", at: "2026-12-31T23:59:59Z" };
  initialDatabase.tasks[0].activity = [event];
  initialDatabase.aiUpdates = [{ taskId: "t", activityId: "old", unread: true }];
  const run = driver({ initialDatabase, beforeSave(latest) {
    latest.version++;
    latest.tasks[0].version++;
    latest.tasks[0].title = "MCP name";
    latest.tasks[0].dueDate = "2026-12-31";
    latest.tasks[0].activity.push({ ...event, id: "same-time" });
    latest.aiUpdates.push({ taskId: "t", activityId: "same-time", unread: true });
  } });
  const state = await run.mount();
  const visible = aiUpdates(state.workspace);
  state.commit((current) => markUpdatesRead(current, visible));
  state.commit((current) => scheduleTask(current, "t", "2027-01-01", null));
  await run.flush();
  assert.deepEqual(run.database.aiUpdates.map((e) => e.unread), [false, true]);
  assert.deepEqual(run.database.dailyPlan, [{ taskId: "t", date: "2027-01-01" }]);
  assert.equal(run.database.tasks[0].title, "MCP name");
  assert.equal(run.database.tasks[0].dueDate, "2026-12-31");
  assert.equal(run.database.tasks[0].version, 2);
  assert.equal(run.database.tasks[0].activity.length, 2);
});

test("postponement cannot overwrite a concurrently rescheduled or archived task", async () => {
  for (const archived of [true, false]) {
    const initialDatabase = fixture();
    initialDatabase.dailyPlan = [{ taskId: "t", date: "2026-12-30" }];
    const run = driver({ initialDatabase, beforeSave(latest) {
      latest.version++;
      latest.tasks[0].archived = archived;
      latest.dailyPlan = archived ? [] : [{ taskId: "t", date: "2026-12-31" }];
    } });
    const state = await run.mount();
    state.commit((current) => scheduleTask(current, "t", "2027-01-01", "2026-12-30"));
    await run.flush();
    assert.equal(run.calls.filter((c) => c === "save_workspace").length, 1);
    assert.deepEqual(run.database.dailyPlan, archived ? [] : [{ taskId: "t", date: "2026-12-31" }]);
  }
});

test("archiving unplans a task while completed and reopened tasks keep their plan", async () => {
  const cache = fixture();
  cache.dailyPlan = [{ taskId: "t", date: "2026-12-30" }];
  const run = driver({ desktop: false, initialCache: cache });
  const state = await run.mount();
  const patch = (edits) => state.commit((w) => ({ ...w, version: w.version + 1, tasks: [taskWithUserActivity(w.tasks[0], "编辑任务", edits)] }));
  patch({ status: "done" });
  patch({ status: "todo" });
  assert.deepEqual(run.cached.dailyPlan, cache.dailyPlan);
  patch({ archived: true, pinned: false });
  patch({ archived: false });
  assert.deepEqual(run.cached.dailyPlan, []);
});

test("color mark rebase changes only the requested color after a concurrent edit", async () => {
  const initialDatabase = fixture();
  const run = driver({ initialDatabase, beforeSave(latest) {
    latest.version += 1;
    latest.tasks[0].version += 1;
    latest.tasks[0].title = "MCP edited the title";
  } });
  const state = await run.mount();
  state.commit((current) => setTaskColorMark(current, "t", "coral"));
  await run.flush();
  assert.equal(run.database.tasks[0].title, "MCP edited the title");
  assert.equal(run.database.tasks[0].version, 3);
  assert.equal(run.database.tasks[0].colorMark, "coral");
  assert.equal(state.commit((current) => setTaskColorMark(current, "t", "coral")), false);
  state.commit((current) => setTaskColorMark(current, "t", null));
  await run.flush();
  assert.equal(run.database.tasks[0].colorMark, null);
});
