# Internal macOS core bundle

The [ownership plan](../architecture/core-ownership.md) separates packaging,
service ownership and retirement of the embedded route. This trial only puts
a verified executable in a local arm64 application directory. It leaves
desktop and headless startup, permissions and model requests unchanged.

## Local package

Use a native arm64 host with the pinned toolchain, the normal packaging
prerequisites and an authorized Developer ID Application signing identity.
Populate the locked cache before the offline core build. Run in a clean
non-release checkout with a private output directory.

```sh
cargo fetch --locked --target aarch64-apple-darwin --manifest-path native/ave-core/Cargo.toml
AVE_BUILD_MACOS_CORE=1 node scripts/build-installers.mjs --mac --dir --publish never
```

The switch defaults off. The trial rejects tags, release rehearsals, installer
targets, publishing and explicit notarization. It disables automatic notarization
before signing. Missing signing, ad hoc signatures, different teams, a missing
hardened runtime, an invalid bundle seal or an unexpected executable fail the
build. Discard the output of any failed run.

The unsigned build supplies an in-memory image digest for comparison after
signing. The sealed copy lives beside `Contents/Resources/ave-core/arm64/ave-core`
as `image.sha256`. Dependency notices go under `Contents/Resources/licenses/ave-core`.
An ordinary package rejects a residual core directory.

## Local lifecycle check

On an arm64 Mac with the locked cache populated and project dependencies
installed, run `node --import tsx scripts/check-macos-ave-core.ts`. The check
builds the current checkout offline, applies ad hoc signatures to a temporary
app and core, and runs each case in a fresh profile. It accepts no external
executable. Every case checks for surviving children and app helpers.

- `quit` waits for a shutdown receipt. `owner-loss` terminates the trial app
  while it owns a live child.
- `restart` verifies that a pending ping fails on child loss and a new ping
  succeeds after replacement.
- `independent-restart` runs two current clients in one app. Each owns a
  separate core and private pipes. With eight pings pending, the check kills
  the first child, verifies all eight calls fail without replay, and completes
  eight pings on the surviving client. The expected `clientEpochs` are `[2, 1]`.
  The replacement must still answer after the surviving client shuts down.
- `shutdown-loss` kills the child while a ping and shutdown are pending.
  Both must fail, with `stop-unconfirmed` and no replacement.

The check exercises lifecycle messages only. Cross-version compatibility,
shared service ownership, real turn interruption and release signing require
separate evidence.

## Inspecting cutover blockers

`node scripts/check-core-cutover.mjs` reports release profiles, protocol
indicators and outstanding evidence. Source literals help locate implementation
work. They cannot prove that a route owns state or that it ran. To compare
interaction measurements, pass `--interaction-pairs` and pipe alternating
baseline and candidate final JSON lines from `scripts/perf/bench-desktop-interaction.mjs`
on standard input. Use matched workloads and separate warmup runs. Frame
callbacks measure scheduling, not physical display time.

The diagnostic exits 1 for a hold and 2 for invalid input or unreadable facts.
It cannot authorize promotion or deletion. Both decisions remain on hold until
the ownership plan's independent release and compatibility evidence is reviewed.
