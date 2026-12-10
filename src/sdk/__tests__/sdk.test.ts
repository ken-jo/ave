/**
 * AveClient facade over the app-control command runner.
 *
 * Asserts the facade (1) runs each typed method as its command-table row, (2) carries its bound origin and caller
 * claim on every request, and (3) throws a typed {@link AveClientError} with the refusal detail. An integration slice
 * wraps a REAL local-api to prove a command flows through the runner to the handler.
 */
import { describe, it, expect, vi } from "vitest";
import {
  createAveClient,
  AveClientError,
} from "../index.js";
import type { AppCommandApi, AppCommandRequest, AppCommandResult } from "../../api/app-command-runner.js";
import { createLocalApi, type LocalApiDeps } from "../../api/local-api.js";
import type { ConversationCommandPort } from "../../main/conversation-command-port.js";
import type { IpcDeps } from "../../ipc/types.js";

function fakeApi(impl: (req: AppCommandRequest) => AppCommandResult): {
  api: AppCommandApi;
  calls: AppCommandRequest[];
} {
  const calls: AppCommandRequest[] = [];
  const api: AppCommandApi = {
    run: vi.fn(async (req: AppCommandRequest) => {
      calls.push(req);
      return impl(req);
    }),
  };
  return { api, calls };
}

describe("AveClient — sendMessage takes text only", () => {
  it("refuses attachments instead of dropping them, at compile time and at run time", async () => {
    const { api, calls } = fakeApi(() => ({ ok: true, data: null }));
    const client = createAveClient(api, "local-api");
    // @ts-expect-error attachments are not part of `conversation send`.
    const sending = client.sendMessage({ input: "with file", attachments: [{ path: "/tmp/a.png" }] });
    await expect(sending).rejects.toThrow(/attachments/);
    expect(calls).toEqual([]);
  });
});

describe("AveClient — command routing + origin propagation", () => {
  it("runs each typed method as its command row with the bound origin", async () => {
    const { api, calls } = fakeApi(() => ({ ok: true, data: null }));
    const client = createAveClient(api, "local-api");

    await client.listSessions({ limit: 5 });
    await client.sendMessage({ input: "hi" });
    await client.listPlugins();
    await client.getPermissionMode();
    await client.getUsageSummary(30);
    await client.getUsageRange({ dateFrom: "2026-01-01", dateTo: "2026-01-31" });

    expect(calls.map((c) => [c.command, c.args])).toEqual([
      ["conversation.list", { limit: 5 }],
      ["conversation.send", { text: "hi" }],
      ["plugin.list", undefined],
      ["permission.mode", undefined],
      ["usage.summary", { days: 30 }],
      ["usage.range", { from: "2026-01-01", to: "2026-01-31" }],
    ]);
    expect(calls.every((c) => c.origin === "local-api")).toBe(true);
  });

  it("carries the 'cli' origin and the caller claim", async () => {
    const { api, calls } = fakeApi(() => ({ ok: true, data: { mode: "default" } }));
    const client = createAveClient(api, "cli", { claimedAgent: "claude-code", via: "cli" });
    expect(client.origin).toBe("cli");
    await client.getPermissionMode();
    expect(calls[0]).toMatchObject({ command: "permission.mode", origin: "cli", caller: { claimedAgent: "claude-code", via: "cli" } });
  });

  it("returns the runner's data on success", async () => {
    const { api } = fakeApi(() => ({ ok: true, data: { mode: "plan" } }));
    await expect(createAveClient(api, "local-api").getPermissionMode()).resolves.toEqual({ mode: "plan" });
  });
});

describe("AveClient — refusals", () => {
  it("throws AveClientError carrying the code, command and where", async () => {
    const { api } = fakeApi(() => ({ ok: false, error: "change-in-app", where: "Open Routines in Ave." }));
    const error = await createAveClient(api, "local-api").run("routine.list").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(AveClientError);
    expect(error).toMatchObject({ code: "change-in-app", command: "routine.list", detail: { where: "Open Routines in Ave." } });
  });

  it("does not carry how a declined card ended", async () => {
    const { api, calls } = fakeApi(() => ({ ok: false, error: "external-mutation-denied", approvalOutcome: "expired" }));
    const error = await createAveClient(api, "cli").setPermissionMode("auto").catch((err: unknown) => err);
    expect(calls[0]).toMatchObject({ command: "permission.set-mode", args: { mode: "auto" } });
    expect(error).toMatchObject({ code: "external-mutation-denied", detail: {} });
    expect((error as { detail: object }).detail).not.toHaveProperty("approvalOutcome");
  });
});

describe("AveClient — integration over a real local-api (cli origin)", () => {
  const conversationCommandPort: ConversationCommandPort = {
    execute: async () => ({ ok: false, error: "not-exercised" }),
  };

  function realDeps(): LocalApiDeps {
    const ipc = {
      conversationLoop: { getSessionId: () => "s", permissionManager: { getMode: () => "acceptEdits" } },
    } as unknown as IpcDeps;
    return { ipc, conversationCommandPort };
  }

  it("flows a public read (permission mode) through cli → dispatcher → handler", async () => {
    const client = createAveClient(createLocalApi(realDeps()), "cli");
    await expect(client.getPermissionMode()).resolves.toEqual({ mode: "acceptEdits" });
  });
});
