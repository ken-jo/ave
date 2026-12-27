// The card for a risky app-control command is built from the host's own records, and its fingerprint moves with them.
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { setupCommittedAveHome } from "../../__tests__/support/committed-ave-home.js";
import { registeredWorkspaceRoots } from "../../permissions/workspace-authorized-roots.js";
import { aveHome } from "../../shared/ave-home.js";
import { projectRootKey } from "../../shared/project-identity.js";
import { SUGGESTIONS_SESSION_ID } from "../../shared/suggestions-session.js";
import {
  resolveConversationArchive,
  resolveConversationDelete,
  resolvePlugin,
  resolveProjectArchive,
  resolveProjectRemove,
} from "../app-command-cards.js";
import { cardHost, conversationRow, FIRST, MISSING, registerExtraRoot, ROUTINE, SECOND } from "./app-command-card-fixtures.js";

setupCommittedAveHome("app-command-cards-");
let home = "";

beforeEach(() => {
  home = aveHome();
});

function fingerprintOf(result: { ok: boolean }): string {
  if (!("target" in result)) throw new Error(`not resolved: ${JSON.stringify(result)}`);
  return (result as { target: { fingerprint: string } }).target.fingerprint;
}

describe("app command cards — conversations", () => {
  it("names the host's title and re-fingerprints when the title or update time changes", () => {
    const { state, ipc, port } = cardHost();
    const first = resolveConversationArchive(ipc, port, FIRST);
    expect(first).toMatchObject({ ok: true, target: { card: { command: "conversation.archive", targets: [{ id: FIRST, title: "Quarterly plan", modifiedAt: "2026-01-02T00:00:00.000Z" }] } } });
    conversationRow(state, FIRST).title = "Renamed";
    const renamed = resolveConversationArchive(ipc, port, FIRST);
    expect(fingerprintOf(renamed)).not.toBe(fingerprintOf(first));
    conversationRow(state, FIRST).modifiedAt = new Date(Date.UTC(2026, 0, 9));
    expect(fingerprintOf(resolveConversationArchive(ipc, port, FIRST))).not.toBe(fingerprintOf(renamed));
  });

  it("refuses Suggestions, routine rows, archived, unknown and busy conversations", () => {
    const { state, ipc, port } = cardHost();
    expect(resolveConversationArchive(ipc, port, SUGGESTIONS_SESSION_ID)).toMatchObject({ ok: false, error: "change-in-app" });
    expect(resolveConversationArchive(ipc, port, ROUTINE)).toMatchObject({ ok: false, error: "change-in-app" });
    expect(resolveConversationArchive(ipc, port, MISSING)).toEqual({ ok: false, error: "not-found" });
    state.busy.add(FIRST);
    expect(resolveConversationArchive(ipc, port, FIRST)).toEqual({ ok: false, error: "streaming-active" });
    state.busy.clear();
    conversationRow(state, FIRST).archivedAt = "2026-01-04T00:00:00.000Z";
    expect(resolveConversationArchive(ipc, port, FIRST)).toMatchObject({ ok: false, error: "invalid-args" });
  });

  it("counts the linked schedules once and fingerprints the schedule set and the delete-schedules choice", () => {
    const { state, ipc, port } = cardHost();
    state.schedules.set(SECOND, ["sched-a"]);
    const kept = resolveConversationDelete(ipc, port, [FIRST, SECOND], false);
    expect(kept).toMatchObject({
      ok: true,
      target: {
        card: {
          targets: [
            { id: FIRST, title: "Quarterly plan", modifiedAt: "2026-01-02T00:00:00.000Z" },
            { id: SECOND, title: "Release notes", modifiedAt: "2026-01-03T00:00:00.000Z" },
          ],
          consequence: { kind: "delete-conversations", linkedSchedules: 2, deleteSchedules: false },
        },
      },
    });
    expect(kept.ok && kept.target.plan.get(FIRST)).toEqual(["sched-a", "sched-b"]);
    expect(fingerprintOf(resolveConversationDelete(ipc, port, [FIRST, SECOND], true))).not.toBe(fingerprintOf(kept));
    state.schedules.set(SECOND, []);
    expect(fingerprintOf(resolveConversationDelete(ipc, port, [FIRST, SECOND], false))).not.toBe(fingerprintOf(kept));
  });
});

describe("app command cards — projects", () => {
  it("labels a project with the host's label and refuses the default root for remove", async () => {
    const root = await registerExtraRoot(home);
    const { state, ipc, port } = cardHost();
    const [defaultRoot] = registeredWorkspaceRoots();
    expect(await resolveProjectRemove(ipc, port, defaultRoot.path)).toEqual({ ok: false, error: "cannot-remove-default" });
    state.system.projectLabels[projectRootKey(root) as string] = "Alice app";
    const archive = resolveProjectArchive(ipc, root);
    expect(archive).toMatchObject({ ok: true, target: { card: { targets: [{ root, label: "Alice app" }] } } });
    state.system.pinnedProjectRoots.push(root);
    expect(fingerprintOf(resolveProjectArchive(ipc, root))).not.toBe(fingerprintOf(archive));
    expect(resolveProjectArchive(ipc, join(home, "unknown"))).toEqual({ ok: false, error: "not-found" });
  });

  it("puts the removal preview on the card and re-fingerprints when a count changes", async () => {
    const root = await registerExtraRoot(home);
    const { state, ipc, port } = cardHost();
    const before = await resolveProjectRemove(ipc, port, root);
    expect(before).toMatchObject({ ok: true, target: { card: { targets: [{ root, label: "alice-app" }], consequence: { kind: "remove-project", counts: state.counts } } } });
    state.counts.routines = 4;
    expect(fingerprintOf(await resolveProjectRemove(ipc, port, root))).not.toBe(fingerprintOf(before));
  });

  it("re-fingerprints a removal when the label the card shows changes", async () => {
    const root = await registerExtraRoot(home);
    const { state, ipc, port } = cardHost();
    const before = await resolveProjectRemove(ipc, port, root);
    state.system.projectLabels[projectRootKey(root) as string] = "Renamed elsewhere";
    const after = await resolveProjectRemove(ipc, port, root);
    expect(after).toMatchObject({ ok: true, target: { card: { targets: [{ root, label: "Renamed elsewhere" }] } } });
    expect(fingerprintOf(after)).not.toBe(fingerprintOf(before));
  });
});

describe("app command cards — plugins", () => {
  it("names the installed plugin and re-fingerprints on a version or on/off change", () => {
    const { state, ipc } = cardHost();
    const disable = resolvePlugin(ipc, "notes-sync", "plugin.disable");
    expect(disable).toMatchObject({ ok: true, target: { card: { targets: [{ plugin: "notes-sync", name: "Notes Sync" }], consequence: { kind: "disable-plugin" } } } });
    state.plugin.version = "1.3.0";
    expect(fingerprintOf(resolvePlugin(ipc, "notes-sync", "plugin.disable"))).not.toBe(fingerprintOf(disable));
    state.plugin.enabled = false;
    expect(resolvePlugin(ipc, "notes-sync", "plugin.disable")).toMatchObject({ ok: false, error: "invalid-args" });
    expect(resolvePlugin(ipc, "notes-sync", "plugin.uninstall")).toMatchObject({ ok: true });
    expect(resolvePlugin(ipc, "other", "plugin.uninstall")).toEqual({ ok: false, error: "not-found" });
  });

  it("lets a kept switch-on be taken back", () => {
    const { state, ipc } = cardHost();
    state.plugin.enabled = false;
    state.plugin.enableKept = true;
    expect(resolvePlugin(ipc, "notes-sync", "plugin.disable")).toMatchObject({
      ok: true, target: { card: { consequence: { kind: "disable-plugin" } } },
    });
  });
});
