# Windows Setup

Status: Active. Covers running Ave from source on Windows 10 or 11.

The general setup is in [Getting started](./getting-started.md). This page covers only what differs on Windows. `bun run start` applies the Windows launch defaults itself, so a clean checkout should start without extra configuration.

## 1. Prerequisites

| Tool | Version | Check |
|---|---|---|
| Node.js | `>=22.12` (from `package.json` `engines`) | `node -v` |
| Bun | Current release | `bun -v` |
| Git | Any recent release | `git --version` |

Both Bun and Node.js must be on `PATH`: Bun is the package manager, and the launcher and several build scripts run the system `node`. PowerShell, Windows Terminal and cmd all work.

Optional, only for background shell commands (see section 5): the pinned Rust toolchain from `rust-toolchain.toml`, plus the MSVC static CRT and Windows SDK libraries that `vswhere` can find.

## 2. Install and run from source

```powershell
git clone <repo-url>
cd ave
bun install
bun run start
```

`bun run start` runs `bun run build` and then `node scripts/run-electron.mjs dist/src/main/main.js`.

CI installs with `bun install --frozen-lockfile`. If a local build works but CI reports a lockfile mismatch, run the same command locally and commit the resulting `bun.lock` change.

Install plugins from a marketplace, or link the folder that contains the local build's `plugin.json` from Plugins in Settings. See [Local plugin development](./local-plugin-development.md).

Success: the log shows `boot: ready (N tools, N plugins, N mcp)` and the window opens.

See Settings → Permissions for isolation status.

### Extension isolation in a development build

`bun run dev` builds the Windows extension holder into the development build. At boot it copies the pinned Electron runtime, the native SDK files and the supervisor to `%USERPROFILE%\.ave\runtime\mxc-dev-holder` and runs extension holders from that copy. It needs:

- `bun run build:windows-job` done, and the Electron runtime present in `node_modules/electron/dist`.
- A checkout that only you, SYSTEM and Administrators can write, in a location where nobody else can move or relabel a parent folder. Boot checks the checkout folder, `src`, `scripts`, `package.json`, the build output, and the Electron, SDK and job helper folders. A checkout under your profile usually qualifies. A folder on a secondary drive often inherits write access for Authenticated Users and is refused. `node_modules` must be a real folder, not a link.

When boot refuses, the log shows `boot: MXC holder runtime unavailable` with the reason, for example `Development extension host refused: D:\src\ave is writable by S-1-5-11`. `bun run start` and other plain builds do not include the development holder.

Extension confinement is a separate switch and is off by default. With it on, a development build refuses a hook or server program that the container does not accept and shows no "Run once" card. See [how hooks and servers start](./local-plugin-development.md#how-hooks-and-servers-start).

## 3. What the Windows launcher sets

`scripts/run-electron.mjs` (with `scripts/lib/electron-launch-options.mjs` and `scripts/electron-flags.mjs`) applies these on `win32`:

| Setting | Default | Purpose |
|---|---|---|
| `--disable-gpu`, `--disable-software-rasterizer`, `--disable-gpu-compositing`, `--no-sandbox` | Added unless `AVE_KEEP_GPU=1` | Avoids the "GPU process isn't usable" crash on machines with restricted GPU drivers. |
| `--user-data-dir` | `%APPDATA%\Electron-Ave-Run`, or `AVE_USER_DATA_DIR` | Separate keys and browser data for source runs. Settings and conversations come from `AVE_HOME`. |
| `PYTHONIOENCODING`, `PYTHONUTF8`, `LANG`, `LC_ALL` | `utf-8`, `1`, `en_US.UTF-8` | UTF-8 output from Python and other children. |
| `chcp 65001` | Electron starts through `cmd.exe` in the same console | Console output stays UTF-8. |

A source run never registers itself as the `ave://` handler, so it cannot take
an installed Ave's deep links in HKCU. Only a packaged app on its real profile
registers; unpackaged, E2E, `AVE_HOME`-relocated and `--user-data-dir` launches
skip and log the reason (`decideAveProtocolClientRegistration`,
`src/main/ave-protocol-registration.ts`).

Overrides:

| Variable | Effect |
|---|---|
| `AVE_KEEP_GPU=1` | Skip the GPU and Chromium-sandbox flags (machines with a working GPU). |
| `AVE_EXTRA_ELECTRON_FLAGS="--a --b"` | Append flags while keeping the defaults. |
| `AVE_USER_DATA_DIR` | Use another profile directory for keys and browser data. Settings belong to `AVE_HOME`: a run with its own `--user-data-dir` also needs its own `AVE_HOME`. |
| `AVE_DEBUG=1` | Print the final args to stderr (`[run-electron] args=...`). |

For one session:

```powershell
$env:AVE_DEBUG = "1"
bun run start
```

## 4. Troubleshooting

### GPU crash: "GPU process isn't usable. Goodbye!"

Make sure `AVE_KEEP_GPU` is not set, so the safe flags are applied:

```powershell
Remove-Item Env:\AVE_KEEP_GPU -ErrorAction SilentlyContinue
bun run start
```

If it still crashes, add flags with `AVE_EXTRA_ELECTRON_FLAGS` (for example `--disable-webgl`) and confirm them with `AVE_DEBUG=1`.

### Garbled log output

Windows PowerShell 5.1 caches `[Console]::OutputEncoding` at session start, so `chcp 65001` alone may not help. In the current session:

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
chcp 65001
bun run start
```

To make it permanent, add the first two lines and `chcp 65001 | Out-Null` to `$PROFILE`. PowerShell 7 and Windows Terminal default to UTF-8.

### Clean reinstall leaves directories behind

`Remove-Item -Recurse` in PowerShell 5.x can fail on locked trees. Use cmd instead:

```powershell
cmd /c "if exist node_modules rmdir /s /q node_modules"
cmd /c "if exist dist rmdir /s /q dist"
bun install
```

### Uninstall and remove local data

Remove Ave from Settings → Apps → Installed apps. Uninstall removes the app,
shortcuts, protocol registration and notification artifacts.
It always keeps your chats, settings, memories, credentials and plugin data,
without a data-deletion question. Silent uninstall and updates also keep data;
`/KEEP_APP_DATA` remains accepted for compatibility and has no additional effect.
Reinstalling Ave can reuse the retained data.

`"Uninstall Ave.exe" /S` returns after starting a worker. To get the worker’s
exit code, copy the uninstaller to a unique temporary directory outside the
installation. Pass a raw argument string ending in unquoted
`_?=<installation directory>`, even if the path contains spaces.

```powershell
$worker = Start-Process -FilePath 'C:\Temp\Ave uninstall\Uninstall Ave.exe' `
  -ArgumentList '/S /allusers _?=C:\Program Files\Ave' -Wait -PassThru
$worker.ExitCode
```

Remove the copy after it exits. For a direct launch, capture the `Un_*.exe`
child’s process handle at launch, wait on it, and read its exit code.

Retained data includes credentials and key material. The Ave home defaults to
`%USERPROFILE%\.ave`, or the folder selected by `AVE_HOME`. Its sensitive
locations include `secrets\` for secret material, `keys\` for signing and
encryption keys, `subscription-runtimes\` for provider sign-in state, and
`config\` and `ave-secrets.json` for protected configuration and legacy secret
copies when present. `certs\` contains cached public corporate CA certificates.
The app profile also retains encrypted provider API keys, plugin secrets and
MCP authorization credentials in `%APPDATA%\Ave\ave-secrets.json`, plus browser
login cookies and session state under `%APPDATA%\Ave\Partitions\`.

Treat retained credentials as active until you confirm revocation or expiry
with their issuer. For full manual removal, complete these steps in order.

1. While Ave is installed, sign out of connected model subscriptions and plugin
   accounts using their sign-out controls where available. Review the providers,
   plugins and MCP servers you connected so you can identify their credentials.
2. Open each provider's account security or developer console. Revoke API keys,
   access and refresh tokens, personal access tokens, authorized-app grants and
   sessions used by Ave. For shared credentials, update the other clients to a
   replacement credential before revoking the old one. Verify completion in
   each provider's console before deleting local files.
3. If you configured SSH keys or client certificates for Ave, remove their
   authorized public keys from the remote accounts or hosts and arrange client
   certificate revocation with the issuer or administrator. Review any credential
   files you configured outside the Ave folders for separate manual removal.
4. Quit Ave and uninstall it from Settings. Back up chats and other personal
   files you need, then manually delete the following folders if present.
   Deletion permanently removes their contents.

- `%USERPROFILE%\.ave` (or your configured `AVE_HOME`)
- `%APPDATA%\Ave` and `%LOCALAPPDATA%\Ave`
- Legacy app-name folders `%APPDATA%\ave` and `%LOCALAPPDATA%\ave`

On the usual case-insensitive filesystem, `Ave` and `ave` name the same folder.
If you configured a separate app profile, remove that profile manually too.

### Plugin build changes do not appear

After rebuilding, choose **Reload local content**. Review changed executable bytes before using the new build. See [Run a linked build](./local-plugin-development.md#run-a-linked-build).

## 5. Windows-specific features

- **Background shell commands** run under a Windows job object launched by `resources/windows-job/<arch>/ave-job.exe` (`src/main/windows-job-launcher.ts`). The executable is git-ignored, not checked in. Build it with `bun run build:windows-job`, which needs the pinned Rust toolchain from `rust-toolchain.toml` plus the Windows SDK and MSVC static CRT libraries. Without it, a background shell command fails with "Windows job launcher is missing". Foreground commands are unaffected.
- **Windows installer.** Some older installers, including 0.15.0, attempted to create a sandbox account. Installers after 0.15.0 create none.

## 6. Path-sensitive validation

Windows path spelling (drive letters, `\` separators, case folding, file locking) is exercised by the Windows CI job in `.github/workflows/ci.yml`. After changing permissions, paths, storage or shell code, run the relevant part of that job locally:

```powershell
bun run check:plugin-host-protocol-schema
bun run test -- src/permissions/__tests__/allowed-directories.test.ts src/permissions/__tests__/sensitive-paths-canonicalize.test.ts src/shared/__tests__/ave-home.test.ts src/lib/__tests__/atomic-file.test.ts src/lib/__tests__/with-file-lock.test.ts src/tools/__tests__/bash-dialect.test.ts src/tools/__tests__/shell-windows-partial-plan-b.test.ts src/permissions/__tests__/windows-sandbox-logic.test.ts src/main/__tests__/windows-job-launcher.test.ts
```

The full Windows x64 matrix uses 28 regular shards with two workers each. A narrowed pull request uses only the shards required by its selected suites. The native tier has two separate shards. Each runner verifies the inventory from its checkout and rejects missing, repeated or unexpected suites.

The planner refreshes file durations automatically from the latest two successful main pushes, using the newest complete Windows matrix it can validate. If a sample is missing, it uses the committed Windows and scaled Mac estimates in `config/windows-test-times.json`, then a fixture family or default estimate. A per-file allowance covers collection and startup. Check the **Read Windows timings** step for the source run or a fallback warning.

The matrix lists the longest estimated shards first. Runner availability determines their actual start times. Within each command Vitest follows the planned file order while keeping the serial permission measurements last. A single slow file still sets a lower bound for its shard.

For pull requests into main, changes confined to CI timing data, collection of that data and scheduling can use one affected suite plan. It retains the mandatory checks and the scheduler, runner and selection tests. The planner still builds and validates the Windows inventory. The sequencer module owns execution order. Changes to the shared Vitest configuration, test setup, collection, dependencies or the workflow retain normal verification. Main pushes and scheduled runs still run the full suite.

When a pull request triggers the full Linux suite, Windows also selects tests that directly import a changed Windows-sensitive file, such as a permissions module. Changes to hook discovery or boot wiring run the conversation resume and hook listing checks on Windows even when the test names and bodies contain no Windows marker.

The build job provides the test plan. The preparation job verifies launcher process ownership and folder classification, fetches the container runtime for native permission tests, and uploads the checked native helpers and interpreter mirror. It keys the helper cache on tracked inputs, the toolchain, and the runner image. It verifies cached digests and binary identities before use and rebuilds if verification fails.

When Windows preparation is selected, three jobs run alongside the eligible shards on the same checkout. They verify both payload packages, run the Windows script tests, and build and smoke-test the development desktop. Each uses the same run's checked helpers and an isolated job root. `build-and-test` requires each selected job to succeed.

**Trust anchor.** The helper cache is authentic because of who can write it, not because of the digests:

- Only default-branch runs (push, schedule or dispatch) save the entry.
- Pull requests may restore main's entries but never save one.
- Tag builds neither restore nor save it.
- The digests travel inside the cache entry, so they catch damage or a mismatched entry. They cannot prove where the entry came from.

The preparation job trusts its own workflow steps, because code running in any of those steps already controls the job. On a hit, the verifier installs the checked bytes. The guard in `.github/scripts/check-windows-workflow.mjs` requires every step that executes a restored or cached binary to follow the job's trust point:

- In the preparation job, the trust point rehashes the launcher and helpers at their installed paths against the same sealed manifest. A mismatch stops that step before launch.
- In each shard and each of the three validation jobs, the trust point installs the same run's checked artifacts.

Publication requires the producer's preparation steps to succeed through containment cleanup and the final digest check. A cancellation after the verified upload leaves that entry eligible for reuse.

Use `bun run test`, not `bun test`. The suite runs under Vitest through `scripts/run-vitest-under-electron.mjs`.

Checklist after a first run:

- Logs are readable (no mojibake).
- `boot: ready (...)` appears and the window opens.
- DevTools (`Ctrl+Shift+I`) shows no errors in the console.
- No GPU crash on launch.

## Related

- [Getting started](./getting-started.md)
- [Local plugin development](./local-plugin-development.md)
- [Sandbox isolation](../research/sandbox-isolation.md)
