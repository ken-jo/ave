import { expect, test, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import { deferred } from "../../../src/__tests__/support/deferred.js";
import { TEST_IDS } from "../../../src/shared/test-ids.js";
import { closeInlineSettings, openInlineSettings } from "./inline-settings.js";
import { withPageWindow } from "./renderer-events.js";
import { startScriptedModel, type ScriptedStep } from "./scripted-model.js";
import {
  buildE2eBaseSettings,
  buildIsolatedElectronEnv,
  buildLlmSettings,
  launchElectron,
  launchSeededElectron,
  MAIN_ENTRY,
  quitElectron,
  setWindowSize,
  teardownSeededElectron,
  type SeededElectronContext,
} from "./seeded-electron.js";

const SESSION_TITLE = "Isolated background blocks";
const SECRET_VALUE = "E2eFixtureSecretForBackgroundOutput";
const START_OUTPUT = "isolated-stream-start";
const END_OUTPUT = "isolated-stream-end";

const LOCAL_SERVER_SCRIPT = String.raw`
use Socket;
use Errno qw(EPERM EACCES);
$| = 1;
socket(my $server, AF_INET, SOCK_STREAM, 0) or die "socket: $!";
unless (bind($server, sockaddr_in(0, INADDR_LOOPBACK))) {
  die "bind: $!" unless $! == EPERM || $! == EACCES;
  print "bind denied\n";
  exit 1;
}
listen($server, 1) or die "listen: $!";
my ($port) = sockaddr_in(getsockname($server));
socket(my $client, AF_INET, SOCK_STREAM, 0) or die "client socket: $!";
connect($client, sockaddr_in($port, INADDR_LOOPBACK)) and die "unexpected localhost connection";
die "connect: $!" unless $! == EPERM || $! == EACCES;
print "localhost connect denied; listening on $port\n";
alarm 30;
accept(my $peer, $server) or die "accept: $!";
while (<$peer>) { last if /^\r?\n$/; }
print $peer "HTTP/1.1 200 OK\r\nContent-Length: 13\r\nConnection: close\r\n\r\nfrom-isolated";
`;

function localServerCommand(label: string) {
  return `perl < ./${label}.pl`;
}

function shellStep(command: string, background = true, timeoutSeconds?: number): ScriptedStep {
  return { tool: "bash", args: { command, run_in_background: background, timeoutSeconds } };
}

function hostGet(port: number): Promise<{ status: number | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const request = get({ host: "127.0.0.1", port, path: "/", timeout: 5000 }, (response) => {
      response.setEncoding("utf8");
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, body }));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.on("timeout", () => request.destroy(new Error("Host HTTP probe timed out")));
  });
}

function taskRow(page: Page, label: string) {
  return page.getByRole("list", { name: "Commands", exact: true }).getByRole("listitem").filter({
    has: page.locator("code").filter({ hasText: label }),
  });
}

async function openCommands(page: Page) {
  const menu = page.getByTestId("composer-shortcuts-button");
  if (await menu.getAttribute("aria-expanded") !== "true") await menu.click();
  const panel = page.getByTestId("composer-shortcuts-popover");
  const commands = panel.getByRole("button", { name: "Commands", exact: true });
  if (await commands.getAttribute("aria-expanded") !== "true") await commands.click();
  return panel;
}

function observedCommand(page: Page, marker: string) {
  return page.getByTestId("terminal-observation-command-row").filter({ hasText: marker });
}

async function waitForCommand(page: Page, marker: string) {
  const approval = page.getByTestId(TEST_IDS.approvalDock).getByTestId(TEST_IDS.approveButton).first();
  const observation = observedCommand(page, marker);
  await expect(approval.or(observation).first()).toBeVisible({ timeout: 20_000 });
  if (await approval.isVisible()) await approval.click();
}

async function checkBackgroundWindow({ app, page }: Pick<SeededElectronContext, "app" | "page">) {
  await setWindowSize(app, 1280, 800, page);
  expect(await withPageWindow(app, page, (window) => window.isFocused())).toBe(false);
}

if (process.platform === "darwin") {
  test("isolated background blocks stream, time out, respect local ports, and recover after quit", async () => {
    test.setTimeout(180_000);
    const timeout = deferred<ScriptedStep>();
    const portsOff = deferred<ScriptedStep>();
    const portsOn = deferred<ScriptedStep>();
    const interrupted = deferred<ScriptedStep>();
    const prompt = "Run the isolated command checks.";
    const model = await startScriptedModel([
      shellStep(`printf '%s\\n' '${START_OUTPUT}'; printf 'Authorization: Bearer %s%s\\n' E2eFixtureSecret ForBackgroundOutput; sleep 16; printf '%s\\n' '${END_OUTPUT}'`),
      timeout.promise,
      portsOff.promise,
      portsOn.promise,
      interrupted.promise,
      { text: "Interrupted command dispatched." },
    ]);
    let context: SeededElectronContext | undefined;
    let restarted: Awaited<ReturnType<typeof launchElectron>> | undefined;
    let restored: Page | undefined;
    try {
      const settings = buildLlmSettings("openai-compatible", model.model);
      settings.appearance = buildE2eBaseSettings(true, "en").appearance;
      (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;
      settings.features = { ...(settings.features as Record<string, unknown>), osToolSandbox: true };
      context = await launchSeededElectron({
        sessionTitle: SESSION_TITLE,
        historyRows: [{ role: "user", content: "Check isolated command blocks." }],
        settings,
        seedApiKey: true,
        prepareHome: (aveHome) => {
          const workspace = join(aveHome, "workspace");
          mkdirSync(workspace, { recursive: true });
          for (const name of ["ports-off-block", "ports-on-block"]) {
            writeFileSync(join(workspace, `${name}.pl`), LOCAL_SERVER_SCRIPT);
          }
        },
      });
      const { app, page, userDataDir, tempHome, aveHome } = context;
      await checkBackgroundWindow(context);
      const snapshot = (name: string) => page.screenshot({
        path: test.info().outputPath(`${name}.png`), animations: "disabled",
      });

      await test.step("stream and mask a contained command in Shell Tasks", async () => {
        const composer = page.locator('[data-composer-surface="main"]').getByTestId("composer-textarea");
        await composer.fill(prompt);
        await composer.press("Enter");
        await waitForCommand(page, START_OUTPUT);
        const panel = await openCommands(page);
        const row = taskRow(page, START_OUTPUT);
        await expect(row.getByRole("status")).toHaveText("Running · Background");
        await expect(row.getByText("Agent (isolated)", { exact: true })).toBeVisible();
        await row.getByText("Output", { exact: true }).click();
        const output = row.locator("pre");
        await expect(output).toContainText(START_OUTPUT);
        await expect(output).toContainText("[REDACTED:TOKEN]");
        await expect(output).not.toContainText(SECRET_VALUE);
        await expect(row.getByRole("status")).toHaveText("Running · Background");
        await snapshot("running-masked");
        await expect(row.getByRole("status")).toHaveText("Finished · Background", { timeout: 25_000 });
        await expect(output).toContainText(END_OUTPUT);
        await panel.press("Escape");
      });

      await test.step("move a foreground command to the background and keep its timeout", async () => {
        timeout.resolve(shellStep("printf '%s\\n' timeout-block; sleep 60", false, 12));
        await waitForCommand(page, "timeout-block");
        const panel = await openCommands(page);
        const row = taskRow(page, "timeout-block");
        await row.getByRole("button", { name: "Run in background", exact: true }).click();
        await expect(row.getByRole("status")).toHaveText("Running · Background");
        await expect(row.getByText("Timed out", { exact: true })).toBeVisible({ timeout: 20_000 });
        await snapshot("timed-out");
        await panel.press("Escape");
      });

      await test.step("toggle local ports and verify inbound-only access", async () => {
        portsOff.resolve(shellStep(localServerCommand("ports-off-block")));
        await waitForCommand(page, "ports-off-block");
        const offRow = observedCommand(page, "ports-off-block");
        await expect(offRow.locator("..").getByTestId("terminal-isolated-identity")).toHaveText("Agent (isolated)");
        await expect(offRow.getByText("Exit 1", { exact: true })).toBeVisible();
        await offRow.locator("summary").click();
        await expect(offRow.getByTestId("terminal-observation-output")).toContainText("bind denied");
        await snapshot("local-ports-off");

        await openInlineSettings(app, page, "permissions");
        const toggle = page.getByRole("switch", { name: "Allow local ports for isolated command blocks" });
        await expect(toggle).not.toBeChecked();
        await toggle.click();
        await expect(toggle).toBeChecked();
        await closeInlineSettings(app, page);

        portsOn.resolve(shellStep(localServerCommand("ports-on-block")));
        await waitForCommand(page, "ports-on-block");
        const onRow = observedCommand(page, "ports-on-block");
        await expect(onRow.locator("..").getByTestId("terminal-isolated-identity")).toHaveText("Agent (isolated)");
        await onRow.locator("summary").click();
        const output = onRow.getByTestId("terminal-observation-output");
        const ready = /localhost connect denied; listening on (\d+)/;
        await expect(output).toContainText(ready);
        await output.scrollIntoViewIfNeeded();
        await expect(output).toBeInViewport();
        await snapshot("local-ports-on");
        const port = Number((await output.textContent())?.match(ready)?.[1]);
        expect(port).toBeGreaterThan(0);
        expect(await hostGet(port)).toEqual({ status: 200, body: "from-isolated" });
        await expect(onRow.getByText("Exit 0", { exact: true })).toBeVisible();
      });

      await test.step("quit during a running block and see the interruption after relaunch", async () => {
        interrupted.resolve(shellStep("printf '%s\\n' interrupted-block; sleep 60"));
        await waitForCommand(page, "interrupted-block");
        await expect(page.getByText("Interrupted command dispatched.", { exact: true })).toBeVisible();
        await openCommands(page);
        await expect(taskRow(page, "interrupted-block").getByRole("status")).toHaveText("Running · Background");
        await snapshot("before-quit");
        await quitElectron(app);

        restarted = await launchElectron({
          args: [MAIN_ENTRY, `--user-data-dir=${userDataDir}`, "--no-sandbox"],
          env: buildIsolatedElectronEnv({
            HOME: tempHome, USERPROFILE: tempHome, AVE_HOME: aveHome,
            AVE_DEV: "1", AVE_MAIN_ENTRY: MAIN_ENTRY,
          }),
        });
        const child = restarted.process();
        child.stdout?.on("data", (data: Buffer) => process.stdout.write(`[electron:restarted:stdout] ${data}`));
        child.stderr?.on("data", (data: Buffer) => process.stderr.write(`[electron:restarted:stderr] ${data}`));
        restored = await restarted.firstWindow();
        await expect(restored.getByTestId("main-toolbar").first()).toBeVisible({ timeout: 60_000 });
        await checkBackgroundWindow({ app: restarted, page: restored });
        await expect(restored.getByText(prompt, { exact: true })).toBeVisible();
        const transcript = restored.getByTestId("chat-transcript-log");
        await transcript.getByRole("button", { name: /^Work complete/ }).click();
        const group = transcript.getByRole("button", { name: /^Tools result/ }).last();
        if (await group.isVisible()) await group.click();
        await transcript.getByTestId("tool-row-header").last().click({ timeout: 10_000 });
        const disposition = transcript.getByText(/interrupted \(app exited\)/i);
        await expect(disposition).toBeVisible();
        await disposition.scrollIntoViewIfNeeded();
        await expect(disposition).toBeInViewport();
        await restored.screenshot({
          path: test.info().outputPath("interrupted-after-relaunch.png"), animations: "disabled",
        });
      });
    } catch (error) {
      if (restored && !restored.isClosed()) {
        await test.info().attach("restored-chat", { body: await restored.locator("body").ariaSnapshot(), contentType: "text/plain" });
      }
      await test.info().attach("scripted-model-tool-results", {
        body: JSON.stringify(model.toolResults(), null, 2), contentType: "application/json",
      });
      throw error;
    } finally {
      try {
        if (restarted) await quitElectron(restarted);
      } finally {
        try {
          if (context) await teardownSeededElectron(context, { terminate: true });
        } finally {
          await model.close();
        }
      }
    }
  });
}
