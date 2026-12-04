import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { withholdSessionAuthorityFor } from "../../shared/turn-extension-policy.js";
import { PermissionManager } from "../permission-manager.js";
import { endRun, registerRunSession } from "../run-grants.js";

withSourceHostResources();
import { ConversationShellRouteStore } from "../conversation-shell-route-store.js";

describe("conversation shell route", () => {
  it("B5 reads the requesting session only and defaults to contained", () => {
    const routes = new ConversationShellRouteStore();
    expect(routes.set("parent", "host")).toBe(true);
    expect(routes.get("parent")).toBe("host");
    expect(routes.get("child")).toBe("contained");
    expect(routes.get("stage")).toBe("contained");
    expect(new ConversationShellRouteStore().get("parent")).toBe("contained");
    expect(routes.set("parent", "host")).toBe(false);
    expect(routes.clearMatching(id => id === "parent")).toBe(true);
    expect(routes.get("parent")).toBe("contained");
  });
});

it("B5 and B7 withhold a wake turn and stage session and clear the choice on session end", () => {
  const root = mkdtempSync(join(tmpdir(), "conversation-route-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const manager = new PermissionManager(join(root, "rules.json"));
  const broadcast = vi.fn();
  manager.setBroadcastConfigChanged(broadcast);
  manager.setConversationShellRoute("conversation", "host");
  const release = withholdSessionAuthorityFor("conversation");
  try {
    expect(manager.conversationShellRoute("conversation")).toBe("contained");
    expect(() => manager.setConversationShellRoute("conversation", "contained")).toThrow("authority is withheld");
  } finally {
    release();
  }
  registerRunSession("fixture-run", "stage", { stageId: "a", stageName: "Stage", lane: "unattended" });
  try {
    expect(manager.conversationShellRoute("stage")).toBe("contained");
    expect(() => manager.setConversationShellRoute("stage", "host")).toThrow("authority is withheld");
  } finally {
    endRun("fixture-run");
  }
  expect(manager.conversationShellRoute("conversation")).toBe("host");
  expect(manager.endSession("conversation")).toBe(true);
  expect(manager.conversationShellRoute("conversation")).toBe("contained");
  expect(broadcast).toHaveBeenCalledTimes(2);
});
