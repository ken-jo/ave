# All-Profile Windows Toast Artifact Lifecycle (per-machine installs)

Status: Proposed

This ADR records the unpackaged release limit and the supported package
identity design. Adoption is subject to the existing release packaging decision.

## What This Page Owns

This page owns the decision for how Ave toast/notification artifacts
(per-user Start Menu shortcut + per-user toast-activator CLSID) are created and
removed across ALL Windows profiles for a per-machine (perMachine NSIS) install.
It is the first review surface for that decision. Source files and tests are
authoritative when this prose and the implementation disagree.

## Problem

Ave ships a per-machine NSIS installer. `build.nsis` in `package.json` sets
`oneClick` and `perMachine` to `true`, and `customInstall` in
`build/installer.nsh` registers the protocol in HKLM. Application files go
under Program Files, while toast notification artifacts belong to each user:

- On first launch, the main process pins a product-owned identity and toast
  activator CLSID: `app.setAppUserModelId("ai.agent-connector.ave")` and, on Windows,
  `app.setToastActivatorCLSID(WINDOWS_TOAST_ACTIVATOR_CLSID)` where the CLSID is
  `{62FD3EFB-B3D2-4235-9402-6979F52C0286}`
  (`runEarlyBootEnv` in `src/main/early-boot-env.ts`). In development runs, Ave
  uses `ai.agent-connector.ave.dev` and a distinct CLSID, so on a clean machine a
  development run never re-points the installed app's activator at a bare
  `electron.exe`. Electron reuses the CLSID stored in an existing
  `Programs\Electron.lnk` over the one the app sets, so a machine where an
  earlier dev run already wrote that shortcut with the product CLSID would keep
  the hijack. Before setting the dev CLSID, a development run removes that
  shortcut only when it carries the product CLSID, and stops with an error when
  it cannot read or remove it rather than adopting the product CLSID.
- A packaged start with another `AVE_HOME` or with `--user-data-dir` never
  creates the notification presenter (`src/main/isolated-start.ts`,
  `src/boot/desktop-host-runtime.ts`) and runs with `--disable-notifications`,
  so it provisions neither artifact. A separate CLSID would not help: Electron
  reuses the CLSID stored in `Programs\Ave.lnk` and rewrites that shortcut to
  the running executable.
- The unpackaged runtime provisions two per-user artifacts the first time a
  notification presenter initializes, for EACH Windows user who runs the app:
  1. a Start Menu shortcut in that user's Programs known folder
     (`Environment.SpecialFolder.Programs`), carrying the AppUserModelID and the
     ToastActivatorCLSID (see `programs` in
     `native/windows-path-kind/src/notification/production.rs`);
  2. a per-user COM activator registration under
     `HKCU\Software\Classes\CLSID\{clsid}\LocalServer32` with root default
     `Electron Notification Activator`, `CustomActivator` DWord = 1, and
     `LocalServer32` default pointing at the installed executable
     (see `read_slots`, `owned` and `remove_owned` in
     `native/windows-path-kind/src/notification/registry.rs`).

**Release limit — per-profile toast registration.** An unpackaged NSIS build
always writes HKCU per user who runs Ave, so uninstall can only clean the
current user's entries. When the notification presenter initializes, the
unpackaged branch runs
`if (!is_packaged) { EnsureShortcut(); EnsureCLSIDRegistry(); }`.
[v45.3.4 `shell/browser/notifications/win/windows_toast_activator.cc:310–321`](https://github.com/electron/electron/blob/v45.3.4/shell/browser/notifications/win/windows_toast_activator.cc#L310-L321)

In `build/installer.nsh`, `customUnInstall` dispatches
`un.aveCleanupCurrentUserNotificationArtifacts`. Under normal alternate-admin
UAC, `UAC_AsUser_Call` runs cleanup in the retained outer user process.
`build/uninstall-windows-notification-artifacts.ps1` verifies and starts the
bundled `ave-notification-cleanup.exe`, which scopes cleanup to that user's
Programs folder and `HKEY_CURRENT_USER` (`programs` and the registry root in
`native/windows-path-kind/src/notification/production.rs`).

Result: if user A installs and runs the app and user B also runs it, both
profiles get a shortcut + HKCU CLSID. A genuine uninstall performed by A removes
only A's pair. B's shortcut and HKCU CLSID survive as orphaned residue.

## Current behavior evidence (what the code actually does)

Two points sharpen the picture beyond the issue text:

- The cleanup is provably ownership-scoped, not a broad delete. It fails closed
  and preserves anything that is not byte-exact Ave: a same-target
  partial-owned shortcut is classified `foreign-preserved` and survives
  byte-for-byte. See `ownership_mismatches` in
  `native/windows-path-kind/src/notification/shortcut.rs` and the
  `preserves_inexact_and_foreign_shortcuts` case in
  `native/windows-path-kind/src/notification/tests.rs`.
  The sections below describe how cleanup coordinates with the product writer,
  deletes, and recovers.
- `customUnInstall` and `customRemoveFiles` in `build/installer.nsh` distinguish
  genuine uninstall from updater uninstall with the compile-time `${isUpdated}`
  check and an explicit `--updated` GetOptions probe. Notification cleanup runs
  on the genuine path after those checks. Apply the same guards to all-profile
  cleanup to preserve activation during updates.
- The single-user smoke in `scripts/smoke-windows-nsis-installer.mjs` installs
  with `/allusers`, verifies exact protocol and owned-shortcut provenance,
  and plants a foreign toast server default on disposable hosted Windows
  runners. Each owner token must exit 1 with the install and seeded data intact,
  then exit 0 with the same arguments and fixtures after restoration.
  The smoke waits on a temporary uninstaller copy with a final unquoted `_?=`
  argument and checks `assertRuntimeNotificationArtifactsRemoved` after exit 0.
  Second-profile coverage requires the two-user acceptance gate.

## Cleanup coordination model

One per-user lock replaces repeated scans.

- **Who can write.** The product runtime is the only Ave writer of the two
  artifacts, and only while an Ave process of that user runs.
- **Lock.** `ave-notification-cleanup.exe` (`acquire_lock` in
  `native/windows-path-kind/src/notification/files.rs`) holds the file
  `.ave-notification-cleanup.lock` in the user's roaming application data folder
  for its whole run. It creates the file exclusively by name, locks byte zero,
  and writes the protocol marker after that byte. The creating handle owns
  deletion on close. An occupied path fails acquisition and its entry stays
  untouched.
- **Product side.** A packaged Windows start probes the lock in
  `runEarlyBootEnv` (`isWindowsNotificationCleanupInProgress` in
  `src/main/windows-notification-cleanup-lock.ts`) before setting the toast
  activator CLSID. It exits only after reading the exact cleanup marker and
  getting the Windows busy result when reading byte zero on that same handle.
  An inconclusive probe allows startup. A descriptor close error leaves the
  probe's decision unchanged.
- **Ordering.** Cleanup publishes the marker and then runs
  `assert_stopped` once. An Ave process that already existed fails cleanup
  before artifact mutation. A later Ave process whose probe confirms the held
  lock exits before a notification presenter can provision.
- **Deletion.** `remove_owned` deletes values only and keeps
  keys. `still_owned` rereads each slot's type and data
  immediately before its delete. A slot that no longer matches
  `owned` is preserved and cleanup fails. Any exact typed
  slot at the pinned product CLSID is removable without a shortcut. A legacy
  CLSID named by an exact owned shortcut always requires the complete tuple.
  A foreign occupant of one of the three slots beside an owned slot fails the
  cleanup for as long as it stays.
- **Final read.** `confirm_absent` reads every candidate
  CLSID in every registry view once, under the lock, before any quarantined
  shortcut is deleted.
- **Quarantine.** The verified shortcut is renamed to
  `.<name>.ave-uninstall-<id>.lnk` and deleted only after the final read. The
  final shortcut check denies writes and replacement while reading the shell
  properties. The deletion handle checks the same file identity and contents
  before marking that handle for deletion. On a failure before the first
  registry delete attempt, cleanup makes a best-effort move of the shortcut
  it parked during that run back to the original path. Parking records the
  file identity and digest from an ownership-checked handle. Restoration
  compares both on the handle it will rename. A missing or unverifiable
  source or a reoccupied destination is reported as a restoration failure.
  After a registry delete has been attempted, cleanup skips
  restoration, including when the first delete fails. The next cleanup lists
  parked entries with `collect_quarantine` and re-verifies each through
  `owned_clsid`. An exact owned entry is resumed in place. Its
  CLSID becomes a candidate and the entry is deleted after the final read,
  even when the original path is occupied again. Any non-regular, unreadable,
  or inexact entry is left untouched and reported as `foreign-preserved` /
  `shortcut-quarantine`.
- **Exit codes.** 0: everything attributable is verified removed. 2: the same,
  and at least one unattributable quarantine entry was left untouched;
  `customUnInstall` prints a notice and continues. 1: any failure;
  `customUnInstall` aborts.

Residual limits:

- A writer that does not honor the lock is not excluded: another program, an
  Ave build older than the probe, or an Ave process whose image name differs
  from the installed executable's. The registry has no compare-and-delete, so a
  value written between the reread in `still_owned` and the
  delete is removed, and a value written after the final read of its slot is
  not seen. `verified-absent` reports the final read under the lock, nothing
  later.
- The lock ends when cleanup exits. A launch after that and before the
  installer removes the executable can provision again. The installer's
  running-application check runs before cleanup, so nothing excludes that
  launch.
- An unattributable quarantine entry can be an owned shortcut that could not
  be read. The legacy CLSID values it names then stay.
- An interrupted legacy deletion that leaves an incomplete tuple also leaves
  its parked shortcut. Retrying cleanup preserves that tuple and returns 1
  while it remains incomplete.
- If a startup probe cannot establish the lock state due to an I/O failure,
  startup proceeds. Cleanup coordination then depends on the existing process
  check seeing that start.

## Hard constraints

Any accepted design MUST satisfy all of the following:

1. No arbitrary enumeration or deletion across other users' profile hives. We
   must not load foreign `NTUSER.DAT` hives and sweep them, nor delete by
   guessing per-user paths. (This is the core reason the naive "just clean every
   profile" approach is rejected.)
2. Never touch foreign (non-Ave) values or files. The exact-ownership contract
   requires a byte-exact match on shortcut target, working dir, empty args,
   description, AUMID, and valid toast CLSID, plus exact type/data on the CLSID keys
   (`ownership_mismatches` in `native/windows-path-kind/src/notification/shortcut.rs`
   and `owned` in `native/windows-path-kind/src/notification/registry.rs`).
3. Must work for a standard-user uninstall performed with alternate admin
   credentials - the common enterprise case. The current design already handles
   this by splitting elevated machine actions from the outer-user notification
   cleanup (`customUnInstall` in `build/installer.nsh`). An all-profile design
   must account for residue owned by users other than the one uninstalling.
4. macOS and Linux runtime and packaging paths untouched
   (`build/installer.nsh` is Windows-only; the CLSID write is guarded by
   `process.platform === "win32"` in `runEarlyBootEnv` in
   `src/main/early-boot-env.ts`).
5. Must NOT regress the merged updater-path preservation. Both `${isUpdated}`
   and the explicit `--updated` guard must continue to short-circuit BEFORE any
   notification/CLSID teardown (`customUnInstall` in `build/installer.nsh`).
6. Must NOT regress the shipped invoking-user cleanup. All-profile
   coverage is additive; the exact invoking-user delete/reinstall path stays
   green.
7. Keep install and uninstall usable when cosmetic residue in a foreign profile
   lacks enough evidence for safe cleanup. For an example of recoverable
   provisioning failures, see `customInstall` in `build/installer.nsh`.

## Candidate designs

### Option A - Machine-owned toast registration

An all-users Start Menu shortcut and an HKLM activator entry would add a
machine-wide registration. The unpackaged runtime would still provision the
shortcut and HKCU registration for each user. The AUMID and CLSID setters
select identifiers only, so machine-wide entries alone leave the release limit
in place.

### MSIX/AppX package identity with external location

A signed package with external location gives the NSIS-installed executable
Windows package identity. The runtime skips both per-user provisioning calls
and still registers the activator class for runtime COM activation. Embed the
matching identity in the executable manifest and declare the fixed toast
activator GUID in both the COM server and toast activation extensions of the
package manifest. NSIS stages the signed package against the installed
executable's directory and provisions it for all users. Preserve package
registration across updates and remove it for all users on genuine uninstall.
This route requires a trusted package signature and Windows build 19041 or
later.
[External-location package deployment](https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/grant-identity-to-nonpackaged-apps#per-machine-packagemanager)
[Toast manifest extensions](https://learn.microsoft.com/en-us/windows/apps/develop/notifications/app-notifications/app-notifications-quickstart#update-the-app-package-manifest-file)

## Decision

Keep the per-profile toast registration limit for the current unpackaged NSIS
release. Its genuine-uninstall cleanup remains scoped to the current user.
Package identity with external location is the supported fix for the two
runtime-created artifacts. Adoption belongs to the existing
[MSIX/AppX packaging decision](../references/production-release-checklist.md#msixappx-packaging-decision),
which owns signing, updating, and distribution requirements.

## Migration and rollback outline

The packaging decision must account for legacy artifacts. Package identity
prevents new runtime-created pairs. Existing pairs need exact-ownership cleanup
from within each affected profile. Package teardown on genuine uninstall must
respect the existing `${isUpdated}` and `--updated` guards
(`customUnInstall` and `customRemoveFiles` in `build/installer.nsh`).

Rollback to an unpackaged build must remove the identity package and restore
the unpackaged executable and updater path. The per-profile release limit then
applies again. Release-level rollback follows the
[existing procedure](../references/production-release-checklist.md#rollback-procedure).

## Acceptance mapping

Use the existing [all-profile toast cleanup gate](../references/production-release-checklist.md#all-profile-toast-cleanup)
to verify clean installation, migration, genuine uninstall, and updater
preservation with two Windows users. For a candidate with package identity,
verify identity and warm and cold toast activation in both profiles, including
after updater relaunch. Verify that genuine uninstall removes the package
registration for both users and that foreign artifacts survive unchanged.

## Implementation Anchors

- `build/installer.nsh` (`customUnInstall`, `un.aveCleanupCurrentUserNotificationArtifacts`, updater guards)
- `build/uninstall-windows-notification-artifacts.ps1` (pinned launcher for the cleanup executable)
- `native/windows-path-kind/src/notification/` (exact-ownership cleanup contract)
- `src/main/early-boot-env.ts` (AUMID and pinned toast CLSID in `runEarlyBootEnv`)
- `src/main/windows-notification-cleanup-lock.ts` (startup probe of the cleanup lock)
- `scripts/smoke-windows-nsis-installer.mjs` (single-user smoke)
- `test/scripts/smoke-windows-nsis-installer.test.ts` (smoke contract coverage)
- [MSIX/AppX packaging decision](../references/production-release-checklist.md#msixappx-packaging-decision)

## Related Entry Points

- [Architecture](./README.md)
- [Production Release Checklist](../references/production-release-checklist.md)
