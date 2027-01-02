import fs from "node:fs";
import path from "node:path";
import { test, expect } from "./fixtures.js";
import { openInlineSettings } from "./inline-settings.js";

test("the hook review shows what a hook does and what changed, never a hash, and refuses an answer to other content", async ({ app, mainWindow, tempHome, t }, testInfo) => {
  const hooksDir = path.join(tempHome, ".config", "ave", "hooks");
  fs.mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
  const hookPath = path.join(hooksDir, "pre-review.sh");
  fs.writeFileSync(hookPath, "#!/bin/sh\nexit 0\n", { mode: 0o700 });

  const page = await openInlineSettings(app, mainWindow, "permissions");
  const panel = page.getByTestId("hook-trust-review");
  const row = panel.getByTestId("hook-trust-row").filter({ hasText: "pre-review.sh" });
  await expect(row).toBeVisible();
  await expect(row.getByTestId("hook-trust-state")).toHaveText(t("permissionsTab.hookStateNew"));
  await expect(row).toContainText(t("hookEvent.pre"));
  await expect(row).toContainText(t("permissionsTab.hookSourceUser"));
  await expect(row.getByTestId("hook-trust-accept")).toHaveText(t("permissionsTab.hookReviewTrust"));

  // The answer carries the content the person looked at: the file changed meanwhile, so nothing is accepted.
  fs.appendFileSync(hookPath, "# changed while the person was looking\n");
  await row.getByTestId("hook-trust-accept").click();
  await expect(panel.getByRole("alert")).toHaveText(t("permissionsTab.hookReviewStale"));
  await expect(row.getByTestId("hook-trust-state")).toHaveText(t("permissionsTab.hookStateNew"));

  await row.getByTestId("hook-trust-accept").click();
  await expect(row.getByTestId("hook-trust-state")).toHaveText(t("permissionsTab.hookStateTrusted"));
  const lock = JSON.parse(fs.readFileSync(path.join(hooksDir, ".lockfile.json"), "utf8")) as {
    hooks: Array<{ fileName: string; sha256: string }>;
  };
  const trusted = lock.hooks.find((hook) => hook.fileName === "pre-review.sh");
  if (!trusted) throw new Error("Reviewed hook must be recorded in the lockfile");
  expect(trusted.sha256).toMatch(/^[a-f0-9]{64}$/);

  // The hook changes after it was accepted: the row says so and shows the changed line, with one button to use it again.
  fs.appendFileSync(hookPath, "echo checked >&2\n");
  await panel.getByRole("button", { name: t("permissionsTab.refreshButton") }).click();
  await expect(row.getByTestId("hook-trust-state")).toHaveText(t("permissionsTab.hookStateChanged"));
  await expect(row.getByTestId("hook-trust-changed")).toContainText(t("permissionsTab.hookChangedBlocks"));
  const change = row.getByTestId("hook-change");
  await expect(change).toHaveAttribute("data-compared", "true");
  await expect(change.getByTestId("hook-change-file")).toHaveAttribute("data-added", "1");
  await expect(change.getByTestId("hook-change-file")).toHaveAttribute("data-removed", "0");
  await expect(change).toContainText("echo checked >&2");
  // No hash on the screen in any state.
  expect(await panel.innerText()).not.toMatch(/[a-f0-9]{32,}|SHA/iu);
  const changedPath = testInfo.outputPath("hook-review-changed.png");
  await panel.screenshot({ path: changedPath });
  await testInfo.attach("hook-review-changed", { path: changedPath, contentType: "image/png" });

  await row.getByTestId("hook-trust-accept").click();
  await expect(row.getByTestId("hook-trust-state")).toHaveText(t("permissionsTab.hookStateTrusted"));
  await expect(row.getByTestId("hook-trust-changed")).toHaveCount(0);

  await row.getByTestId("hook-trust-disable").click();
  await expect(row.getByTestId("hook-trust-state")).toContainText(t("permissionsTab.hookStateDisabled"));
  expect(fs.existsSync(hookPath)).toBe(false);
  expect(fs.existsSync(path.join(hooksDir, ".disabled", "pre-review.sh"))).toBe(true);
  expect(await panel.innerText()).not.toMatch(/[a-f0-9]{32,}|SHA/iu);
  const screenshotPath = testInfo.outputPath("hook-trust-review.png");
  await panel.screenshot({ path: screenshotPath });
  await testInfo.attach("hook-trust-review", { path: screenshotPath, contentType: "image/png" });
});
