# Production Release Checklist

Scaffold-only reference for cutting an Ave production release. The release
machinery (`scripts/release.mjs` + `electron-builder`) is wired; the items
below are the manual operator steps.

## Prerequisites

Set the following environment variables before running the release script:

| Variable                                                     | Purpose                                     | Required       |
| ------------------------------------------------------------ | ------------------------------------------- | -------------- |
| `CSC_LINK` / `CSC_KEY_PASSWORD`                              | macOS code-signing cert (p12)               | macOS builds   |
| `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID` | macOS notarization                          | macOS builds   |
| `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD`                      | Windows code-signing cert                   | Windows builds |
| `GH_TOKEN`                                                   | GitHub Releases upload token (`repo` scope) | Publish        |
| `AVE_SENTRY_DSN`                                            | Forward crashes to Sentry (optional)        | Optional       |
| `AVE_RELEASE_VERSION`                                       | Explicit version (otherwise patch-bump)     | Optional       |

None of these are checked in. They come from the release operator.

## Build Steps

```bash
# 1. Clean slate
git checkout main && git pull
rm -rf dist release node_modules/.cache

# 2. Install
bun install

# 3. Cut release (bumps patch, builds, runs the native installer target)
bun run release

# Output: release/Ave-<version>-<platform>-<arch>...
```

`bun run release` regenerates `schemas/plugin-host-protocol/5/protocol.schema.json`
after the bump, because its `$id` carries the app version. A release change
that bumps `package.json` by hand runs `bun run generate:plugin-host-protocol-schema`
and commits the result; otherwise `bun run build` fails at
`check:plugin-host-protocol-schema`.

For local installer builds without a version bump:

```bash
bun run dist                     # current OS installer
bun run dist:current             # current OS installer
bun run dist:mac                 # macOS DMG + ZIP, run on macOS
bun run dist:linux               # AppImage + DEB + RPM, run on Linux
bun run dist:win                 # NSIS + ZIP, run on Windows
```

For fast internal preview builds:

```bash
bun run dist:fast                # current OS, writes release-fast/
bun run dist:mac:fast            # macOS preview DMG + ZIP, larger files
bun run dist:linux:fast          # Linux preview AppImage + DEB + RPM, larger files
bun run dist:win:fast            # Windows preview NSIS + ZIP, larger files
```

Fast preview mode is only for quick QA links while a PR is still moving. It
passes `compression=store` and `npmRebuild=false` to `electron-builder`, writes
to `release-fast/`, and refuses `--publish`. Keep normal `dist:*` / `release`
commands for public release assets because they retain size-optimized normal
compression.

Measured on 2026-05-15 for `ave` 0.1.3 on macOS arm64:

| Command                                                      |   Time |       Artifact size |
| ------------------------------------------------------------ | -----: | ------------------: |
| `bun run build`                                              |  2.61s |                 n/a |
| `build-installers --mac --skip-build --skip-code-sign --dir` |  8.67s |       unpacked only |
| same with `-c.npmRebuild=false`                              |  6.12s |       unpacked only |
| normal `--mac --skip-build --skip-code-sign`                 | 45.73s | DMG 106M / ZIP 103M |
| fast preview equivalent                                      | 16.99s | DMG 227M / ZIP 226M |

Use `--skip-native-rebuild` only immediately after `bun install` or another
known-good native dependency rebuild. It avoids the duplicate
`better-sqlite3` rebuild that `electron-builder` performs by default, without
changing artifact compression or size.

For all three platforms, use the **Build Installers** GitHub Actions workflow.
It runs the same `scripts/build-installers.mjs` entrypoint on macOS, Linux,
and Windows runners so native dependencies and installer tooling are resolved
on the target OS instead of relying on cross-platform packaging. A tag release
carries 13 assets: ten installers and blockmaps published under their version
(`Ave-X.Y.Z-*`) and the three electron-updater `latest*.yml` metadata files
(see [Release asset set](../development/release-process.md#release-asset-set)).
The `publish-r2` job uploads the same files to the R2 release channel that
installed apps update from and the website links to
(see [R2 Release Channel](../guides/release-r2.md)).

## Explicit Unsigned Public Release Exception

Signing and notarization remain the desired future production path, but the
current public tag workflow intentionally supports only an explicit,
operator-approved unsigned release while developer registration or signing
identities are unavailable. It is not a signed candidate and must never be
represented as having satisfied the signed Windows evidence gates below.

Before publishing an unsigned draft, the release operator must verify all of
the following:

- the tagged `package.json#aveRelease` is exactly `tagDistribution: public`
  with `signing: unsigned`, and the profile check ran from the immutable event
  SHA;
- all installer and publisher checkouts report `HEAD == github.sha`;
- an active `v*` tag ruleset restricts creation, updates, and deletions to
  designated release operators, and the publisher's final annotated-tag
  peeled-SHA check still equals `github.sha`;
- the tag pipeline uses the immutable event source, receives no signing
  credentials, and forces `--skip-code-sign`; and
- all three platform builds complete;
- the draft has all versioned assets and update metadata; and
- the public release body prominently states that it is unsigned/not notarized,
  calls out Windows SmartScreen/Unknown publisher and macOS Gatekeeper, directs
  users to the official download host (`https://downloads.agent-connector.ai`),
  and gives Linux checksum guidance against the R2 feed `latest-linux.yml`.

A future signed release must add its own reviewed workflow and positive
platform signature/notarization evidence before it can make signed claims.

## Windows Installer Path

The Windows release path is a full offline NSIS installer. Keep `oneClick`,
the `perMachine: true` Program Files install, differential package metadata,
and `runAfterFinish` enabled. The installer must use the Ave-branded
`build/installerIcon.ico` and `build/installerHeaderIcon.ico` assets
generated by `bun run build:icons`.

The disposable Windows **Build Installers** dispatch exercises the silent
installer path. Its NSIS smoke checks the following:

- setup and direct uninstaller both use `/allusers`;
- the single Apps & Features entry is discovered from HKLM's 32/64-bit views,
  and Program Files, machine shortcuts, and the `ave://` handler agree on the
  installed executable;
- HKCU registration and `%LOCALAPPDATA%\\Programs\\ave` install residue
  are absent;
- GUI and silent genuine uninstall, with and without the compatibility flag
  `/KEEP_APP_DATA`, prove uninstall removed the current installation’s machine
  state while preserving every user-data sentinel;
- the legacy `--delete-app-data` flag also preserves user data in every GUI,
  silent and compatibility-flag combination, without a data-deletion question.

Starting with Ave 0.16.0, the installer creates no sandbox accounts. Existing
legacy sandbox machine state can remain after an update or uninstall.
Windows x64 installers build from the release tag. See the
[Windows release checks](../development/release-process.md#windows-release-checks).

Do not treat a missing/non-readable precondition as a successful skip.
Move that candidate to a documented manual release gate instead. Hosted CI
cannot prove interactive UAC and cross-account desktop boundaries.

The following manual Windows gates are release-blocking for a signed release.
For an explicit unsigned exception, record them as deferred in the public
release body; any later signed release must complete them before it can claim
signed Windows deployment evidence. Any failure then blocks the signed release
and requires a SID/profile handoff fix before the full gate is rerun.

- [ ] On a clean VM, record the signed candidate SHA, Windows build, evidence
      URL, and `whoami /user` SID for both the initiating standard user and the
      distinct administrator. Attach a recording and installer logs proving
      exactly one installer UAC consent.
- [ ] Install-to-launch ownership: after the distinct administrator approves
      elevation and install, prove the launched Ave process owner and every
      resolved app/userData path belong to the initiating standard user. Prove
      the administrator profile gained no Ave data, and record both account
      SIDs, process owner, resolved paths, and evidence URL.
- [ ] Genuine uninstall: seed fixed-content sentinels in the initiating user's
      resolved `%USERPROFILE%\.ave`, Roaming `Ave`/`ave`, and Local
      `Ave`/`ave` paths; approve with the distinct administrator and run GUI
      and silent uninstall, with and without `/KEEP_APP_DATA`. Record the
      resolved paths and prove every original-user sentinel/profile is unchanged
      without a data-deletion question, while the administrator profile's Ave
      paths remain absent or byte-for-byte unchanged.
- [ ] Preserved-data reinstall: after genuine uninstall, explicitly guide the
      initiating standard user to reinstall the signed candidate and launch it
      as that original user. Record both SIDs, candidate SHA, Windows build,
      resolved paths, and evidence URL; prove the launched process owner and
      every app/userData path belong to the original user, the original-user
      sentinels remain unchanged, and the distinct administrator profile's Ave
      paths remain absent or byte-for-byte unchanged.

Do not add an online web bootstrapper to the NSIS path unless the product
explicitly changes distribution strategy. Runtime assets such as the compressed
`uv` payload are staged during release build and packaged into the installer.
Marketplace, plugin, and MCP artifact bootstrap remain app runtime concerns,
where signing, permissions, and network policy are available.

### MSIX/AppX packaging decision

MSIX/AppX is a separate packaging decision. Do not ship it alongside NSIS until
the update mechanism, signing certificate/Partner Center path, and enterprise
distribution requirements are decided.

The supported fix for per-profile toast registration is a signed package with
external location. Embed the matching identity in the executable, declare the
toast activator GUID in the package manifest, provision the package for all
users, and preserve package registration across updates. See the
[toast lifecycle design](../architecture/all-profile-windows-toast-lifecycle-adr.md#msixappx-package-identity-with-external-location).

### All-profile toast cleanup

**Release limit — per-profile toast registration.** An unpackaged NSIS build
always writes HKCU per user who runs Ave, so uninstall can only clean the
current user's entries. With runtime v45.3.4, the NSIS build runs
`EnsureShortcut();` and `EnsureCLSIDRegistry();` under
`if (!is_packaged)` whenever the activator is registered. That condition uses
OS package identity. The runtime uses the current user's Programs folder and
HKCU for these calls. The AUMID and CLSID setters select identifiers only.
Machine entries alone would leave the runtime-created copies in each profile.
[v45.3.4 `shell/browser/notifications/win/windows_toast_activator.cc:310–321`](https://github.com/electron/electron/blob/v45.3.4/shell/browser/notifications/win/windows_toast_activator.cc#L310-L321)

Genuine uninstall verifies owned toast artifacts in the retained initiating
user's profile after normal alternate-credential UAC. An already-elevated launch
uses the process account's profile. Other signed-in and signed-out profiles can
retain both the per-user Start Menu notification shortcut and the HKCU toast
activator CLSID after a per-machine uninstall.
The verification is the cleanup's final read under its per-user lock. A packaged
Windows start exits when it reads the cleanup marker and finds byte zero locked
on the same handle. An inconclusive probe allows startup. A writer that does not
honor the lock, or a launch after cleanup exits and before the executable is
removed, can leave or recreate a value. Cleanup exit 2 reports an unattributable
quarantine entry left untouched. Uninstall continues.
See the [toast lifecycle design](../architecture/all-profile-windows-toast-lifecycle-adr.md)
for the ownership boundary and migration and rollback outline.

Keep the all-profile cleanup gate open for signed candidates and unsigned
exceptions. Record the limitation in the release evidence and withhold any claim
of all-profile cleanup until the following checks pass on the release candidate:

- [ ] Document the supported migration and rollback for the candidate and record
      the package identity, actual cleanup account, profile session states, and
      results.
- [ ] For both a clean per-machine install and a supported migration from an
      existing install, run genuine uninstall with the second user signed in
      and again from a fresh fixture with that user signed out. Start from the
      initiating standard user's session and supply a distinct administrator's
      credentials. In every run, capture both users' owned shortcuts and
      registration values before uninstall and verify their absence after
      uninstall before either user relaunches Ave. Empty registry keys may
      remain after the owned values are removed. Capture before and after
      evidence that foreign shortcuts, registry values, and subkeys are unchanged.
- [ ] In a separate updater run, capture the shortcut and registration values in
      both profiles before updater uninstall and again after it completes,
      before either profile relaunches Ave. Prevent automatic relaunch or capture
      the post-uninstall state before it occurs. Verify both artifacts survived
      unchanged in each profile, then verify toast activation for both users.

## Release rehearsal

- [ ] Obtain owner approval for the hosted rehearsal and run **Build Installers**
      on protected `main` with `release-rehearsal`, a higher stable candidate
      version, and `skip_code_sign=true`.
- [ ] Review the exact base SHA, version patch digest, generated schema check,
      PR text, and tag and release collision results in `ave-rehearsal-patch`.
- [ ] Confirm Windows ZIP and hosted silent NSIS checks, Linux x64 DEB and
      AppImage launch checks, and macOS arm64 launch from the DMG. Keep any
      macOS readiness failure red and retain the launch diagnostics for the
      distribution-profile decision.
- [ ] Confirm the three passing receipts match the platform manifests. Inspect
      the 13-asset draft, ten immutable puts, seven alias copies, and three feed
      puts, with the transformed macOS feed, in `ave-rehearsal-publication-plan`.
- [ ] Confirm the aggregate passes and both publishers, the dev jobs, and the
      ordinary installer matrix show `skipped`.

## Smoke-Test Checklist

Perform on each platform artifact before uploading:

- [ ] App launches to the splash screen and transitions to the main window
- [ ] Settings -> API key entry -> one chat turn succeeds
- [ ] Local Indexer, Meeting, and the mail & calendar extension are listed in Settings -> Plugins
- [ ] Auto-update settings toggle works (default ON) in Settings -> General
- [ ] Crash reporting OFF -> dumps are stored only in `~/.ave/crash-dumps/`
- [ ] Crash reporting ON + URL configured -> test crash attempts upload
- [ ] Telemetry default OFF -> after several chat turns, `endpoint` receives zero requests
- [ ] Telemetry ON -> daily batch POST is observed and verified to contain no PII
- [ ] Offline startup -> app boots normally and auto-update fails quietly

## After publishing

- [ ] Run Web Deploy and check the new version on the website ([steps](../development/release-process.md#show-the-release-on-the-website)).

## Rollback Procedure

1. If a blocker is found in the new version, immediately move the GitHub Release back to `draft`
2. Restore the three `latest*.yml` feed files on R2 to the previous version so auto-update does not receive the just-published build ([R2 Release Channel — Rollback](../guides/release-r2.md#rollback))
3. Announce in Slack `#ave-release` and triage Sentry issues
4. Fix from `hotfix/v<version>`, bump patch, and re-release

## Version Pinning Policy

- Electron: pin the major version (`^`) and periodically bump security patches.
- electron-updater / electron-builder: pin minor, allow automatic patch updates (`~`).
- Native deps (`better-sqlite3`, `node-pty`): both are N-API (ABI-stable) and ship per-platform prebuilds, so no `electron-rebuild` runs in `postinstall`. Each module's own loader picks the binding (better-sqlite3 `lib/binding.js`, node-pty `lib/utils.js`), and `scripts/electron-after-pack.cjs` asserts the packaged artifact at that same resolved path. A failing load means the prebuild is missing/corrupt — reinstall (`bun install --force`), do not rebuild.
- Python runtime: pin shared envs by host-managed Python plugin lockfile content plus OS/arch. For every release, review the active plugin lockfile diff and packaged asset boundary (include uv, exclude venv/wheelhouse/model cache).

## Direct local publishing (not the public release path)

Do not use `npx electron-builder --publish=always` for a public release. It
bypasses the three-OS workflow, SHA pinning, atomic asset assembly, and draft
verification. Public releases use the tag-triggered
**Build Installers** workflow and are published only after its draft has passed
the checks above.
