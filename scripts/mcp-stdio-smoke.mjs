import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const tempDirectory = await mkdtemp(join(tmpdir(), "todolist-mcp-smoke-"));
const databasePath = join(tempDirectory, "todolist.sqlite");
const attachmentSource = join(tempDirectory, "smoke.pdf");
const imageSource = join(tempDirectory, "smoke.png");
const appVersion = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
const executableName = process.platform === "win32" ? "todolist-mcp.exe" : "todolist-mcp";
const sourceExecutable = process.env.TODOLIST_MCP_EXECUTABLE || join(process.cwd(), "target", "development", "release", executableName);
const executable = join(tempDirectory, executableName);
await copyFile(sourceExecutable, executable);
const task = (id, projectId, archived = false) => ({
  id, projectId, title: id, description: "", status: "todo", priority: "medium",
  dueLabel: "未安排", dueDate: "9999-12-31", tags: [], source: "smoke", archived,
  pinned: false, version: 1, subtasks: [], acceptanceCriteria: [], attachments: [], images: [], dependencies: [], activity: [],
});
const fixture = {
  version: 1,
  projects: [
    { id: "project-1", name: "One", color: "#1264f4" },
    { id: "project-2", name: "Two", color: "#258ca6" },
  ],
  tasks: [task("task-a", "project-1"), task("task-x", "project-2"), task("task-b", "project-1"), task("task-z", "project-1", true)],
};
fixture.tasks[0].activity = [
  { id: "activity-old", action: "Created", actor: "test", at: "2026-09-09 09:00" },
  { id: "activity-new", action: "Updated", actor: "test", at: "2026-09-09 10:00" },
];
const database = new DatabaseSync(databasePath);
database.exec("CREATE TABLE workspace_snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, payload_json TEXT NOT NULL, updated_at INTEGER NOT NULL)");
database.prepare("INSERT INTO workspace_snapshot (id, version, payload_json, updated_at) VALUES (1, ?, ?, ?)")
  .run(fixture.version, JSON.stringify(fixture), Math.floor(Date.now() / 1000));
database.close();
await writeFile(attachmentSource, "attachment source");
await writeFile(imageSource, "image source");

const child = spawn(executable, ["--client", "codex"], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    TODOLIST_DB_PATH: databasePath,
  },
  stdio: ["pipe", "pipe", "pipe"],
});
console.log(`MCP smoke executable: ${executable}`);

const responses = new Map();
let stderr = "";
let output = "";

child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => { stderr += chunk; });
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  output += chunk;
  const lines = output.split(/\r?\n/);
  output = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.id !== undefined) responses.set(message.id, message);
  }
});

function send(message) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

async function waitFor(id) {
  const deadline = Date.now() + 10_000;
  while (!responses.has(id)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for response ${id}. stderr: ${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return responses.get(id);
}

let requestId = 2;
async function callTool(name, args) {
  if (["create_task", "update_task", "add_task_attachment", "add_task_image"].includes(name)) args = { response: "full", ...args };
  if (name === "list_tasks") args = { projection: "full", ...args };
  const id = ++requestId;
  send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  const response = await waitFor(id);
  if (response.error) throw new Error(JSON.stringify(response.error));
  return response.result;
}

function toolJson(result) {
  if (result.isError) throw new Error(result.content?.[0]?.text || "Tool call failed");
  return JSON.parse(result.content[0].text);
}

try {
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "todolist-smoke", version: appVersion },
    },
  });
  const initialized = await waitFor(1);
  if (initialized.error) throw new Error(JSON.stringify(initialized.error));
  for (const capability of ["tool schemas", "workspace_info", "untrusted", "request_id"]) {
    if (!initialized.result.instructions?.includes(capability)) throw new Error(`Missing MCP capability guidance: ${capability}`);
  }

  send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const listed = await waitFor(2);
  if (listed.error) throw new Error(JSON.stringify(listed.error));

  const toolNames = listed.result.tools.map((tool) => tool.name).sort();
  const expected = ["batch_update", "task_stats", "list_task_files", "remove_task_files", "read_task_file", "search_file_content", "workspace_info", "add_task_attachment", "add_task_image", "create_project", "create_task", "get_task", "get_task_activity", "list_projects", "list_tasks", "reorder_tasks", "update_task"].sort();
  if (JSON.stringify(toolNames) !== JSON.stringify(expected)) {
    throw new Error(`Unexpected tools: ${toolNames.join(", ")}`);
  }
  const tools = new Map(listed.result.tools.map((tool) => [tool.name, tool]));
  if (!tools.get("get_task")?.inputSchema?.properties?.sections) throw new Error("Section selection is not declared in get_task");
  if (tools.get("list_tasks")?.inputSchema?.properties?.projection?.default !== "compact") throw new Error("List projection does not declare its compact default");
  if (!tools.get("get_task_activity")?.description?.includes("newest entries first")) throw new Error("History ordering is not documented in get_task_activity");
  const historyLimitSchema = tools.get("get_task_activity")?.inputSchema?.properties?.limit;
  if (historyLimitSchema?.minimum !== 1 || historyLimitSchema?.maximum !== 50) throw new Error("History limit schema is not bounded to 1..50");
  for (const [toolName, propertyNames] of [
    ["create_project", ["request_id", "name", "color"]],
    ["create_task", ["request_id", "project_id", "title"]],
    ["list_tasks", ["limit", "cursor"]],
    ["get_task_activity", ["task_id", "limit", "cursor"]],
    ["add_task_attachment", ["task_id", "expected_version", "source_path", "request_id"]],
    ["add_task_image", ["task_id", "expected_version", "source_path", "request_id"]],
    ["reorder_tasks", ["project_id", "archived", "expected_workspace_version", "task_ids"]],
  ]) {
    const properties = tools.get(toolName)?.inputSchema?.properties ?? {};
    for (const propertyName of propertyNames) {
      if (!(propertyName in properties)) {
        throw new Error(`${toolName} schema is missing ${propertyName}`);
      }
    }
  }

  const attached = toolJson(await callTool("add_task_attachment", {
    task_id: "task-a", expected_version: 1, source_path: attachmentSource, request_id: "stdio-attachment",
  }));
  if (attached.replayed || attached.task.version !== 2 || attached.task.attachments.length !== 1 || "activity" in attached.task) {
    throw new Error("Attachment import returned an invalid compact result");
  }
  const managedAttachment = join(tempDirectory, "managed-files", ...attached.file.storageKey.split("/"));
  if ((await readFile(managedAttachment, "utf8")) !== "attachment source" || (await readFile(attachmentSource, "utf8")) !== "attachment source") {
    throw new Error("Attachment copy or source preservation failed");
  }
  if (attached.file.localPathStatus !== "available" || !isAbsolute(attached.file.localPath) ||
      attached.file.localPath === attachmentSource ||
      (await readFile(attached.file.localPath, "utf8")) !== "attachment source" ||
      attached.task.attachments[0].localPath !== attached.file.localPath) {
    throw new Error("Attachment did not return its readable managed copy path");
  }
  await rm(attachmentSource);
  const attachmentReplay = toolJson(await callTool("add_task_attachment", {
    task_id: "task-a", expected_version: 1, source_path: attachmentSource, request_id: "stdio-attachment",
  }));
  if (!attachmentReplay.replayed || attachmentReplay.file.id !== attached.file.id ||
      attachmentReplay.file.localPath !== attached.file.localPath || attachmentReplay.task.attachments.length !== 1) {
    throw new Error("Attachment retry was not idempotent");
  }
  const imaged = toolJson(await callTool("add_task_image", {
    task_id: "task-a", expected_version: 2, source_path: imageSource, request_id: "stdio-image",
  }));
  if (imaged.task.version !== 3 || imaged.task.images.length !== 1) throw new Error("Image import failed");
  const managedImage = join(tempDirectory, "managed-files", ...imaged.file.storageKey.split("/"));
  if ((await readFile(managedImage, "utf8")) !== "image source" || (await readFile(imageSource, "utf8")) !== "image source") {
    throw new Error("Image copy or source preservation failed");
  }
  if (imaged.file.localPathStatus !== "available" || !isAbsolute(imaged.file.localPath) ||
      imaged.file.localPath === imageSource ||
      (await readFile(imaged.file.localPath, "utf8")) !== "image source" ||
      imaged.task.images[0].localPath !== imaged.file.localPath) {
    throw new Error("Image did not return its readable managed copy path");
  }
  await rm(imageSource);

  const firstPage = toolJson(await callTool("list_tasks", { project_id: "project-1", limit: 1 }));
  const initial = toolJson(await callTool("list_tasks", { project_id: "project-1" }));
  if (initial.tasks.map((item) => item.id).join(",") !== "task-a,task-b") throw new Error("Unexpected initial task order");
  if (initial.tasks.some((item) => "activity" in item)) throw new Error("Normal task output still contains activity");
  if (initial.tasks[0].attachments[0].localPath !== attached.file.localPath ||
      initial.tasks[0].images[0].localPath !== imaged.file.localPath) {
    throw new Error("List results lost managed copy paths");
  }
  const history = toolJson(await callTool("get_task_activity", { task_id: "task-a", limit: 1 }));
  if (history.activity[0]?.actor !== "codex" || !history.nextCursor) throw new Error("Task history is not newest-first and paginated");
  const reordered = toolJson(await callTool("reorder_tasks", {
    project_id: "project-1", archived: false, expected_workspace_version: initial.workspaceVersion, task_ids: ["task-b", "task-a"],
  }));
  if (!reordered.changed || reordered.workspaceVersion !== initial.workspaceVersion + 1) throw new Error("Real reorder did not advance the workspace once");
  const after = toolJson(await callTool("list_tasks", { project_id: "project-1" }));
  if (after.tasks.map((item) => item.id).join(",") !== "task-b,task-a") throw new Error("Reordered list_tasks result is inconsistent");

  const stalePage = await callTool("list_tasks", { project_id: "project-1", limit: 1, cursor: firstPage.nextCursor });
  if (!stalePage.isError || !stalePage.content[0].text.includes("stale")) throw new Error("Old list cursor was not rejected after reorder");
  for (const [label, task_ids] of [
    ["stale workspace", ["task-a", "task-b"]],
    ["duplicate", ["task-b", "task-b"]],
    ["missing", ["task-b"]],
    ["cross project", ["task-b", "task-x"]],
    ["cross archived", ["task-b", "task-z"]],
  ]) {
    const failed = await callTool("reorder_tasks", {
      project_id: "project-1", archived: false,
      expected_workspace_version: label === "stale workspace" ? initial.workspaceVersion : after.workspaceVersion,
      task_ids,
    });
    if (!failed.isError) throw new Error(`${label} reorder should fail`);
  }
  const unchanged = toolJson(await callTool("list_tasks", { project_id: "project-1" }));
  if (unchanged.workspaceVersion !== after.workspaceVersion || unchanged.tasks.map((item) => item.id).join(",") !== "task-b,task-a") {
    throw new Error("Failed reorder partially changed the real temporary database");
  }
  const logNames = (await readdir(join(tempDirectory, "logs"))).filter((name) => /^todolist-mcp-\d+-\d+-\d+\.log$/.test(name));
  if (logNames.length === 0) throw new Error("MCP did not create a log beside its isolated executable");
  const logText = (await Promise.all(logNames.map((name) => readFile(join(tempDirectory, "logs", name), "utf8")))).join("\n");
  if (!logText.includes('"event":"startup"') || !logText.includes('"event":"read_completed"') || !logText.includes('"event":"save_completed"')) {
    throw new Error("MCP key diagnostic events are missing");
  }
  for (const secret of [attachmentSource, imageSource, "task-a", "task-b", "smoke.pdf", "smoke.png"]) {
    if (logText.includes(secret)) throw new Error("MCP log exposed task text or a raw attachment path");
  }
  console.log(`MCP stdio smoke passed: ${toolNames.join(", ")}`);
} finally {
  child.stdin.end();
  if (child.exitCode === null) {
    child.kill();
    await once(child, "exit");
  }
  await rm(tempDirectory, { recursive: true, force: true });
}
