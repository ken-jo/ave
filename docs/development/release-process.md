# Release Process

Status: Active. This page owns release readiness for the desktop app: the
public tag profile, the release asset set, alerts and protocol publication, and
the protocol candidate between releases. The operator checklist is
[Production Release Checklist](../references/production-release-checklist.md);
the download and update channel is [R2 Release Channel](../guides/release-r2.md).
Source files and workflows win when this page drifts: `package.json`
(`aveRelease`, `build`), `.github/workflows/build-installers.yml`,
`scripts/release.mjs`.

## Settings relaunch and downloaded updates

`src/main/auto-updater.ts` preserves the updater's normal automatic installation
on quit. Reserving a settings relaunch synchronously sets
`autoInstallOnAppQuit = false` before scheduling the relaunch or entering quit
cleanup. This restart applies the requested settings without installing an
unrelated downloaded update. Cancelling the reservation restores the previous
value; stopping the updater during accepted quit cleanup leaves it disabled for
that quit. Explicit update installation remains refused during the reservation.

Installed package changes share one admission counter in
`src/main/installed-state-mutation.ts`. Content operations hold admission from
queue entry through payload writes, ledger publication, activation/deactivation
and rollback or removal. Direct ledger writes hold it through disk and memory
publication. Server package operations hold it through config, files, records
and rollback; plugin registry transactions hold it through queue and file-lock
release. Existing plugin lifecycle locks additionally cover the surrounding
plugin operation. Marketplace install wrappers share this counter and retain
admission across staging, multiple stores, migration and boot bookkeeping.
Deferred deletion of retired content acquires a separate admission after
retirement; a reserved relaunch leaves these unused files for the next boot
sweep instead of delaying shutdown for a live generation's retirement.

## Immutable Public Tag Release Profile

The current public tag profile is deliberately **unsigned only**. The
`release-profile` job checks the tagged `package.json#aveRelease` only after
checking out the immutable GitHub event SHA. It fails unless the tag is exactly
`v` plus `package.json.version`, `tagDistribution` is `public`, and `signing`
is `unsigned`.

- Tag builds verify the exact `github.sha` and use the unsigned profile.
  Windows, macOS and Linux build and upload installers from that same SHA.
- Before a public tag is pushed, an active `v*` tag ruleset must restrict tag
  creation, updates, and deletions to designated release operators. The workflow
  requires `github.ref_protected` to be true. The release profile verifies
  that the annotated tag directly targets `github.sha`. Both publishers recheck
  the tag object ID and target before publication.
- The default `workflow_dispatch` builds an unsigned candidate. The explicit
  `dev` scope dispatches the internal build from `main`. Both dispatches
  leave GitHub Releases to the tag workflow. See the
  [dev channel guide](../guides/release-r2.md#internal-dev-builds).
- The draft uses the tracked unsigned disclosure template. Publishing stays a
  manual step: the operator checks the draft's assets and body, then takes it
  out of draft.

### Release asset set

The `publish-release` job attaches the Windows, macOS and Linux artifacts
from the same tag run. The `artifactName` patterns in `package.json#build`
name the assets. A complete draft has 13
assets: ten versioned installers and blockmaps, plus the three
electron-updater metadata files:

| Platform | Assets |
| --- | --- |
| macOS (`dmg`, `zip`) | `Ave-X.Y.Z-mac-arm64.dmg`, `.dmg.blockmap`, `Ave-X.Y.Z-mac-arm64.zip`, `.zip.blockmap`, `latest-mac.yml` |
| Windows (`nsis`, `zip`) | `Ave-X.Y.Z-windows-x64-setup.exe`, `.exe.blockmap`, `Ave-X.Y.Z-win-x64.zip`, `latest.yml` |
| Linux (`AppImage`, `deb`, `rpm`) | `Ave-X.Y.Z-linux-x86_64.AppImage`, `Ave-X.Y.Z-linux-amd64.deb`, `Ave-X.Y.Z-linux-x86_64.rpm`, `latest-linux.yml` |

GitHub records a `sha256` digest for every asset, and the `latest*.yml` files
carry the `sha512` that electron-updater verifies. The public Release is the
secondary record. Installed apps read the stable R2 channel.

The `publish-r2` job uploads the same files to the Cloudflare R2 release
channel, which is what installed apps update from (`package.json`
`build.publish`) and what the website's download buttons link to
(`latest/<platform>` aliases). Layout, order, headers, owner setup and release
verification: [R2 Release Channel](../guides/release-r2.md).

A future signed/notarized release requires a separate reviewed workflow and
positive platform signature/notarization evidence. It must not be enabled by
adding secrets to this unsigned workflow.

### Reading a stack from a problem report

A report names positions such as `renderer.js:1:1893118`. The tag's `Build Installers` run keeps the matching maps as the workflow artifacts
`ave-mac-source-maps`, `ave-linux-source-maps` and `ave-win-source-maps` for 90 days, the longest a public repository can keep one. They
are not in the installers or on the release page. Like every artifact of a public repository, a signed-in reader can download them, so
they hold file names and positions but no source text. Afterwards, check out the tag and build with `AVE_SOURCE_MAPS=1`; the maps are then
in `build-evidence/source-maps`.

## Rehearse a proposed release

Use the **Build Installers** manual workflow on protected `main` in the release
repository. Select `release-rehearsal`, enter a stable `candidate_version`
greater than the version in the selected commit, and keep `skip_code_sign`
set to `true`. The source job checks the event commit and looks up the proposed
tag and release before building. It records the two-file version patch, its
base and digest, the proposed tag, and the version PR text.
The rehearsal has its own concurrency group, including while source validation
is pending. The publication plan and run summary report draft visibility as
`inconclusive` when the read-only lookups return 404. An unpublished draft can
exist without a tag ref.

The rehearsal uses the public tag build matrix and normal compression. Each
platform downloads and verifies the source receipt, builds unsigned installers,
and uploads a rehearsal-specific manifest. The smoke jobs check the exact
installer bytes before launch. Windows checks the ZIP layout and runs the hosted
silent NSIS pass. Linux checks the extracted DEB and launches the AppImage on
an x64 runner. macOS mounts the DMG read-only and checks the copied arm64
bundle. The macOS launch must reach the ordinary packaged readiness marker.
An unsigned launch failure leaves the check red and its diagnostics available.

After all smoke jobs pass, the planning job verifies their receipts and emits
the 13-asset draft request, upload URLs expanded from the recorded draft
response template, the size and SHA-256 of each upload body, the transformed macOS feed,
and ordered object operations. The aggregate requires both publishers, the
dev jobs, and the regular installer matrix to report `skipped`. Rehearsal
jobs use read-only repository access, restore-only caching, and run-scoped
artifacts. Linux launch checks run in a loopback-only network namespace.
Windows runs the shared hosted silent NSIS check. Windows and macOS run their
packaged launch checks directly. Smoke profiles disable telemetry and automatic
marketplace updates.

Review the [hosted acceptance checklist](../references/production-release-checklist.md#release-rehearsal)
before relying on this path. A real release starts with review and merge of
the version PR. Merge it only after the decision to publish. The protected tag
then builds its own installer artifacts.

Tag a commit whose CI run on `main` is green. `main` runs one push at a time and
keeps only the newest waiting one, so the run of the release commit is cancelled
when something else is merged before it starts. Merge nothing after it until its
run has started, or run the cancelled one again with `gh run rerun <run-id>`.
The tag starts its own CI run, which no other push cancels.

## Show the release on the website

The website lists only published releases: its build asks GitHub for the newest
one that is no draft and no pre-release. Publishing does not deploy the site, so
run Web Deploy after it:

```bash
gh api repos/ken-jo/ave/dispatches -f event_type=deploy-web
```

Then check that the home page and the changelog, in Korean and in English, name
the new version. Do the same after a release was withdrawn. If GitHub gives no
answer, the build fails and the live site stays as it is; run it again.

## Verify a published release

**Verify Published Release** starts when the operator publishes a stable
release. Install the workflow on `main` before cutting the first tag it
covers. The workflow ties the exact release ID and annotated tag commit to
the successful tag-push installer run and both publisher jobs. Readiness
polling allows up to ten minutes for the publishers and stable feeds to
converge.

The verifier checks all 13 Release assets against their recorded SHA-256,
compares ten immutable R2 objects and seven stable aliases, and validates all
three updater feeds. It records the initial and final feed fingerprints.
An older or mixed feed at the deadline, an integrity failure, or a newer
release makes the check red for the requested tag.

Hosted runners re-download the verified installers and check their digests.
Windows runs the silent NSIS install and keep-data uninstall before launching
the ZIP. macOS launches the arm64 bundle copied from the read-only DMG.
Linux boots the installed DEB and launches the native x64 AppImage. A fresh
prior-version client on each platform checks its configured feed. The
observation requires the client's production update offer to match the tag.
A loopback proxy opens tunnels only to the official feed host on port 443 and
never decrypts them. The offer must follow an accepted tunnel, and the client
must not download the update. The prior package's embedded feed URL must name
the official feed host and path. The run changes no trust store. The feed
fingerprints before and after the run cover the bytes the client could read.
A prerelease or draft publication event skips the workflow.

For a missed or failed event, open **Verify Published Release** in Actions,
choose **Run workflow** on `main`, and enter the exact published tag.
Check the inventory, the three platform jobs, and the
final fingerprint job in the run summary. Download the evidence artifacts
for digest, boot, and updater details. If the stable channel has advanced,
the replay reports that the requested tag is superseded. For a first
release without a supported prior client, record the release owner's
disposition in the run summary alongside the red result.

Replay supports only tags whose source carries the verifiable release
contract. The tag's own source supplies both inputs. Every installer matrix
entry declares its `arch`, and `package.json` `build.<os>.target` is the only
installer target list. `scripts/build-installers.mjs` must not inject targets
on the command line. Commit `bdb8ff6299` introduced both. Before reading any
asset, the verifier fails red for an older tag, such as `v0.15.0` or
`v0.16.0`, and names the missing parts. The first release cut after this
check landed is the first fully verified release.

The verifier uses read-only API access and anonymous downloads. A red
Actions result and its summary are the alert. The operator still owns
publication, rollback, interactive trust prompts, and signed or cross-account
acceptance. See the [production checklist](../references/production-release-checklist.md).

## Windows release checks

The Windows matrix job prepares the native helpers, builds NSIS and ZIP
installers, and runs the ordinary packaged checks. Both publishers consume
the Windows artifact from that tag run. The required CI aggregate checks the
Windows NSIS smoke on main pushes, nightly runs, and pull requests selected
by the CI planner for packaging, installer, or native changes. Its
`windows-nsis-smoke` artifact contains build and smoke logs, ACL observations,
and available app logs.

The harness's `--hosted-silent` mode needs a disposable hosted Windows
runner. It installs silently, checks protected install ACLs, requires the
isolated app to report boot readiness, and verifies elevated silent uninstall
with user data retained. Keep manual disposable validation available for
fallback and for interactive or filtered-token coverage. Packaged MXC
positive checks require a suitable interactive host.

Extension holders use current host checks on a protected installation,
followed by exact-request checks on each start. The
[packaged holder diagnostics](../../tools/mxc-probes/README.md) and N1/N2
desktop exercises provide separate engineering evidence for isolation and
lifecycle behavior.

- **Toast cleanup.** Withhold any all-profile cleanup claim until the release
  candidate passes three checks on a two-user VM. First, a packaged start exits
  while the cleanup lock is held. Second, an already-elevated uninstall reports
  cleanup exit 2 (an unattributable quarantine entry is left untouched) and
  continues. Third, the second profile is cleaned with that user signed in and
  signed out. See the
  [toast lifecycle ADR](../architecture/all-profile-windows-toast-lifecycle-adr.md)
  (status Proposed) and the
  [all-profile toast cleanup checklist](../references/production-release-checklist.md#all-profile-toast-cleanup).

## Alerts release publication

The alerts release is the version carrying the complete
[alerts rollout](../design/plugin-alerts.md#pull-request-plan), not a guessed
version from the design example. At publication:

1. Record that stable version in the marketplace CI caller's
   `RepositoryCheckOptions.alertsReleaseVersion`, alongside successor plugin
   `minAppVersion` and conditional revocation `appVersions`.
2. Re-vendor the repository checker and update its caller in the same marketplace
   change. The option is required and validated at runtime: missing, malformed,
   pre-release or build-suffixed values produce a repository problem before any
   package is checked. There is no default threshold that silently disables the
   rule or prematurely chooses a release number.
3. Supply `releasedManifests` for published artifacts. The checker examines tree
   manifests and supplied release manifests against the matching descriptor or
   index minimum version. An eligible release-only package without manifest
   evidence fails the check. A `notificationEvents` declaration at or above the
   threshold is refused even when its array is empty. Older package artifacts
   retain their historical threshold treatment.
4. Include the new-mail and meeting-summary opt-in loss in the release notes.
   The 0.13.0 installer draft must remain unpublished until `local-indexer` has
   published a version on the alert contract. Confirm the published artifact's
   manifest declares `alerts.kinds` and `requires.hostProtocol: "2"`, and record
   its version and tag in the release evidence before publishing the installer.
   The host then drops
   `notificationEvents` from installed manifests with one warning per extension,
   before strict validation, rather than refusing the whole installed manifest.

The explicit caller option lets publication select the actual release once and
keeps the same checker usable by every source. Updating the app's own package
version cannot move the deprecation threshold on later releases.

## Protocol 2 release rollback

The v0.12.0 app serves host protocol 2. Keep its installer release as a draft
until the published extension replacements and packaged upgrade matrix pass the
release checks in the [host protocol design](../design/plugin-hostapi-protocol.md).
If those checks fail, leave the release as a draft and supersede it with a new
tag. Never change the bytes behind the existing tag or its schema URL. Published
extension artifacts stay available: older apps still select their older versions
from the frozen legacy marketplace index.

## Protocol schema

Regenerate the current v5 JSON schema after a version bump with
`bun run generate:plugin-host-protocol-schema`. The build checks it against
the host sources. There is no protocol web mirror, generated TypeScript
protocol client, or signed contract bundle.
