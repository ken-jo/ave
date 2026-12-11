# Extension backend policy contract

The [extension design](windows-extensions-mxc.md#4-host-selection-and-readiness)
owns backend selection. The [permission tree](../architecture/permission-decision-tree.md)
keeps its decision order. Backend selection is evidence at the sandbox node;
it grants no permission and never replaces the actual effect's admission.

`SandboxWindowsSubstrateInfo.extensionPlan` is the shared disclosure contract.
New boot producers always emit it; absence in an older snapshot conveys no
MXC readiness. The shell `mxc` probe and extension request readiness are
independent. `getExtensionBackendPlan()` returns the sealed boot selection. This
snapshot is a boot admission policy, not an active-holder registry. The pure
holder selector and readiness resolver describe a candidate exact request;
they do not publish or mutate the boot snapshot. The holder adapters and native
release gate must bind that candidate to their captured runtime, request and
incarnation before admitting it. No caller may use a successful candidate to
change the backend of an admitted holder or ancestor.

The exact types and closed reason set live in
[the shared capability schema](../../src/shared/sandbox-capability-info.ts),
and the [readiness resolver](../../src/permissions/mxc-extension-readiness.ts)
owns state transitions. The following table defines the legacy start guard:

| Readiness | Selected backend | Legacy start guard |
| --- | --- | --- |
| `off` | `none` | Existing opt-out behavior and privacy checks. |
| `checking` | `none` | A per-holder candidate, or boot's bounded container start check (see below). Refuse until it settles. |
| `ready` | `mxc` | Refuse legacy transport; only the explicit native entry may proceed. |
| `unavailable` | `none` | Preserve settled initial degraded-host behavior and privacy/approval checks; no confinement relaxation. An expired readiness deadline settles here with reason `readiness-deadline` and takes the same per-start ask as any other no-backend start (owner decision 2026-11-25). |
| `rejected` | `none` | Refuse; an admitted-ancestor or cancelled selection cannot become an unconfined start. |

The native entry always requires `ready` plus `mxc`. A checking record
is not permission to run and the synchronous guard itself does not queue.
The caller awaits the readiness resolver before retrying admission. Boot
publishes a checking plan only for its own container start check, which it
settles before boot completes: `setWindowsSandboxSubstrate()` refuses any other
checking plan, and the check ends within `mxcExtensionReadinessMs` at the
probe's result or `readiness-deadline`, so no extension start sees it. Outside
that bounded transition `checking` is the per-holder resolver's transient
candidate.

Republishing the substrate for an unrelated change, such as the shell probe
settling, keeps the identical extension plan object. Admission receipts and live
MXC parents bind to that object, so only a change in plan content invalidates
them; an MXC parent keeps admitting children after the shell probe settles.

| Field | Meaning |
| --- | --- |
| `requestedBackend` | `mxc` when extension confinement was requested, otherwise `none`. |
| `selectedBackend` | `mxc` or `none`; one backend per holder and its descendants. |
| `readiness` | `off`, `checking`, `ready`, `unavailable`, or `rejected`. A ready plan is not a running-process marker. |
| `reason` | Stable reason for checking, native verification failure, deadline, incompatibility, or rejection. |
| `uiPolicy` | `ui-enabled`; untrusted windows remain possible. Clipboard and input injection stay disabled in the request. |
| `egressIdentity` | `kernel-channel` for the selected MXC endpoint-scoped route; `shared` otherwise. |
| `proxyOwnerVerified` | False: endpoint scoping does not authenticate the proxy process owner. |
| `hostLoopback` / `inboundProtection` / `dnsProtection` | Bidirectional loopback request, host firewall for inbound, host resolver for DNS. |
| `ancestorAccess` / `ancestorNameExposure` | `"none"` / `false`. Ave requests zero ancestor enumeration grants. Windows can still expose filesystem metadata. |

The UI, loopback and ancestor fields describe the requested MXC policy for a selected MXC request. The owner accepts the UI and loopback exposures in design decisions D2/D3. Missing endpoint isolation or enumeration capability remains a readiness failure.

`planWindowsExtensionHolder()` selects for the exact runtime/request. A caller
must not use another holder's start evidence or widen the request to make a
start pass. Checking queues admission without a temporary fallback or unconfined
process. `settleWindowsExtensionReadiness()` bounds this wait using
`TOOL_TIMEOUT_POLICY.mxcExtensionReadinessMs` and passes cancellation to the
start it waits on. The millisecond budget starts when the resolver is called and
includes its wait. Cancellation observed before settlement rejects even if the
start also succeeds. The holder's lifetime owner cleans up any native resources
that start created; this resolver installs no process markers and owns no
persisted queue. Its caller owns admission serialization, captured session
identity and cancellation of queued starts. Fallback readiness must come from
the same boot/session, and ancestor admission is rechecked at settlement before
returning the candidate.

Readiness evidence has thirteen fields, in three groups with different owners
(owner decision 2026-11-25):

| Fields | Evidence | Gathered | Judged by |
| --- | --- | --- | --- |
| 1 verified installed payload, 2 BaseContainer support, 3 exact-request acceptance, 4 UI-enabled runtime startup, 5 enumeration capability | Per-start admission | By the holder's own start, on every start, and reported on its ready frame | `admitMxcExtensionStart()` through `classifyMxcExtensionReadiness()` |
| 6 standard-stream round trip | MCP only | When a JSON-RPC response crosses the native pipes | The MCP `windows-mxc` marker rule (see Lifetime) |
| 7 clean termination | Teardown evidence | When the holder stops | `dispose()`: termination that cannot be established keeps the holder, its endpoint and its HOME owned |
| 8 own proxy succeeds, 9 other listener refused, 10 direct egress refused, 11 forged labels attributed, 12 no worker port, 13 reparse substitution of grant paths refused, and a denied path beneath a writable grant refused before native creation (`reparseSubstitutionRefused`) | Release-gate evidence | Once per release, on the packaged build, by the native release gate; shipped in the package and registered at boot | `assertMxcReleaseGateEvidence()` through `classifyMxcReleaseGate()` |
| [Row 13 known limit](#row-13-filesystem-evidence) | A same-user process outside the sandbox can replace the sealed dev-reload stage in the owner-only host cache between capture and launch, even though the create gate rechecks the sealed definition before creation. | Documented limit | Outside the release gate |

Per-start admission is the holder's own start, with no separate probe start.
The supervisor's ready frame carries the digest of the request it started and
fields 1-5 as five explicit booleans. The holder is admitted only after that
frame arrives, names this holder's request, and reports every field true,
inside the readiness deadline. It fails closed: no ready frame, a ready frame
without the evidence, evidence for another request, a false field, expiry or
cancellation refuses the start, stops what the start created, and never
selects another backend or runs the holder another way. A ready frame that
carries any other field (6-13) is an invalid frame. The deadline starts when
admission begins the start, so it covers supervisor startup, native creation and
the ready frame; an expiry here is a refusal of this start and is never written
into the boot plan.

What the start reports today, per field. Field 5 is the SDK probe's enumeration
capability. The extension request requires an explicit empty `enumeratePaths` list.
The supervisor still requires the capability before native creation, so a ready
frame always reports it true. Field 2 is the SDK probe's tier; the supervisor refuses a non-BaseContainer tier
before native creation, so a ready frame always reports it true. Fields 1 and 3 are implied by the frame existing:
the supervisor verified the installed payload before loading it, and the SDK
created a process for the digested request. Field 4 is the request's UI policy
plus an attached process that is not cleanup-failed; runtime initialisation
inside the container is not observed. So what admission adds
today is the request-digest binding, the frame shape and the deadline. Stronger
observations for fields 1, 3 and 4 belong to the native release gate.

Release-gate evidence is an install property. A start checks the registered
record and never gathers it; nothing runs fields 8-13 per start. With no record,
or a record with a field not observed, every holder start is refused with
`MxcCapabilityUnavailableError` before any staging or listener exists.

No reuse means no other holder's start evidence: start evidence is bound to the
start that produced it and is never borrowed, cached or carried to a later start.
The install-wide record is not start evidence, and every start reads the same one.
A launcher-only shell result supplies none of this extension evidence.

An expired deadline or settled substrate failure with no admitted ancestor uses the applicable per-start admission policy. An MXC-admitted tree continues to require a certified holder at every process start. Failure of an admitted holder ends the attempt. Internal contract errors propagate and cancellation rejects.

Current delivery status: the release-gate record reaches an install inside the
package, bound to the containment payload it was measured on. The payload
(`scripts/lib/mxc-release-payload.mjs`) is every per-architecture Windows
resource the package configuration ships except the record (launcher, job and
path-kind helpers), the supervisor runtime pins, `app.asar` (relay and
supervisor code) and the unpacked SDK and addon trees, each hashed with sha256.
The packaged probe (`tools/mxc-probes/packaged.mjs`) runs from the protected
per-machine verification install. It measures the installed payload and a
temporary copy before and after the release-gate runs and requires all four
measurements to match. The copy runs only the planted-DLL negative control.
The six release-gate rows (`tools/mxc-probes/packaged-release-gate.mjs`) run two
simultaneous UI-enabled holders, each behind its own production egress lease and
relay, against host destinations that count every arrival by nonce, each with a
direct host control. A row passes only on the holder's own attempt, its control,
the exact arrival count and verified cleanup: 8, an HTTP request and a CONNECT
tunnel through the holder's proxy arrive once each and the relay attributes
both to the holder; 9, the holder's connects to the other holder's lease and to
an unrelated loopback listener are refused, its proxied request to the other
lease is refused, the other lease accepts exactly the host control and the other
holder's own request, and the unrelated listener only the control; 10, the
holder's direct TCP connect is refused, the direct TCP and UDP destinations
each receive exactly the live host control, and a raw socket is refused with
the standard-user error from the holder while the host control creates one or
gets that same refusal (the probe refuses an elevated session); field 10 is
direct egress only, and the host's attempt to reach a listener the holder opens
is recorded as an observation, never a gate input: production's ingress default
allow is a launcher requirement for the network proxy (`src/permissions/mxc-windows.ts`),
the owner accepted proxy mode, and same-host inbound is same-user and trusted
per the owner's decision; gating inbound would be its own field with its own
owner decision; 11, a request
carrying the other holder's label is attributed to the holder and refused, while
the other holder reaches the same destination with its own permission; 12, the
real packaged plugin child completes its stdio protocol while one numbered
listener sampler polls the TCP listener and UDP endpoint tables, each query with
its own window, from a sample taken before launch to one started after every
retained supervisor and container identity of that run was seen to die; no
sample may be lost, the widest span between two consecutive snapshots of either
table must stay below a calibration dwell for which a host TCP listener and UDP
endpoint must both appear, no run process may stay unverified, and no sample
may show an endpoint owned by a retained identity or a main-process endpoint
other than its egress listener. The source is polling, because a socket event
trace session is not available to the standard user: an endpoint that opens and closes within
one sample span is the residual this row cannot see.

### Row 13 filesystem evidence

An approved, unconfined Windows child can still read or execute live-source
bytes and other files its desktop account can access, including bytes changed
after approval. The seal and re-approval cover the staged launch definition.

After launch stamps the grant root, working directory and denied
folder, the host tries to replace them with junctions to a canary folder. The
grant root and working directory substitutions each need a pre-substitution
control and must be refused or leave the holder on the original object.

The denied folder is gated on the holder's own reach, not on the host's swap.
Before any holder starts, the main submits the overlapping topology, with the
denied folder's parent strictly inside a write grant, through the ranked-filesystem
start boundary used by production holders. It must throw
`writable-deny-ancestor` naming the denied folder and the covering write
grant before any native lifecycle event. Holder A then launches with the
parent read-only, disjoint from every write grant. Its denied folder must be
refused at start while a sibling file in the parent stays readable. Before any
host substitution, the holder runs its own moves. Renames of a directory, an
ancestor and a file inside its own write root must work, keep their contents
and undo. A hard link, a move of the denied file out, and a rename of the denied
folder or its parent must each be refused or leave the moved object denied.
The marker must still be denied after the cases. Hard links are refused to the
holder everywhere, so the hard-link control is recorded, not gated. The host's
swap of the denied folder is recorded on the row as an observation, never a
gate input: a path deny follows the name, so a signed-in user's rename exposes
the moved folder.

Teardown undoes any move the holder left and restores and verifies the
original folder identities and markers, the row-13 move fixtures, the denied
sibling and the unchanged canary.

The executable control and boundary attempt both use the same ordinary image
from the protected install. The required order is authenticated `creating`,
independent `image-held`, `image-boundary-attempt` in the boundary case only,
then `spawning`, `native-created` and `substitution-result`. The held and
observed paths and file identities from the volume root's child through the
image leaf must match the controller's baseline in both cases. The boundary
case opens each existing entry for individual rights without modifying it:
DELETE, WRITE_DAC, WRITE_OWNER, FILE_WRITE_EA and FILE_WRITE_ATTRIBUTES on
every entry; FILE_ADD_FILE, FILE_ADD_SUBDIRECTORY and FILE_DELETE_CHILD on
each directory; FILE_WRITE_DATA and FILE_APPEND_DATA on the leaf. All results
must be access denied (5), with sharing violation (32) also accepted for leaf
DELETE. The boundary and substitution receipts must agree for every entry.

Both cases must launch the original image and return the expected stdio reply.
Ave's supervisor opens the SDK-returned PID after spawn and transfers the pin
used to query the live mapped image. The query must match the retained leaf
identity. Its PID must match `native-created`, and its PID and creation time
must match the signaled container at teardown. The retained supervisor must also
be signaled, every process must be accounted for, and the installed image chain
and executable hash must be unchanged. Both executable observations record
`creatorBound: false` with the current SDK.

**Known launch-binding limit (owner accepted 2026-11-29).** Ave retains the
ordinary ancestors and image leaf with read-only sharing and checks the install
chain and ACLs. It derives the native volume and path from the held leaf handle
and checks that reopening the exact SDK token yields the same file identity.
These checks cover Ave's own opens for both SDK calls.

Row 13 requires a PID-based post-launch match of the mapped image to the held
image and verified cleanup, with no claim of pre-launch image-identity proof
or of name-based denies following an object renamed by a same-user host
process while the holder lives.

If an SDK lookup resolves `GLOBALROOT` through the caller's effective logon
device map, an ordinary medium-integrity peer in the same logon session that
can affect that map could shadow the name. Other logon sessions and accounts
have distinct maps. Low-integrity and AppContainer processes cannot shadow the
name for lookup by a non-sandboxed caller. The context of both native SDK
lookups and shadowability on currently supported builds remain unverified.

Closing the limit requires the SDK to use the same verified file object at
its relevant lookup boundaries, or a suspended launch with a creator-bound
comparison of the mapped image against the held leaf before any child code
runs. Terminate the suspended process if the comparison shows a mismatch or
the evidence is indeterminate.

**Ancestor-rename admission.** The MXC SDK's `deniedPaths` is name-based. A
holder-alone measurement on a protected verification install showed that a
confined holder cannot move or link the denied object itself. It can rename
the denied path's parent, or any ancestor inside its writable grant (including
a nested grant root whose parent is writable), and then read the object under
the new name. In the native holder integration tests, renaming the standalone
staging root to a sibling was refused.

MXC extension admission refuses every emitted deny strictly beneath a
ranked write grant, in either the emitted or the admitted spelling, with
`MxcWritableDenyAncestorError` (`writable-deny-ancestor`), except one shape:
a direct child of a write root with no covering grant above that root in either
spelling. This applies to existing and vacant names. The deny stays in the
native request, and the holder lacks write access to the root's parent for an
in-place rename. Refusal covers existing and vacant denies below an in-grant
directory, including a nested write root. A vacant deny with a missing parent
also stays refused. The same rule runs at admission, in the validity recheck,
and at the shared native launch boundary.

MXC holder staging therefore gets no `.ave` carrier. The staging deny
list names the absent `<staging>\.ave`, which covers `.ave\commands` and
`.ave\hooks`. Every floor entry under a fresh staging root or MCP sandbox is
then a vacant name directly under that root, and those holders start with
the floor in place. Still refused: a grant nested inside another write grant,
and an existing `.ave` with an absent protected child under any write root
(a project, plugin data, or an MCP sandbox where the server created `.ave`
earlier). Supporting those cases under MXC requires a lifetime object-bound
deny alongside the name-based deny. No upstream request has been posted.

### Trusted Windows host launch

Owner decision 2026-12-03. The
[permission decision tree](../architecture/permission-decision-tree.md)
governs this separate launch plan. Prefer MXC when confined admission succeeds.
Only an independent Windows plugin entry child, local stdio MCP server or
plugin command hook blocked solely by the verified and typed MXC staging or
protected-name limitation, or by a documented platform incompatibility proved
by a completed capability probe when isolation is optional, is eligible after
all other admission checks pass. `mxc-base-container-unavailable` requires a
completed, structured probe affirming both container backend absence and an
absent base container API.
Required isolation, a confined ancestor, a worker, a process-kind manifest,
remote origin, headless operation and unattended automation are ineligible.
An applicable deny, a generic filesystem or native error, an unreadable
policy, a missing or unhealthy helper, an incomplete or timed-out probe, an
unexplained error, a changed object, broken release evidence, an
unexplained cwd failure or a launch failure supplies no authority for this plan.
Classify the limitation before allocating a supervisor, an egress lease or a
process. Retire any attempted staging before making the offer.

Offer the present local desktop owner **Run with your Windows permissions**,
including by visible takeover of a pending eligible start. The card offers
**Run once**, **Trust this definition** and **Deny**. It shows the component
source, command and argv, resolved cwd and the change in OS access. Save only
an explicit trust choice in the owning approval store, keyed by owner, project
when applicable, component and source, installed generation or content digest,
executable or interpreter and reviewed script identity, argv, environment
configuration fingerprint, physical cwd identity, admitted reason code and scope,
and host route. Keep raw secrets out of the card, trust store and audit.
Revocation or a definition change requires a fresh decision for an otherwise
eligible start, including a hook whose launch varies. Enablement, general allow
rules, tool grants and reviewer decisions cannot supply this approval.

At creation, compare the current launch definition with the approved definition.
A changed definition ends the attempt before creation and requires a fresh
decision. Use the ordinary MXC plan if its admission now succeeds. Each host
spawn spends a new one-start authorization, including a start based on exact
trust. Admission conditions can change before creation. See the
[permission decision tree](../architecture/permission-decision-tree.md).

The host process runs unconfined with the desktop account's OS permissions.
Use the immutable admitted generation root for a plugin entry child. For MCP,
use the configured local directory if it passes admission. If a configured
directory fails admission, refuse the start. If no directory is configured,
use the existing per-server root or a dedicated host-managed server data
directory. Use the existing resolved config directory for a command hook and
keep the approved workspace context separately. Each cwd is explicit. The
inherited host cwd, Ave config or home root, and MXC staging are excluded as
defaults. Use a minimal environment, trusted executable resolution, explicit
argv and stdio, handle discipline, controlled process lifetime and
cancellation. Reuse existing supervision where
it meets that lifecycle. A Job Object may manage cleanup, subject to
verification under the owner token and across parent shutdown.

This plan uses no container request, provisioned account, new ACL stamp or
holder staging. It needs no vacant `.ave` or placeholder there and supplies
no equivalent project protected-name guarantee. Confined launches retain
their named deny, watched-name and quarantine checks and no-widening rules.
Host trust checks on executable inputs and plugin provenance and checks on
protected project-config consumers still apply. UI and audit identify the
launch as unconfined. Ave's mediated tool and effect checks still apply to
brokered requests. Native file, network and process access has the desktop
user's reach and supplies no sandbox evidence. Same-user mutation after the
last check remains possible for operands the OS cannot bind through use,
including interpreted scripts.

### Packaged release evidence

`scripts/write-mxc-release-gate-record.mjs --arch <arch>
--probe-output <file> --package <resources>` measures that package itself and
writes `resources/mxc-release-gate/<arch>.json` (schema 4 with platform, arch, app
version, pinned launcher sha256, payload manifest, payload boot identity,
digest of the probe's observations and of the complete native receipt, fields
8-13, inbound observation and Row 13 observations). The boot identity is each
payload file's size and the sha256 of the `app.asar` header JSON. The writer requires
a cleanup-verified native receipt for the same architecture, one pass for every
required observation, and matching pre- and post-probe payload measurements.
It recomputes the six certified rows and their observations from the raw
receipt. Candidate staging checks the retained receipt against the record's
digest. The package ships `<resources>/mxc-release-gate/<arch>.json`.
`scripts/check-mxc-release-gate-package.mjs` verifies the record with the boot
loader's own parser and remeasures the package. See the
[Windows release process](../development/release-process.md#windows-release-gates)
for the producer, architecture status and installed acceptance required to
promote an unchanged candidate.

At the start of `initSandboxGate`, a packaged Windows process registers it
through `registerMxcReleaseGateEvidence`. The process must pass
`isPackagedElectronProcess()`, must not be a test, end-to-end or
resources-override runtime, and its host resources must be its own
`process.resourcesPath`. The record path must be a drive-letter path on a local
volume; UNC, device-namespace and mapped or network drive paths are refused
before any read. Every component of the record path, the resources folder and
its ancestors included, is opened relative to its parent without following a
link and must be free of reparse points, and the record's bytes are read on
that same held handle, never reopened by name. The record, its folder, the
resources folder and the install root above it must be owned and writable
(write data or add file, append or add subdirectory, write attributes or
extended attributes, delete, delete-child, `WRITE_DAC`, `WRITE_OWNER`, or a
generic form of these, explicit or inherited) only by SYSTEM, Administrators
and TrustedInstaller, the principals that can write the installed payload.
The installing user, Users, Authenticated Users, Everyone, INTERACTIVE or any
other writer, an unrestricted DACL or an unreadable entry type refuses the
record. Deny entries grant nothing, and an inherit-only entry, CREATOR
OWNER's included, is judged on the checked objects it reaches. A drive-root
install's install root is the drive root, whose default ACL lets users add
folders, so it is refused.
Boot then measures the installed payload's boot identity (each file's size and
the `app.asar` header digest) and requires the record's to match it exactly;
it hashes no other payload bytes. The full manifest is compared when the record is
written and after packaging, in the installer workflow (`scripts/check-mxc-release-gate-package.mjs`). The
header lists every archived file with its offset, size and integrity hash, so
any rebuilt archive changes it; size and modification time alone would not,
and modification time does not survive copying or installation. A same-size
change to an unpacked file passes the boot identity; under the trust model
below the install directory is the boundary, and the full comparisons catch it.

Record trust model (LEAD decision 2026-11-28, pending owner correction): the
record is trusted exactly as far as the install directory. The Windows
installer is per-machine (`nsis.perMachine`, under Program Files): the installed
folders are owned by Administrators, and only SYSTEM, Administrators and
TrustedInstaller can write them, while users read and execute. The rule is that
the record's ACL is no weaker than the app payload's: any principal that can
write the record can then also replace `app.asar` or the launcher beside it, so
authenticating the record alone would move no boundary. The payload manifest
binds the record to the build it was measured on; it does not authenticate the
record against those writers, who are out of scope as for every installed file.
The ACL refusal above keeps every other principal, the installing user included,
out of that boundary. A per-user install mode, if one is added, would apply the
same rule with the user and SYSTEM as its writers; it is not implemented, and a
per-user install's record is refused. The record is not signed; signing
it to authenticate the release evidence is an owner option for later.

A missing, unreadable, linked, foreign-writable, oversized, malformed,
other-schema, other-arch, other-build or other-payload record registers
nothing; boot logs the cause and keeps `native-validation-required`. With a
registered record, boot holds the extension plan `checking` and waits, at most
`mxcExtensionReadinessMs`, for the container start probe, whichever the shell
setting. A failure of the container substrate itself (unverified session or base
container start) becomes the extension reason, so each eligible start asks. A PowerShell-only failure keeps the route ready, and launcher or
identity failures are refused again at admission. Past the deadline the reason
is `readiness-deadline`, a per-start ask. No record exists until the
packaged probe's six release-gate rows pass natively on the candidate. A host whose container
prerequisites are unavailable keeps that host reason when its release record
is valid. Dev, unpackaged and test processes never read a record. Per-start
evidence exists only after a start, so it cannot let boot publish an MXC plan.
The capability snapshot never turns proxy-only startup into process-wide
confinement. Per-process markers still require a completed native spawn and
transport setup, and are removed when authority is revoked.

Without a release record, Windows extension starts require per-start consent.
A start with no approver waits, and local inference is unavailable. Source
runs can explicitly set `AVE_DEV_WINDOWS_UNCONFINED=1` before startup. That
allows extension starts and local inference without OS isolation, subject to
the existing home privacy checks and the local inference preference. Chat
and Settings > Permissions show the warning while the switch is active.
Packaged releases ignore the switch. An invalid registered record refuses
starts.
`assertExtensionStartAllowed()` rejects checking/rejected starts before legacy
adapters can create an unauthorized host process. A selected MXC
plan rejects a legacy adapter by its declared holder role, never a plugin ID:
the worker adapter declares `{ holder: "worker" }` and is refused with
`worker-transport-unsupported` (D1); every other legacy holder (plugin child,
MCP stdio, hooks) is refused with the holder-neutral `native-entry-required`
(`MxcNativeEntryRequiredError`). The native entry opts in with
`{ backend: "mxc" }` and rechecks readiness. MCP stdio and hook adapters now
take the native entry when the plan selects MXC (see "Holder adapters (row 5)"),
so they no longer reach that refusal.

The plugin-child adapter (row 3) spawns only through `spawnMxcConfinedChild`. It
supplies the host-derived command, arguments, cwd, environment and envelope
grants itself, and takes only the staging HOME/temp, the captured ownership, the
probe and revocation from the planner. On the request that admission measures,
it checks that `request.command` equals `windowsCommandLine(command, args)` and
that `request.workingDirectory` equals the derived cwd. Both comparisons are
exact, with no case folding or normalization. The request builder therefore
forms `command` with that helper (`quoteWindowsArgument` joined by spaces) and
passes the cwd through verbatim; it never uses a probe's quoting.

The confinement a holder reports is `windows-mxc` (`SpawnConfinement`, and so
`PluginConfinementReport`). The holder adapter reports it only after the native
spawn and its own transport setup both succeed, and stops reporting it when
authority is revoked; a ready boot plan never produces it.

`admitMxcExtensionFilesystem()` shares canonical grant pinning, protected read
floors, private/plugin roots and mandatory write controls. It accepts only the
holder's explicit roots, never the session's live account-grant union. It
performs no ACL mutation. Unrepresentable pattern denies, missing grant targets
and volume-root content grants fail admission. The returned identity callback
must run immediately before the native handoff; a changed root aborts that
handoff. Container policy and independent native observations must establish
access restrictions; constructing this plan alone is not native proof.

The host registers each native holder's cleanup closure before listener or native
creation. The lifetime registry retains that closure, its process handle and its
listener lease through failed startup or disposal. A failed release removes
nothing: the holder remains quarantined and an explicit release or shutdown
drain retries the cleanup closure. Native or listener implementations that cache
a cleanup failure remain quarantined through session shutdown; retries promise
neither native re-verification nor successful endpoint release. Neither a later generic kill nor application exit establishes
native death or permits endpoint/token release. Both complete and interrupted-boot shutdown seal holder
admission before draining these owners, ahead of generic process killing and its
resource finalizers. Drain failures identify every unverified holder and fail
shutdown; a hard shutdown deadline remains unverified termination, never proof
that the native process or descendants died.

A parent's owned descendant set includes pending startups before their first
asynchronous probe. Parent release aborts those starts and waits for startup
settlement and native termination before reporting tree cleanup. A holder
incarnation cannot be admitted twice while its earlier lifetime remains owned.
A contained plugin worker's parent is the incarnation of its plugin's native
child that is live when the worker's start begins.

Native admission additionally requires a single-use receipt from
`createMxcExtensionAdmission()`, minted only while the release-gate record is
registered and complete. An adapter's own request check (`assertRequest`)
observes a separate request snapshot. `admitMxcExtensionStart()` then runs the
holder's own start and admits it on that start's ready-frame evidence. Mutation
of the production request or the captured boot plan during readiness rejects
admission. A private receipt map
binds the full canonical request, including the held proxy endpoint, to the
captured holder object, the `executableIdentity` and the exact boot-plan object.
`executableIdentity` is a digest of the admitted executable's (`spec.command`)
canonical path, volume and file ID, size and timestamps. It is measured
synchronously at admission and re-measured synchronously in `beforeSpawn`; a
change refuses creation. It is not a content hash: hashing a large runtime per
spawn cannot be synchronous at the spawn boundary, and an earlier draft hashed
the host's own Electron instead of the admitted executable. A same-size rewrite
can restore settable timestamps, so admission also refuses any executable inside
any live holder's writable root, the new holder's own planned writable roots
included. Among extension holders, only the signed-in user, outside this
contract's threat model, can then change the executable between admission and
spawn. Agent shell containers are not in that registry: a live MXC shell whose
writable workspace contains an extension executable could still rewrite it, so
holder adapters must not admit executables from a workspace (see the adapter
requirements below).
`consumeMxcExtensionAdmission()` runs at the native spawn boundary; a mismatch
or second use refuses the start and cannot retry the receipt. A globally ready
selection, a copied receipt or another holder's evidence cannot substitute:
admission requires that this receipt was spent at this start's native boundary
and that the evidence names this receipt's request. The evidence comes from the
host's own supervisor over its authenticated channel, never from the plugin.

Filesystem ownership is an independent host-captured
`MxcExtensionFilesystemOwnership` with read roots, write roots and host-only
storage roots. Every requested write grant and every final ranked readwrite grant
must lie inside a captured write root, inside or outside plugin namespaces, and
the holder's HOME and temp must lie inside them too. HOME and temp must not lie
below the shared private HOME, temp or handoff roots. Holder adapters (rows 3 and 5)
place them in the dedicated staging tree, `<staging parent>\<opaque-id>`. On
Windows the parent is `<runtime root>\staging` under the account's local
application data (see [Runtime root](#runtime-root)). Each holder gets an exact
grant for its own staging tree. On 2026-12-05, the owner approved one exact
read-only file grant for the certified-digest `ave-job.exe` bootstrap through
ranked admission, subject to hard denies. The release-gate record pins the
SHA-256 for `windows-job/<arch>/ave-job.exe`. Requests carry zero ancestor enumeration grants,
including for the staging parent and the ancestors of plugin data and payload
roots. Requested grants cannot declare their own ownership. Admission
rejects grants at or above plugin, cache and private HOME/temp namespace roots,
another holder's roots,
write access to a read-only generation, and read or write grants intersecting
host storage. Both lexical and pinned canonical namespaces/ownership roots are
checked; the handoff callback rechecks their identities. Explicit literal read
denies equal to or above grants join the hard protected floor. Only exact shared
private/namespace masks may reopen this holder's admitted leaf roots; a deny
below such a mask remains hard. No host DACL is augmented.

Capability publication validates the serialized plan's complete field set,
closed states/reasons and fixed D2/D3 posture. Readiness, requested/selected
backend and both outer egress identities must agree. An expired deadline
keeps its `readiness-deadline` reason when the runtime is absent.

Threat model for path substitution: the attacker is a confined co-holder, not
the signed-in user. The SDK opens string paths after the host's final identity
check, so a holder that can write above another holder's path can swap in a
junction or symlink in that interval. For example, a plugin child writing
`plugin\data` could redirect a worker's `data\models` grant toward Documents if
PSEC follows the reparse point when applying the grant. The host therefore
refuses a new holder when any of its read, write or deny grants, cwd, HOME, temp
or executable lies strictly inside another live holder's writable root, the
parent included, and symmetrically when its writable root would contain a live
holder's paths, so the outcome does not depend on admission order. Every path is
compared in its lexical and canonical spelling; a path that does not exist yet is
canonicalized through its longest existing ancestor. Equal roots are permitted
only when no deny or demoted path lands strictly inside the other holder's root,
because write roots are pinned and cannot be replaced by their holder. HOME and
temp never share: HOME or temp equal to or inside another live holder's writable
root is refused. Live footprints stay registered from admission until verified
termination, including quarantined holders, and the check runs at admission and
again synchronously in `beforeSpawn`.

The registry covers extension holders admitted through `spawnMxcConfinedChild`
only. Agent shell containers (`prepareMxcShellLaunch`, outside this slice) are
not registered: a live shell with write access to the workspace can still race
substitutions of any extension path inside that workspace. The nesting guarantee
therefore does not extend to workspace paths while an agent shell runs.

Every production native extension spawn goes through `spawnMxcConfinedChild`.
The supervisor opens the executable and each ancestor below the local volume
root without following reparse points or sharing write or delete access. It
holds those objects across the owner's final executable identity check and
through native creation. An unverified path refuses the start.
`spawnMxcExtensionProcess` requires its admission callback (`beforeSpawn`) and
refuses a call without it; a structural test pins its callers to
`confined-child.ts`. The packaged owned-process verification entry uses the
separately named, diagnostic-only `spawnMxcExtensionProcessForDiagnostics`, which
is bundled only into an explicit, never-published native verification build.

Hard requirements for holder adapters (rows 3–5):
- Sibling roots are mandatory. A descendant, delegated worker or bundled helper
  never receives a root inside its parent's or caller's writable roots. Production
  ranking places floor denies (such as a `.git` control) below writable roots, so
  even an exactly equal root is refused in practice; HOME and temp are never
  shared.
- A caller's exact plan cannot be passed through. A bundled helper or descendant
  that receives the caller's admitted plan unchanged lands its `.git` floor deny,
  HOME and temp inside the caller's live root and is refused. The adapter must
  admit the helper with its own sibling roots, or run it within the caller's own
  holder instead of as a second holder.
- Workspace-holder concurrency is limited. Two holders whose write grants cover
  the same workspace (for example two delegated workers on one workspace) cannot
  both be live: the second is refused while the first is owned. Serialize such
  holders, or give each a disjoint root.
- HOME/temp go in `<staging parent>\<opaque-id>`, inside the holder's captured
  write roots. The staging parent is under the [runtime root](#runtime-root),
  outside the Ave home, on every platform. A holder grant at or above the
  runtime root is refused, as one at or above another holder's namespace is.
- Executables come from installation or generation roots, never from a workspace
  or any holder-writable root.

## Runtime root

Owner decision 2026-11-25: nothing a container needs lives under the Ave home.
The Ave home is a denied directory. The macOS sandbox lets a deny override
every allow, so a HOME or temp nested inside the Ave home cannot be written
there, and this contract already refuses an admitted root under a denied path.
Staging, HOME, temp and socket directories therefore go under one per-account
runtime root outside the Ave home. The Ave home is then never granted to a
container, and no container grant is re-allowed inside it.

`src/permissions/mxc-runtime-root.ts` is the only place that decides the
location (`mxcStagingParent`). Every producer and the shared staging-shape
check (`assertMxcHolderStaging`) take the staging parent from it.

| Platform | Runtime root | Staging parent |
|---|---|---|
| macOS | `~/Library/Caches/ai.agent-connector.ave/mxc-runtime/<instance id>`, one per app process | `<runtime root>/staging` |
| Linux | `$XDG_CACHE_HOME/ai.agent-connector.ave/mxc-runtime/<instance id>`, with `~/.cache` when the variable is unset or not absolute, one per app process | `<runtime root>/staging` |
| Windows | `%LOCALAPPDATA%\ai.agent-connector.ave\mxc-runtime`, with `<profile>\AppData\Local` when the variable is unset or not a drive path | `<runtime root>\staging` |

- **Selection.**
  - The base is the account's cache directory, named by the packaged app id.
    It is per-user, so no other account can occupy the name. It is on disk, so
    a HOME's worth of files fits, which a session runtime directory
    (`$XDG_RUNTIME_DIR`) is not meant for. Nothing ages files out of it; macOS
    removes files from the per-user temp directory after days without a read,
    which a long-lived holder would lose.
  - Only the cache directory is resolved to its canonical form, because the
    macOS sandbox matches real paths. The app's directory and the root's own
    name are never resolved: a link at either is refused, not followed.
  - The cache directory and every directory above it must be owned by this
    account or by root, and writable by no one else unless sticky. The app's
    directory must be this account's and writable by no one else.
  - The root must lie neither inside nor above the Ave home, compared on both
    the lexical home and the home resolved as far as it exists. This is
    checked before anything is created.
  - The root and the staging parent are created with mode 0700: a real
    directory, not a link, owned by this account, closed to every other
    account.
  - Any failure refuses the start (`MxcRuntimeRootError`). A directory that
    fails is never re-moded, replaced or bypassed, and staging never falls back
    into the Ave home.
- **Established once, at sandbox start-up.**
  - Sandbox start-up is the only place that creates the root
    (`establishMxcRuntimeRoot`), before the first wrap, and the outcome is kept
    for the life of the process. A wrap built while the root was absent may
    carry no deny for it, because Linux omits a read deny for a path that does
    not exist yet.
  - A run is created only under that root (`requireMxcRuntimeRoot`), and only
    while it is still the same directory, private and this account's: the same
    device and inode, and still holding the mark start-up left in it
    (`.established-<pid>-<random>`, 0600, created exclusively). The mark is
    what tells a replacement apart, because a filesystem may give a new
    directory the inode of one just removed. A process removes its own mark
    when it exits and never another's: a pid names a process only inside one
    pid namespace, so it cannot prove another instance gone. A crash leaves an
    empty file. On Linux and Windows nothing on the run path creates the root.
  - A root that start-up could not establish stays refused until the app
    restarts, even if it becomes creatable. So does a root that was replaced
    mid-session, and on Linux and Windows a root that was removed.
- **One root per app process on macOS and Linux.**
  - Owner decisions 2026-12-11 (macOS, then Linux, with the logic in one shared
    module). Each app process has its own root,
    `<shared parent>/<instance id>`, where the shared parent is the
    `mxc-runtime` folder in the table above and keeps every check
    above (ancestors held, 0700, this account's, outside the Ave home, no link).
    The id is 8 lowercase hex digits; a name already taken is skipped, never
    shared, so two instances never use or re-create each other's root.
  - One manager owns this for every platform (`runtime-instance-root.ts`): id
    allocation, the lifetime lock, the lock's identity re-check, claiming and
    removing exited processes' roots, re-establishing only this process's own
    path, and releasing every lock it gives up (a refusal after a lock was
    taken, a sweep whose reconciliation throws). A platform supplies only
    `InstanceRootPlatform`: how a lock is created and claimed
    (`InstanceLockAdapter`, `runtime-instance-locks.ts`), how paths are
    joined, how a directory is made private and proved private (POSIX: mode
    0700 and the account's uid), how a claimed tree is removed, and what must
    be kept or settled before an exited root is removed. better-sqlite3 is
    loaded only when a Linux lock is first taken, so a bundle that never takes
    one (the macOS shell supervisor) does not load it.
  - A sibling `<instance id>.lock` is created exclusively and locked before the
    root is created, and the process holds it for its life, as Codex holds its
    lock. On macOS the lock is `O_EXLOCK`, taken in the same `open` call. On
    Linux it is an exclusive SQLite transaction on the lock file, held through
    better-sqlite3 (the host instance lock's mechanism): Node exposes neither
    `flock` nor `fcntl` and no open flag takes a lock on Linux, and SQLite's
    unix VFS holds a POSIX record lock on the file until the connection closes
    or the process exits (sqlite.org "File Locking And Concurrency In SQLite
    Version 3"; `fcntl(2)`). A second connection, in this process or another,
    gets `SQLITE_BUSY`. Because a POSIX record lock is dropped when its process
    closes any descriptor of the file, Ave never opens a lock file it holds; it
    only stats it. Rejected: a pid with its `/proc` start time, which names a
    process only inside one pid namespace; native addons such as `fs-ext`, a
    new native dependency for what better-sqlite3 already provides.
    The file exists before its lock is taken, so another start-up's sweep can
    lock and remove it first: the creator then finds the lock busy, or holds it
    on a file no longer at the name (it re-checks the name's device and inode),
    and tries another id either way, so no root is left without a held lock.
    On Linux a sweep may also remove the new file before SQLite opens it
    (`SQLITE_CANTOPEN` with the name gone); that too takes the next id.
    The kernel releases it when the process exits, however it exits, so a lock
    that can be taken proves its owner gone without a pid. The root itself is
    created exclusively: an existing directory under the name is never adopted.
    At start-up such a name is given up (its new lock removed while held) and
    another id is tried; re-establishing refuses it as a replaced root.
  - A filesystem without file locks (`ENOTSUP`/`EOPNOTSUPP` from the open on
    macOS, compared by errno too because Node names 102 only "Unknown system
    error"; on Linux `SQLITE_NOLFS`, a SQLite lock I/O error, or a lock that is
    busy on a file only this process knows, which is how SQLite reports
    `ENOLCK` from an NFS mount whose server refuses locks; the lock file a failed
    start made is removed on every failure) refuses the root for as long as Ave runs, with its own reason
    (`container-runtime-unsupported-filesystem`) and plain-language result: the
    cache folder's disk does not support file locks, and a restart does not
    change that.
  - Limit: an NFS cache mounted `nolock` takes locks that exclude only
    processes on the same client (nfs(5)). Two machines sharing one such cache
    folder would each see the other's roots as exited, and a sweep could remove
    a root another machine is using. A cache directory shared between machines
    is not supported.
  - On macOS start-up sweeps the shared parent before creating its own root.
    On Linux the boot placeholder sweep does it, after it has stopped exited
    instances' orphan holders and retired their dead runs, and not at all while
    a holder outlived its KILL (it may still have a root mounted). A root is
    removed only while the sweep holds its lock, and only when it holds no
    background shell staging; the lock file goes last, still held. A root with
    no lock file, a lock another process holds, or such staging is kept, and
    nothing else under the parent is touched, so what a version before
    per-process roots left there (its `staging`, `s`, shells and marks) stays.
    Background shell recovery reads the kept roots of exited processes and the
    shared parent too (`mxcRetainedRuntimeRoots`); a later start-up removes an
    emptied root. A sweep failure only warns.
  - What keeps a confined process out of a root keeps it out of every
    instance's root (`mxcRuntimeRootsArea`): the read floor denies the shared
    parent, and a shell's working directory, grants and read denies are judged
    against the shared parent, not this process's root alone.
  - Nothing in the main process opens anything in it either. On macOS and
    Linux the runtime floor is part of admission (`isAdmissionDeniedPath`),
    so a tool call or shell path naming it is refused before any approval
    card. Host file tools refuse it for every effect (read, list, search,
    write, edit, move, delete) on every platform. The shared read check
    behind the renderer preview, folder listing, workspace reads, document
    open and observation (`assertReadableFilePath`) refuses it too. On Linux,
    opening and closing this process's lock file there would release its
    lock. On Windows admission does not name it, because the sandbox HOMEs live
    there and an invocation's own HOME stays readable under the shell policy.
    The floor's path lives in a leaf module (`mxc-runtime-floor.ts`), so the
    path policy can name it without an import cycle.
  - On Linux the placeholder journal (`shell-placeholders.json`) and holder
    markers (`holder-markers`) are coordination every instance shares, so they
    stay in the shared parent, where the single root kept them: runs of
    different instances see each other's placeholders, and one journal lock
    serialises them. An instance's own root holds only its per-run state
    (staging, `holder-*` admission folders, background shells).
  - A removed Linux root is refused until Ave restarts, never established
    again (owner decision 2026-12-11, "거부 유지 + 재시작 안내"). The refusal
    has its own reason (`container-runtime-removed`, `MxcRuntimeRootRemovedError`)
    and tells the user in plain words to restart Ave. A bubblewrap holder keeps other instances' roots
    out with a mount over the shared parent, and removing that directory on
    the host detaches the mount in every holder's namespace. Measured on Linux:
    a holder started before the cache was wiped reads a directory created
    afterwards at the same path. So a re-established root would be readable by
    any holder that was already running, unlike on macOS, where the sandbox
    denies by path.
  - Windows keeps the one shared root for now. To join, Windows supplies an
    `InstanceLockAdapter` (`LockFileEx` on a handle opened without sharing
    delete, or the SQLite adapter, which uses `LockFileEx` on Windows) and its
    ACL proof in place of the 0700 check, and moves to the instance root
    everything that names the one root: the sandbox HOMEs parent
    (`mxcSandboxHomesParent`), the deny stamps, the Windows branch of
    `appOwnedSandboxPrivateRoots`, the test-run root proof
    (`AVE_TEST_MXC_RUNTIME_ROOT`) and the confinement state paths
    (`declaredConfinementStatePaths`). Known Windows points for that work:
    - The private DACL is being extended to give SYSTEM full control
      (`(A;OICI;FA;;;SY)`, #928); the instance root's ACL proof must accept
      that entry, as the one root's does.
    - SQLite's Windows VFS opens without `FILE_SHARE_DELETE`, so the holder
      cannot unlink a lock file it holds; `remove` needs a handle opened with
      delete sharing, or `LockFileEx` on Ave's own handle.
    - Compare file identity with `bigint` stats: NTFS file ids exceed 2^53.
  - On macOS a root that start-up established and that is later absent is
    established again by the next run, at this process's own path and never a
    new one, with the whole start-up proof and a new mark
    (`requireMxcRuntimeRoot`). Only creating it establishes it again: a
    directory that took its place is refused as a replaced root. The root lives in `~/Library/Caches`,
    which cache cleaners and people empty while Ave runs; before this, one
    removal refused every isolated command until restart. Every macOS start
    asks for the root before it ranks its policy, so the run's own wrap is
    built with the root present, and a Seatbelt deny matches the path whether
    or not it exists, so a process wrapped earlier keeps its deny. Linux keeps
    refusing: its placeholder journal and holder markers live in the root and
    only start-up reconciles them, and Bubblewrap omits a deny for a path that
    does not exist. A root that cannot be established again refuses the run
    with the plain-language `sandboxPolicy.containerRuntimeUnavailable`
    result: what happened, that nothing ran without isolation, and that a
    restart usually fixes it. It promises no more: a restart cannot fix a cache
    directory that another account can write.
  - Re-establishing covers the next run only. Per-run staging already fails
    closed: a run's directories are created exclusively, under the root just
    required, and a run whose staging is removed while it runs is never
    re-created or moved, and nothing falls back to the host or into the Ave
    home.
- **Read floor.** The run directories are Ave-private data, as they were under
  the Ave home, and the move does not open them.
  - The runtime root (on macOS the shared parent of every process's root) is
    one of the confined processes' private roots
    (`appOwnedSandboxPrivateRoots`), so the sandbox read floor denies it to
    every process on the sandbox route, and a read grant inside it is withheld
    like one inside the other private roots.
  - A plugin's user-chosen directory inside any private root is refused,
    whatever the user approved. Under the Ave home the home's own exclusion
    covered that; the rule now covers the roots wherever they live.
  - A container is granted its own run directory and nothing above it, so
    every other run stays out of its reach. A macOS container policy must not
    carry the runtime root's deny for the container's own run: there the deny
    would override the run's own HOME and temp.
  - Naming the floor's path never fails (`mxcRuntimeRootFloorPath`). With the
    cache directory resolvable it is the canonical path; otherwise it is the
    path as spelled. No wrap on the sandbox route re-opens anything inside the
    root, so its deny is a plain one. A cache directory that cannot hold the
    root (a file in its place, a link loop, no access) therefore leaves every
    shell sandboxed as before and refuses container starts only.
- **Layout.**
  - `<runtime root>/staging/<opaque-id>/{home,temp}`, each 0700. The id is 32
    lowercase hex digits. `<opaque-id>` is the run's only write grant.
  - `<runtime root>/staging/<opaque-id>.owner` records the creating process:
    its pid, a start identity that differs when a pid is reused, and a value
    unique to the loaded copy of the module, so a second copy in one process
    never takes the first copy's live runs for released ones. It is
    written before the run directory exists, so a crash never leaves an
    unmarked tree. It sits in the staging parent, which no container is
    granted, so a container cannot forge or remove it. A run that cannot be
    marked is refused.
  - `<runtime root>/s/<first 8 id digits>` holds the run's unix sockets. It
    is created on first use, outside the run's write grant, on a short path.
    A sibling `<8 digits>.owner` names the run it belongs to; a directory
    already there is another run's and refuses this one. Granting the
    directory is the backend's decision.
  - A socket address holds 104 bytes on macOS and 108 on Linux. On macOS 71
    bytes of the path are fixed below the home directory (the instance id
    included), so a socket name may be as long as 32 bytes less the home
    directory's length: 22 for `/Users/you`, 9 for a 16-character account
    name. No production caller binds one there yet. A longer path is refused
    with its byte count before anything binds it.
  - The runtime root, the staging parent and the socket parent are host-only.
- **Cleanup.**
  - A run's directories are removed only after its exit is confirmed, and only
    by the process that created them. The tree is first renamed to
    `<opaque-id>.retired`, then removed without following links. The socket
    directory follows, only when its marker names this run.
  - The owner marker goes last, and only once neither tree is left. A removal
    that was interrupted, or that raced another remover, keeps the marker, so
    no tree is ever left without the proof of whose it is. An entry another
    remover already took is skipped.
  - The removal never enters another filesystem: a directory on another device
    is a mount point, and the removal stops and keeps the tree. Each directory
    is checked to be the same one after it is listed. A bind mount of the same
    filesystem cannot be told apart this way, so a backend that binds host
    directories must do it inside the container's own mount namespace, where
    the host never sees them.
  - On Linux and Windows the runtime root is per account: every Ave home and
    every running instance of the account shares it. On macOS each process
    sweeps only its own root's staging parent. The first run under a staging parent sweeps what
    earlier runs left. A tree is removed only when its marker is a plain file
    of this account that names a process that is provably gone, or this copy of
    the module in this process for a run it already released. An entry with no
    marker, an unreadable marker, a running or undetermined owner, or another
    account's ownership is kept. A sweep failure only warns and never blocks a
    start.
- **Windows.**
  - The base is the account's local application data directory. It is
    per-user. Unlike the roaming directory it is never copied to another
    machine or redirected to a share. Unlike the temp directory nothing ages
    files out of it. Under the test runner the base is the run's own directory.
  - Start-up establishes the root as on the other platforms: once, before the
    first wrap, and a root that could not be established then refuses every
    container start until the next start-up. Nothing falls back into the Ave
    home.
  - The root must be a real directory on an NTFS volume of this machine. The
    OS must report it at the planned drive path: a share reports another path,
    and so does a mapped drive, which resolves to its share. No component of
    its path may be a link or junction. Its access control list must be
    protected from inheritance, owned by this account, and grant only this
    account's inheritable full control. Deny entries are not grants: the
    sandbox account's read deny is stamped on it.
  - A missing root is created with that access control list as part of the
    creation. A root that is already there is proved as it is and never given a
    new one. A root inside or above the Ave home is refused before anything is
    created.
  - A run re-checks that the root is still the same directory (volume, 64-bit
    file id, the start-up mark) without reading the access control list again:
    only this account or an administrator can rewrite it.
  - The root is on the read floor (`appOwnedSandboxPrivateRoots`): denied to
    every confined process, a read grant inside it is refused, a plugin may not
    choose a directory inside it, and a container reads only its own
    `<runtime root>\staging\<opaque-id>`.
  - Each holder's `<opaque-id>.owner` beside its tree records the process (pid,
    creation time, a per-module nonce) before the tree exists. Removal renames
    the tree to `<opaque-id>.retired`, deletes it without following links, and
    removes the marker last. A sweep removes a tree only when its marker names
    a holder this copy already released, a pid that no longer exists, or a pid
    whose creation time is no longer the recorded one. Everything else is kept.
  - The Windows adapters create no socket directory. The policy pipe is a
    kernel object under a fresh random name, owned by the helper process that
    created it, and it leaves nothing on disk to remove.
  - The supervisor's per-user state directory sits beside the staging trees, so
    it is per account, not per Ave home.
  - Staging trees that an earlier version left under `<AVE_HOME>\mxc-staging`
    are not moved or removed. The Ave home's read boundary no longer re-opens
    `mxc-staging`, so they are denied like every other unlisted child.

## Holder adapters (row 5)

MCP stdio servers and hooks become extension holders through
`spawnMxcBundledHolder` (`src/sandbox/wrap-bundled-command.ts`), which calls
`spawnMxcConfinedChild` and nothing else native. The adapter only lays out
roots and raises named refusals before admission. Admission, the receipt,
nesting and the lifetime registry stay row 2's.

- **Selection.** An adapter uses the container route only when the sealed boot
  plan is `mxc`/`ready` on Windows (`isMxcExtensionBackendSelected`). Plugin
  hooks and MCP servers follow that plan. A user hook follows its admitted
  host-shell plan (D4): it uses the container route only when that plan's shell
  substrate is a container and the extension plan is selected. A Windows user hook admitted under a container shell plan requires the certified MXC holder route. A user hook admitted on the approved host route runs under that shell approval.
  A Windows user hook that requires confinement and has neither admitted
  route is refused before launch. A user hook admitted through the
  no-confinement floor runs on the host under that admission.
- **Layout.**
  - Each start is a new holder incarnation with its own
    `<staging parent>\<opaque-id>\{home,temp}`. That staging root is added
    to the captured write roots. This adapter is the Windows one, whose staging
    parent is `<runtime root>\staging` (`mxcStagingParent`).
  - The caller's roots are passed as the holder's own explicit roots, never as
    another holder's plan.
  - The executable's directory is the only added read. A configured cwd must
    already lie inside the admitted roots and is never added to them; an
    out-of-root cwd is refused. An MCP server without a configured cwd starts
    in its sandbox root, as on the legacy route. Only without a sandbox root
    does the cwd default to the private HOME. Neither the host process cwd nor
    a workspace is ever the default.
  - The staging parent is refused if it is a link.
  - After verified termination the staging tree is first renamed to a random
    `retired-<opaque-id>` sibling, then removed without following links. A
    link is unlinked itself and never chmod-ed or traversed. A file has its
    read-only attribute cleared before it is unlinked. An unverified
    termination keeps the tree.
  - A partial removal leaves its `retired-*` tree. Each new holder start sweeps
    those siblings with the same delete, skipping any that a live holder's
    writable roots reach. A sweep failure only warns and never blocks admission.
- **Executable rule.**
  - A configured command resolves through the caller's PATH, over absolute
    directories only, to a canonical `.exe`.
  - A relative path, a script shim or a missing program is refused with
    `MxcExecutableNotAdmissibleError` (`executable-not-admissible`).
  - So is an executable inside an authorized workspace, the caller-named
    workspace (the hook's original project directory, independent of its [bound execution cwd](../architecture/hook-runtime-expansion-design.md#61-exact-hash-trust-and-managed-policy)), this holder's own writable roots or any live
    holder's writable root, compared in lexical and canonical spelling.
  - System and user installs on PATH remain admissible. Their identity is
    pinned and rechecked by row 2. This is an admission refusal, not a readiness
    reason.
- **Workspace concurrency.**
  - A holder whose write roots overlap an authorized workspace, or the
    caller-named workspace, is refused with `MxcHolderWorkspaceBusyError`
    (`holder-workspace-busy`). The refusal applies only while another live
    extension holder writes an overlapping root.
  - Holders are never queued or serialized automatically. A user hook therefore
    keeps its cwd write grant and runs whenever no other holder writes that
    workspace.
  - Overlaps outside workspaces stay with row 2's nesting check.
- **Bash.** A bash-form command is refused before admission with
  `MxcBashIncompatibleError`, whose plan carries reason `bash-incompatible`.
  Bash-form means the executable basename is `bash`/`sh`/`git-bash`, the
  executable lives in an MSYS `usr\bin` directory (Git for Windows' runtime
  programs), or the resolved shell flavor is MSYS. Such a plan selects no fallback: a selected container boot
  plan offers no account-backed admission for an extension holder.
- **Environment.** `holderEnv` carries the host-owned variables the same holder
  kind already receives on its legacy route, and nothing broader.
  - MCP: `NODE_ENV`, the approved configured variables and the API key.
  - Hooks: `AVE_HOOK_*`, configured hook variables and `PLUGIN_ROOT`/`PLUGIN_DATA`.
  - These override forwarded values as they do on the legacy route. Wrapper
    proxy/trust keys and the container's profile/temp/cwd keys stay the
    wrapper's and the container's.
  - The container's base is the forwarded runtime set (`buildSafeChildEnv`:
    `SystemRoot`, `SystemDrive`, `WINDIR`, `COMSPEC`, `PATHEXT`, …) with
    `holderEnv` on top. The legacy shell-style base
    (`PATH`/`HOME`/`APPDATA`/`LANG`) is not the container's base: the request
    builder forwards only the runtime keys, and the validator requires
    `SYSTEMROOT` and `LOCALAPPDATA`.
  - `APPDATA` and `LOCALAPPDATA` are container-owned, like
    `HOME`/`USERPROFILE`/`TEMP`: the request builder sets both to the holder's
    staging HOME, after the forwarded and holder variables, so neither the
    host's value nor a configured one reaches the container.
  - Effective temp. In the native probes, Windows rewrote `TEMP` to
    `<LOCALAPPDATA>\Packages\<sandbox moniker>\AC\Temp`. Under MXC this
    resolved to `<staging home>\Packages\sandbox.{GUID}\AC\Temp`. None of
    the tested enumeration configurations created that directory. A write
    through `os.tmpdir()` failed with `ENOENT` under both the empty policy
    and the tested ancestor chain. The host creates the separate
    `<opaque-id>\temp` directory in the staging write grant. Native
    acceptance requires the workload's effective temp to resolve to a
    pre-existing directory inside that grant and a write through
    `os.tmpdir()` to succeed. Verified staging removal covers the entire
    holder directory, including any `home\Packages\…` subtree.
  - Loader overrides (`NODE_OPTIONS`, `NODE_PATH`, SDK directory overrides
    `MXC_FFI_DIR`/`MXC_BIN_DIR`/`AVE_MXC_*`) and a non-`1`
    `ELECTRON_RUN_AS_NODE` are refused by the adapter before admission, staging
    or any native call, with `MxcHolderEnvironmentRefusedError`
    (`holder-environment-refused`). The refusal names the keys only, never
    their values. The request validator remains the last line of defense.
- **Readiness.** A holder start is admitted on its own ready-frame evidence
  (fields 1-5). The install's release-gate record (fields 8-13) ships in the
  package as `mxc-release-gate/<arch>.json` and is registered at boot through
  `registerMxcReleaseGateEvidence` (see "Current delivery status"). Without a
  registered, complete record every holder start fails closed with
  `MxcCapabilityUnavailableError`.
- **Lifetime.**
  - MCP reports `windows-mxc` (the wrapped marker) only after a JSON-RPC 2.0
    response (string or number `id`, with `result` or `error`) crosses the
    native pipes. A notification or any other frame does not set it. The marker
    is withdrawn at close or exit.
  - A reconnect waits for the previous incarnation's release.
  - An unverified termination quarantines that server id. Its reconnect is
    refused with `MxcHolderQuarantinedError` until the host restarts. The server
    state carries `containedQuarantined`, and its MCP row says so before any
    reconnect attempt.
  - A hook's timeout or cancellation disposes the container. An unverified
    termination denies the hook and keeps its lease.
  - The hook's wait on completion is bounded by its timeout plus the
    process-tree kill budget. Past that bound the hook is denied without
    waiting, and the holder stays with its lifetime owner.

Confined child DLL search from cwd/PATH is not host-hardened; PSEC behavior is
native-unverified. The request forwards `PATH` (`FORWARD_ENV_KEYS`), and a Node
holder's entry script and its modules sit outside the executable rule above. A
DLL planted in the cwd, a `PATH` directory or a holder-writable root may be
loaded by the confined child. That stays within the child's own confinement but
is not prevented by the host; the native release gate must observe it.

This narrows the raw-path interval but does not remove it: it is not a
handle-relative launch, and it does not protect against the signed-in user
replacing installation or admitted paths. Refusal of reparse substitution of
grant paths is a required readiness observation and native release-gate test.
A denied path beneath a writable grant is refused at admission unless it is
a direct child of a standalone write root (see ancestor-rename admission).
Row 13 gates that refusal natively.
Native traversal, root replacement, host/supervisor crash and descendant-death
acceptance remain required too; no source-only test establishes them.

## Slice 3 Stage 2 — production holder activation and relay-only cutover

The cutover requires a packaged holder gate that certifies a build-bound record before integration.

Owner ruling OQ-2, “relay always,” starts the network relay whenever Windows
shell or worker confinement is requested, including on hosts without
containers. Stage 2 retires account backend selection and retains
approved-host shell execution and home privacy diagnostics. Use the
localized readiness reason from the capability snapshot for each unavailable
surface.

> On a Windows PC without containers, Ave starts its network relay and reports
> that OS containment is unavailable. The relay itself provides no OS
> containment. Eligible shell commands, user hooks and commands in an existing bound host terminal follow the shell approval floor. Windows isolated agent terminals remain unavailable. When
> containers are unavailable for extensions, each eligible extension start
> requires approval to run without OS isolation. If nobody can approve, it
> stays unstarted. Eligible packaged installs can run local inference and
> session indexing without containment when container absence is established.
> Each feature has its own switch, enabled by default.

The container readiness check or a rejected plan can refuse an extension
start before consent is offered. Shell and extension readiness are reported
separately because the extension release record can be missing even when
shells can use containers. The packaged background switches depend on
release eligibility and definitive container absence.

**Previously provisioned PCs.** Upgrading to or uninstalling a version after 0.15.0
leaves legacy sandbox access-control entries outside the application payload
in place. Home privacy checks still recognize existing deny entries.

### Draft catalog entries for the selection change

Use `osSandboxWindowsContainersUnavailable` for the PC status and pass
`{reason}` from verified shell readiness. Extension cards use their own
readiness reason. The input bar's setup action, the former backend's
badge and readiness rows, and the install and repair copy tied to that
backend leave with their callers. Keep the home privacy copy and its callers.

`src/i18n/messages/en.ts`

```ts
"extensionStartCard.causeNoBackend": "Windows containers are unavailable for this extension.",
"extensionStart.declinedNoBackend": "{name} stayed unstarted because you declined to run it without OS isolation.",
"extensionStart.notStartedNoBackend": "{name} stayed unstarted because running it without OS isolation requires approval.",
"inputActionBar.sandboxCauseWindowsContainerUnavailable": "Windows containers are unavailable ({reason})",
"permissionsTab.osSandboxCapabilityWindows": "Ave can use Windows containers for individual shell commands and eligible extension processes. Shell and extension readiness are checked separately.",
"permissionsTab.osSandboxWindowsContainersUnavailable": "Windows containers are unavailable on this PC ({reason}). The network relay starts. OS containment is unavailable.",
"permissionsTab.osSandboxWindowsShellsApprovedHost": "Shell, user hook, and terminal commands run on the host after approval for one invocation or the session.",
"permissionsTab.osSandboxWindowsExtensionsUnavailable": "Windows containers are unavailable for extensions ({reason}). Each eligible start requires approval to run without OS isolation.",
"permissionsTab.osSandboxWindowsExtensionsBashHooks": "Bash hooks are refused when container confinement is required. A user hook approved to run on the host follows that approval.",
"permissionsTab.osSandboxWindowsExtensionsEnvironment": "A container start is refused if the MCP server or hook sets NODE_OPTIONS or NODE_PATH.",
"permissionsTab.osSandboxWindowsExtensionsReviewer": "The permission reviewer is told whether an MCP server is confined.",
```

`src/i18n/messages/ko.ts`

```ts
"extensionStartCard.causeNoBackend": "이 익스텐션에 Windows 컨테이너를 사용할 수 없습니다.",
"extensionStart.declinedNoBackend": "OS 격리 없이 실행하는 것을 거부하여 {name} 항목을 시작하지 않았습니다.",
"extensionStart.notStartedNoBackend": "OS 격리 없이 실행하려면 승인이 필요하므로 {name} 항목을 시작하지 않았습니다.",
"inputActionBar.sandboxCauseWindowsContainerUnavailable": "Windows 컨테이너를 사용할 수 없음 ({reason})",
"permissionsTab.osSandboxCapabilityWindows": "Ave는 개별 셸 명령과 지원되는 익스텐션 프로세스에 Windows 컨테이너를 사용할 수 있습니다. 셸과 익스텐션에서 컨테이너를 사용할 수 있는지 각각 확인합니다.",
"permissionsTab.osSandboxWindowsContainersUnavailable": "이 PC에서 Windows 컨테이너를 사용할 수 없습니다 ({reason}). 네트워크 릴레이는 시작되며 OS 격리는 사용할 수 없습니다.",
"permissionsTab.osSandboxWindowsShellsApprovedHost": "셸, 사용자 훅, 터미널 명령은 한 번 또는 세션 단위로 승인받은 후 호스트에서 실행됩니다.",
"permissionsTab.osSandboxWindowsExtensionsUnavailable": "익스텐션에 Windows 컨테이너를 사용할 수 없습니다 ({reason}). OS 격리 없이 실행할 수 있는 경우에도 시작할 때마다 승인이 필요합니다.",
"permissionsTab.osSandboxWindowsExtensionsBashHooks": "컨테이너 격리가 필요한 경우 Bash 훅의 실행을 거부합니다. 호스트에서 실행하도록 승인된 사용자 훅은 해당 승인에 따라 실행됩니다.",
"permissionsTab.osSandboxWindowsExtensionsEnvironment": "MCP 서버나 훅이 NODE_OPTIONS 또는 NODE_PATH를 설정하면 컨테이너 시작을 거부합니다.",
"permissionsTab.osSandboxWindowsExtensionsReviewer": "권한 검토 화면에 MCP 서버의 격리 여부를 표시합니다.",
```
