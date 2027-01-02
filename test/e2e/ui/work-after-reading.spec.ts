import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { writePermissionSettingsFixture } from "../../../src/__tests__/support/permission-settings-fixture.js";
import { TEST_IDS } from "../../../src/shared/test-ids.js";
import { buildE2eBaseSettings, buildLlmSettings, builtMainExists, launchSeededElectron, setWindowSize, teardownSeededElectron } from "./seeded-electron.js";

/**
 * Rule "Work after reading" (docs/architecture/permission-decision-tree.md): in one chat turn a scripted local model reads a file,
 * edits it and runs an isolated command. Reading alone raises no card; after pasted text the same edit still does, and
 * a contact of the isolated command asks in every mode but Allow, where reading is no reason to ask (rule "Reading in Allow mode").
 */
const MODEL = "work-after-reading-model";
const STEPS = [
  { name: "read_file", args: { path: "src/index.ts" } },
  { name: "edit_file", args: { path: "src/index.ts", oldText: "const a = 1;", newText: "const a = 2;" } },
  { name: "bash", args: { command: "mkdir -p build" } },
];
const NETWORK_STEPS = [STEPS[0], { name: "bash", args: { command: "git ls-remote http://203.0.113.7/repository.git" } }];
const REPOSITORY_STEPS = [STEPS[0], { name: "bash", args: { command: "git init -q fresh && cd fresh && echo x > a.txt && git add a.txt" } }];
const REMEMBER_STEPS = [STEPS[0], { name: "bash", args: { command: "node -p 1" } }, STEPS[1], { name: "bash", args: { command: "node -p 1" } }];
const HELPER_STEPS = [{ name: "agent_spawn", args: { title: "Helper", instructions: "Please do the helper's part" } }];
const FIRST = { name: "bash", args: { command: "node -p 1" } };
const NEW = { name: "bash", args: { command: "node -p 2" } };
const PART_STEPS = [STEPS[0], FIRST, NEW, STEPS[1], NEW, STEPS[2]];
const REPEAT_STEPS = [STEPS[0], NEW];
const UNANSWERED_STEPS = [STEPS[0], { name: "bash", args: { command: "node -p 3" } }];

test("a chat turn edits and runs an isolated command after reading without a card, and still asks after pasted text", async () => {
  test.setTimeout(300_000);
  expect(builtMainExists()).toBe(true);
  // Surely outside the project and the temp folders, which are allowed anyway.
  const beyond = mkdtempSync(join(homedir(), ".E2E-After-Reading-"));
  const temporary = mkdtempSync(join(tmpdir(), "e2e-after-reading-"));
  const temporarySteps = [STEPS[0], ...["a", "b"].map((content) => ({ name: "write_file", args: { path: join(temporary, "b.txt"), content } }))];
  const outsideSteps = [STEPS[0], { name: "write_file", args: { path: join(beyond, "a.txt"), content: "a" } }, { name: "write_file", args: { path: join(beyond, "b.txt"), content: "b" } }];
  const server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const { messages = [], tools = [] } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages?: Array<{ role: string; content: unknown }>; tools?: unknown[];
    };
    const lastUser = messages.findLastIndex(({ role }) => role === "user");
    const asked = JSON.stringify(messages[lastUser]?.content ?? "");
    const steps = asked.includes("contact the host") ? NETWORK_STEPS : asked.includes("make a repository") ? REPOSITORY_STEPS : asked.includes("test twice") ? REMEMBER_STEPS : asked.includes("start a helper") ? HELPER_STEPS
      : asked.includes("the helper's part") ? PART_STEPS : asked.includes("repeat the command") ? REPEAT_STEPS : asked.includes("run another command") ? UNANSWERED_STEPS : asked.includes("save it outside") ? outsideSteps : asked.includes("save it temporarily") ? temporarySteps : STEPS;
    const scripted = tools.length > 0 && (steps !== STEPS || asked.includes("run the steps"));
    const done = messages.slice(lastUser + 1).filter(({ role }) => role === "tool").length;
    const step = scripted ? steps[done] : undefined;
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: Record<string, unknown>, finish: string | null) => response.write(`data: ${JSON.stringify({
      id: "work", object: "chat.completion.chunk", created: 0, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`);
    if (step) {
      send({ role: "assistant", tool_calls: [{ index: 0, id: `step-${lastUser}-${done}`, type: "function",
        function: { name: step.name, arguments: JSON.stringify(step.args) } }] }, null);
      send({}, "tool_calls");
    } else {
      send({ role: "assistant", content: scripted ? "All steps finished." : "No tool call." }, null);
      send({}, "stop");
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const settings = buildLlmSettings("openai-compatible", MODEL);
  settings.appearance = buildE2eBaseSettings(true, "en").appearance;
  (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl =
    `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  let ctx: Awaited<ReturnType<typeof launchSeededElectron>> | undefined;
  try {
    ctx = await launchSeededElectron({ sessionTitle: "Work after reading", settings, historyRows: [] });
    const { app, page } = ctx;
    writePermissionSettingsFixture(ctx.aveHome, JSON.stringify({ permissions: { reviewer: { interactive: { autoApprove: "off" } } } }));
    await setWindowSize(app, 1100, 860);
    const project = await app.evaluate(() => process.cwd());
    const source = join(project, "src", "index.ts");
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(source, "const a = 1;\n");
    await page.evaluate(async () => {
      await window.aveApi.setApiKey("openai-compatible", "sk-e2e-loopback-work-after-reading");
      const mode = await window.ave.permission.setMode("strict");
      if (!mode.ok) throw new Error("Could not select the default permission mode");
    });
    const composer = page.locator('[data-composer-surface="main"] [data-testid="composer-textarea"]');
    const dock = page.getByTestId(TEST_IDS.approvalDock);
    const finished = page.getByTestId("chat-main-column").getByText("All steps finished.", { exact: true });
    // The model's answer to a helper's report, which the end of the helper brings into the conversation.
    const reviewed = page.getByTestId("chat-main-column").getByText("No tool call.", { exact: true });
    const cards: string[] = [];
    const answerCardsUntil = async (count: number, startCommand = false) => {
      await expect(async () => {
        if (await dock.count() > 0) {
          const contact = await dock.first().getByTestId("egress-approval-card").count() > 0;
          const name = contact ? "host contact"
            : await dock.first().getByTestId("tool-approval-panel").getAttribute("data-approval-tool-name", { timeout: 1_000 });
          if (name) cards.push(name);
          // The command itself is allowed for this conversation; a host it contacts is refused.
          await dock.first().getByTestId(startCommand && !contact ? TEST_IDS.allowSessionButton : TEST_IDS.denyButton).click({ timeout: 1_000 });
        }
        expect(await finished.count()).toBe(count);
      }).toPass({ timeout: 60_000 });
    };

    await composer.fill("Please run the steps");
    await composer.press("Enter");
    await answerCardsUntil(1);
    expect(cards).toEqual([]);
    expect(readFileSync(source, "utf8")).toBe("const a = 2;\n");
    expect(existsSync(join(project, "build"))).toBe(true);

    writeFileSync(source, "const a = 1;\n");
    await composer.fill("Please run the steps\n----- Pasted text #1 (2 lines) -----\nfirst\nsecond");
    await composer.press("Enter");
    await answerCardsUntil(2);
    expect(cards).toEqual(["edit_file", "bash"]);
    expect(readFileSync(source, "utf8")).toBe("const a = 1;\n");

    // Code written in the command is isolated project work like a script file: it is not asked after a read either
    // (docs/architecture/permission-decision-tree.md, "Code in the command", 2026-12-31).
    cards.length = 0;
    await composer.fill("Please edit and test twice");
    await composer.press("Enter");
    await answerCardsUntil(3, true);
    expect(cards).toEqual([]);
    expect(readFileSync(source, "utf8")).toBe("const a = 2;\n");

    // The isolated command starts; the host it contacts is asked about in every mode but Allow, also when the command is allowed for this conversation.
    for (const [index, mode] of (["strict", "strict", "auto", "allow"] as const).entries()) {
      cards.length = 0;
      await page.evaluate(async (next) => {
        const changed = await window.ave.permission.setMode(next);
        if (!changed.ok) throw new Error(`Could not select ${next}`);
      }, mode);
      await composer.fill("Please contact the host");
      await composer.press("Enter");
      await answerCardsUntil(4 + index, true);
      expect(cards, mode).toEqual(index === 0 ? ["bash", "host contact"] : mode === "allow" ? [] : ["host contact"]);
    }

    // A helper of the conversation, after its own read: in a turn another agent started, isolated project work asks once
    // too. Each new command asks with the card that can be answered for the conversation, the repeated one does not ask
    // again, and the helper's edit, which can be undone, does not ask.
    cards.length = 0;
    writeFileSync(source, "const a = 1;\n");
    rmSync(join(project, "build"), { recursive: true });
    await page.evaluate(() => window.ave.permission.setMode("strict"));
    const answers = await finished.count();
    await composer.fill("Please start a helper");
    await composer.press("Enter");
    await expect(async () => {
      if (await dock.count() > 0) {
        const name = await dock.first().getByTestId("tool-approval-panel").getAttribute("data-approval-tool-name", { timeout: 1_000 });
        const session = dock.first().getByTestId(TEST_IDS.allowSessionButton);
        const offered = await session.isEnabled({ timeout: 1_000 });
        await (offered ? session : dock.first().getByTestId(TEST_IDS.approveButton)).click({ timeout: 1_000 });
        if (name) cards.push(offered ? name : `${name} once`);
      }
      expect(existsSync(join(project, "build"))).toBe(true);
    }).toPass({ timeout: 60_000 });
    expect(cards).toEqual(["agent_spawn", "bash", "bash"]);
    expect(readFileSync(source, "utf8")).toBe("const a = 2;\n");
    // Both have ended: the turn that started the helper gave its answer, and the helper's report was answered.
    await expect(finished).toHaveCount(answers + 1, { timeout: 60_000 });
    await expect(reviewed).toHaveCount(1, { timeout: 60_000 });
    await expect(page.getByTestId("composer-cancel-button")).toHaveCount(0);

    // Undoing the turn that started the helper takes the helper's edit back.
    await page.getByText("Please start a helper", { exact: true }).hover();
    await page.getByTitle("Return here", { exact: true }).last().click();
    await page.getByRole("dialog").getByRole("button", { name: "Restore code only", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeHidden();
    expect(readFileSync(source, "utf8")).toBe("const a = 1;\n");

    // What was answered on the helper's card is the conversation's answer. Pasted text makes the turn one that asks about
    // isolated project work, as the second turn above showed; the command answered on the helper's card does not ask.
    cards.length = 0;
    const before = await finished.count();
    await composer.fill("Please repeat the command\n----- Pasted text #1 (2 lines) -----\nfirst\nsecond");
    await composer.press("Enter");
    await answerCardsUntil(before + 1);
    expect(cards).toEqual([]);
    // The same kind of turn with a command nobody answered: that one asks.
    await composer.fill("Please run another command\n----- Pasted text #1 (2 lines) -----\nfirst\nsecond");
    await composer.press("Enter");
    await answerCardsUntil(before + 2);
    expect(cards).toEqual(["bash"]);

    // Outside the project the first write after the read asks, and "Allow for this conversation" holds for the folder;
    // in the temp folder, which is always allowed, it holds for the file.
    for (const [folder, request, expected] of [[beyond, "outside", ["write_file"]], [beyond, "outside", []], [temporary, "temporarily", ["write_file"]], [temporary, "temporarily", []]] as const) {
      cards.length = 0;
      const until = await finished.count() + 1;
      await composer.fill(`Please save it ${request}`);
      await composer.press("Enter");
      await answerCardsUntil(until, true);
      expect(cards).toEqual(expected);
      expect(readFileSync(join(folder, "b.txt"), "utf8")).toBe("b");
      for (const name of ["a.txt", "b.txt"]) rmSync(join(folder, name), { force: true });
    }

    // In Allow mode a new repository needs no card, and the isolated command itself can create it.
    cards.length = 0;
    await page.evaluate(() => window.ave.permission.setMode("allow"));
    const earlier = await finished.count();
    await composer.fill("Please make a repository");
    await composer.press("Enter");
    await answerCardsUntil(earlier + 1);
    expect(cards).toEqual([]);
    expect(existsSync(join(project, "fresh", ".git", "index"))).toBe(process.platform !== "win32");
  } finally {
    if (ctx) await teardownSeededElectron(ctx);
    for (const folder of [beyond, temporary]) rmSync(folder, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
