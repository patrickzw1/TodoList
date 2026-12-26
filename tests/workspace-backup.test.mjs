import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BACKUP_SCHEMA_VERSION, createWorkspaceBackup, importedWorkspaceForSave, parseWorkspaceBackup } from "../src/workspace-backup.ts";

function workspace() {
  return {
    version: 8,
    projects: [{ id: "project-1", name: "TodoList", color: "#1264f4" }],
    tasks: [{
      id: "task-1", projectId: "project-1", title: "Backup", description: "", status: "todo", priority: "medium",
      dueLabel: "未安排", dueDate: "9999-12-31", tags: [], source: "手动创建", archived: false, pinned: false,
      version: 2, subtasks: [], acceptanceCriteria: [], dependencies: [], activity: [],
    }],
  };
}

test("historical Codex and new local AI client origins round trip", () => {
  for (const [source, actor] of [["Codex 创建", "codex"], ["Claude Code 创建", "claude_code"], ["DeepSeek Harness 创建", "deepseek_harness"], ["AI 创建", "ai"]]) {
    const fixture = workspace(); fixture.tasks[0].source = source;
    fixture.tasks[0].activity = [{ id: "activity-1", action: "fixture", actor, at: "2026-09-29" }];
    const result = parseWorkspaceBackup(JSON.stringify(createWorkspaceBackup(fixture)));
    assert.equal(result.workspace.tasks[0].source, source); assert.equal(result.workspace.tasks[0].activity[0].actor, actor);
  }
});

test("browser backups default to the current application version", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(createWorkspaceBackup(workspace()).appVersion, manifest.version);
});

test("TodoList backup round trips its metadata and workspace", () => {
  const backup = createWorkspaceBackup(workspace(), 1788494400, "0.1.0");
  const parsed = parseWorkspaceBackup(JSON.stringify(backup));
  assert.equal(parsed.schemaVersion, BACKUP_SCHEMA_VERSION);
  assert.equal(parsed.exportedAt, 1788494400);
  assert.equal(parsed.workspace.projects[0].name, "TodoList");
  assert.equal(parsed.workspace.tasks[0].title, "Backup");
  assert.deepEqual(parsed.workspace.tasks[0].attachments, []);
  assert.deepEqual(parsed.managedFiles, []);
});

test("backup preserves completedAt and leaves unrecorded legacy completion unknown", () => {
  const fixture = workspace();
  fixture.tasks[0].status = "done";
  fixture.tasks[0].completedAt = "2026-10-20T14:12:34+08:00";
  const restored = parseWorkspaceBackup(JSON.stringify(createWorkspaceBackup(fixture)));
  assert.equal(restored.workspace.tasks[0].completedAt, fixture.tasks[0].completedAt);
  assert.equal(restored.workspace.tasks[0].dueDate, "9999-12-31");
  delete fixture.tasks[0].completedAt;
  assert.equal(parseWorkspaceBackup(JSON.stringify(createWorkspaceBackup(fixture))).workspace.tasks[0].completedAt, null);
  for (const invalid of ["", "2026-10-20 14:12:34", "2026-02-30T12:00:00Z", "2026-10-20T24:00:00Z"]) {
    fixture.tasks[0].completedAt = invalid;
    assert.throws(() => createWorkspaceBackup(fixture), /任务完成时间/);
  }
});

test("legacy backups remain readable and managed file keys can be remapped without changing metadata", async () => {
  const { remapManagedFileStorageKeys } = await import("../src/workspace-backup.ts");
  const legacy = createWorkspaceBackup(workspace());
  legacy.schemaVersion = 1;
  delete legacy.managedFiles;
  const parsed = parseWorkspaceBackup(JSON.stringify(legacy));
  assert.deepEqual(parsed.managedFiles, []);
  parsed.workspace.tasks[0].attachments = [{ id: "f", originalName: "a.pdf", mediaType: "application/pdf", size: 2, storageKey: "attachments/old.pdf", addedAt: "now" }];
  const remapped = remapManagedFileStorageKeys(parsed.workspace, [{ originalStorageKey: "attachments/old.pdf", newStorageKey: "attachments/new.pdf" }]);
  assert.equal(remapped.tasks[0].attachments[0].storageKey, "attachments/new.pdf");
  assert.equal(parsed.workspace.tasks[0].attachments[0].storageKey, "attachments/old.pdf");
});

test("TodoList backup rejects unsupported versions and malformed JSON", () => {
  const backup = createWorkspaceBackup(workspace());
  assert.throws(() => parseWorkspaceBackup(JSON.stringify({ ...backup, schemaVersion: BACKUP_SCHEMA_VERSION + 1 })), /不支持备份格式版本/);
  assert.throws(() => parseWorkspaceBackup("not json"), /不是有效的 TodoList JSON/);
});

test("TodoList backup rejects duplicate ids and orphaned tasks", () => {
  const duplicate = workspace();
  duplicate.projects.push({ ...duplicate.projects[0] });
  assert.throws(() => createWorkspaceBackup(duplicate), /重复的项目 ID/);

  const orphan = workspace();
  orphan.tasks[0].projectId = "missing";
  assert.throws(() => createWorkspaceBackup(orphan), /不存在的项目/);
});

test("import uses the latest persisted version instead of the backup version", () => {
  const imported = workspace();
  imported.version = 2;
  const current = { ...workspace(), version: 41 };
  const restored = importedWorkspaceForSave(imported, current);
  assert.equal(restored.version, 42);
  assert.ok(restored.tasks[0].version > current.tasks[0].version);
  assert.ok(importedWorkspaceForSave(imported, restored).tasks[0].version > restored.tasks[0].version);
  assert.equal(imported.version, 2);
});

test("restore rebases every task beyond current and imported versions without mutating inputs", () => {
  const current = workspace();
  current.tasks[0].version = 80;
  const imported = workspace();
  imported.tasks.push({ ...imported.tasks[0], id: "old-deleted-task", version: 200 });
  const restored = importedWorkspaceForSave(imported, current);
  assert.deepEqual(restored.tasks.map((task) => task.version), [201, 201]);
  assert.equal(current.tasks[0].version, 80);
  assert.equal(imported.tasks[0].version, 2);
  assert.throws(() => importedWorkspaceForSave(imported, { ...current, version: Number.MAX_SAFE_INTEGER }), /安全上限/);
});


test("backup retains audit timestamps without dating undated legacy tasks on restore", () => {
  const fixture = workspace();
  fixture.tasks[0].createdAt = "2026-11-01T10:00:00+08:00";
  fixture.tasks[0].updatedAt = "2026-11-12T00:00:00Z";
  const parsed = parseWorkspaceBackup(JSON.stringify(createWorkspaceBackup(fixture)));
  const restored = importedWorkspaceForSave(parsed.workspace, workspace());
  assert.equal(restored.tasks[0].createdAt, fixture.tasks[0].createdAt);
  assert.equal(restored.tasks[0].updatedAt, fixture.tasks[0].updatedAt);
  delete fixture.tasks[0].createdAt; delete fixture.tasks[0].updatedAt;
  const legacy = parseWorkspaceBackup(JSON.stringify(createWorkspaceBackup(fixture))).workspace.tasks[0];
  assert.equal(legacy.createdAt, null); assert.equal(legacy.updatedAt, null);
  fixture.tasks[0].createdAt = "2026-11-12";
  assert.throws(() => createWorkspaceBackup(fixture), /包含时区/);
});

test("backup and restore preserve color marks and independent note order", () => {
  const fixture = workspace();
  fixture.tasks[0].colorMark = "sky";
  fixture.tasks[0].pinned = true;
  fixture.tasks.push({ ...fixture.tasks[0], id: "next", colorMark: undefined });
  fixture.stickyTaskOrder = ["next", "task-1"];
  const parsed = parseWorkspaceBackup(JSON.stringify(createWorkspaceBackup(fixture)));
  const restored = importedWorkspaceForSave(parsed.workspace, workspace());
  assert.deepEqual(restored.stickyTaskOrder, ["next", "task-1"]);
  assert.deepEqual(restored.tasks.map(task => task.colorMark), ["sky", undefined]);
  fixture.tasks[0].colorMark = "arbitrary-css";
  assert.throws(() => createWorkspaceBackup(fixture), /颜色标注格式/);
});
