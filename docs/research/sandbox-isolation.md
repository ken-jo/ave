# Sandbox Isolation

Status: Shipped. Section 3 describes the current container backends. Sections 1
and 2 record the original question and options.

The permission layers (deny rules, allowed directories, the approval gate, the reviewer) decide whether a tool call may run. None of them physically confines what the spawned process does afterwards. This record covers the OS-level confinement layer, how its presence is reported to the reviewer and the approval surface, and the audit channel that records each reviewed call. Product intent lives in [the vision](../vision/README.md).

## 1. Question

Can a tool process spawned by the app (shell, terminal, MCP stdio server, plugin child, hook) be confined so that it cannot reach the network or write outside an allowed set, on macOS, Linux and Windows, without per-invocation elevation, and can the reviewer be told honestly how strong that confinement is?

Four filters were applied to every candidate mechanism:

| Filter | Requirement |
|---|---|
| Egress | Blocks network egress from the confined process; evidence graded as kernel-enforced, best-effort policy, or unverified. |
| Overhead | Added tool latency at most 30% of the unconfined run. |
| License | Usable without a commercial license. |
| Deployable | Ships with the app or the OS; at most a one-time administrator step, never elevation per call. |

## 2. Options considered

Candidates were described by property:

| Option | Property | Outcome |
|---|---|---|
| Linux user-namespace wrapper (network namespace + bind mounts) | Kernel-enforced egress block, low overhead, OS package | Kept; it is the Linux backend today (`bwrap`). |
| Linux filesystem-only LSM policy | Confines files, not network | Rejected alone; reserved as the `fs-only` kind. |
| macOS profile-based policy sandbox driven by a per-run profile | Best-effort: early profiles left loopback, DNS and local sockets open | Initially accepted as partial; replaced by the runtime's macOS backend, which routes egress through a loopback proxy. |
| macOS per-app declarative entitlements | Strong, but static per app and incompatible with dynamic tool egress | Rejected. |
| Windows capability-SID container + job object | Strong egress block in principle; compatibility with the packaged app unproven | Chosen on paper; never shipped. |
| Windows job object alone | Process limits only | Rejected (no network or filesystem confinement). |
| Linux guest VM on every OS ("everywhere container") | Doubles the audit surface, 10-20% overhead, guest image versioned apart from the app | Rejected. |
| Guest VM only as a fallback where the native option is partial | Hundreds of MB to GB of download, second deployment path | Rejected. |
| Network-only isolation | Leaves filesystem and process unconfined while letting the reviewer see "sandboxed" | Rejected: a sandbox confines filesystem, process and network, or it does not claim isolation. |
| Bundled binaries vs OS dependencies vs hybrid | Bundling adds a binary-verification and update burden; hybrid keeps two paths forever | OS dependencies chosen, with one later exception (see 3.1). |

Decisions that still hold:

- No fallback runner. If confinement cannot activate, the capability is `none` and the reviewer's no-downgrade rule applies; nothing silently substitutes a weaker mechanism.
- Partial confinement is reported as partial, not rounded up to full or down to none.
- Capability reaches the reviewer through the prompt formatter (`formatSandboxCapabilityForPrompt`), not through `src/permissions/evaluation-context.ts`.
- MCP child processes are a confined spawn path like any other.
- Reviewer directives: missing stated intent blocks a downgrade the same way weak isolation does; exact user decisions are remembered per tool and canonical input (3.5); a HIGH verdict shows a read-only reason and only offers one-shot allow or deny.

Superseded: the original design registered one runner per OS behind a host-owned `SandboxRunner` interface, each reporting its own kind. That registry and those kinds were removed. A proposed reject-and-retry loop with a reviewer hint and a retry cap was not built.

## 3. What shipped

### 3.1 Container backends

| Platform | Backend | Availability |
|---|---|---|
| macOS | Seatbelt profile through the container runtime | Supported arm64 hosts with a verified runtime. |
| Linux | Bubblewrap namespaces, Ave's seccomp filter and the loopback egress relay | Requires working OS namespaces and the Linux backend's dependencies. The workspace terminal also needs util-linux `script`. |
| Windows | Microsoft Execution Containers (MXC) and the loopback egress relay | Supported Windows hosts. Extension containers also require a verified release record. |

The capability reports which of filesystem, process and network confinement
the selected route provides. On Windows, shell and extension readiness are
reported separately. With no Windows container route, eligible work can
request explicit approval to run on the host. See the
[Windows extension contract](../design/windows-extension-policy-contract.md)
and [Windows setup guide](../guides/windows-setup.md#5-windows-specific-features).

The write jail comes from `src/permissions/sandbox-write-jail.ts`. Each
confined process receives a private HOME and temporary directory. Ave's
per-invocation listeners forward to the same egress relay across platforms.

### 3.2 Boot gate

`src/boot/steps/sandbox-init.ts` decides once per process, with `decideSandboxGate` in `sandbox-gate.ts`:

- Shell confinement (`features.osToolSandbox` or `AVE_SANDBOX_ENABLED=1`) defaults on for macOS, Linux and Windows. Extension confinement (`features.pluginWorkerConfinement` or `AVE_PLUGIN_WORKER_CONFINEMENT=1`) is a separate opt-in for plugin children, workers, hooks and MCP stdio servers. Each spawn decides from its own scope.
- Dependencies present: initialize and publish the capability (`activate`).
- Dependencies missing with the Settings toggle: stay unconfined, report `none`, warn loudly (`degrade`).
- Dependencies missing with `AVE_SANDBOX_ENABLED=1` or `AVE_PLUGIN_WORKER_CONFINEMENT=1` on macOS or Linux: refuse to start (`abort`). Windows warns and continues when containment is unavailable.

The outcome is logged at boot and shown in the Permissions tab.

### 3.3 Capability as the reviewer's source of truth

`src/permissions/sandbox-capability.ts` owns the capability. `detectSandboxCapability()` returns the published capability, or `{ kind: "none", confidence: "verified" }` when nothing was published.

- `SandboxKind`: `none`, `asrt`, `disposable-container`, `partial`, `fs-only`. The macOS and Linux container capabilities retain the `asrt` identifier. Windows MXC reports `disposable-container`; the reviewer uses the selected route's confinement dimensions.
- Confidence: `verified`, `assumed`, `policy-best-effort` (reserved; no current backend reports it).
- `isWeakSandbox()` is true for `none`, `partial` or `assumed`. The reviewer framework (`src/shared/permission-reviewer-framework.ts`) then forbids an LLM downgrade of a rule MEDIUM or HIGH to LOW; `risk-classifier.ts` composes `max(rule, llm)`.
- `sandboxRelaxesCategory()` decides relaxation per tool category from `confines`: network needs network, read/write/meta need filesystem, shell needs filesystem and process.

The approval surface renders the capability card (`tool-approval-sandbox`) from the same value.

### 3.4 Confined spawn paths

| Path | Where |
|---|---|
| Shell tools | `src/tools/shell-tools.ts` (platform shell launchers) |
| Integrated terminal | `src/main/terminal/pty-manager.ts`. macOS uses the terminal TTY handoff and Linux uses a private PTY inside the sandbox. Windows offers an eligible host-approved terminal route. |
| MCP stdio servers | `src/mcp/mcp-client.ts` |
| Out-of-process plugins | `src/plugins/isolation/out-of-process-plugin.ts` through `spawnConfinedChild` |
| Bundled hook and server processes | `src/sandbox/wrap-bundled-command.ts`, used by `src/hooks/script-hook-runner.ts` and the MCP client |

The `uv` setup commands in `src/main/python-runtime.ts` are deliberately not confined: they run at boot, before the sandbox is initialized, and need package-index egress.

Network policy is scoped to each invocation. See the [architecture's egress policy](../architecture/architecture.md) and the [network-restricted evaluation](./network-restricted-eval.md).

### 3.5 Exact user-decision memory and canonical keys

`src/permissions/user-approval-store.ts` holds exact allow and deny decisions in `~/.ave/permissions/user-approvals.json` (directory `0o700`, file `0o600`, atomic writes).

- It is separate from the glob rules edited in Settings; a foreground approval never widens those rules.
- Key: SHA-256 of tool name, canonical args, source, and, when present, trust origin and approval cache key, joined by NUL. When a working directory is bound, that hash is wrapped again with the directory identity through `canonicalStringify`. A low-trust caller therefore cannot reuse a high-trust approval.
- Scope `session` (memory only) or `persistent` (disk). A completed HIGH assessment and mandatory one-shot approvals are never stored as allows; exact denies may persist at any risk.
- A memory hit composes `max(fresh rule verdict, stored verdict)`; a fresh rule verdict above the stored one forces a new approval.

`src/shared/canonical-json.ts` (`canonicalStringify`) makes record and lookup keys symmetric: object keys sorted, `undefined` members dropped, array order kept with nested objects canonicalized, depth capped at 100, and only true ancestor cycles marked. It is shared by the main process and the renderer, and should only receive JSON-clean values.

### 3.6 Sandbox logging

Sandbox reviews and proxy outcomes use the [application logger](../references/observability-guide.md#application-logs).
Sandbox execution records include the tool, capability, confidence and event count.
Proxy refusal records include the capability, invocation kind and refusal action.
Logging is best-effort and independent of permission decisions.

Current producers are `PermissionManager.dispatchReviewer` (`src/permissions/permission-manager.ts`) and the approval-memory skip (`src/tools/pipeline/approval-memory-skip.ts`). Both run before execution, so `events` is always `[]` and `spawnLatencyMs` and `overheadPercent` are `0`, meaning "not measured". The only composition rule recorded today is `host-determined`.

## 4. Risks that remain

- Windows container DNS can use the host resolver. The container's inbound isolation depends on the host and should be read from the reported capability.
- Runtime-observed events and overhead are defined in the schema but not populated.

## Related

- [Network-restricted evaluation](./network-restricted-eval.md)
- [Permission policy design](../architecture/permission-policy-design.md)
- [Architecture](../architecture/architecture.md)
- [Plugin process isolation](../blueprints/plugin-process-isolation.md)
