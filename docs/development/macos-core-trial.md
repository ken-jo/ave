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
An ordinary package rejects a residual core directory. A local lifecycle check
with `node --import tsx scripts/check-macos-ave-core.ts` uses a development
signature and cannot establish release signing or service ownership.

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
