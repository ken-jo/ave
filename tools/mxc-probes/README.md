# Windows container prototype measurements

Run these before implementing the [extension migration](../../docs/design/windows-extensions-mxc.md#prototype-gate). Each of the five entry scripts prints **one JSON line** to stdout. They measure prerequisites, not a passing production sandbox. The toolkit performs no explicit persistent package/service/firewall/ACL installation. Its own file writes, compiled helper paths, HOME/LOCALAPPDATA/TEMP environment values and retained evidence are directed to a fresh OS temp directory. OS/SDK-managed effects are separate: host Windows PowerShell 5.1 compilation may populate StartupProfileData or ModuleAnalysisCache under the real known-folder profile despite environment overrides, and PSEC applies privileged per-container WFP and WinHTTP proxy state. The toolkit does not promise that these managed writes/state changes stay under temp or attempt profile-cache cleanup. The local HTTP proxy refuses every request and makes no upstream connections. Kernel fixtures are ephemeral, uniquely named, and never open live Ave pipes or change the registry.

## Prerequisites and invocation

Use a **standard-user interactive desktop session** on the Windows peer, not an SSH/service session. The supervisor records `sessionId` and refuses session 0. A supported OS version alone is insufficient: each exact request must probe as `base-container` without DACL augmentation. The toolkit never performs host preparation. If the host needs preparation, report that separately; do not grant it implicitly through these probes.

Standalone receipts report SDK wait, bounded stream completion and independently observed process death separately. A result remains inconclusive if a fast start or early exit prevents retaining the exact process object. SDK status may still appear in the diagnostics; the SDK exposes no signal field.

Supply an operator-trusted, separately staged `@microsoft/mxc-sdk` **1.1.0** directory including its installed runtime dependencies, and a trusted Node executable satisfying the SDK native-stream gate (`>=24.21 <25` or `>=26.8`). The supervisor checks the SDK version and the selected architecture's `mxc_ffi.dll` hash against [sdk-pins.json](sdk-pins.json), derived from the published [1.1.0 archive](https://registry.npmjs.org/@microsoft/mxc-sdk/-/mxc-sdk-1.1.0.tgz). Archive SHA-512 base64: `tSOPZ14ddCiXHc4hVNQp5Yi22HSQEfXh58Z4O/tLzERi+23rfRmMrJoxVK5jZYhlll68u4eF/UlQSaXWyUMj4w==`.

The scripts do not download or install the SDK. Use a verified extracted/staged SDK with dependencies already present; missing native dependencies produce an error, not an automatic build/download. `koffi` is an operator-trusted bootstrap prerequisite; prototype DLL-search restrictions take effect after its addon loads. This does **not** validate the production requirement to restrict search before any native addon loads. Runtime, SDK and dependency directories are read-only inputs. Run only trusted toolkit files.

From PowerShell in this repository, replace the synthetic paths with absolute paths on the peer:

```powershell
$Driver = 'C:\runtime\node.exe'
$Sdk = 'C:\staged-sdk\node_modules\@microsoft\mxc-sdk'
$Node = 'C:\runtime\node.exe'
$Electron = 'C:\staged-app\electron.exe'
$Bash = 'C:\Program Files\Git\bin\bash.exe'
$GitRoot = 'C:\Program Files\Git'

& $Driver tools/mxc-probes/node-ui.mjs --sdk-root $Sdk --runtime $Node
& $Driver tools/mxc-probes/node-ui.mjs --sdk-root $Sdk --runtime $Electron
& $Driver tools/mxc-probes/loopback.mjs --sdk-root $Sdk --runtime $Electron
& $Driver tools/mxc-probes/stdio-lifetime.mjs --sdk-root $Sdk --runtime $Electron
& $Driver tools/mxc-probes/kernel-objects.mjs --sdk-root $Sdk --runtime $Electron
& $Driver tools/mxc-probes/shell-ui.mjs --sdk-root $Sdk --runtime $Electron --git-bash $Bash --git-root $GitRoot
```

The driver is standalone Node; `--runtime` is the child being measured. Environment is stripped and `ELECTRON_RUN_AS_NODE=1` is set for the child, so an electron.exe path tests its Node mode. Repeat loopback/lifetime/object probes with standalone Node when comparing runtimes. Architecture follows the driver; use an arm64 driver and matching staged SDK/runtime for arm64 evidence. Native PowerShell fixture compilation uses the source copied into that run's temp directory and explicitly references System.dll (including Regex) and System.Core.dll (Pipes/MemoryMappedFiles); the other helper types use implicitly referenced mscorlib. PowerShell's own cache writes are OS/runtime-managed effects, not confined by those output paths. Do not point `--runtime` at an installer or an untrusted executable.

Record OS build (`[Environment]::OSVersion.Version`), exact driver/runtime paths and hashes (`Get-FileHash -Algorithm SHA256`), session, architecture and each JSON line in the review evidence. `observation.node` is the driver's bundled version; the `runtime-started` child record identifies the child runtime. The request uses a fresh cwd/HOME/temp, explicit runtime/SystemRoot reads and a temp-only write root. These intentionally generous diagnostic read roots do not certify production filesystem policy.

## Ancestor-query rerun

**Historical standalone control.** The packaged verification requests use an empty enumeration list. The Windows peer's f19e1dc87 run reached Node's main-module realpath with UI enabled but failed at `lstat D:\` before executing the script. The request now retains leaf file read/write grants and adds only their uncovered ancestors under SDK `containment.config.filesystem.enumeratePaths`. This is query/list access, **not** file-content read access or invisible traversal; it can expose names/metadata. Later Windows MCP measurements confirmed recursive listing under a granted ancestor, including within an ungranted sibling. With default tmpdir under the real user profile, granting its ancestors may expose sibling names/metadata under that profile and its parents even though HOME is redirected. This control retains the ancestor grants for historical comparison. It requires native PSEC 1.1 enumeration support. The exact list appears in `observation.filesystemPolicy` when all attempted launches use one policy, and in `observation.filesystemPolicies` for every distinct attempted policy (the singular field is null before a launch or for a mixed set). Ordinary rows and the lifetime/kernel peer rows carry their actual `filesystemPolicy`; kernel/shell native commands report `entryVariant:"native-command"`, while runtime file entries report `"script-file"`. Extra Git runtime roots can make shell policies differ. These fields describe requested policy, not effective enumeration scope; `driveRootRead:false` records that no root file-read grant was requested. Runtime/data staging directly at a drive root is refused. Unsupported enumeration produces an inconclusive/error result before spawn; there is no broad drive-root read fallback. See [the design finding](../../docs/design/windows-extensions-mxc.md#ancestor-query-access-for-entry-resolution) and [the pinned schema](https://github.com/microsoft/mxc/blob/fda29ac63bc306b7f97f3b86b4b63d44f7f40cf2/docs/schema.md#L382-L420).

The public SDK supports this narrow form, so no Node-side `--preserve-symlinks-main` or `-e`/stdin workaround is selected. The child and grandchild still execute the same file payload. The ca22a44ab peer rerun started the UI-enabled runtime successfully with the revised policy and identical before/after host DACL snapshots. Same-container loopback was denied (EACCES), disproving D1 option 1 under this proxy policy; child and grandchild were independently confirmed dead after dispose. See [the measured results](../../docs/design/windows-extensions-mxc.md#windows-peer-results-at-ca22a44ab). These are one-host observations, not packaged production acceptance.

From the repository root in the same interactive standard-user session, reuse the peer's absolute `$Electron` and `$Sdk` paths (Electron 45.2.1 is both driver and runtime):

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& $Electron tools/mxc-probes/node-ui.mjs --sdk-root $Sdk --runtime $Electron
& $Electron tools/mxc-probes/loopback.mjs --sdk-root $Sdk --runtime $Electron
& $Electron tools/mxc-probes/stdio-lifetime.mjs --sdk-root $Sdk --runtime $Electron
```

D3 is resolved to UI enabled by the [reported results](../../docs/design/windows-extensions-mxc.md#windows-peer-results-at-f19e1dc87). Node-ui and loopback retain both UI rows as controls; judge the revised entry/loopback measurements using the UI-enabled row. Lifetime uses UI enabled. UI-disabled exit `0x80000003` and Bash failures remain expected observations, not an invitation to broaden filesystem grants. Production refuses Bash hooks that require container confinement. An eligible user hook can run on the host with approval.

## What each probe means

| Entry | Measurement | Interpretation |
| --- | --- | --- |
| `node-ui.mjs` | Actual child starts with UI disabled and enabled | ca22a44ab: UI-enabled exit 0 and `runtime-started` cleared the tested entry-resolution case. Retain UI-disabled failure as a control for the resolved D3 decision; never retry an admitted holder under another backend. |
| `loopback.mjs` | A listener and client **inside the same container**, under identity-less proxy mode, with both UI settings | ca22a44ab: UI-enabled runtime started, then connect failed EACCES; the D1 option 1 bridge is disproven under this policy. Preserve this negative control; the owner decided D1 option 2: contract-versioned stdio. A start error alone remains inconclusive about loopback. |
| `stdio-lifetime.mjs` | Long-lived child + grandchild, stdin held open, then SDK `dispose()` | Before either process becomes eligible for cleanup termination, query its creation time and full image path through the opened handle: parent must postdate the launch lower bound, grandchild must postdate the parent, and both images must match the resolved runtime path. A fresh nonce over the owned child/grandchild pipes excludes same-runtime PID reuse after launch; the challenge is bounded by the shared I/O budget, and a failure/deadline closes candidates without termination. This assumes the toolkit-owned fixture faithfully forwards the nonce and its own PIDs, not that arbitrary extension output authenticates an OS identity; any mismatch/query/challenge failure closes candidate handles without terminating them and reports inconclusive. Verified process objects are pinned before disposal. Independently observe both signaled; SDK wait rejection does not count. Report pre-cleanup observations even when exact-handle cleanup must terminate survivors. ca22a44ab passed the dispose observation with both processes dead and tracked cleanup verified. This is not the main-crash/job test. |
| `kernel-objects.mjs` | Unique `ave-mxc-probe-*` pipes, named sections, ALPC ports; benign registry query; host and cross-holder reach | Compare a successful same-user host baseline with container→host, container→peer and host→container. Raw NTSTATUS/HRESULT is evidence, not automatically “denied.” Default-DACL fixture results do not generalize to other objects. Always inconclusive for the full security contract: registry writes, explicit-DACL variants and production control-pipe authentication remain separate tests. |
| `shell-ui.mjs` | System PowerShell 5.1 and explicitly supplied Git Bash, both UI settings | Check the actual `probe-shell-started` marker and exit status. Git Bash is expected to fail under the current policy. Missing Bash is unavailable, never a measured compatibility pass. No user shell profiles or scripts run. |

`kernel-objects.cs` creates its own pipe/section/ALPC fixtures using the process's default DACL and reads only `HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\CurrentBuildNumber`. It never enumerates application objects, connects to an existing `\\.\pipe\ave-mxc-*` pipe, creates registry keys or tests a host registry write. ALPC status/timeout or failed host baseline must stay unknown. ALPC signatures follow the [native API declarations](https://github.com/winsiderss/systeminformer/blob/7356a5f48923eafc4696feafd1e5081ed78faeda/phnt/include/ntlpcapi.h); Windows compilation and behavior still require the peer run.

## Verdicts, lifetime and retained temp data

Abbreviated UI rows matching the ca22a44ab measured outcome (full metadata omitted here):

```json
{"probe":"node-ui","verdict":"measured","details":[{"uiDisabled":true,"exitHex":"0x80000003","stdout":""},{"uiDisabled":false,"exitCode":0,"stdout":"{\"marker\":\"runtime-started\"}\n"}]}
```

`verdict: "measured"` (exit 0) means observations completed, **not** that every UI/shell combination worked or that confinement passed. Inspect every row's exit code, marker and stderr. `inconclusive`, `unavailable` and `error` exit 2. Native crash, missing dependency, session 0 and timeout (including SDK WaitResult.timedOut) cannot become success. A session-0 prerequisite failure is unavailable; in a verified interactive session, UI-disabled `0xC0000142` remains D3 startup evidence, not an automatic unavailable-host classification. SDK/native stdout diagnostics are captured by the outer driver so its public stdout remains one JSON line. Spawn passes one SDK argument and asserts telemetry is absent; no consent or telemetry calls are made.

Budgets are read from [the shared timeout policy](../../src/shared/tool-timeout-policy.ts); an unrecognized policy shape fails closed. SDK child deadlines use that policy. The lifecycle fixture deliberately omits a child deadline to measure disposal, while the independent driver retains an outer deadline. On ordinary completion each process is waited/disposed; exact pinned process handles may terminate **only the fixture child/grandchild** during lifetime cleanup. On a supervisor crash or outer deadline, descendant cleanup is unverified: retain the JSON error, confirm the fixture processes are gone on the peer and do not mark the gate passed. This toolkit does not yet provide the production kill-on-close supervisor job.

Temp directories are created automatically, intentionally retained for review and named in the verdict. `driver.json` records the supervisor PID/path/start time; `events.jsonl` records known SDK fixture PIDs, their commands and child/grandchild readiness before disposal. A crash before a journal entry can leave incomplete identity evidence. Read the journal, then independently compare PID, creation time, executable and command line with `Get-CimInstance Win32_Process`. For a missing entry, query command lines containing the **exact random temp-directory token** to identify only this run’s fixtures; do not infer ownership from an executable name alone. Shell-start commands also contain that token. Supervisor identity is checked against `driver.json`, not a broad process-name search. If identity/death cannot be proven, retain the run as inconclusive and do not automatically terminate an ambiguous PID. After exact fixture identity and termination are confirmed, remove only that exact `ave-mxc-probes-*` directory after confirming its helper/fixture processes have exited. No wildcard process kill, profile cleanup, ACL reset or deletion outside that directory is part of the probes. No production settings, secrets or project files are needed.

An identity-route prototype is future work outside the decided D2 option 2 scope; these probes never create package identity or an administrator firewall rule. Native module-loading hardening, host/supervisor crash, production DLP/listener ownership and registry write-right testing remain separate diagnostic checks. An ordinary service-hosted CI job is not interactive evidence: use the dedicated desktop-session runner specified in the design.

Local, non-native checks:

```sh
node --test tools/mxc-probes/probe-common.test.mjs tools/mxc-probes/process-lifecycle.test.mjs tools/mxc-probes/filesystem-policy.test.mjs
node --check tools/mxc-probes/sdk-supervisor.mjs
```

## Packaged extension-process acceptance

Plugin streams use the existing protocol over the owned process that row-2 admission (`spawnMxcConfinedChild`) returns. The internal [`prepareMxcChild` hook](../../src/plugins/isolation/out-of-process-plugin.ts) supplies only the planner's part of an [admitted launch](../../src/plugins/isolation/mxc-plugin-child.ts): staging HOME/temp in `<AVE_HOME>\mxc-staging\<opaque-id>`, the captured filesystem ownership, the readiness probe and revocation. The adapter supplies the command, arguments, cwd, environment and envelope write grants itself, and refuses a measured request whose command is not `windowsCommandLine(command, args)` or whose working directory is not the derived cwd, compared exactly. It reports `windows-mxc` only after the native spawn and the protocol handshake, and withdraws it when termination begins. The backend-policy owner must supply this hook; this stream change does not select a backend. Backend selection is unchanged, so default execution still uses the existing confined-child path, but that path now shares three stricter stream rules: a bounded outbound queue, a child stdout writer that acknowledges only after the underlying write, and refusal of host effects once the transport has closed. In the child, MCP tool results wait for protocol stdout to drain before the next one is framed. The effective child-to-host limit therefore sits in the child's MCP output, which may hold at most `OUTBOUND_QUEUE_BYTES_MAX` unwritten; a response past that is refused as an error reply for that call (`payload-too-large`) instead of being buffered without limit, while host-to-child requests and cancellations keep flowing. Portable process-pipe tests imply no native readiness. A cleanup failure retains the launch lease, envelope registration and generation payload, rejects `waitForExit` with `PluginChildTerminationUnverifiedError`, and quarantines the plugin lifecycle so replacement is refused. A bring-up failure is reported only once termination is known. While a child's termination is pending or quarantined, no replacement registers, and a replacement that registered earlier is refused by a synchronous recheck immediately before (and after) its spawn; a quarantined lifecycle never publishes a replacement and reports failure. The request builder passes the intent cwd through verbatim (no trailing separator, case change, forward slashes or realpath). No effect is replayed.

In a standard-user interactive Windows x64 session, run the verification build and driver commands below. The driver includes both plugin-stream rows; no account setup or ACL repair is part of this harness. Rebuild after changing stream or probe sources. Save `mxc-packaged-observations.jsonl` and inspect all eight rows, their hashes and the independently pinned process-death evidence described below. An unavailable host or failed row remains unverified. Plugin rows build their command with the production `windowsCommandLine` and pass the adapter's `assertLaunchMatchesIntent` before spawning; they still attach the owned process directly rather than through `spawnMxcPluginChild`, because the controller must pin the supervisor and container itself. [`plugin-stream-session.ts`](plugin-stream-session.ts) imports the production frame limit and centralized deadlines; each of eight 786,432-byte Unicode results records its actual byte count, SHA-256, subscription value and the bytes waiting in the paused reader (`pausedBacklogBytes`), with one `processGroupPollMs` reader pause per result. `handshake`, `subscription` and `slowReadCycles` are measured in the run: the construct reply's implemented tools, the registered watcher count and the delivered value, and the number of pauses that actually held output. The overflow row expects a controlled frame-overflow rejection followed by verified container termination. It records the exact limit and refusal, rather than treating a runtime crash as success.

Run the explicit packaging regression before the native peer check:

```powershell
bun run check:mxc-packaging
# Or select one architecture:
bun run check:mxc-packaging -- --arch arm64
```

This script runs the real locked packager with `--win --dir --x64` and `--win --dir --arm64`, unsigned, `npmRebuild:false` and `--publish=never`, on macOS/Linux or Windows. It downloads verified target runtime/addon archives, copies the actual installed dependency graph into an owned temporary app without inventing root dependencies, and uses the production build configuration, file/unpack rules and nested-semver extra-resource rule. Its after-pack hook calls the same `finalizePackagedMxcSdk` as the application hook. It requires rewritten manifests to pass their semantic pins, nested semver to resolve at the pinned path, executable bytes to match, debug symbols to be absent, and the recorded runtime inventory to verify. The required `build-and-test` job in `.github/workflows/ci.yml` runs this check for both targets after checking generated pins; the Windows permission job also checks both targets. Any packaging failure fails its job. It remains outside default Vitest because it downloads and assembles both target runtimes. CI caches the Windows runtime ZIPs through `ELECTRON_CACHE`; local runs can set that variable to an absolute cache directory too. JSON prints the exact `work` path, per-target manifest hashes and semver version. Successful runs remove only their owned work tree and report `workRemoved:true`; an external cache is preserved. Failed runs retain that tree, `result.json` and `builder.log`, report `workRemoved:false`, and exit nonzero. Remove only that exact reported path after reviewing a failed run.

The `build-only-headers` exclusion removes `node-addon-api` from the PTY nested dependency path and its hoisted root path. The prebuilt runtime does not import this native-build dependency, so neither runtime nor before-pack pins require its headers or build scripts. The check requires that the installed nested tree exists, then verifies that neither packaged location contains it. Its earlier reduced dependency graph retained this nested package while the production graph hoisted it; the production collector reproduces that relocation on macOS as well. The check now preserves the production dependency graph, and Windows CI supplies a native-host backstop.

The other nested runtime pins belong only to `@microsoft/mxc-sdk/node_modules/semver`: that runtime dependency is explicitly copied through extra resources and verified at the exact nested path. `koffi` has no nested dependency pins; its selected optional addon is staged and verified at its top-level package path.

Empty `node-pty/.bun-tag-<16 lowercase hex digits>` patch-install markers are declared package-manager bookkeeping and are removed before packaged inventory verification. Nonempty or malformed markers remain unexpected payloads and fail verification.

Regenerate payload pins after an intentional dependency or patch change:

```powershell
bun install --frozen-lockfile
bun run update:mxc-pins
bun run check:mxc-pins
# Equivalent read-only drift check:
node scripts/update-mxc-pins.mjs --check
```

The generator deterministically reads installed files, semantic manifest fields and both architectures. Missing optional target addons are fetched only from their separately pinned archives into an isolated temporary source directory, which is removed afterward; `--no-download` requires those sources to be installed already. It does not modify shared dependencies or silently skip an architecture. Review generated changes; archive, launcher and license trust anchors still require explicit review. Before packaging, original manifest byte hashes are verified as well. Packaged manifests use semantic pins after normalization. The strict unpacked inventory covers the SDK, nested semver, FFI and PTY trees, while excluding the declared build-only header package; unknown scripts, manifests, native files and redirects are rejected. Unused PTY build/source directories and foreign prebuilds are removed as declared non-runtime categories; retained build-source/declaration/license allowances are scoped by path and extension.

This focused app checks SDK packaging and does not compile the unrelated native helpers, run the full application hook's other asset checks, create an installer or execute Windows code. The ordinary `dist:win` entry still requires a native Windows host for its helper build; cross-packaging here does not claim a complete application installer or native readiness.

The verification build invokes the real packaged supervisor through the named diagnostic-only entry `spawnMxcExtensionProcessForDiagnostics`, which measures the owned-process primitive below holder admission; production code must use `spawnMxcConfinedChild`, whose admission the production `spawnMxcExtensionProcess` requires. Diagnostic code is omitted from normal release builds; explicitly enable it only for this local verification build. Use a **non-elevated, standard-user Windows x64 interactive desktop session** in the checkout used to build the app. The driver rejects session 0 and elevated tokens; it does not install or prepare the host.

The existing unsigned directory build selects x64 on an x64 host, builds native helpers, and assembles `release\win-unpacked\Ave.exe`. Neither `--dir` nor the probe installs the app.

The command uses `--skip-native-rebuild`, as the [release workflow](../../.github/workflows/build-installers.yml) does, because the locked `node-abi` 4.31.0 cannot resolve Electron 45.2.1 and causes `@electron/rebuild` to abort on `better-sqlite3`.

```powershell
bun install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed' }
$env:AVE_MXC_VERIFICATION_BUILD = '1'
try {
  bun run dist:win -- --dir --skip-code-sign --skip-native-rebuild --publish never
  if ($LASTEXITCODE -ne 0) { throw 'Verification build failed' }
} finally { $env:AVE_MXC_VERIFICATION_BUILD = $null }
$App = (Resolve-Path '.\release\win-unpacked\Ave.exe').Path
$Driver = (Resolve-Path '.\tools\mxc-probes\packaged.mjs').Path
$env:ELECTRON_RUN_AS_NODE = '1'
try {
  & $App $Driver --app $App | Tee-Object -FilePath '.\mxc-packaged-observations.jsonl'
  $ProbeExit = $LASTEXITCODE
} finally { $env:ELECTRON_RUN_AS_NODE = $null }
$ProbeExit
```

The controller must run from the same protected per-machine verification install used for the positive cases. The installed image and its parent directories must have trusted owners, protected write access, and ordinary paths. The observer verifies the packaged SDK and runtime bytes before loading its addon. It has no outer lifetime job, so it cannot mask the main-death EOF test. The controller records the installed payload before and after the cases and compares those measurements with a temporary copy. Only the planted-DLL negative control runs from that copy. Its observer still comes from the protected install. The install and repository dependencies are read-only inputs. For x64 and arm64, the measured files include `app.asar`, `mxc/<arch>/wxc-exec.exe`, `mxc/<arch>/supervisor-runtime-pins.json`, `windows-job/<arch>/ave-job.exe`, `windows-path-kind/<arch>/ave-path-kind.exe`, and `windows-path-kind/<arch>/ave-owner-claim.exe`. The measurement also covers the unpacked SDK and native addon trees.

Row 13's denied folder is gated on the holder's own reach. Before holder A starts, the diagnostic main submits the overlapping topology, with the denied folder's parent strictly inside a write grant, through the production writable-deny-ancestor check. It must throw `writable-deny-ancestor` naming the denied folder and covering grant before any native lifecycle event. Holder A then launches with the parent read-only. Before any host substitution it renames entries inside its own `holder-boundary-rename` root (each must work, keep its contents and undo) and tries to link or move the denied file and to rename the denied folder and its parent (each must be refused or stay denied). The probe also records the hard-link control and the host's swap of the denied folder as observations.

The row 13 executable control and boundary attempt both use that ordinary installed image. Check the exact order `creating` → `image-held` → `image-boundary-attempt` (boundary only) → `spawning` → `native-created` → `substitution-result`. The authenticated hold and independent measurement must agree with the controller's baseline for every path and file identity from the volume root's child through the image leaf, in both cases.

The boundary case requests rights one at a time on existing entries without modifying them. Every entry must deny DELETE, WRITE_DAC, WRITE_OWNER, FILE_WRITE_EA and FILE_WRITE_ATTRIBUTES. Every directory must also deny FILE_ADD_FILE, FILE_ADD_SUBDIRECTORY and FILE_DELETE_CHILD. The leaf must also deny FILE_WRITE_DATA and FILE_APPEND_DATA. Require access denied (5) for every right, allowing sharing violation (32) only for leaf DELETE. The boundary and substitution receipts must agree on paths, identities and results.

Both cases must launch the original image and return the expected stdio reply. Ave's supervisor opens the SDK-returned PID after spawn and transfers the process pin for the live mapped-image query. Match the observed image to the retained leaf identity, the PID to `native-created`, and the PID and creation time to the signaled container at teardown. Verify the retained supervisor is also signaled, every process is accounted for, and the installed image chain and executable hash are unchanged. Row 13 records both executable observations with `creatorBound: false` on the current SDK and records the denied folder's host relocation outcome as a known-limit observation.

The controller copies the app into a fresh `ave-mxc-packaged-*` OS-temp directory and refuses redirected source files. Its removal checks use `lstat` and retain trees with links or junctions as inconclusive evidence. Source validation, copying, retained-size walks and recursive cleanup temporarily set `process.noAsar = true` so `app.asar` is treated as a regular file.

The filesystem audit also covers the controller's exact executable/journal/DLL reads, observer module-path resolution, fixture journal writes, public spawn entry and supervisor bootstrap. Production integrity walks are confined to `app.asar.unpacked/node_modules`; runtime verification reads the exact `resources/mxc/<arch>/supervisor-runtime-pins.json` and enumerates only the executable's immediate directory. None recursively walks the resources archive. The supervisor and diagnostic main intentionally load their entry from `app.asar` with archive handling enabled. Archive handling is restored before either bundled entry loads.

Each row pins the main process through an owned nonce challenge. The diagnostic main pins its supervisor synchronously in the public spawn callback, holds the exact process object across even a fast startup rejection, and lets the controller duplicate that object before release. Container fixtures publish atomic PID/token journals and answer fresh file-based nonce challenges while held before stdio transfer. Every successfully admitted process object requires matching PID, creation time, executable-image evidence and terminal signaling; a PID's absence or a failed temp deletion is never death evidence. Survivor records name the exact pinned role, PID, creation time and image path before cleanup.

All modes, including cancellation, await an explicit controller `release` before closing supervisor or container pins. `case-complete` reports `controlsClosed`; a disconnected controller is a `HarnessHandleLifetimeError`, exit 2, rather than implicit release. On that failure the pins remain owned until the diagnostic process exits. After duplicating a process handle, the controller checks its PID before querying creation time or executable identity. A mismatch reports expected and actual PIDs and a possible handle-lifetime race; a failed PID query is reported separately. A matching PID still requires a successful creation-time query. Identity-query failures name the native call and error code. For the cancellation container only, a failed image query can use live pin-time image evidence when the duplicated handle is already signaled, its PID and creation time exactly match the pinned frame, and the resolved pin-time image matches the copied executable. The main marks `aliveAtPinTime:true` only if the object is unsignaled both before and after its identity query. Accepted records carry `identityEvidence:"exited-before-duplication: pid+createdAt+pin-time image"` and the image-query error code. A running handle, missing live image evidence, failed time query or any identity mismatch remains a hard failure; an image-query failure alone never establishes death. Changes to the bundled diagnostic main or observer require rebuilding the verification app even when all edits are under this toolkit.

The JSON `observations` array contains:

- `packaged-stdio-bytes-eof`: a held, identity-confirmed container sends exactly 4 MiB, the SHA-256 must match, and stdin EOF must produce the expected stderr marker and successful exit. This proves byte count, hash and EOF only. It does not claim measured end-to-end backpressure.
- `packaged-plugin-streams`: the existing child runtime constructs through native stdin/stdout, registers a HostApi config subscription, receives a change, and returns eight large Unicode results with matching hashes while the reader pauses once per result. Every pause must hold output (`slowReadCycles` 8). A forged owner/generation with an unissued invocation token must refuse before the host effect runs: the refusal message must name the unheld invocation (the shape check shares its code), and the forged `pluginId`/`generationId` must be reported as ignored fields against the real connection. Revocation must close admission, dispose the handle and release every watcher and the policy lease exactly once. The pauses exercise the child-to-host direction only, as transfer under a slow host reader; they do not measure kernel buffering, and the host-to-child outbound queue bound is covered only by the portable `child-stream-multiplex` unit test.
- `packaged-plugin-overflow-streams`: a separate held plugin child writes at most 64 MiB without a delimiter, bypassing the writer only for this negative control. The production frame decoder must reject at its existing limit and the container must die. Nonblocking fixture writes handle partial writes and EAGAIN.
- `dispose`, `main-death`, `supervisor-death`: nonce-confirmed container and grandchild objects must still be live immediately before the action and independently signaled afterward. `survivorsBeforeCleanup` records any still-live pinned objects before survivor termination. The observer separately records resolved supervisor module paths; authenticated diagnostics include their total count and any truncated selected-first diagnostic list.
- `fd3NonInheritance`, within each lifetime row: decode the supervisor owner pipe's object type, compare only descendant handles of that same type, require at least one successfully inspected matching-type handle per descendant, and require no matching owner object. Unrelated, non-duplicable handle types are not inspected. Empty/no-matching snapshots, failed matching-type duplication, unsupported comparisons and incomplete snapshots are inconclusive.
- `cancel-during-native-spawn`: cancellation starts at the authenticated `spawning` receipt after SDK invocation. The authenticated stop receipt must confirm that cancellation overlapped the pending native await. Immediately after native spawn resolves, the supervisor opens a non-inheritable query/synchronize handle to the container PID, before disposal. Its authenticated `native-created` receipt lets the diagnostic main duplicate that process object synchronously before acknowledging it. The main retains its duplicate until the outer controller has independently duplicated and checked the PID, creation time and executable. `containerObservationComplete:true` requires that exact object; successful cancellation additionally requires `WaitForSingleObject == 0` on the container, main and supervisor. No post-disposal fixture journal or live-child acknowledgement is needed. A missing duplicate, surviving process or cancellation timing miss cannot pass. The cancellation fixture never spawns descendants; the three lifetime rows independently test container and grandchild death. No lifetime job handle is duplicated.
- `planted-dll-before-load`: a real extra DLL in the copied unpacked SDK directory must produce `MxcIntegrityError` identifying `@microsoft/mxc-sdk/bin/x64/planted.dll`, before any native creating/readiness receipt. That authenticated pre-creation failure establishes `containerNotCreated:true`; the row also requires a final cleanup acknowledgement after pin release and independently verified main and supervisor termination.

`verdict:"measured"`, exit 0, requires all eight rows and process cleanup checks to pass. Native failure, unsupported APIs, a cancellation timing miss, unpinned ownership or incomplete evidence returns `inconclusive`/`error`, exit 2. This implementation has **not been run on Windows**; portable tests establish only fixture IO, parsing, bounds and evidence classification. Record the actual JSON. Native module imports, handle-table layout/access, object comparison, nested job/PSEC behavior and cancellation timing remain native-unverified. This entry currently requires x64.

The harness makes no explicit ACL, registry, account, service or firewall changes, and passes no telemetry options. The SDK/OS still manages per-container WFP and WinHTTP state as described above. A local proxy refuses every request and opens no upstream connection. No helper is compiled and no shell/profile executes during the probe. Only exact, identity-pinned process objects may be terminated during cleanup; no process-name search or wildcard kill is used. Observation handles remain query/synchronize-only when transferred from the supervisor. Emergency cleanup opens a separate terminate-capable handle and requires `NtCompareObjects == 0` against the pinned process object before mutation; access, comparison or termination failures are recorded as `cleanupError`. Killing a survivor during cleanup never converts failed death evidence into a passing row.

On any failed observation the temporary copy, possibly incomplete, is retained as evidence, including the planted DLL if that row was reached. The planted artifact is not separately deleted. The JSON reports its exact `temp` path and logical file-byte `tempSizeBytes` (including retained observations); sizing or retention errors are explicit and cannot pass. `spawned:false` explicitly establishes that no measured child process was started, including a failure during the initial copy. Otherwise, before removing a retained directory, independently confirm every recorded process identity is dead and resolve any `unverifiedProcesses` entry. `retainedTempRemovalSafe` is true only when nothing spawned or process-cleanup evidence confirms death with no unresolved process identities; missing evidence is never treated as death. Then remove **only the exact path reported by that run**, without globbing:

```powershell
$Evidence = Get-Content -LiteralPath '.\mxc-packaged-observations.jsonl' -Raw | ConvertFrom-Json
$Evidence.temp
$Evidence.tempSizeBytes
$Evidence.spawned
$Evidence.retainedTempRemovalSafe
# Run only when nothing spawned, or after confirming all recorded processes are dead.
Remove-Item -LiteralPath $Evidence.temp -Recurse
```

## Ancestor query and name-exposure acceptance

Run this additional diagnostic from a standard-user Windows x64 interactive
session after staging the pinned SDK and locked runtime. The runtime must meet
native stdio requirements; no host installation or permission changes are made.
From the checkout root in PowerShell:

```powershell
$Sdk = (Resolve-Path '.\node_modules\@microsoft\mxc-sdk').Path
$Runtime = (Resolve-Path '.\node_modules\electron\dist\electron.exe').Path
$Driver = (Resolve-Path '.\tools\mxc-probes\ancestor-exposure.mjs').Path
$env:ELECTRON_RUN_AS_NODE = '1'
try {
  & $Runtime $Driver --sdk-root $Sdk --runtime $Runtime |
    Tee-Object -FilePath '.\mxc-ancestor-exposure.jsonl'
  if ($LASTEXITCODE -ne 0) { throw 'Ancestor exposure acceptance incomplete; retain observations' }
} finally { $env:ELECTRON_RUN_AS_NODE = $null }
```

`measured` requires a positive host control, successful UI-enabled script entry,
query-only ancestor grants on all involved volumes, identical read-only security
descriptor snapshots, visible synthetic profile sibling names, and denied
sibling/descendant file contents. The fixture records whether enumeration cascades
into an ungranted sibling's nested directory; either visibility or an explicit
refusal is an observation, never a promise that names are private. Root content
grants are refused in policy; the fixture does not read arbitrary root files.
The synthetic profile and markers are created only below this run's exact owned
temp directory. Actual profile directories may still appear in the ancestor list
when the OS temp tree is under the user profile. Descriptor snapshots cover the
query list, not every object the OS manages. This diagnostic uses the pinned SDK
request shape directly; it does not establish packaged holder activation.

There are no ACL, registry, account, service or firewall mutations in the toolkit.
SDK-managed container effects remain as described above. The probe starts one
bounded host control and one bounded container, retains its exact temp tree for
inspection, and never deletes it automatically. Use the existing exact-path
cleanup procedure after process termination has been verified. A session-0,
unsupported-enumeration, security-snapshot or baseline failure cannot pass.

Portable harness checks:

```sh
node --test tools/mxc-probes/ancestor-exposure.test.mjs tools/mxc-probes/filesystem-policy.test.mjs tools/mxc-probes/probe-common.test.mjs
node --check tools/mxc-probes/sdk-supervisor.mjs
```

## MCP and hook holder acceptance (row 5)

These two diagnostics measure the row-5 holder shapes inside a UI-enabled container
over native standard streams. They are diagnostic only: the request mirrors the
production holder layout (cwd in an admitted data root, host-owned holder
variables, a private `mxc-staging\<opaque-id>\{home,temp}`), but every grant stays
inside this run's own temp directory. They do not call `spawnMxcConfinedChild` and
do not establish packaged holder activation; that remains the row-7 gate.

Run from the checkout root in a standard-user Windows x64 interactive session,
after staging the pinned SDK and locked runtime as above. Git for Windows supplies
the Bash negative control.

```powershell
$Sdk = (Resolve-Path '.\node_modules\@microsoft\mxc-sdk').Path
$Runtime = (Resolve-Path '.\node_modules\electron\dist\electron.exe').Path
$Bash = 'C:\Program Files\Git\bin\bash.exe'
$GitRoot = 'C:\Program Files\Git'
$env:ELECTRON_RUN_AS_NODE = '1'
try {
  & $Runtime tools/mxc-probes/holder-mcp-stdio.mjs --sdk-root $Sdk --runtime $Runtime |
    Tee-Object -FilePath '.\mxc-holder-mcp-stdio.jsonl'
  & $Runtime tools/mxc-probes/holder-hook-json.mjs --sdk-root $Sdk --runtime $Runtime --git-bash $Bash --git-root $GitRoot |
    Tee-Object -FilePath '.\mxc-holder-hook-json.jsonl'
} finally { $env:ELECTRON_RUN_AS_NODE = $null }
```

| Entry | Measurement | `measured` requires |
| --- | --- | --- |
| `holder-mcp-stdio.mjs` | A newline-delimited JSON-RPC server (`holder-payload.mjs mcp-server`) in one long-lived container: `server/discover` (answered `-32601`), `initialize`, `notifications/initialized`, `tools/list`, `tools/call`. Then a `tools/call` that never answers is cancelled by `dispose()` with stdin still open. Then a second container with a fresh staging tree repeats the handshake and call and ends on stdin EOF. | Dual-era handshake; the call echoes the admitted cwd, the staged HOME, a staged TEMP and the holder variable. TEMP is staged when it is exactly the planned `<id>\temp` (`tempLocation: "planned"`) or exactly `<staging home>\Packages\sandbox.{GUID}\AC\Temp`, the AppContainer profile temp Windows substitutes (`"appcontainer-profile"`); any other value, a non-normalized one or traversal fails; the outstanding call stays unanswered; the server process, pinned by creation time, image path and a fresh nonce over its own pipe, is signaled dead after disposal; the reconnect succeeds with fresh staging and exit 0. |
| `holder-hook-json.mjs` | Three one-shot hook containers (`holder-payload.mjs hook allow/exit2/exit5`) receive hook JSON on stdin; a PowerShell hook control; a Git Bash control. | `allow` returns decision JSON with the tool name, admitted cwd and `AVE_HOOK_TYPE`/`PLUGIN_ROOT`; `exit2` carries stderr with status 2; `exit5` returns 5; PowerShell reads the JSON and answers with status 0; Git Bash does **not** start (expected `0xc0000142`, recorded as `bashIncompatible`). Missing `--git-bash` is inconclusive. |

Safety limits: the only listener is the harness's existing refusing proxy on
`127.0.0.1` (the static loopback scan covers these files). Every container has the
shared measurement deadline. Only the server process handle pinned by
`pinRuntimeProcesses` may be terminated, and only if it survives disposal. The
probes write only below the run's own temp directory and delete nothing; the run
directory is retained for inspection like the other probes. No ACL, registry,
account, service or firewall changes are made.

Wall-clock bound: the MCP containers are long-lived and the SDK gives them no
timeout, so `holder-mcp-stdio.mjs` bounds the whole measurement at three times
`windowsAclHostStartupMs`. On expiry it disposes every container it launched,
disposes any container whose launch returns later, and records the run as
`inconclusive` (`wallClockExpired: true`, `containersDisposed`). A native spawn
still pending at expiry cannot be disposed by the probe; the supervisor's own
startup deadline and cleanup own it. If a run reports `wallClockExpired`, check
Task Manager for a leftover `electron.exe` (the `--runtime` image) before
re-running, and keep the JSONL as evidence rather than retrying until it passes.

Harness self-assessment: the fixtures and the measurement logic are exercised off
Windows by `holder-probes.test.mjs` with host child processes behind a fake
container context, including cancel-by-disposal and the pinned-handle rule. That
proves the probe logic, not containment. What only the Windows run establishes:
the native pipes under PSEC, the cwd/env as the container sees them, disposal
death under a real container, and the Git Bash startup failure. Not measured here:
production request construction (row 2's builder), the packaged supervisor, and
reparse/DLL-search observations (row 7).

```sh
node --test tools/mxc-probes/holder-probes.test.mjs
node --check tools/mxc-probes/holder-probes.mjs
```
