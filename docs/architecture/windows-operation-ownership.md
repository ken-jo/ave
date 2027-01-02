# Ownership of Windows file and launch operations

## Current boundaries

- The path worker owns opening, bounded reading, a second read and identity checks for asynchronous configuration inspections. The caller owns the transferred handle and closes it on success, rejection or cancellation. Transport reuse during boot is independent of authorization.
- The owner of a guarded mutation must still compare the expected bytes, owner and handles at commit. An inspection never grants permission to write. Recovery and a changed approval must go through the same checks.
- MCP inspection deduplicates volume checks within one inspection. Launch revalidates the effective configuration and volumes. Search can join a pending admission for the same scope and revision. A completed admission cannot authorize a later query.
- The synchronous path facts transport remains for immediate decision consumers. Yielding between the last check and an operation, caching a positive verdict, or using a synchronous child process would break this boundary or keep blocking the event loop.

- For eligible existing settings and policy files on NTFS, the storage owner stages and syncs through the atomic file helper. A single worker verifies the protected home, parent, target and staged content and commits by handle. A cancellation that wins the claim prevents the write. If the worker is lost after claiming it, preserve the uncertain result without replaying it. Arbitrary caller predicates still need owner-local checks.
- An asynchronous drive inspection no longer borrows a busy synchronous channel. A completed transport can change hands, but no verdict can. MCP activation preflights its lexical root asynchronously. Crossing onto another volume and launching still require fresh checks.
- Keep one command per protected operation. Reuse the existing atomic staging and session lifecycle code. Some home, recovery and immediate execution checks still use the synchronous transport. Before moving them, identify which caller owns the effect and carry both validation and effect into that owner. A second abstraction over callbacks would not provide this guarantee.

## Implemented owner boundaries

- The configuration owner can publish a new file without replacement, replace an existing verified file and operate inside a committed protected configuration directory when the rest of the home is refused. A conflicting migration remains refused. The initial migration and marker repair run through the asynchronous boot path. Do not infer permission from finding a marker.
- Reviewer wiring reads the restriction and reviewer from one verified revision. While reading, it enforces the stricter read fence. Plugin revocation recovery discovers pending work asynchronously. Live grant checks remain independent of that discovery.
- Launch preparations inspect the account asynchronously. The execution owner checks the command, working directory and project together before and after hashing. The process-local approval claim and the native supervisor's create and release checks are still mandatory.
- A listing does not start a speculative sandbox probe. A changed search can join the boot check only while it is in flight. A locked source cannot issue a readable revision. Neither a previous match nor a previously successful probe grants access to a new query.

Drive inspection uses the asynchronous helper. An immediate effect verifies the installed helper image and
queries the drive mapping in its own logon session using QueryDosDeviceW. A binding failure or an
expired budget refuses the action. The host checks elapsed time after the kernel call and cannot interrupt it.

The profile queue owns the secret document outside Ave home. An asynchronous inspection precedes
the transaction. The queue retains the pinned directory chain, checks the current authority and file,
and publishes a successful replacement before relinquishing ownership. Launch checks examine the
current process token and the held working directory. A prior inspection cannot authorize either effect.

## Startup, admission and synchronous effects

Windows starts inspecting the runtime root before loading the desktop module graph. The native helper
checks the root and HOME parent asynchronously. Before startup writes its marker it checks the named
directories against their NTFS identities and change times. Cancellation stops publication. A plugin
scan can prepare pending revocation IDs while the OS probe runs. A changed settings file, changed
ancestry or failed inspection requires another read. Only the live grant store can authorize work.

An interactive session search may reuse the running app's current successful
container check for a read of an already verified index. It rechecks the
launcher, profile health, settings, request scope and source revision.
A new process starts without this evidence. Invalidation or an unsuccessful
check requires fresh admission. A failure outside the app that has not
invalidated the receipt may remain undetected until the next live check.
Background callers, index updates and recovery still need fresh admission.
A search overlapping a save may wait up to 200 ms and retry admission
once. A wake-up carries no authorization or result from the earlier read.

Search projection is derived data. A resume, checkpoint and accepted input each commit their source
and retain durable repair intent. While a turn is live, a search can drain pending changes immediately
under a fresh admission. Journal closure schedules the final projection. A failed or interrupted journal
cannot make an old index current.

While Windows checks the container and has published no route, boot refuses index work without
superseding the pending check. A search may join that check only before publication. A completed
environment check cannot admit another search. Windows may still block during network filter registration.

The Windows sandbox plans its profile inventory and both deny lists before publication. Only raw
native observations cross the asynchronous boundary. The publishing decision walks the live routes
again, holds the NTFS names together and checks identities, attributes, change times and missing
entries. Changed or unsupported paths require a fresh native walk. Cancellation prevents publication.

Some synchronous effects still need a fresh native answer during recovery, policy changes and launch.
They retain the bounded worker exchange until the whole effect can move with its one-use claim. A
synchronous child process would still block the event loop. The async inventory and the final
direct handle checks have different failure boundaries. The latter cannot interrupt a kernel call.

## Migration plan

1. Separate presentation snapshots from commands. A snapshot can expose pending, failed or ready and descriptive metadata. It must not carry an executable grant. Inventory callers of the synchronous local path decision, home ownership guards, policy updates and MCP launch before changing return types.
2. Introduce a private, versioned command union for the storage owner. Start with replace-configuration and recovery. Send only validated operation-specific arguments, an expected revision and a cancellation ID. Never serialize closures, shell strings or reusable permission tokens. Route by the canonical home identity and keep operations on different homes independent.
3. Move the home queue, busy state, handle lifetime and final authorization into that owner together. Pin the parent and target, recheck permissions and identity, perform the mutation and durably record its outcome before releasing ownership. Cancel before commit. Reconcile interrupted commits from disk before retrying. Fail closed on owner death, timeout or stale revision. An unknown result must never trigger a blind replay.
4. Migrate launch as a separate operation with the same contract. Keep process lifecycle and final checks together. Move IPC and startup callers to promise results. Remove the synchronous transport only when no immediate caller remains. Extract the protocol and queue as internal libraries after both operations share tested semantics. Keep platform-specific identity and security checks in the Windows adapter.

## Acceptance gates

Require stale approval, owner change, alias, reparse point, revocation and partial-write tests. Exercise cancellation and worker termination before and after commit, recovery, and simultaneous writers in one and multiple homes. Require zero synchronous waits in production, no bypass on missing workers, unchanged provider request bytes and the three-recent plus one-overall summary limit. Compare cold and restarted search latency, event-loop delay and retained memory on the same Windows fixtures. Report native environment creation separately from query and UI time.
