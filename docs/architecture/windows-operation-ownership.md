# Ownership of Windows file and launch operations

## Current boundaries

- The path worker owns opening, bounded reading, a second read and identity checks for asynchronous configuration inspections. The caller owns the transferred handle and closes it on success, rejection or cancellation. Transport reuse during boot is independent of authorization.
- The owner of a guarded mutation must still compare the expected bytes, owner and handles at commit. An inspection never grants permission to write. Recovery and a changed approval must go through the same checks.
- MCP inspection deduplicates volume checks within one inspection. Launch revalidates the effective configuration and volumes. Search can join a pending admission for the same scope and revision. A completed admission cannot authorize a later query.
- The synchronous path facts transport remains for immediate decision consumers. Yielding between the last check and an operation, caching a positive verdict, or using a synchronous child process would break this boundary or keep blocking the event loop.

- For eligible existing settings and policy files on NTFS, the storage owner stages and syncs through the atomic file helper. A single worker verifies the protected home, parent, target and staged content and commits by handle. A cancellation that wins the claim prevents the write. If the worker is lost after claiming it, preserve the uncertain result without replaying it. Arbitrary caller predicates still need owner-local checks.
- An asynchronous drive inspection no longer borrows a busy synchronous channel. A completed transport can change hands, but no verdict can. MCP activation preflights its lexical root asynchronously. Crossing onto another volume and launching still require fresh checks.
- Keep one command per protected operation. Reuse the existing atomic staging and session lifecycle code. The remaining synchronous routes are drive identity, home checks and immediate execution checks. Before moving them, identify which caller owns the effect and carry both validation and effect into that owner. A second abstraction over callbacks would not provide this guarantee.

## Implemented owner boundaries

- The configuration owner can publish a new file without replacement, replace an existing verified file and operate inside a committed protected configuration directory when the rest of the home is refused. A conflicting migration remains refused. The initial migration and marker repair run through the asynchronous boot path. Do not infer permission from finding a marker.
- Reviewer wiring reads the restriction and reviewer from one verified revision. While reading, it enforces the stricter read fence. Plugin revocation recovery discovers pending work asynchronously. Live grant checks remain independent of that discovery.
- Launch preparations inspect the account asynchronously. The execution owner checks the command, working directory and project together before and after hashing. The process-local approval claim and the native supervisor's create and release checks are still mandatory.
- A listing does not start a speculative sandbox probe. A changed search can join the boot check only while it is in flight. A locked source cannot issue a readable revision. Neither a previous match nor a previously successful probe grants access to a new query.

The synchronous exchange still has three kinds of callers. Remove each caller by migrating the protected operation with its authority. A synchronous callback may own a single-use receipt, a process handle or an uncommitted file. Moving only its inputs to a worker would leave a second decision on the caller. The next shared library boundary is a single ownership protocol for cancellation, commit and uncertain results once both the storage and process owners implement it. Do not wrap the synchronous exchange in a promise.

## Startup, admission and synchronous effects

Windows starts inspecting the runtime root before loading the desktop module graph. The native helper
checks the root and HOME parent asynchronously. Before startup writes its marker it checks the named
directories against their NTFS identities and change times. Cancellation stops publication. A plugin
scan can prepare pending revocation IDs while the OS probe runs. A changed settings file, changed
ancestry or failed inspection requires another read. Only the live grant store can authorize work.

Search projection is derived data. A resume, checkpoint and accepted input each commit their source
and retain durable repair intent. While a turn is live, a search can drain pending changes immediately
under a fresh admission. Journal closure schedules the final projection. A failed or interrupted journal
cannot make an old index current. A single Windows environment creation may still block inside network
filter registration. A completed environment check is not a lease.

A synchronous effect may still need a native answer about a newly encountered volume, an unsealed
manifest or a launch path. The transport keeps its bounded worker exchange for those operations.
A synchronous child process also blocks the event loop. Direct in-process filesystem or account calls
would lose the helper's termination boundary. Moving just the final check across an await separates it
from its one-use claim. Migrate the effect together with its handles and cancellation protocol.

## Migration plan

1. Separate presentation snapshots from commands. A snapshot can expose pending, failed or ready and descriptive metadata. It must not carry an executable grant. Inventory callers of the synchronous local path decision, home ownership guards, policy updates and MCP launch before changing return types.
2. Introduce a private, versioned command union for the storage owner. Start with replace-configuration and recovery. Send only validated operation-specific arguments, an expected revision and a cancellation ID. Never serialize closures, shell strings or reusable permission tokens. Route by the canonical home identity and keep operations on different homes independent.
3. Move the home queue, busy state, handle lifetime and final authorization into that owner together. Pin the parent and target, recheck permissions and identity, perform the mutation and durably record its outcome before releasing ownership. Cancel before commit. Reconcile interrupted commits from disk before retrying. Fail closed on owner death, timeout or stale revision. An unknown result must never trigger a blind replay.
4. Migrate launch as a separate operation with the same contract. Keep process lifecycle and final checks together. Move IPC and startup callers to promise results. Remove the synchronous transport only when no immediate caller remains. Extract the protocol and queue as internal libraries after both operations share tested semantics. Keep platform-specific identity and security checks in the Windows adapter.

## Acceptance gates

Require stale approval, owner change, alias, reparse point, revocation and partial-write tests. Exercise cancellation and worker termination before and after commit, recovery, and simultaneous writers in one and multiple homes. Require zero synchronous waits in production, no bypass on missing workers, unchanged provider request bytes and the three-recent plus one-overall summary limit. Compare cold and restarted search latency, event-loop delay and retained memory on the same Windows fixtures. Report native environment creation separately from query and UI time.
