# macOS holder label sweep

`src/main.rs` builds `ave-holder-sweep`. Ave starts every macOS extension holder (MCP server, plugin child, worker,
hook, offline host child) through `/usr/bin/sandbox-exec` with a profile that ends in three label lines:

```text
(deny mach-lookup (global-name-prefix "dev.ave.holder."))
(allow mach-lookup (global-name "dev.ave.holder.<inst>.<boot>.<holder>")
                   (global-name "dev.ave.holder.<inst>.<boot>.all")
                   (global-name "dev.ave.holder.<inst>.any"))
```

Nothing registers or looks up these names. The profile is inherited by `fork` and `exec` and cannot be shed, so every
process a holder starts, including one that left its process group with `setsid`, `setpgid` or a double fork, still
answers "allowed" when the kernel is asked whether it may look up the holder's label. The helper asks that question of
every process and ends the ones that answer yes.

```text
ave-holder-sweep sweep <label> <control>   SIGKILL every member; repeat until two passes in a row find none
ave-holder-sweep watch <label> <control>   ignore HUP/INT/TERM/PIPE, read stdin to EOF, then sweep
ave-holder-sweep prove <label> <control>   a stale identity of one member must be refused by the check and the signal
```

- **Membership.** For each pid from `proc_listallpids`, an audit token is built from the pid and its pid version
  (`PROC_PIDUNIQIDENTIFIERINFO`). The process is a member only when `sandbox_check_by_audit_token` returns `0`
  (allowed) for the label and `1` (explicitly denied) for the control name `dev.ave.holder.ctl`, which no profile
  allows. The helper then reads the token again and requires the same pid version. An unsandboxed process allows both,
  so the control removes it. An identity that changes or disappears after the checks is a definite non-member only
  when the checks were `(0,0)`, `(1,0)` or `(1,1)`; `(0,1)` and every query error make the pass incomplete because a
  labelled process may have handed the inherited label to a child before exiting. A listed pid whose first token read
  fails also makes the pass incomplete for the same reason, unless the zombie or pre-launch rule below applies. A failed
  `sysctl(KERN_PROC_PID)` keeps the pass incomplete. No stale token is signalled. The sweep cannot finish until
  two consecutive complete passes find no member.
- **Zombies.** A zombie cannot fork or exec, and its pid cannot be reused while it remains a zombie. Seeing the same
  PID and start time for a zombie in two consecutive passes therefore proves it was dead for the whole interval between them. Any
  child it forked existed before the current pass's process list and is enumerated and checked on its own merits. The
  first sighting still makes the pass incomplete, closing the parent-forks-child-then-exits hand-off; a chain that
  produces a new zombie each pass can never form a clean streak.
- **Pre-launch exits.** Before the first gated spawn for a label, including for boot canaries, the host records
  non-zombie processes with `P_WEXIT` and an unreadable audit token. The census and helper expect 56 bytes
  for the unique identity and 64 for the short process info. At least one read must return zero and the other
  must return zero or its exact size. Unexpected lengths never qualify. Reusing a label skips the census and
  keeps that sweep strict. Only the sweep of the fresh holder label
  receives the record via `AVE_HOLDER_BASELINE` (label followed by pipe-separated rows of decimal
  `pid,start_seconds,start_microseconds,ppid,uid`). A missing, malformed or mismatched record grants no exceptions.
  On a failed first token read, `sysctl(KERN_PROC_PID)` must still show a non-zombie exit with all five fields
  unchanged. That process predates the label and could not have passed it to a child. Watcher and earlier-run
  sweeps have no such evidence and remain strict.
  The accepted residual risk is that after reaping, an exiting member with an unreadable token reuses the PID,
  parent and UID while a privileged clock rollback reproduces the exact start microsecond.
- **Churn.** A process-list pass normally takes only a few milliseconds. Unrelated process churn must land in the
  narrow list-to-token window in successive passes to delay a clean result, and must keep doing so across the finite
  50-pass bound to produce `result unclean`. This fail-closed bound prevents a labelled process from evading the sweep
  through repeated parent-to-child hand-offs without allowing ordinary churn to block forever.
- **Signal.** `proc_signal_with_audittoken` with the same token. The kernel refuses a token whose pid version is stale
  (`ESRCH`), so a recycled pid is never signalled.
- **Exit.** `0` clean or proven; `3` no clean streak in 50 passes; `4` a member refused the signal; `5` not
  proven; `64` bad arguments (exactly three; names `^dev\.ave\.holder\.[a-z0-9.]{1,96}$`, label ≠ control), nothing
  done; `70` the process list or a query failed. The last line is `result <clean|unclean|refused|failed>
  signalled=<n>` (sweep) or `result <proven|unproven> …` (prove); Ave requires it to agree with the exit code.
- **Interfaces.** `sandbox_check_by_audit_token`, `SANDBOX_CHECK_NO_REPORT`, `proc_signal_with_audittoken` and the pid
  version field are not in the public SDK headers. The MXC SDK's macOS library imports the same calls. Ave proves them
  every app run with the holder boot check (three controls); if it fails, macOS extension starts ask each time.
- **Build.** `node scripts/build-macos-holder-sweep.mjs` with the toolchain pinned in `rust-toolchain.toml`,
  `--locked --offline`, a private `CARGO_HOME`, `--remap-path-prefix`, `MACOSX_DEPLOYMENT_TARGET` from
  `build.mac.minimumSystemVersion`. The crate has no dependencies. `--test-builds` adds `ave-holder-sweep-never-signals`
  (the `fixture` feature), which finds members but signals nothing; it is never packaged.
- **Pin.** `build:main` compiles the helper's Mach-O image digest (`scripts/lib/macho-image-digest.mjs`) into the main
  bundle. The digest leaves out only what signing rewrites and the linker's UUID, so the packaged, signed copy keeps
  it; the before-pack, after-pack and after-sign hooks check that, and Ave checks it at boot before running the helper.
- **Licence.** The Rust standard library is linked statically; its notices ship in `licenses/macos-holder-sweep/`.
