import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("development and production packaging select matching application and sidecar channels", async () => {
  const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url)));
  const development = JSON.parse(await readFile(new URL("../src-tauri/tauri.conf.json", import.meta.url)));
  const production = JSON.parse(await readFile(new URL("../src-tauri/tauri.release.conf.json", import.meta.url)));
  const example = JSON.parse(await readFile(new URL("../src-tauri/tauri.release.conf.example.json", import.meta.url)));
  const installerAcceptance = JSON.parse(await readFile(new URL("../src-tauri/tauri.installer-acceptance.conf.json", import.meta.url)));
  assert.equal(development.identifier, "app.todolist.desktop.dev");
  assert.equal(development.productName, "TodoList Dev");
  assert.equal(development.build.features?.includes("production") ?? false, false);
  assert.doesNotMatch(development.build.beforeBuildCommand, /--production/);
  assert.deepEqual(development.plugins.updater.endpoints, []);
  for (const release of [production, example]) {
    assert.equal(release.identifier, "app.todolist.desktop");
    assert.equal(release.productName, "TodoList");
    assert.ok(release.build.features.includes("production"));
    assert.equal(release.build.features.includes("installer-acceptance"), false);
    assert.doesNotMatch(release.build.beforeBuildCommand, /installer-acceptance/);
    assert.match(release.build.beforeBuildCommand, /build:sidecar -- --production/);
    assert.match(release.build.beforeDevCommand, /build:sidecar -- --production/);
    assert.equal(release.bundle.windows.nsis.template, "./windows/installer.nsi");
    assert.equal(release.bundle.windows.nsis.installerHooks, "./windows/installer-hooks.nsh");
  }
  assert.equal(installerAcceptance.identifier, "app.todolist.desktop.installer-acceptance");
  assert.equal(installerAcceptance.productName, "TodoList Installer Acceptance");
  assert.equal(installerAcceptance.bundle.createUpdaterArtifacts, false);
  assert.ok(installerAcceptance.build.features.includes("production"));
  assert.ok(installerAcceptance.build.features.includes("installer-acceptance"));
  assert.match(installerAcceptance.build.beforeBuildCommand, /--installer-acceptance/);
  const projectConfig = await readFile(new URL("../.codex/config.toml", import.meta.url), "utf8");
  const viteConfig = await readFile(new URL("../vite.config.mjs", import.meta.url), "utf8");
  const updateCard = await readFile(new URL("../src/SoftwareUpdateCard.tsx", import.meta.url), "utf8");
  assert.match(projectConfig, /\[mcp_servers\.todolist_dev\]/);
  assert.doesNotMatch(projectConfig, /\[mcp_servers\.todolist\]/);
  assert.match(projectConfig, /"reorder_tasks"/);
  assert.match(projectConfig, /"get_task_activity"/);
  assert.match(projectConfig, /"add_task_attachment"/);
  assert.match(projectConfig, /"add_task_image"/);
  assert.match(viteConfig, /readFileSync\(new URL\("\.\/package\.json"/);
  assert.match(viteConfig, /__APP_VERSION__/);
  assert.equal(packageJson.version, development.version);
  assert.doesNotMatch(updateCard, /useState\("0\.1\.0"\)/);
});

test("Windows packaging replaces Tauri's name-wide process check with TodoList hooks", async () => {
  const template = await readFile(new URL("../src-tauri/windows/installer.nsi", import.meta.url), "utf8");
  const hooks = await readFile(new URL("../src-tauri/windows/installer-hooks.nsh", import.meta.url), "utf8");
  const source = (name) => readFile(new URL("../crates/todolist-installer/src/" + name + ".rs", import.meta.url), "utf8");
  const [coordinator, transaction, native, finish] = await Promise.all(["coordinator", "transaction", "native", "finish"].map(source));
  await assert.rejects(readFile(new URL("../src-tauri/windows/install-coordinator.ps1", import.meta.url)), { code: "ENOENT" });
  assert.doesNotMatch(template, /!insertmacro CheckIfAppIsRunning/);
  assert.match(template, /\$WixMode <> 1\s+\$\{AndIf\} \$R0 >= 0\s+Abort/);
  assert.match(template, /NSIS_HOOK_INSTSUCCESS/);
  assert.match(template, /TODOLIST_HOOK_INSTFAILED/);
  assert.match(template, /TODOLIST_HOOK_USERABORT/);
  for (const mode of ["Prepare", "Verify", "Commit", "Fail", "Cancel", "StopOnly"]) {
    assert.ok(hooks.includes("!insertmacro TodoListRun " + mode + " "), mode);
    assert.ok(coordinator.includes('"' + mode + '"'), mode);
  }
  assert.match(hooks, /TodoListRun Commit \$7/);
  assert.match(hooks, /nsExec::ExecToLog '"\$PLUGINSDIR\\todolist-install-coordinator\.exe" -Mode/);
  assert.equal(hooks.match(/!insertmacro TodoListRun Fail 0/g)?.length, 2);
  assert.match(hooks, /TodoListRun Commit \$7[\s\S]*?TodoListRun Fail 0[\s\S]*?SetErrorLevel 2/);
  assert.doesNotMatch(hooks, /ExecWait/);
  assert.match(hooks, /\$R0 != "0"[\s\S]*StrCpy \$R0 1/);
  assert.doesNotMatch(hooks, /MessageBox/);
  assert.doesNotMatch(hooks, /原版本已恢复/);
  assert.doesNotMatch([coordinator, transaction, finish].join("\n"), /remove_dir_all|cmd\.exe|rmdir\s+\/s|Remove-Item[^\r\n]*-Recurse/i);
  assert.match(transaction, /"committed"/);
  assert.match(coordinator, /record\("installed",/);
  assert.match(coordinator, /status\s*==\s*"installing"\s*\{\s*entry\.explorer_opened\s*=\s*false/);
  assert.match(coordinator, /--todolist-finish-update/);
  assert.match(native, /QueryFullProcessImageNameW/);
  assert.match(finish, /wait_for_installer/);
  assert.match(finish, /remove_owned_attempt/);
});

test("production preparation cannot replace the development MCP binary", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const result = spawnSync(process.execPath, [join(root, "scripts/prepare-mcp-sidecar.mjs"), "--production"], {
    cwd: root,
    env: { ...process.env, CARGO_TARGET_DIR: join(root, "target/development") },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Production sidecars cannot be built into target\/development/);
});

test("development launcher refuses legacy executables and inherited executable overrides", async () => {
  const root = await mkdtemp(join(tmpdir(), "todolist-launcher-test-"));
  try {
    await mkdir(join(root, "scripts"));
    await mkdir(join(root, "target/release"), { recursive: true });
    await mkdir(join(root, "target/debug"), { recursive: true });
    const executableName = process.platform === "win32" ? "todolist-mcp.exe" : "todolist-mcp";
    for (const profile of ["debug", "release"]) {
      await writeFile(join(root, "target", profile, executableName), "legacy build must not run");
    }
    await copyFile(new URL("../scripts/start-mcp.mjs", import.meta.url), join(root, "scripts/start-mcp.mjs"));
    const result = spawnSync(process.execPath, [join(root, "scripts/start-mcp.mjs")], {
      cwd: root,
      env: { ...process.env, TODOLIST_MCP_EXECUTABLE: process.execPath },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Development MCP is missing/);
    assert.equal(result.stdout, "");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("packaged Windows paths do not invoke a script host or run encoded commands", async () => {
  const runtime = ["scripts/verify-release.mjs", "scripts/prepare-mcp-sidecar.mjs"];
  const crates = await readdir(new URL("../crates/", import.meta.url), { withFileTypes: true });
  const roots = ["src-tauri/windows", "src-tauri/src",
    ...crates.filter((entry) => entry.isDirectory()).map((entry) => "crates/" + entry.name + "/src")];
  for (const root of roots) {
    for (const name of await readdir(new URL("../" + root + "/", import.meta.url), { recursive: true })) {
      const path = root + "/" + name.replaceAll("\\", "/");
      assert.doesNotMatch(path, /\.(ps1|cmd|bat|vbs|wsf|hta)$/i, path);
      if (/\.(rs|nsi|nsh)$/.test(path)) runtime.push(path);
    }
  }
  const forbidden = /powershell|pwsh|(?:wscript|cscript|mshta|cmd)\.exe|\.(?:ps1|vbs|wsf)\b|-(?:EncodedCommand|ExecutionPolicy)\b|Command::new\("(?:cmd|wscript|cscript|mshta)"\)/i;
  for (const bad of ["PowerShell.exe", "pwsh -File", "cleanup.ps1", "cmd.exe", 'Command::new("cmd")', "wscript.exe", "-EncodedCommand", "-ExecutionPolicy Bypass"]) {
    assert.match(bad, forbidden);
  }
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.doesNotMatch(JSON.stringify(pkg.scripts), /-(?:EncodedCommand|ExecutionPolicy)\b/i);
  assert.doesNotMatch("todolist-install-coordinator.exe", forbidden);
  for (const path of runtime) {
    const text = await readFile(new URL("../" + path, import.meta.url), "utf8");
    // Negative test fixtures intentionally include filenames such as script.ps1.
    const shipped = path.endsWith(".rs") ? text.split(/\n#\[cfg\(test\)\]\s+mod tests\s*\{/)[0] : text;
    assert.equal(shipped.match(forbidden)?.[0], undefined, path);
  }
});
