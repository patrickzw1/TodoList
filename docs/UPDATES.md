# Application updates

TodoList uses the Tauri updater for application-update integrity. This signature is separate from Windows Authenticode publisher signing.

## User flow

1. A production desktop build performs a non-blocking update check after launch, then throttles background focus/visibility checks to once per six hours. The user can also check from Settings. Browser previews never contact the updater, and development builds have no production endpoint.
2. When a newer version exists, the sidebar Settings row shows a quiet update badge and Settings shows both installed and available versions. Offline or failed checks never claim that the current build is latest.
3. Download and installation begin only after the user clicks the update action. Installation starts only after the Tauri signature has been verified; a network or signature failure does not claim that a retryable installer exists.
4. On Windows, the installer stops only the TodoList GUI and MCP executables resolved inside the selected installation directory. Codex, development builds and other installations remain running.
5. The installer stages the previous GUI and MCP as one transaction. While replacement is in progress, an installation marker makes an independently restarted MCP exit with a retryable update-in-progress error.
6. Success is recorded only after the installed GUI version and MCP build identity both match. After that commit point, cache cleanup cannot roll the installation back or report it as failed. The verified desktop executable waits for the installer process to exit in a dedicated cleanup mode. It runs before the WebView and database start, checks the components and cache ownership again, then removes only that installer and its cache directory. If cleanup is temporarily blocked, the installed result remains successful and TodoList retries the owned cleanup on a later startup.

### Interrupted downloads

The main window keeps one locked, marked `todolist-update-v1.part` in its channel's local app data. It binds to the checked stable version, asset URL, uploaded size and signature. The webview receives a resource ID and progress, never the installer bytes or a choice of URL, key or file path. The maximum supported package is 512 MiB.

A network interruption triggers up to two reconnects. Range requests start at the saved byte count. A partial response must match the requested offset, representation, length and total. A valid full response replaces the prefix. An unusable range or HTTP 416 prompts a fresh full request. If retries run out, the user can resume from Settings using the checked resource without a second version check. After relaunch, the existing check interval still applies. A successful check recognizes a matching prefix or complete cached package.

Only complete bytes verified with the configured Tauri Minisign public key can be passed to the original Tauri installation flow. Verification also runs on a completed cache hit and invalid bytes are discarded. A subsequent production startup removes the marked download once its target version is installed or superseded. The separate retained-installer recovery flow still applies after an installer starts.

Update checks paginate the public GitHub Releases list and compare stable semantic versions numerically across all pages. Drafts, prereleases and invalid or qualified version tags are excluded. The client selects the highest formal version regardless of GitHub's Latest marker, publication time or list order, then reads only that tag's fixed release-download URL for latest.json. It validates the manifest version and requires the package URL to match an uploaded asset from that same release before retaining the existing Tauri signature-verification and installation flow.

Checks have a 30-second total request budget and a 100-page limit. GitHub rate limits, incomplete pagination, unreadable manifests and missing resources for the highest version are reported as check failures; the app neither falls back to an older release nor claims it is current. An installed version equal to or higher than the highest stable release needs no update.

Downgrades are disabled by the app. Windows uses the updater's passive installer mode, which keeps installation visible without adding extra choices to the update flow.

If installation fails before the commit point, both components are rolled back together. Recovery is based on the actual owned backup files, so an interruption before the first move, between component moves, or between a move and transaction-state persistence cannot delete an original that was never staged. The verified installer remains under `%TEMP%\TodoList-<version>-updater-<random>\TodoList-<version>-installer.exe`, and Explorer selects it once for each actual retry that fails so the user can retry manually; restarting TodoList does not repeat the selection. Settings offers retry, open-location and explicit cleanup actions for a newer stable version. The retry command rechecks both the attempt state and the target version so that an older installer cannot run from a stale recovery card after a successful upgrade. The retention policy for existing files stays unchanged. Silent/passive updates do not show an additional modal failure box. Cancellation is recorded separately, retains the installer, and does not open Explorer. A download failure has no installer to open. Manual downloads, unmarked directories, unexpected files and caches belonging to another installation are never reclaimed by this flow.

## Windows installer runtime

NSIS bundles the native `todolist-install-coordinator.exe` from the same build as the GUI and MCP. The installer and uninstaller extract it to their private staging directory. Repairs and upgrades of NSIS installations replace the two application files in place without calling a previous version's uninstaller. Before committing, the coordinator compares the installed files with the staged bytes and checks the GUI product version and MCP channel identity. Recovery understands earlier transaction journals without the new hashes.

No PowerShell script, encoded command or shell interpreter is needed by these hooks, the cache worker, or the Windows attachment and log-folder actions. Windows opens supported document types through their registered applications. Executables, scripts, shortcuts and unknown file types are selected in Explorer for manual inspection. Development and release automation is separate from the package. Leave endpoint protection and script execution policy unchanged.

## Release configuration

The public repository is `patrickzw1/TodoList`. Windows release builds merge
`src-tauri/tauri.release.conf.json`, which contains the public verification key and
the GitHub `latest.json` endpoint. It also restores the production application identifier/name, enables the `production` feature for both the desktop and sidecar, and selects the reviewed TodoList NSIS template and lifecycle hooks. It contains no private signing material. Ordinary local builds use the independent development database even when compiled with release optimizations.

GitHub Actions is the primary release environment:

- `.github/workflows/ci.yml` runs TypeScript, frontend application, build-channel, Sites and Rust workspace checks for pushes to `main`, pull requests and explicit manual CI runs. It has read-only repository permission and never receives signing secrets.
- `.github/workflows/release.yml` builds and publishes only after a stable `vMAJOR.MINOR.PATCH` tag is pushed. Its optional manual dispatch does not create a tag: the supplied tag must already exist, point to the checked-out commit, be contained in `origin/main` and exactly match `package.json`.
- The release job tests the tagged source, builds the production GUI, production MCP sidecar and signed NSIS package on Windows, then verifies the updater signature, manifest, checksums, executable identities, PE subsystems and private build-path scan.
- The four expected assets are uploaded to a draft first. The workflow downloads them again and compares their sizes and SHA-256 hashes before making the release public. Any earlier failure leaves no public release. A published tag is never overwritten.

The release workflow requires exactly these repository Actions secrets under
**Settings → Secrets and variables → Actions**:

- `TAURI_SIGNING_PRIVATE_KEY`: the complete private Tauri updater key value.
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: the password for that private key.

Do not put either value in workflow YAML, repository variables, logs or release
assets. Pull-request and ordinary CI jobs do not reference these secrets. The
public updater key remains in `src-tauri/tauri.release.conf.json`.

To release a version, first update every package/Tauri/Rust version and its
`docs/RELEASE_NOTES_v<version>.md`, merge the tested commit to `main`, then create
and push the matching annotated tag. Pushing the tag is the production-build
trigger; an ordinary source push only runs CI. If a run needs retrying without
moving the tag, manually dispatch **Release** with that existing tag. A failed
upload may retain a workflow-owned draft; the retry safely replaces only the four
known assets in that marked draft. An unowned draft or any public release causes
the workflow to stop for manual review.

Publication uses the REST creation response's release ID and that release's
validated upload URL; it does not wait for a newly created draft to appear in
the release list. Existing drafts are found through the authenticated, paginated
list on both Windows PowerShell 5.1 and PowerShell 7, then rechecked by ID before
changing their metadata or replacing known assets. Downloads use the selected
release's asset IDs and preserve binary bytes. Publication rechecks those same
asset IDs, the draft marker and the remote tag after checksum verification.
Temporary GET failures have at most four attempts with 1, 2 and 4 second delays;
401/403 and mutations are never automatically retried. A lost creation response
can leave an owned draft: rerun the workflow to recover it instead of repeating
the creation POST inside the failed attempt.

The build creates `TodoList_<version>_x64-setup.exe`, its `.sig`, `latest.json`
and `SHA256SUMS.txt` under `target/package-build/release/bundle/nsis`. A normal
release is required for GitHub's `/releases/latest` endpoint; prereleases do not
become that endpoint.

The signing build remaps the maintainer's checkout and user-directory paths in Rust output and uses a neutral Windows debug-record path. This keeps personal build paths out of the distributed executables. Do not upload PDBs, databases, managed user files, or internal design-session records with a release.

Keep production outputs out of `target/development`: the sidecar preparation script refuses that destination for production builds, and the signing script selects `target/package-build` automatically.

The optional maintainer fallback keeps its encrypted private key outside the repository under
`%LOCALAPPDATA%\TodoListRelease\signing\updater.key`; its random password is stored
beside it in `updater.password.dpapi`, protected with Windows DPAPI for the current
user. The build script places credentials in its process environment only and
restores the original environment afterward. Neither private file belongs in Git
or release assets. DPAPI is tied to the Windows account: before moving or
reinstalling this machine, retain an independently encrypted offline backup of
the key and its decrypted password. `scripts/build-release.ps1` prefers the two
explicit environment variables in GitHub Actions and falls back to these DPAPI
files only during an intentional local maintainer build.

Do not close Codex for an update. The Windows installer coordinates the installed sidecar by its resolved executable path and leaves Codex itself running; a sidecar restart during replacement receives the update-in-progress error and can retry after installation completes.

## Setting up another release environment

Development and web-preview builds intentionally have no update endpoint. Copy `src-tauri/tauri.release.conf.example.json` to a release-only configuration after the GitHub repository and update public key exist, replace its public values, and merge it when building:

```powershell
npm run tauri build -- --config src-tauri/tauri.release.conf.json
```

Generate the Tauri updater key outside this repository. Keep the private key and its password in CI secrets; never commit them or place them in the install package. The public key belongs in the release configuration. Release builds require both `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` in the build environment.

The release pipeline must publish the generated updater artifact, its `.sig`, and a matching `latest.json`. Losing the private key prevents shipping trusted updates to existing installations, so retain an encrypted offline backup.
