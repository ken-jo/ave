import { test } from "@playwright/test";

// The runtime-evaluation reason for `git log` on the pinned MXC PowerShell route is unit-tested (powershell-mxc-startup-decisions.test.ts):
// a local build has no MXC container to pin PowerShell startup.
// OWNER-PENDING (P1): MXC grant of a linked worktree's common git directory.
test.fixme("powershell git log in a linked worktree project works", async () => {});
