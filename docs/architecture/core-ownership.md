# Core ownership and process cutover

## Current boundary

Desktop, `--serve` and `--exec` share the TypeScript `startCore`. The
Windows development trial uses one private Rust service for OS queries
and profile transactions. The same executable has a separate
per-command job role. The renderer cannot select the owner, supply a
channel or attest its own identity. The host retains user approvals
and owns the application state outside the operations listed below.

Use the existing protocol version 2. The typed method table, JSON wire
rules and 16 MiB frame limit apply on both transports. The native stream
uses one JSON-RPC 2.0 control frame per LF. A fresh pipe on descriptor 3 supplies
32 random bytes per launch. Only the owning process retains its parent
end. The child rejects invalid keys, stale initialization epochs, requests
for the instance lock and inherited boot decisions. The receipt for this
limited lifetime explicitly reports that no lock was requested. The
`lifecycleOnly` flag cannot authorize a desktop, an account or a command.

The first native port is a control channel. Its owner starts a new
`CoreSession` for each epoch. It correlates replies, tears down outstanding
requests on loss and requires a stop receipt. A timeout ends the control
session. Never retry a mutation or fall back to another implementation on
a transport error. A missing receipt leaves the exit unconfirmed.

The host supplies the launch function. After a ready process crashes,
`CoreProcess` waits for the child and
all pipes to close, then starts a fresh epoch with a new key. It permits
up to three automatic restarts within five minutes. A startup error, bad
handshake, invalid protocol or deliberate shutdown ends the attempt. After
the fourth recoverable loss the supervisor pauses. Only a verified, fresh
local keyboard send can request one more start while the original host
still holds its profile reader. Check the conversation and cancellation
before launching and before admitting that send. The automatic budget
stays spent. A previously published loopback listener waits for recovery
and rotates its credential. It cannot initiate recovery.

Stopping a turn ends the caller's wait without shortening the transport
deadline. A late admission is released in the same epoch. The next turn
for that conversation waits for cleanup while unrelated conversations
can continue. Only failure of the shared transport or its original
deadline retires the epoch. No pending call transfers to the next epoch. Each credential is
valid for one child only. A fresh connection starts with no pending grant.

Before enabling this by default on Windows, verify that stopping during
an answer cannot stall the final transcript save for the full write
deadline, and that a stalled shared service (not just its client relay)
can recover without restarting the application. Neither case is covered
by the direct-child cancellation check.

## Session control on Windows, macOS and Linux

Build a development checkout with `AVE_BUILD_SESSION_CORE=1`. Start the
desktop, command or server host with `AVE_NATIVE_SESSION_CORE=1`. Both
settings are opt-in. The runtime setting is scrubbed from packaged hosts.
On Unix, build with the locked dependencies already present in the local
Cargo cache. Linux executes a verified descriptor on ext, XFS, Btrfs or
tmpfs. macOS uses the private development build path, checks identity
before and after spawning and passes an open descriptor for the child to
compare with its executable path before reading the key. These path checks
cannot exclude a same-user replacement and restoration inside the launch
window. They do not establish publisher identity.

The host explicitly negotiates `sessionControl` before admitting a turn.
The same Rust state machine implements `core/sessionTurn`,
`core/sessionRemoteTurn` and `core/sessionLocalApi`. The older Windows
methods address that same state. Absence of the requested capability fails
startup. An ordinary lifecycle probe does not request it.

- On Windows this selects the shared logon service. Each connection must
  confirm its profile reservation and the host must hold the matching reader.
- On macOS and Linux the host first obtains its existing exclusive SQLite
  transaction. A private core for that host controls turns and credentials
  only while the transaction is held. It receives no filesystem authority.
  The child exits on loss of the host. A replacement must pass image and
  protocol checks again and inherits no work. Sharing a single process
  between independent Unix hosts and moving the file writer remain open.

Use `scripts/check-core-stdio.ts` with the built executable. On Unix it
also stages the image, starts through the verified descriptor, interrupts
the owner and checks the next epoch, stale tickets and authentication.
On Windows the `--windows-sharing` case checks legacy and common methods
against the same live service. These probes do not establish that a signed
desktop package starts or that the model loop has moved out of the host.

## Windows service trial

Build from a Windows checkout with `AVE_BUILD_WINDOWS_CORE=1`. This pins
the SHA-256 of the Cargo release executable and a fixed checkout-relative
location in the host bundle. Before opening the profile, launch that build
with `AVE_NATIVE_WINDOWS_QUERIES=1` to select the native owner. Omit the
runtime flag for the control group. A normal build has no pin and the
packaged app cannot opt in. The experiment has no installer payload.
The [cutover checklist](#cutover-checklist) covers the separate internal
package and the difference between package and signer verification.

The first asynchronous OS query or profile reservation starts
the owner. Concurrent requests share that start. Each launch
and replacement locks the executable and its ancestors, checks its bytes
against the bundle and spawns while locked. The private channel negotiates
`windowsQuery` on Windows only. It accepts fixed operations and a single
drive letter plus colon for `dosDevice`. It never accepts a path or an
arbitrary command. The same Rust functions serve both the existing
one-shot helper and the private owner. The owner issues a fresh OS query
for every request. Only a confirmed missing mapping produces a successful
null answer. Failures, invalid replies and disconnects cannot route a call
back to the one-shot helper. The host still validates the returned directory
and owns its existing code page cache. Both normal and incomplete shutdown
await the owner under the application cleanup deadline.

### Windows logon sharing

Use `AVE_NATIVE_WINDOWS_QUERIES=shared` with the same pinned development
build to opt into one Rust service process per authenticated logon and
compatible executable image. Each Electron or headless host launches a
small stdio relay. The relay owns the parent lifetime pipe. Only the service
holds the profile lock and pending transactions. Concurrent clients can
own different profiles. A second writer to the same profile is refused.
The existing direct trial and production defaults remain unchanged.

The local pipe authenticates both processes against the pinned image,
user, logon, session and token restrictions before the relay discloses
the initialization nonce. Each connection has its own handshake, epoch,
reservation and grants. Election may retry before that first credential.
There is no reconnect or replay of an operation in flight. Losing a relay
cancels only its connection. The shutdown receipt follows cancellation,
worker join and release of the profile. The last disconnect allows a
short idle interval before the listener exits.

For large session lists the confirmed profile owner can rank up to 20,000
transcripts through the same read channel, independently of the search
index. The request has a fixed tag and accepts no path. The owner scans
the pinned directory in batches and queries each leaf relative to that
handle because an open writer can leave directory entries out of date.
The owner returns the newest 128 rows and any ties at the cutoff. The
host checks the count and returned names, breaks timestamp ties, and
rechecks ownership, project scope and the displayed files by descriptor.
If a filter exhausts that prefix, the host reads a complete page.
Only simultaneous requests share work. If the hint is unavailable or inconsistent,
the host ranks valid names locally while retaining the owner checks. A lost
owner fails the request.

The confirmed profile service also answers bounded read-only search queries
against the existing Windows session index. It accepts structured filters
and search text. An idle inventory can also request up to 128 session IDs
at a time by decimal SQLite row ID. SQL and paths are selected by the
service. The host retains source admission and the original transcript
search for uncovered ranges. The inventory checks for entirely absent
rows in an otherwise usable index. An unreadable or declined page stops
that inventory without publication. Older services can decline this optional
read without losing the connection. Each page carries the pinned file
identity and change clock. Before copying the source for a repair, the
owner compares that generation with the handle pinned through commit.
Each successful batch invalidates the inventory. A pass can publish up
to three batches of at most 128 rows each. If work remains, a new pass
starts after an idle delay with fresh admission. Foreground contention
defers the pass up to five times with increasing delays. Closing the
store cancels both running and scheduled work. Refused writes are never
retried. This does not retire a crash marker or replace startup corruption
recovery.
The host projects admitted session rows. The profile owner validates and
applies those rows in an isolated database, checks the sealed transaction
and publishes the index. Each batch has an unpredictable token and
ordered parts. A matching single row can skip database replacement.
When a Windows store closes, it stops scheduling index work and retains
the rows still owed by later saves. If a foreground incremental update
has started staging rows, normal shutdown gives that transaction up to
one second to finish its commit and conditional marker cleanup before
retiring the sandbox and profile owner. The existing shutdown deadline
can cut this short. No search, inventory, rebuild or queued transaction
gets this grace period. Publication still checks live authority. An
unfinished update leaves a repair marker for recovery at the next boot.

Before the first source mutation the profile owner creates a durable
search repair marker if none exists. Creation cannot replace an existing
record of outstanding rows. Marker cleanup requires a matching file
identity following publication. For session deletion, the owner verifies
the transcript and deletion marker together before and after the grant.
The host awaits cleanup while retaining the scheduling lock.
A failed or ambiguous operation cannot be retried against the legacy
writer. Host responsibilities include projection, original-history reads
and metadata normalization. This trial does not authorize a default
rollout or removal of older clients.

The same profile owns active session selection and exclusive creation
or timestamp updates of suggestion transcripts. A pending asynchronous
save cannot grant a plugin permission to publish a card. The host
checks that permission again before delivery. For tool results, the
metadata digest identifies the committed body across a replacement.
A pending file can be read only when it matches that digest.

### Profile ownership

The initial handshake grants no profile access. After home admission,
only a connection with the negotiated Windows profile capability can
reserve the empty instance database. The service creates a missing directory
or mutex under the account SID with a private DACL. It pins the home
chain, directory and database and verifies their access controls.
Before boot repair, only the mutex may admit the recognized user-owned
legacy inheritance of system and administrator entries. The service
locks one byte beyond the database locking page. This serializes
competing native launches across the gap between the exclusive probe and
the writer reservation. No schema, journal mode or user data is changed.

A prior exclusive owner or surviving host reader blocks the exclusive
probe. The service then holds the sole writer reservation. The host opens
a read-only transaction in rollback mode before confirming the reservation
in the same epoch. A host reader alone cannot approve a write. It prevents
both older and newer clients from starting after a service crash until the
old host exits. If the initial reservation or reader attachment fails,
the host closes the writer. Once confirmed, the same host can keep its
reader and resume in a new epoch. It must confirm the replacement before
sending protected work. It never resends a turn to that replacement.

An unsubmitted keyboard message can wait for the same host to restore
its profile. Recheck the session and retained reader before admitting it.
On failure the renderer keeps the draft. Replay, remote control and
unattended requests cannot use that wait to carry authority across epochs.

The Windows profile writer admits one turn per conversation through the
negotiated `core/windowsTurn` capability. It returns a ticket local to that
connection. Only that session and ticket can release the slot after
persistence. Loss discards all tickets, withdraws pending approval cards
and cancels the affected turns. A detached shell retains its original
profile lifetime until its process group has been retired.
The host still runs the conversation loop and provider calls. Admission
does not authorize a tool, grant permission or change the model request.

### Configuration and permission files

The host binds the resolved Ave home to the private launch. The
`windowsConfiguration` capability requires a matching root in the
handshake. The path is a scope limit. Authorization also requires the
live profile lock and the native checks on the open directory chain.
Before acquiring the lock, the bootstrap verifier keeps its original
lifetime. Once admitted, both sides must still own their transactions.

For a sealed permissions document up to 1 MiB, the core owns the entire
stage. It accepts bytes and the prior target identity for the fixed
permissions leaf, never an arbitrary path. The host rechecks its admission
after queueing and again before granting the commit. Rust checks the
private root and target before creating a private, exclusive file. It
flushes and verifies that file, then uses the same handle to replace the
target or discard the stage on refusal. A crash can leave a private,
uncommitted file. Its presence never authorizes a retry or recovery.

Settings, policy and larger permissions documents keep host staging.
The host chooses the path before dispatch. A failed native request never
switches to host staging. A single serialized slot on the Rust service
handles replacement. Each request carries a fresh transaction ID and stays in its original epoch.
Rust holds the verified parents, marker when required, and exclusive stage
across the ready reply. The host checks revocation, deadline and its
one-use claim immediately before sending the grant. The same native
worker revalidates and renames using those handles. Expiry, cancellation
and lost ownership discard an unspent grant. A lost reply after dispatch
leaves the result unknown. Never retry that write or clean up its evidence
on the assumption that it failed.

Post-lock configuration migration, cleanup and missing-marker recovery
use the same service. Only the recovery verb is accepted from the boot
protocol. The native helper and service share the transaction code.
### Session transcripts

Full replacements of primary profile transcripts share the
same serialized slot. The host binds the directory and previous file
identity before reading. The service accepts a session identifier, validates
complete JSON lines, verifies the pinned directory and previous file,
and stages the original bytes without reserializing them. A file synced
in place must still match its original identity. The only two-link exception belongs to an
in-progress history transfer. The host supplies a verified checkpoint number.
Rust derives the snapshot path under the pinned session directory and checks
both names against one file identity and change time across the grant.

A pre-compaction snapshot takes the same slot. Before preparing messages,
the host binds the writer generation, the sessions and checkpoint directories,
and the previous file identity or its absence. Rust derives the destination
from the session ID and positive checkpoint number. It refuses linked files
and large history archives. The host keeps the original history until the
writer confirms publication. A refusal or lost receipt stops compaction.
Snapshots cannot overwrite history archives of 128 MiB or more. Reads of
live and saved history wait behind the same transcript's publication and
recheck the owner before opening the file. Unknown entries, including files
the user put in a session directory, block deletion of that session.
A retired journal and recognized interrupted stages can be removed only
under their expected parents. The host uses the checkpoint writer's lock
protocol to reclaim an expired lease and rechecks every sibling before
passing the refreshed directory stamp to the service. A live lease blocks
the operation.

Above 1 MiB the authenticated profile owner requests `prepareUpload`.
Only after that transaction is admitted may the host interleave data with
control frames. A leading NUL identifies a data record at a frame boundary.
It carries the 32 ASCII transaction digits, a zero-based sequence number and
a byte count (both little-endian u32), then 1 to 1,048,576 payload bytes.
The host waits for pipe backpressure before writing another record. The
receiver rejects mixed formats, gaps and wrong transactions. The explicit
seal distinguishes completion from loss of the owner or an incomplete write.
Older clients can still request ordered JSON parts through `prepare`.
The service verifies each row (up to 32 MiB), total length and digest before
asking for a grant. Closing the stream before the seal cancels the write.

The same owner replaces session metadata under the metadata lock. The
host supplies the session identifier, the prior directory and file stamps
and the original UTF-8 JSON object. Rust derives the metadata name, requires
one file link and verifies the object, size and digest before publication.
The inline `metadata-v1` form handles up to 1 MiB. The existing upload
channel carries `metadata-stream-v1` up to 32 MiB. A changed project
generation can cancel an ungranted stage and prepare a detached binding.
When a save or project detach starts during profile recovery, the host
waits before taking any metadata locks. A per-sidecar queue preserves save
order. Once locked, the host checks the client, home, application owner,
restored profile and original file identities before any search repair
intent. A sidecar replacement during recovery stops the write.
If the peer disappears before grant, the host can prepare once more
after the same owner has restored the profile in a new epoch. It rechecks
the original file identity and project generation under the same lock.
An uncertain commit or a changed file cannot trigger a local rewrite.

The same service publishes the in-flight journal (up to 32 MiB) and
decides whether the committed transcript absorbed the captured journal
under the same pinned file identities. Missing evidence retains the journal.
For eligible existing transcripts the same owner appends complete rows
(up to 32 MiB) after checking the previous identity under an exclusive
handle. The commit receipt carries the resulting identity, length and
newline state. An ambiguous write must never be replayed. The host still
constructs interrupted messages for display and manages indexes, history
and independent profiles.

### Local API and queued input

In the session trial the host binds the HTTP listener and writes
discovery. The confirmed Rust profile owns one bearer digest. Open, check
and close require the current connection. A new profile starts with no
registration. The host sends only a digest of a well-formed credential over
the private channel. There is no local authentication fallback. Public
agent cards retain their existing discovery rules.

Owner loss closes live connections, including event streams, and cancels
pending local approvals. A replacement can publish a new port and key only
after confirming the retained profile reader. Shutdown cancels recovery.
Clients must read discovery again. Neither an interrupted request nor an
old approval transfers to the new connection. This does not move HTTP
parsing, remote access or the conversation loop into the service.

A waiting message stays in its queue until the owner admits the input.
Progress before admission cannot consume the row. Owner loss pauses the
queue for the user to resume explicitly.

### Input acknowledgement

For a model turn with persistence enabled, both session runtimes wait for
the existing pre-journal save before reporting input acceptance. The
desktop can display the pending message immediately. A crash before the
first save can still lose an unacknowledged draft. A crash after the
rename can leave a saved row without a receipt. Check the conversation
before submitting it again.

A lost publication receipt requires proof of the same synced transcript
under the current owner's file lock. Retry only a transient failure known
to precede publication, with the same original and authority. Never replay
an unresolved grant. If saving cannot be confirmed, keep the live input
once in memory and warn once per outage. Acceptance means that the live
turn owns the input. It does not guarantee persistence during an outage.

A submission can be refused even when the invocation finishes normally.
A matching input event confirms the desktop draft. Queued and remote
submissions use the same admission callback. A remote request carries
its own host-bound identity. Only a confirmed input releases its pending
text and attachments. Commands and blocked prompts have their own
acknowledgement paths. Editing and resubmitting older rows, prepared
prompts and app-emitted messages can still acknowledge before a save.

### Paired remote turns

The host checks the paired share and reserves the conversation synchronously.
In the session trial, execution also needs a ticket for the confirmed
profile. The service receives a digest of the host-derived actor, pairing,
share, scope and public turn identity. Only that connection can cancel or
finish the matching ticket. Cancellation does not release the slot. A close
discards it, and the host aborts the turn on reader or profile loss. The host
rechecks the share before applying a cancellation. A stale receipt cannot
pause the goal of a subsequent conversation. Queued messages take a ticket
only when dispatched. An older peer can negotiate without this capability,
but the request then fails before transmission.

An immediate send keeps its attachment and receipt reserved until the
input is admitted. Registration alone cannot acknowledge it. Before admission,
a failed generation releases the claim for an explicit retry. After admission,
the host blocks replay even if the model fails. Queued sends acknowledge the
queue reservation immediately.

Run the shared service probe with `--windows-sharing` to exercise two
connections, wrong bindings, stale tickets and relay loss. The command
port tests cover revoked shares, cancellation during registration and
late replies. Pairing, HTTP and model execution still run in the host.

### Policy decisions

A host selecting session control uses the same Rust policy on Windows,
macOS and Linux. The handshake must also advertise `sessionPolicy`. Without
it, a policy request fails before transmission. The host checks its
profile and generation again after the response. The older Windows method
continues to use the same evaluator for clients that still send it.

The private channel check compares the five projections of each request
with the host decision pipeline. It checks reconnected and stale epochs
separately. The Unix probe also revokes the host lock during a pending
request. These checks do not grant filesystem access to the Unix core.

For initial and post-review decisions including unattended calls, the service receives
bounded decision facts and returns a verdict code. The host holds the
original request, validates mutable inputs again after the reply and issues
the result only if the same authority still applies. Disconnects and
invalid verdicts fail closed. An issued unattended decision binds the
evidence to a single use. The service computes the bounded variants needed for synchronous
rechecks in the original request. The host selects only a matching result
while the evidence remains current. An active service cannot fall back to
a local policy verdict. The host still gathers rules, holds grants and
checks live path, containment and revocation state at the point of use.

### Command lifetime

A host command runs under a fresh `ave-core --windows-job` process with
the same pinned image. This keeps each command's inherited handles,
owner pipe, final execution checks and kill-on-close job independent.
The private configuration channel cannot submit commands. AppContainer
holders, token queries and installation receipts keep their own entry
points. A changed image or a retired owner prevents a new launch.
Losing the profile owner stops background shells as well as foreground
commands. Switching defaults requires the trials and release gates below.

## One migration path

| Stage | Work that survives the cutover | Exit evidence |
| --- | --- | --- |
| S6, protocol | Run the native endpoint over the same envelopes as the in-process contract. Keep tools, account state and private data out of the control test. | Matching versions, bounded memory, wrong-key refusal, owner loss, process crash, concurrent ping and orderly shutdown on Windows, macOS and Linux. |
| S6, service ownership | Move one complete responsibility at a time into the Rust core. Keep an adapter in the existing desktop host for windows, browser, secrets and dialogs. Use recorded inputs for differential tests. | Identical decisions, ordered events, recovery and request bytes on the same inputs. Exactly one live writer or permission authority for each operation. |
| S6, desktop trial | Use the same Rust executable for opt-in desktop and headless trials. Bind calls to an authenticated client and epoch. Retire approvals on disconnect. | Signed builds, startup and shutdown on three OSes, mid-turn process loss, revocation, reconnect and quit-during-turn tests. Verify that no child or approval survives incorrectly. |
| S7 | Enable the native owner after an internal release with zero core-loss regressions. Select the owner before opening a profile. | Compare input p95, frame gaps, first visible output, search, memory and tool time with the same workload. Keep the previous startup route for a release. |
| S8 | Remove the old desktop startup path after the compatibility release. Retain the single shared contract and host capabilities. | A single owner for desktop and headless sessions, compatible existing profiles and recovery, import and packaging gates, and measured release startup and bundle sizes. |

No parallel TypeScript utility process or intermediate helper server is
needed. For a measured performance motivation, attribute a visible stall
of at least 50 ms to core work, or show at least 100 ms and 20% of a user
wait removed. A renderer batching delay or a synthetic ping cost cannot
establish that result.

### Cutover checklist

Keep the ordinary installer and both development switches independent.
Record the exact build, OS, architecture, profile type, workload and outcome
for each item. A development executable or protocol probe cannot establish
the behavior of an installed app.

Before enabling the service by default:

- [ ] **Packaging.** Check the internal package for each target architecture.
  Verify the core, helpers, DLLs and unpacked ASAR locations against the
  manifest and pinned binary. Verify the installed ACLs, path locks and
  ordinary account startup. Reject image replacement after restart or upgrade.
  Record signer identity and validation separately. Unsigned packages
  cannot establish publisher identity.
- [ ] **Single authority.** Verify desktop, headless server and command clients
  against the same user-session service. Exercise older profiles and competing
  readers, denial of a second writer, independent profiles, handoff and final
  shutdown. Record which process owns listeners, authentication, approval,
  execution, data and recovery. Inventory remaining in-process services.
- [ ] **Recovery.** On Windows, macOS and Linux test normal quit, mid-turn
  failure, quit during a turn, replacement failure and restart exhaustion.
  Verify no stale grants, automatic replay, lost input, orphan jobs or
  corrupted snapshots. Reject old epochs and credentials before effects.
  Interrupt a paired send between registration and input admission and
  verify one accepted copy after retry. Verify the interrupted transcript
  distinguishes a lost core from user cancellation and host shutdown.
  Test a stalled peer separately from an exited peer. The development
  trial observed a stop delayed by 10.5 seconds on a stalled peer. Test
  the fourth loss in five minutes, rejection of replay and recovery on
  a fresh verified send after automatic recovery stops. Check the missing or replaced executable
  message without disclosing the local path.
- [ ] **Listeners.** Confirm event streams and incomplete requests close on
  loss. Check a second loss during registration, bind and discovery publication.
  Resume only with the same host reader and a fresh capability. Shutdown must
  cancel recovery. Verify the remote surface independently of loopback.
- [ ] **Compatibility.** Compare decisions, command ordering, recovered rows
  and provider request bytes for existing and new profiles. On the same
  machine, run `node scripts/perf/bench-provider-requests.mjs <reference-tree> <candidate-tree>`
  for 51 offline request comparisons. Run
  `src/engine/turn/__tests__/resume-compaction.test.ts` in both trees to
  verify three recent summaries and a single consolidation. Exercise interrupted
  writes with fresh, expired and replaced checkpoint leases.
- [ ] **Responsiveness.** Compare the same scripted turns, tools and repeated
  inputs on each build. Record main loop p99 and maximum (targets 16 and
  50 ms), input p95 (50 ms), first delta regression (at most 5 ms), search,
  tool overhead, startup, shutdown and retained memory. Separate initialization
  from steady state and distinguish provider delay from local work.
- [ ] **Internal use.** Record one internal release with zero attributable
  core-loss regressions before switching defaults. Include the denominator
  and report missing coverage explicitly.

Before removing the old path, keep the compatibility route for one release
and repeat mixed-client, recovery, dependency, package and startup checks.

### Service boundaries

1. Share native path, identity and sandbox primitives. For protected writes
   and execution, keep the admitted handle through the effect. Revalidate
   the image, parents, signature, permissions and revocation before effects
   and after every restart. An OS-specific job owner must retain exclusive
   kill-on-close ownership. Terminate, confirm no active processes, then
   release holds. Keep platform isolation supervisors, sentinels and
   uninstall tools in the separate lifetimes their privilege boundaries require.
2. Migrate approvals and the corresponding file operations together.
   Carry the authenticated sender, surface generation and user gesture,
   and spend approvals once. Preserve the boot confinement ceiling across
   restarts. An unsupported method fails closed. No replay of pending calls.
3. Move tools and MCP clients, then conversation, provider, memory and
   scheduling state. Keep plugin code, hooks and MCP servers in their
   existing isolated children. Preserve session-specific prompt variants,
   tool order, historical prefixes and the three recent summaries plus
   one consolidation. A comparison run uses a separate profile and mock
   external effects.
4. Before a longer-lived user-session owner can serve multiple clients,
   bind the endpoint to the OS user and profile, enforce a single writer,
   authenticate each client and issue per-connection capabilities. Loss
   of a UI retires only its approvals. The bootstrap pipe is suitable for
   a private launch test, not for reconnecting another client. Multi-client
   ownership and the last-client shutdown policy must be proven before
   switching live profiles.

### Observing transport loss

Enable AVE_LOG_FILE=1 for a development build. Up to 16 initial records wait
for log attachment after the profile lock. A host that exits before attachment
cannot deliver these records. The Windows trial host writes local `core-lifecycle` diagnostics with a fixed
event name, the connection epoch and whether sharing was selected. Count
`ready` and `reconnected` as transport exposures. Count `lost` or `timeout` once
when a ready connection closes unexpectedly, even if both the pipe and
child process report it. Startup failures, cancelled startup and shutdown
outcomes have separate events. A replacement handshake does not confirm
profile recovery. The same epoch number can occur in different hosts.
These best-effort diagnostics cannot prove zero regressions without
matching coverage of the internal release, including missing host logs.

## Reproduction

From a development checkout with dependencies installed, use the repository
Rust toolchain and the local build. Supply the executable suffix on Windows.

```sh
cargo test --locked --manifest-path native/ave-core/Cargo.toml
# On Windows, set AVE_TEST_TMP_ROOT to an isolated scratch directory first.
cargo test --locked --manifest-path native/windows-path-kind/effects/Cargo.toml
cargo build --locked --manifest-path native/ave-core/Cargo.toml
node --import tsx scripts/check-core-stdio.ts native/ave-core/target/debug/ave-core
bun run test:vitest -- src/core-protocol src/main/__tests__/core-stdio-transport.test.ts
```

When `CARGO_TARGET_DIR` is set, use the binary under that directory.
The runner times initialization, a ping round trip and the shutdown
receipt separately. It never accepts an endpoint from the renderer.
On Windows, set `AVE_TEST_TMP_ROOT` to a private local scratch directory
and append `--windows-sharing` to the stdio command for a separate trial.
Use Node 24. The trial copies the image, opens two profiles with SQLite read
guards and checks that two relays share one service. It drops a relay during
a staged save, verifies the surviving write and resumed profile, rejects
stale grants and competing writers, and checks for leftover processes.
This local trial does not establish signed build or release history.

A second manual Windows trial uses the same scratch setting. Build the app's
native modules and path helper first. Run the stdio command with
`--windows-recovery` and the matching core image from the checkout root.
This runs the Electron host in Node mode, without a renderer. It interrupts
deletion after the marker commit and again after transcript removal.
It also interrupts both inline and streamed metadata replacement before
grant and after commit.
Each restart checks the exact previous or committed metadata bytes. In each
case only the two directly launched children are killed through their handles.
A new host checks the committed state, the exact bytes of an unrelated chat,
marker cleanup and the absence of leftover trial processes. Capture standard
output as JSON for the review record. The result contains no profile paths.

After building the app, run `node --import tsx scripts/perf/bench-desktop-interaction.mjs`
for a local streaming turn in a temporary profile. Keep send-to-DOM,
animation frame and physical display timings distinct.
