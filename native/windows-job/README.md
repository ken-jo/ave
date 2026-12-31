# Windows background process ownership

`ave-job.exe`, built from this Rust crate, owns an unnamed kill-on-close Job Object. The command joins the
job atomically during creation, receives ordinary stdout/stderr pipes and NUL
stdin, and inherits the caller's prepared environment and working directory.
The helper's stdin is a private owner-lifetime pipe. Closing it or terminating
the helper kills the job. The job handle is non-inheritable. Root command exit also closes the job and returns the
root exit code. Descendants cannot opt out of job inheritance through the job's
breakaway flags. This is lifecycle ownership, not an OS security sandbox.
Guest Linux processes are outside this Windows job. The Bash tool rejects
background mode unless discovery positively identifies a native interpreter.
WSL-backed and unknown interpreters are refused before starting the command;
distribution-wide termination would also affect unrelated work.

With the development core selected, the host starts the pinned `ave-core.exe`
image once per job with `--windows-job`. That role uses this crate's launcher
via `core/Cargo.toml`. It accepts plain host jobs, `--hold`, `--hold-policy-v1`
and `--extension-stdio-v2` only. Each process has its own owner pipe and job.
The long-lived query process receives no command or inherited job handles.
Failure to verify or start the selected image ends the attempt. The standalone
launcher still owns receipt, token and container holder modes.

CI test steps use `--receipt <absolute path>` through
`.github/scripts/run-in-job.mjs`, which first registers the step's manifest id
and job-root identity in that receipt. The launcher opens the existing receipt
for append before the command starts and refuses a missing one. When the root
command exits or the owner closes stdin, it terminates the job and waits up to
5 seconds for the job to report zero active processes. Only then does it append
`0`. A job query failure or survivor exits 125 with no verdict appended, and
job-root cleanup refuses the root.

`--hold` ties the command to a working-directory hold helper
(`ave-path-kind.exe --hold`). The launcher's fourth standard handle is the
channel to that helper and its fifth takes the verdict; without both it exits
125 and starts nothing. It names itself to the helper (`AVH2` and its process
id), signals the event the helper duplicated into it, and starts the command
only after the helper has placed the launcher in the helper's kill-on-close
job, so the command and everything it starts are born inside it. Before
starting the command the launcher asks the helper to reopen and verify the
held directory chain (`AVHQ`). For a suspended policy reader this happens
after the policy acknowledgement, before resuming its thread. The command
gets a NUL stdin; the launcher's own stdin is the owner's stop request. When
the root exits or the owner closes stdin, the launcher terminates its own job
(nested in the hold job), proves it empty and asks the helper to recheck the
held directory (`AVHQ`). It then writes exactly one record on the verdict
handle and exits:

| Record | Exit | Meaning |
| --- | --- | --- |
| `AVJ1 ok <code> <0\|1>` | the command's code (130 after a stop request) | job proven empty and directory confirmed; the flag says whether processes other than console hosts were stopped |
| `AVJ1 lost` | 125 | the hold was refused, or the directory no longer stands |
| `AVJ1 unconfirmed` | 125 | the job was not proven empty, or the recheck got no answer |

Admission and teardown each have a 10-second deadline, which ends the run with
`lost` and `unconfirmed` respectively whatever is stalled. The exit code alone
is not the signal: the host accepts only the exact record with its matching
exit code and treats everything else as unconfirmed. Neither job allows
breakaway.

`--hold-policy-v1` adds private sixth and seventh handles for pipe-backed policy delivery.
After hold admission, the launcher creates the command suspended in both jobs.
It writes `AVP1`, the little-endian PID returned by `CreateProcessW`, and the
eight-byte proof carried by the relayed admission. It closes the report handle
to delimit the record. The host validates that one complete record through EOF
before asking the policy helper to bind.
The host sends `AVR1` followed by that same PID and closes the control stream
only after the policy helper acknowledges the binding. The launcher retains
both process and thread handles until that exchange completes. The command
inherits only its three standard handles.

The launcher allows ten seconds for the exchange. Missing, early, malformed or
trailing control bytes, a lost owner, or a failed resume terminate the job with
an `unconfirmed` verdict. The resume and an observed owner loss are decided
under one lock: a loss seen first ends the run with the command still
suspended, and a later one reaps the job. Older launchers reject the mode before starting a
command. Legacy `--hold` admits inline requests and refuses pipe-backed requests.

The MXC holder takes `--mxc-holder --image-id <48 lowercase hex digits>`.
After checking job membership, it queries the suspended child’s mapped image
by process handle and opens its native device path through `GLOBALROOT`. It
compares the volume serial and 128-bit file ID with the supervisor-held image.
Before reporting success or resuming, it asks the kernel to verify that the
same open file handle refers to the file backing the child’s image section.
A mismatch or failed identity check terminates the child with exit code 125
and reports `ERROR_FILE_INVALID` (1006) in the `AVEMXC01` startup record.

Only the holder and `--mxc-token-capabilities` run under an AppContainer token.
Every host mode exits 126 there, before arguments are read. The token mode
accepts exactly that one argument. It prints the token's capability SIDs as a
compact JSON array, such as `["S-1-15-3-3"]`, then a newline, and exits 0. With
extra arguments, a token that is not an AppContainer, or any failure, it exits
125 with no output. The MXC start probe uses it. The unshipped
`ave-job-token-capabilities-fixture.exe` runs the same `TOKEN_GROUPS` parser over
synthetic buffers and prints the routing table, so CI checks both on x64 and
ARM64.

Call `spawnWindowsJobProcess` with an absolute executable path already selected
by the shell resolver. Keep its stdin open until disposal; never expose that pipe
as command input. The helper forwards the original command-line tail without
re-quoting. Internal launch failures print a diagnostic and exit 125; owner EOF
exits 130. A command can itself return those codes, so use the diagnostic to
identify launcher failures rather than interpreting the code alone.

The unshipped policy reader fixture (`ave-job-policy-reader-test.exe`) also attempts a policy read from the
launcher and from a sibling of the suspended command. The held policy tests
assert both byte counts are zero before checking the two authorized deliveries.

For local Windows development, run `bun run build:windows-job` before executing
background commands. Building requires the pinned Rust toolchain from
`rust-toolchain.toml` with the matching Windows target, plus the Windows SDK and
MSVC static CRT libraries it links against; the build runs Cargo offline and
downloads nothing. `--arch arm64` builds with the corresponding installed target.
Each build writes `ave-job.exe.build.json`, recording the sources, compiler
identity, exact compiler command and every binary digest, and the receipt is
verified without the toolchain before a helper is used. The build stages under
TEMP, which must not contain `%`: rust-lld treats `%` in its output path as a
temporary-name placeholder. Installer `beforePack` always rebuilds the matching
architecture and packages only its executable outside ASAR. Missing assets fail
clearly at launch. No process-tree fallback is available. Windows 10 or newer is required for atomic
job assignment; unsupported APIs fail the launch. If root exit and owner EOF are
both observed, root exit takes precedence. Returned PID and process events belong
to the helper, and `kill()` terminates the entire job.

Native verification from the repository root:

```powershell
node scripts/build-windows-job.mjs --fixtures
node scripts/build-windows-path-kind.mjs --fixture
node scripts/test-windows-job.mjs
```

Each fixture is the same crate built with one Cargo feature. The failure fixture
passes an invalid job handle; the query failure fixture cannot query its job after
termination. Neither is packaged. Tests launch only owned synthetic processes, check their
actual OS lifetime after disposal, and exercise the installed Bash executable.
The gate also builds twice from a checkout path containing Unicode, spaces, and
literal percent signs (staging under a Unicode TEMP without `%`), compares binary
hashes, verifies the receipt, and executes that output. A panic in any thread ends
the process with exit 125 (a held run reports `AVJ1 unconfirmed`), never Rust's 101. Test cleanup
waits for owned process handles to close before removing fixtures. The Windows
CI job runs this gate. Performance output reports median command
latency and helper working set as observations, without a machine-specific budget.
