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
The core gets an empty entitlement dictionary. The other binaries retain
their existing policies. After signing and again at build completion, the
checks require the configured app identifier, matching team, strict seals,
the original core image and its sealed digest. An ordinary package rejects
a residual core directory.

## Inspect an existing signed directory

On a native arm64 host, supply a canonical absolute app path, a trusted
pre-signing image digest from the same locked build and the expected team
from the signing policy. Do not copy either expectation from the candidate.

```sh
node scripts/check-macos-ave-core-candidate.mjs "$APP_BUNDLE" "$IMAGE_SHA256" "$EXPECTED_TEAM"
```

This reads the directory without launching, modifying or signing it. Exit 0
means the bundle checks passed, 1 means the candidate was rejected and 2
means the argument list was invalid. The report omits the path and signing
inputs. Every outcome leaves shared ownership unverified and cutover on hold.
This check cannot establish distribution, revocation history or live service
behavior.

## Local lifecycle check

On an arm64 Mac with the locked cache populated and project dependencies
installed, run `node --import tsx scripts/check-macos-ave-core.ts`. The check
builds the current checkout offline, applies ad hoc signatures to a temporary
app and core, and runs each case in a fresh profile. It accepts no external
executable. It first rejects a sealed core with an extra entitlement, then
reseals the temporary core with an empty policy. Every case checks for
surviving children and app helpers.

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
- `client-refusal` keeps one healthy client alive while three other private
  children receive a wrong protocol version, a mismatched owner key and an
  invalid lock claim respectively. All three must exit without retry. A fresh
  client must reject unsupported operations before sending and still answer
  a ping. The original client must retain its process and epoch. Only the
  declared version changes in the version test.

The check exercises lifecycle messages only. Cross-version compatibility,
shared service ownership, real turn interruption and release signing require
separate evidence.

## Shared client acceptance

The fourth descriptor authenticates a private child. It cannot identify a
second desktop or headless client. A shared owner needs a per-login endpoint
with mutual peer identity checks, verified executable identity and a profile
binding before storage is opened. The current trial launches by path after
verification. Production launch must bind the verified image through the
execution step, including on restart.

Run two independently authenticated clients against one owner. Confirm one
writer for the profile, then disconnect one client mid-turn. Only its grants
must expire. Confirm that the other client still works and the last disconnect
reclaims all children. After owner loss, reject stale epochs and pending work,
reconnect without replay, and check recovery against an existing profile.
Exercise actual current and prior clients, signed desktop and headless
packages, and the internal release and compatibility period specified in the
ownership plan before changing either startup path.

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
