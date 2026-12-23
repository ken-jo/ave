# Native end-to-end tests

Build once with `bun run build`, then run `bun run test:ui-e2e`.
The default command selects the `background` project on every platform.
It excludes `@os-focus` tests and never deliberately activates a native window.

The existing CI build job requires `ui/approval-dialog.spec.ts` and
`ui/background-focus.spec.ts` on its built app under a Linux virtual display.
This subset covers browser-to-conversation approval return, floating-card layout,
unattributed cards and trusted keyboard authority. It runs without retries, with
a five-minute step budget, and records wall time in the job summary. The
`background-ui-results` artifact retains the JSON report, screenshots and failure
traces. Run the same subset locally with:

```sh
bun run test:ui-e2e ui/approval-dialog.spec.ts ui/background-focus.spec.ts --retries=0 --output=test-results/background/cases
```

A second step in the same job runs the permission decisions at the file and network
boundary: `ui/denied-write-retry.spec.ts`, `ui/file-approval-cards.spec.ts`,
`ui/tainted-project-read.spec.ts` and `ui/approval-egress.spec.ts`, plus
`ui/external-network-block.spec.ts`, which proves the network block every e2e launch
relies on.

The runtime requires both `AVE_E2E=1` and `NODE_ENV=test` to enable inactive
windows and document focus emulation in unpackaged apps. Packaged apps ignore
this policy. Each standalone test app installs the same policy before readiness.
On macOS the launcher clones a temporary test-only runtime bundle with
`LSUIElement=true`, preventing activation before the main entrypoint runs.
The entrypoint then sets the `prohibited` activation policy. An accessory app
is not enough: when another app quits or deactivates, macOS can hand
activation to an accessory app whose window is ordered front, and the owner's
keystrokes would then land in a test window. In this test runtime, prohibited
apps remain inactive while their windows render and take emulated page input.
Each worker reuses its copy and removes it at exit. The installed runtime and
packaged executables are untouched; foreground fixtures use the original runtime.
Keyboard input goes through the page input channel; embedded guest pointer input
must target the guest directly instead of relying on native host focus routing.

Source-run probe launches outside the test harness use the same window
presentation with `AVE_BACKGROUND_WINDOWS=1`: the `prohibited` activation
policy, inactive non-focusable windows and document focus emulation, without
any E2E test surface. The workspace CDP launcher sets it unless it is given
`--foreground`. Only `1` is accepted; any other value, or the flag together with
`AVE_NATIVE_FIXTURE_MODE=foreground`, stops a source run at boot. Packaged apps
remove and ignore it. Builds older than this switch ignore it and still activate.
When a background relaunch reaches a source-run primary, the primary leaves its
windows as they are and dispatches plugin OAuth callbacks immediately. The latest
marketplace request waits in app state for the next main-window focus (or for its
app document to finish loading if it already received focus). A packaged primary
handles the relaunch as usual regardless of the sender's background intent.

The approval-dialog spec injects requests into the native window associated
with the tested page; native visibility does not establish renderer readiness.

The documented [activation-policy contract](https://www.electronjs.org/docs/latest/api/app#appsetactivationpolicypolicy-macos)
defines `prohibited` as removing the Dock and disallowing window creation and
activation. Window rendering here is runtime-specific behavior beyond that
documented contract. Background rendering and emulated page input do not establish
coverage for native message boxes, native menus or the menu bar, Dock integration,
or OS drag-and-drop. Tests exercising these surfaces must carry `@os-focus` and
use foreground fixture mode. Current dialog and menu tests intercept native
presentation; drag/drop tests use page input or synthetic events. The fixture's
Dock activation is already limited to its `@os-focus` foreground select tests.

Tests whose subject requires native OS focus carry `@os-focus`. Their
`os-focus` project exists only when `AVE_E2E_OS_FOCUS=1` is set, so any direct
`playwright test --config config/playwright.config.ts` invocation without that
flag, with or without `--project`, runs background tests only. Run them only on
a disposable desktop or by explicit local opt-in (the script sets the flag):

```sh
bun run test:ui-e2e:os-focus
# Linux with a virtual display:
xvfb-run -a bun run test:ui-e2e:os-focus
```

The `Native OS focus` workflow runs this project on a hosted Linux virtual
display nightly and on manual dispatch. It preserves native select/navigation
and popup focus coverage separately from the default suite.

## External network

`launchElectron` lets the app's main process, renderers and browser tabs reach
this machine only, so a run never sends a real provider a request with a seeded
key. A blocked Node request names its host in the error and on stderr
(`[e2e-network]`); a blocked page or Chromium request ends in
`ERR_NAME_NOT_RESOLVED`. Serve what a spec needs from `127.0.0.1`, or map a name
to it with `--host-resolver-rules`. `externalNetwork: true` lifts the block and
is for a spec whose subject is a real service; today that is
`ui/live-model-turn.spec.ts`. Processes the app starts, such as extensions, MCP
servers, shells and subscription CLIs, are not covered.
`ui/external-network-block.spec.ts` is the control.

## Manual full background sweep

The registered workflow also accepts an explicit background sweep. This manual
selection skips its native-focus job and builds the app once for 96 ordinary
background shards plus generated partitions for long independent cases on the
existing Linux runner. These background jobs are not part of required CI and
never run on a push, pull request or schedule:

```sh
gh workflow run e2e-os-focus.yml --repo ken-jo/ave --ref <branch> -f background-sweep=true
```

The build collects the full suite before [the planner](../../scripts/plan-background-e2e-shards.mjs)
creates exact-title lists from the current cases. Only the planner's explicitly
named files are partitioned within a file: each case creates and closes its own
application. Ordinary shards exclude those files, preserving shared application
lifetime everywhere else. Every partition retains one worker, original case
order and zero retries; global parallel execution within files stays disabled.

The `background-ui-build` artifact includes `test-results/background-sweep-plan/`.
Its `collection.json` holds the complete inventory, and `manifest.json` maps each
matrix ID to its native shard or generated test list. The number of independent
partitions grows with the collected cases rather than a fixed title inventory.
Target a test-command wall time below eight minutes per partition,
measured by `wall-seconds.txt` without build or setup time. The test step has a
ten-minute budget and its job a twelve-minute budget. A timeout cap does not
establish actual duration or complete coverage.
One shard failing does not cancel the others. Browser binaries use a fixed
workspace cache path so the isolated HOME does not hide them. Build artifacts
include both the app and generated native icons.

Artifacts are named `background-ui-shard-<matrix-id>`. They include `spec-results.json`
once collection starts, failure traces when available, and `wall-seconds.txt`
when the test shell exits. Missing output indicates incomplete setup, execution
or upload, rather than a successful empty shard. The report records its native shard, commit,
project, retry policy and selected cases, then atomically saves every case start
and result grouped by spec. `pending` and `running` are incomplete cases, never
skips or passes. Real skips retain their annotations, while runner errors stay
separate from test failures. A live runner can upload the last saved snapshot
after the test process is interrupted; recovery requires the upload step to run.
Use `complete` and the per-case states to distinguish a finished run from a
snapshot with pending or running cases.

The report's raw `shard` is `null` for an independent test-list partition; its
artifact name and the manifest identify that partition. Expect a report for
every matrix ID in the manifest, including valid empty ordinary shards. Compare
the union of case IDs against the bundled full collection: every selected case
must occur exactly once, with the same commit and platform throughout.
Require every report to be complete with no pending or running cases, then
review failures, skips and runner errors separately. Complete execution alone
does not mean the tests passed.

Native actions resolve the tested page's window through
[`withPageWindow`](ui/renderer-events.ts); request injection delegates to the same
helper through `sendRendererEvent`. Native visibility and window-list
order do not establish the intended recipient. Stream injection also requires
the page explicitly, preserving its existing chat-group envelope.

`setWindowSize` requests native content dimensions and waits until the
renderer viewport matches them; resize diagnostics record the native content,
the UI child view's bounds and the renderer viewport. The main UI view fills
the whole content area, so renderer coordinates are window-content
coordinates at zoom factor 1. `readWindowGeometry` exposes the tested page
owner's native content bounds, matching UI view bounds and zoom for assertions
that cross between renderer and native coordinates. The shell alignment spec
checks that the UI view covers the content area exactly. The background suite
checks frame geometry and drag regions; native resize cursors still require a
real pointer check.

Forced seeded-fixture termination targets the owned process group on POSIX and
waits for runtime pipes to close. On Windows, native tree termination requires
the root process to remain alive. A parent exit alone does not establish
descendant or pipe cleanup.
Specs should use `teardownSeededElectron` instead of sending parent-only kill
signals. Fixtures that exercise graceful shutdown retain `quitElectron`.

## Shared application lifetime

The native browser action and capture specs and the workspace find/preview cases
use [the worker fixture](ui/shared-electron.ts). Each adapter owns one process per
worker and `launchKey`. A common worker pool retains separate apps for each
adapter and key, so compatible specs share the worker's runtime bundle. Include
every process-level option in that key when adding variants, including scale
factor, fixture mode and environment overrides.
The remaining specs retain their existing launch lifetime.

Before reuse, the adapter destroys prior windows and guests, releases browser
registrations and upload state, clears browser partition storage and cache, and
recreates its fixture baseline. It verifies window and guest counts, visibility,
focus, zoom, scroll, page state, cookies and web storage before handing the app to
the test. These standalone apps have no application settings or conversation
store. A full application adapter must restore both stores before opting in.

A crashed process or failed reset triggers one fresh launch and a visible
`app-relaunched` annotation with the failure reason. The replacement must pass
the same clean-state assertion or the test fails before its body runs. Cleanup
errors propagate. The worker closes owned processes serially on completion.

Tests carrying `isolated-app` retain dedicated launches for process-wide
instrumentation, native focus, window lifecycle or conversation/clipboard state.
First-run, restart, crash, keychain and packaged-mode tests must retain dedicated
launches when extending this fixture to another family.

Check repeated execution and shuffled intra-file ordering with the converted
specs and `--repeat-each=2 --fully-parallel --workers=1 --shuffle 534`. Confirm
the `shared-app-pid` annotations show reuse within each worker. Keep the project
`background` and the output directory inside the checkout.

Background mode is the default, and background runs may execute in parallel.
Keep every `--output` directory inside the checkout.

The host-terminal takeover fixture uses `/bin/zsh` on macOS and `/bin/bash` on
Linux with an isolated home and startup profile. Distribution startup can ask
interactive configuration questions before shell integration runs. A plain
fixture prompt keeps authenticated shell markers, permission approval and
takeover privacy assertions observable without answering those questions.

Run `@os-focus` cases only with `AVE_E2E_OS_FOCUS=1`. Their tagged foreground
fixtures present native windows. Rerun a focus-only failure alone before
reporting it as a regression.

The native select specs also run on an unlocked developer Mac. Selection uses
the closed control's keyboard typeahead on macOS: arrow keys open a system-owned
popup that the page input channel cannot drive. The action still verifies the
requested option and final value, and rejects navigation during selection.

When validating desktop non-interference on macOS, sample the app that
receives key events before, throughout, and after a default run, recording
timestamps and read failures. Use a separate sampler at roughly 250 ms
intervals; actual observations can be farther apart because the query itself
takes time:

```sh
osascript -l JavaScript -e 'ObjC.import("AppKit"); const f = $.NSWorkspace.sharedWorkspace.frontmostApplication; JSON.stringify({name: ObjC.unwrap(f.localizedName), pid: Number(f.processIdentifier), policy: Number(f.activationPolicy)})'
```

Do not use System Events' `frontmost` process for this: it never reports an
accessory app, even one that has been activated and is receiving the owner's
keystrokes. No sample should name a test app process. Sampling has gaps and is evidence of the
observed interval, not proof of every foreground transition. The background
keyboard spec independently checks document focus, focus-visible, native window
non-focus, rejection of synthetic key events and acceptance of page keyboard
input by the real permission mutation gate.
