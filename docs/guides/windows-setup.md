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

Optional, only for background shell commands (see section 5): C++ build tools that `vswhere` can find.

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

With the OS sandbox on, agent shell commands run in Microsoft Execution Containers when the launcher is present. Installers include it; a source checkout stages it once with `node scripts/fetch-mxc.mjs --target win32-x64` (or `--target win32-arm64`). Without it, Settings → Permissions reports `binary-missing` and shells use the approved host route. See the architecture document, "Windows agent shells in Microsoft Execution Containers".

## 3. What the Windows launcher sets

`scripts/run-electron.mjs` (with `scripts/lib/electron-launch-options.mjs` and `scripts/electron-flags.mjs`) applies these on `win32`:

| Setting | Default | Purpose |
|---|---|---|
| `--disable-gpu`, `--disable-software-rasterizer`, `--disable-gpu-compositing`, `--no-sandbox` | Added unless `AVE_KEEP_GPU=1` | Avoids the "GPU process isn't usable" crash on machines with restricted GPU drivers. |
| `--user-data-dir` | `%APPDATA%\Electron-Ave-Run`, or `AVE_USER_DATA_DIR` | Separate profile for source runs. |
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
| `AVE_USER_DATA_DIR` | Use another profile directory. |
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
shortcuts, protocol registration and notification artifacts. See the [legacy
Windows sandbox cleanup note](#5-windows-specific-features) for earlier installs.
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

- **Background shell commands** run under a Windows job object launched by `resources/windows-job/<arch>/ave-job.exe` (`src/main/windows-job-launcher.ts`). The executable is git-ignored, not checked in. Build it with `bun run build:windows-job`, which needs the C++ build tools. Without it, a background shell command fails with "Windows job launcher is missing". Foreground commands are unaffected.
- **OS tool sandbox** is configured in Settings → Permissions. On supported PCs, Ave runs each confined shell command in a Microsoft Execution Container (MXC). Extension confinement is separately enabled and requires a verified build record. See [Sandbox isolation](../research/sandbox-isolation.md).
- **Upgrading from older versions.** The current installer creates no sandbox account. Upgrading or uninstalling the current release leaves any legacy account, group, Windows Filtering Platform entries, registry entries and state directories from earlier installs in place. Legacy access-control entries on paths outside the removed application payload also stay in place. Application files and their access-control entries follow normal removal. To remove that state, run the separate legacy Windows sandbox cleanup script supplied outside Ave.

## 6. Path-sensitive validation

Windows path spelling (drive letters, `\` separators, case folding, file locking) is exercised by the Windows CI job in `.github/workflows/ci.yml`. After changing permissions, paths, storage or shell code, run the relevant part of that job locally:

```powershell
bun run check:plugin-host-protocol-schema
bun run test -- src/permissions/__tests__/allowed-directories.test.ts src/permissions/__tests__/sensitive-paths-canonicalize.test.ts src/shared/__tests__/ave-home.test.ts src/lib/__tests__/atomic-file.test.ts src/lib/__tests__/with-file-lock.test.ts src/tools/__tests__/bash-dialect.test.ts src/tools/__tests__/shell-windows-partial-plan-b.test.ts src/permissions/__tests__/windows-sandbox-logic.test.ts src/main/__tests__/windows-job-launcher.test.ts
```

When CI requires native platform checks, eight regular Windows x64 shards run the collected Vitest suites outside the native tier, with two workers per shard. The build job balances estimated worker loads using `config/windows-test-times.json`. It uses Windows samples first, then Mac durations scaled to Windows, then a 1 s default, and adds a per-suite allowance for collection and startup. Each shard re-derives the inventory from its own checkout and refuses a plan that omits, repeats or adds a suite. The three tier shards run the native and census workloads when selected.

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
