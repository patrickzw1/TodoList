# MVP verification and remaining work

## Windows startup and regression checks for v0.2.29

On 2026-12-31, two optimized Windows development builds were launched against the same isolated SQLite fixtures. The baseline was the v0.2.28 working tree with the sidebar and native installer changes already applied. Each fixture had 12 projects, long task descriptions and 20 activity entries per task. The snapshots were 694,195 and 11,641,978 bytes. Each process had to report the expected task count and workspace version 11.

For each size, the builds alternated launch order in six pairs. The table shows medians for the five pairs after warm-up. The first pair varied in both directions (180 tasks, 639 to 803 ms and 3,000 tasks, 890 to 641 ms), so this run makes no cold-start claim. Startup runs from process launch to the frontend `workspace_applied` event. The read column uses the backend `load_workspace` diagnostic. These timings exclude the subsequent paint and use no daily data or real client configuration.

| Tasks | Startup before | Startup after | Read before | Read after |
| ---: | ---: | ---: | ---: | ---: |
| 180 | 532 ms | 479 ms | 7 ms | 5 ms |
| 3,000 | 842 ms | 678 ms | 99 ms | 44 ms |

A second SQLite client reopened an initialized store while a writer held an uncommitted change. It read the committed sync epoch and skipped the empty file cleanup queue. Browser checks held all four simulated AI client responses until the board was usable. Late success and failure responses left the newer integration page result intact. The MCP build check ran once across two visits to Settings.

The v0.2.29 candidate passed 207 Rust tests, 151 Node tests, TypeScript checking and Rust formatting. The isolated NSIS package, hook and coordinator tests below passed with the same local tool setup. A separate component identity test initially hit a Windows file lock while replacing a just-executed test copy. It passed with separate temporary directories for each case. Testing did not include the reported antivirus product.

## Native Windows installer checks

Run the commands from the repository root in order. If a machine uses a local build queue, wrap each command there and preserve the npm argument separator. Use an unused development target if an existing development binary is in use. The test package uses `app.todolist.desktop.installer-acceptance`, with updater publication disabled. Never use a daily installer as the test fixture.

```powershell
$env:CARGO_TARGET_DIR = Join-Path (Get-Location) 'target/installer-acceptance'
npm.cmd run build:desktop -- --ci --config src-tauri/tauri.installer-acceptance.conf.json --bundles nsis
npm.cmd run test:installer-hooks
$fixture = Get-ChildItem -LiteralPath "$env:CARGO_TARGET_DIR/release/bundle/nsis" -Filter 'TodoList Installer Acceptance_*-setup.exe' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
npm.cmd run test:installer-built -- $fixture.FullName
$env:CARGO_TARGET_DIR = Join-Path (Get-Location) 'target/development'
npm.cmd run build:desktop -- --ci --no-bundle
cargo.exe build --locked -p todolist-installer --features acceptance --target-dir target/development
npm.cmd run test:installer-coordinator
```

The hook test compiles a no-registration NSIS harness with real payloads. It checks that the desktop cleanup process waits on the installer PID, the updater cache and NSIS stage disappear, and injected failure restores both originals with exactly one recorded Explorer action. The full test only runs the dedicated test bundle in an isolated directory. The coordinator test uses a development GUI/MCP pair from `CARGO_TARGET_DIR` and a separate debug coordinator. Test-only process fixtures and diagnostics require the Cargo acceptance feature. The release verifier rejects that feature in the production coordinator.

### Local verification on 2026-12-31

The v0.2.28 working tree passed 203 Rust tests and 149 Node tests. The isolated Windows package passed silent install and uninstall, process isolation, failure rollback and cleanup after installer exit. A simulated interruption between the previous installer's verification and commit also preserved both original components on the next attempt. The recovery tests cover stale, matching, prerelease, invalid and newer installer versions. [Sidebar screenshots and browser checks](design/day-planning-2026-12-26/index.html#project-tasks-2026-12-31) use synthetic tasks.

The CLI's NSIS 3.11 download was incomplete. This run used the existing NSIS 3.13 and the checked Tauri utility plugin in the acceptance target's private tools directory with `bundle.useLocalToolsDir` enabled for that build only. The daily installation, public updater and the reported antivirus product were outside this test.

## MCP activity output reduction — 2026-09-09

- 66 Rust tests, 62 frontend integration tests and 4 build-channel checks passed, together with TypeScript checking, Rust formatting and diff checks. The MCP subset includes discovery/schema, ordinary list/get/create/replay/update/conflict projections, history default and limit boundaries, newest-first paging, empty/missing/cross-task/stale cursor handling and 100-entry truncation coverage.
- A deterministic synthetic task with 100 retained activity entries serialized to 10,140 JSON bytes with history and 527 bytes through the ordinary task projection, a reduction of 9,613 bytes. This is a fixed byte comparison only; no token estimate is claimed, and the SQLite-backed task still retained all 100 entries after an update.
- The managed integration recognizes complete older six- and seven-tool lists, reports exactly which tools are missing, and adds `get_task_activity` only through the explicit neutral integration-update flow. User-restricted tool lists remain unchanged and the user must reconnect MCP or restart Codex after updating.
- The default development MCP executable was already locked by the running development integration, so validation did not terminate Codex or that process. The same development sidecar was built in an isolated target directory for the temporary-database STDIO smoke test.
- No production package, installer, daily application database, global MCP registration or installed Skill was exercised. These changes have not been committed, pushed, tagged or published.

## v0.2.3 development candidate — 2026-09-07

- 53 Rust tests, 52 frontend tests, 4 build-channel checks and 4 Sites checks passed, together with TypeScript checking, formatting/diff checks, the production frontend build and a seven-tool MCP STDIO smoke test against a unique temporary SQLite database.
- Browser acceptance covered handle-only list reordering, keyboard reordering, filtered and archived subsets, persistence after reload, edge auto-scroll, invalid cross-project cancellation, software-version rendering and browser update-source isolation. No browser warnings or errors were recorded.
- Sidebar acceptance used 22 isolated demo projects. The project list alone overflowed and scrolled with a permanently hidden scrollbar; task creation and primary navigation stayed fixed above it, and Desktop Note, integration, Settings/version and storage state stayed fixed below it. Whole-group collapse/expand retained the project scroll position, and keyboard focus brought the last off-screen project into view.
- A temporary-directory integration regression starts from an owned six-tool `todolist` entry, reports it as partial, refreshes it to include `reorder_tasks`, and proves unrelated settings, another MCP server and a custom TodoList setting remain unchanged.
- No installer, daily application database, global MCP registration or installed Skill was exercised. Automatic update installation remains explicit, and this development candidate has not been committed, pushed, tagged or published.

## v0.2.1 local release candidate — 2026-09-07

- `scripts/build-release.ps1` produced the Windows x64 NSIS installer, its Tauri updater signature, `latest.json` and `SHA256SUMS.txt` from the unified `0.2.1` package, Tauri and Rust versions. The candidate has not been committed, pushed, tagged, installed or uploaded.
- The final release GUI reports `0.2.1`; the final MCP reports `todolist/0.2.1/production`. Signature verification against the existing public updater key, manifest URL/version checks, all listed checksums, PE subsystem checks and personal-path scans passed without exposing signing material.
- The dedicated hidden NSIS harness used these final GUI/MCP binaries and the production-aligned `.onInstSuccess` callback. The installer process, `Commit` and cleanup helper recorded the same nonzero PID; the owned cache and helper disappeared after exit. The real failure hook exited `2`, preserved both old files, retained the installer and redirected exactly one Explorer action to the test log.
- Source privacy scanning found no credential, private-key, personal-path, private-chat or personal-email findings. Release binaries likewise contained no scanned personal build path. Public download verification remains intentionally pending until the second-stage GitHub release.

## Windows updater transaction and recovery — 2026-09-07

- Final automated regression passed 47 Rust tests, 43 frontend tests, 4 build-channel/hook checks and 4 Sites checks, plus TypeScript, the production frontend build, a temporary-database MCP STDIO smoke test and both PowerShell parser versions.
- The update UI separates check, download/signature verification and installation states. Network, missing configuration, signature, disk and target-occupancy failures have distinct messages; a download failure never advertises a nonexistent installer.
- The Windows installer replaces Tauri's executable-name-wide process shutdown with exact resolved-path coordination for the target installation directory. The native 64-bit PowerShell path is used from the 32-bit NSIS process so 64-bit GUI/MCP paths can be inspected reliably.
- The GUI and MCP are replaced as one transaction. An installation marker blocks independently restarted MCP instances until both installed component identities pass, then a post-exit cleanup removes only the owned automatic-update attempt.
- Isolated coordinator acceptance covers target GUI/MCP shutdown, a surviving same-named MCP from another directory, the MCP restart race, success cleanup, cancel rollback, failed-installer retention and one-time Explorer state. Fault injection additionally covers interruption before the first backup, between the two component moves, between a move and state persistence, repeated rollback, cleanup-helper launch failure, cache-deletion failure before and after installer removal, later cleanup retry and unexpected cache-content preservation. All Explorer observations use a test-only action log rather than launching a visible window.
- A real custom NSIS installer was compiled with the dedicated `app.todolist.desktop.installer-acceptance` identity. It silently installed into a unique Windows temporary directory containing running target fixtures and an unrelated file, verified matching `0.2.0/production` GUI and MCP components, uninstalled them, removed its unique registry/shortcut entries, preserved the unrelated file and left the other-directory MCP running.
- A later same-version automatic-update probe exposed a modal success-callback failure and was stopped. Its fixture was silently uninstalled and its temporary directory, registry entry and shortcuts were verified removed. The hook now has an explicit no-`MessageBox` regression for silent/passive failure; that UI-bearing full-installer probe was not rerun after the user's report. The dedicated hidden hook harness below replaces only the missing local NSIS lifecycle evidence, without repeating the visible or registered installation path.
- After that stopped probe, a dedicated no-registration NSIS harness compiled byte-for-byte copies of the current `installer-hooks.nsh` and coordinator with matching `0.2.0/production` GUI/MCP payloads. Like the production template, it invokes `NSIS_HOOK_INSTSUCCESS` from NSIS's `.onInstSuccess` callback. The hidden success process exited `0`; its actual process PID matched the nonzero PID recorded by both `Commit` and the cleanup helper, the installed component identities matched, and the owned updater cache plus helper directory disappeared only after installer exit. A second hidden harness injected a real `Prepare` hook failure, exited `2`, restored both original files, retained the installer, recorded `failed`, and redirected exactly one Explorer action to a test log without opening a window. The fixture wrote no registry entries or shortcuts and left no temporary directories.
- This hook-level evidence validates the local NSIS lifecycle and post-exit cleanup, but it is not a signed release artifact and does not cover HTTPS update discovery, download, Tauri signature verification, or the published `latest.json` path. Those release-signing and delivery checks remain separate release acceptance work.
- The acceptance installer did not launch the application, use the daily database, replace the installed TodoList, close Codex, or alter the running development MCP. The fixture build is not an updater-signed release and was not published.

## v0.2.0 release review — 2026-09-06

- 42 Rust tests, 41 frontend tests, 3 build-channel checks, and 4 Sites checks passed, along with TypeScript and the production frontend build. Store and MCP tests were also run with the explicit production feature against temporary databases.
- Additional regressions cover atomic attachment import, stale-save rejection, queued cleanup after restart, re-referenced file preservation, pending restore/import preservation, unsafe storage keys, and incomplete/corrupt backup payloads.
- Browser review confirmed a new origin starts with zero tasks; three-image import and side navigation work; the central image opens the viewer; Tab stays inside the viewer; Escape closes it; two selected tasks can be archived; the archived view has select-all and a counted permanent-delete confirmation. No browser console errors were recorded. The owned preview processes were stopped afterward.
- MCP initialization and tool descriptions document file metadata and desktop-only file management. Existing MCP tools remain unchanged; task updates preserve both file collections. The managed Skill can be upgraded from the installed app's integration page.
- The review did not install over the user's daily app or modify its database. Native file associations and installer upgrade behavior still depend on the target Windows environment. JSON backups retain the documented 25 MB limit.

## Attachments, empty initialization, project deletion and list selection — 2026-09-06

- New desktop workspaces persist `{ projects: [], tasks: [] }`; MCP opens the same empty database without adding examples. Browser examples require the explicit `?demo=1` query. Existing SQLite and browser workspaces are loaded unchanged and legacy tasks normalize missing attachment/image arrays.
- Managed-file tests use temporary roots and verify copy-with-original-preserved, reference-based cleanup, base64 backup payloads, restore under new keys, and unchanged existing files. No daily database or user attachment directory is used.
- Workspace tests cover both project-delete branches, active plus archived task movement, stable-id batch replay, concurrent unarchive protection, filtered selection reconciliation, and attachment/image preservation through MCP updates.
- Browser acceptance covered four-attachment collapse/expand, extension-preserving rows, three-layer image navigation, viewer arrow/Escape behavior, scoped select-all after search, batch archive, batch-delete confirmation, and project task counts. The owned Vite server was stopped and its port verified free; no browser warnings or errors were recorded.

## Development / production isolation — 2026-09-06

- Local desktop builds and the project `todolist_dev` MCP use the independent `app.todolist.desktop.dev` database. Production keeps the existing `app.todolist.desktop` path. The existing user database was preserved and its SHA-256 stayed unchanged during verification.
- 36 Rust tests passed, including separate-store write isolation and rejection of development commands that attempt global integration changes. The 8 store tests also passed with the explicit `production` feature.
- 35 frontend tests, TypeScript, 3 build-channel/launcher checks, the frontend build, and 4 Sites tests passed. The launcher checks reject legacy executable fallback and prevent production sidecars from overwriting the development output directory.
- Both optimized MCP binaries printed their expected default storage paths without opening a database. Each also passed STDIO initialization and six-tool schema smoke checks using its own temporary database.
- Development and explicit production desktop builds both completed with `--no-bundle`; neither was installed or published. The newest development executable is `target/development/release/todolist-desktop.exe`.
- Browser acceptance used a temporary fixture with mocked development IPC: the integration card showed `todolist_dev`, its configuration button was disabled, and no warning/error console entries appeared. This verifies rendering; it does not replace native Windows UI or installer acceptance. The fixture, browser tab, and owned Vite server were removed/stopped afterward.
- The previous owned global `todolist` entry pointing to a legacy development binary was backed up and removed. Other user configuration and the managed Skill were preserved. Register the installed app through its integration page, then restart Codex to replace already-running legacy MCP processes.

## Window lifecycle and local backup — 2026-09-04

Implemented behavior:

- The sticky note opens an existing main window, restoring it first if minimized.
- If the main window was closed, the native command recreates it from `tauri.conf.json`; the sticky note remains open.
- The Open Task Board button blocks duplicate requests while opening and displays a recoverable error on failure.
- Web preview focuses a live opener or opens a named task-board window, reporting popup blocking instead of silently succeeding.
- The sidebar's Desktop Note action creates or reuses the native note and only minimizes the task board after the note has been shown successfully. Row/detail pin actions do not request minimization or focus.
- The sticky header uses a deep native drag region (including its icon and text), excluding the close button. Dragging permission is scoped to the sticky window. The header uses an arrow cursor.
- Windows release builds use the GUI subsystem; debug builds and the STDIO MCP executable retain their console behavior.

Automated checks:

```powershell
cargo test --workspace --jobs 1
npm.cmd run test:windows
npm.cmd run test:app
npm.cmd run typecheck
npm.cmd run build
npm.cmd run test:sites
```

The Rust suite includes window-lifecycle/capability, bounded-activity and native backup safety tests. The JavaScript app suite covers safe empty-project task creation, bounded real-time activity records, backup parsing/version rebasing, and 9 window-call tests using mocked native IPC/browser windows. These tests do not open real OS windows, configure Codex, or modify the user's task database. `test:app` requires Node.js 22 with TypeScript stripping support or newer.

Automated results for this iteration: 26 Rust tests, 18 JavaScript app/window tests, 4 Sites tests, MCP STDIO schema smoke testing, TypeScript checking and frontend production build passed. Windows publisher signing and the online updater release configuration are still absent.

Windows build and native observations:

- Rebuilt the UI and desktop bundles with one Cargo job in the isolated `target/package-build` directory (2026-09-05 00:52 local time). This preserved the active Codex MCP processes that currently lock the development `target/release/todolist-mcp.exe`; no process was terminated.
- Rebuilt the release executable, MSI and `target/release/bundle/nsis/TodoList_0.1.0_x64-setup.exe` with one Cargo job (2026-09-04 17:29 local time). The installers were not installed or published.
- PE headers confirm that `todolist-desktop.exe` now uses subsystem 2 (Windows GUI); `todolist-mcp.exe` remains subsystem 3 (Windows CUI) for STDIO.
- The rebuilt release MCP executable completed a real STDIO initialization and schema check against an isolated temporary database; all six MVP tools were present.
- MCP tests cover project creation, task cursor pagination, persisted retry replay/conflict behavior, the 1,000-record retry-ledger cap, and local attachment/image imports. File coverage uses isolated channel directories and real temporary files to verify desktop-readable managed copies, source preservation, idempotent retries, task-version conflicts, bad paths/directories/image types/size limits, MIME metadata, channel isolation, and exact cleanup after a forced post-copy persistence failure.
- Native backup commands passed round-trip, size-limit, schema, symlink/non-regular-file, duplicate-ID and atomic-write tests. The user also verified the real Windows import/export flow in the release application.
- Launched the rebuilt release EXE and used the real native sidebar entry. One sticky window appeared. A state request for the main window explicitly reported that it was minimized.
- Clicking Open Task Board in the sticky note restored the existing main window; its normal native surface could be captured again.
- Native automation dragged the standard task-board titlebar successfully, but its rapid drag gesture did not move the custom sticky header (both text and blank areas). This automated drag check did not pass. After testing the rebuilt note with a physical mouse, the user explicitly confirmed that the note can now be dragged; manual dragging is verified.
- The temporary Vite server was stopped and port 1420 was verified free. The rebuilt native application was left open for the user to continue testing; no task edits were performed during these window checks.

Browser observations:

- Board dragging now uses Pointer Events rather than native HTML drag-and-drop. Preview inspection confirms native `draggable` is absent, cards use the `grab` cursor, and all four columns expose valid drop targets; a physical Windows desktop drag remains the final verification.
- The task-detail scrollbar uses a scoped thin rounded blue-gray thumb in WebView-compatible CSS.
- The All view shows every non-archived task, including undated tasks; automated coverage verifies archived tasks remain excluded.
- Search is visibly labeled and filters only the active task view; automated coverage verifies task fields, tags, acceptance criteria and project names.
- Clicking inside the floating task detail keeps it open. Clicking the transparent outside area closes it through the existing slide-out transition.
- First opening from a standalone sticky page: passed.
- Repeated opening while the task-board page exists: passed, one task-board page.
- Sticky layout remains unchanged; no console errors/warnings were observed.
- After closing the task-board tab through Codex's in-app browser controls, opening it again did not expose another tab. This browser case remains unverified; do not count the native mock test as a real WebView2 or WKWebView round-trip test.
- The new sidebar entry is visible. Direct inspection of the sticky page confirms `cursor: default`, a `deep` header drag region, and `false` on the close button, with no observed console errors or warnings. The in-app browser did not expose a popup from the sidebar click; this web-preview popup case remains unverified.
- The user confirmed that opening the task board from the sticky note works in the previous Windows desktop build.

Remaining native manual checks:

1. Run the built desktop application, pin a task, and confirm the note appears without minimizing the task board. Use the sidebar entry to intentionally minimize it instead.
2. Close only the main task-board window; the note must remain usable.
3. Click Open Task Board in the note. Exactly one main window must open with the latest persisted tasks.
4. Minimize that main window and use the note to restore it.
5. Close and reopen the main window again, then close both windows. Confirm the application exits rather than leaving a hidden process.
6. Dragging is user-verified on Windows. Further coverage can check each header hit area (text, pin icon, blank space) and confirm the close button only closes the note.

## Remaining before public release

- Complete the remaining Windows native checks above. macOS build, installer and window behavior still need a Mac host.
- Set up the GitHub repository/release endpoint and free updater key, with explicit authorization for publication and key handling. Do not advertise functioning online updates before these exist.
- Verify installer upgrade behavior in an isolated directory containing unrelated files; preserve them and the user's app-data database.
- Run a longer-duration resource test. Per-task activity is now capped at the newest 100 entries in the UI, MCP and SQLite persistence paths, but short smoke tests are not proof of stable memory use over months.

Reverse Codex execution, reminders, cloud synchronization and team features remain intentionally outside the MVP.
