import { existsSync, linkSync, readFileSync, readdirSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as moves from "../../lib/transient-fs-lock-retry.js";
import { ApprovalGate } from "../../permissions/approval-gate.js";
import { enforceMutatingEffects, runWithEffectGateContext } from "../../permissions/effect-enforcement.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { aveHome } from "../../shared/ave-home.js";
import { bindRemoteControllerToSession } from "../../shared/chat-origin.js";
import { initializeAveHomeFixture, protectAveHomeFixture } from "../../__tests__/support/ave-home-privacy.js";
import * as authority from "../../shared/ave-home-authority.js";
import { bindAveHomeAuthority, bindAveHomeFilesSync, publishAveHomeAuthority } from "../../shared/ave-home-authority.js";
import { resolvePluginWritableRoot } from "../plugin-storage-layout.js";
import { moveWorkerOutput } from "../worker-output.js";

const audit = vi.hoisted(() => vi.fn());
vi.mock("../../lib/permission-log.js", async original => ({
  ...await original<typeof import("../../lib/permission-log.js")>(), logPermissionEvent: audit,
}));

describe("moving worker output to plugin data", () => {
  beforeAll(async () => {
    protectAveHomeFixture(aveHome());
    await initializeAveHomeFixture(aveHome());
  });
  let sequence = 0;
  let plugin: string;
  let data: string;
  let state: string;
  let source: string;
  let target: string;
  const destination = "segments/one";
  const linkOutput = (name: string) => {
    const link = join(state, name);
    publishAveHomeAuthority(bindAveHomeAuthority(link), () => linkSync(source, link));
  };
  const move = (rel = destination, file = "one", worker = "encoder", active = () => {}) =>
    moveWorkerOutput(plugin, data, rel, worker, file, active);

  beforeEach(() => {
    plugin = `output-test-${++sequence}`;
    data = resolvePluginWritableRoot(plugin);
    state = join(dirname(data), "workers", "encoder");
    source = join(state, "one");
    target = join(data, destination);
    for (const dir of [state, dirname(target)]) bindAveHomeFilesSync(dir).mkdir(dir, { recursive: true });
    bindAveHomeFilesSync(source).write(source, "output");
    bindAveHomeFilesSync(target).write(target, "previous");
    audit.mockClear();
  });

  it("atomically replaces a file and audits the completed move", async () => {
    const payload = Buffer.alloc(300_000, 0xab);
    bindAveHomeFilesSync(source).write(source, payload);
    const manager = new PermissionManager(join(aveHome(), "worker-policy.json"));
    manager.setMode("strict");
    const gated = enforceMutatingEffects({ moveWorkerOutput: move }, {
      pluginId: plugin,
      approvalGate: new ApprovalGate(null),
      permissionManager: manager,
      resolveWorkerOutputPath: relative => join(data, relative),
      assertActive: () => {},
    });
    await runWithEffectGateContext({ headless: false, standalone: true, toolName: "moveWorkerOutput" },
      () => gated.moveWorkerOutput(destination, "one", "encoder"));
    expect(readFileSync(target).equals(payload)).toBe(true);
    expect(existsSync(source)).toBe(false);
    expect(audit).toHaveBeenCalledWith("plugin_worker_output_transfer", expect.objectContaining({ outcome: "moved" }), "info");
  });

  it("restores a newer output delivered at the cleanup rename", async () => {
    const next = join(state, "next");
    bindAveHomeFilesSync(next).write(next, "new output");
    const rename = moves.renameFileOnceSync;
    const replace = vi.spyOn(moves, "renameFileOnceSync").mockImplementation((from, to) => {
      if (from === source) {
        rename(source, join(state, "previous"));
        rename(next, source);
      }
      rename(from, to);
    });
    try {
      await expect(move()).rejects.toThrow(/refused/);
      expect(readFileSync(target, "utf8")).toBe("previous");
      expect(readFileSync(source, "utf8")).toBe("new output");
      expect(readdirSync(dirname(state))).toEqual(["encoder"]);
      expect(readdirSync(data)).toEqual(["segments"]);
      expect(audit).toHaveBeenCalledWith("plugin_worker_output_transfer", expect.objectContaining({ outcome: "refused" }), "warn");
    } finally {
      replace.mockRestore();
    }
  });

  it("restores an in-place rewrite with the same size and modification time at claim", async () => {
    const stamp = new Date(1_700_000_000_000);
    publishAveHomeAuthority(bindAveHomeAuthority(source), () => utimesSync(source, stamp, stamp));
    const original = statSync(source, { bigint: true });
    const rename = moves.renameFileOnceSync;
    const replace = vi.spyOn(moves, "renameFileOnceSync").mockImplementation((from, to) => {
      if (from === source) {
        writeFileSync(source, "second");
        utimesSync(source, stamp, stamp);
      }
      rename(from, to);
    });
    try {
      await expect(move()).rejects.toThrow(/refused/);
      expect(statSync(source, { bigint: true })).toMatchObject({
        ino: original.ino, size: original.size, mtimeNs: original.mtimeNs,
      });
      expect(readFileSync(source, "utf8")).toBe("second");
      expect(readFileSync(target, "utf8")).toBe("previous");
      expect(readdirSync(dirname(state))).toEqual(["encoder"]);
      expect(readdirSync(data)).toEqual(["segments"]);
    } finally {
      replace.mockRestore();
    }
  });

  it("discards a partially written staging file on a write error", async () => {
    bindAveHomeFilesSync(source).write(source, Buffer.alloc(300_000));
    const bind = authority.bindAveHomeFiles;
    let chunks = 0;
    const fault = vi.spyOn(authority, "bindAveHomeFiles").mockImplementationOnce(path => {
      const writer = bind(path);
      return {
        ...writer,
        async createExclusive(name, mode) {
          const output = await writer.createExclusive(name, mode);
          return {
            ...output,
            async write(bytes) {
              if (++chunks === 2) throw new Error("Disk full");
              await output.write(bytes);
            },
          };
        },
      };
    });
    try {
      await expect(move()).rejects.toThrow(/refused/);
      expect(chunks).toBe(2);
      expect(readFileSync(target, "utf8")).toBe("previous");
      expect(readFileSync(source).length).toBe(300_000);
      expect(readdirSync(data)).toEqual(["segments"]);
    } finally {
      fault.mockRestore();
    }
  });

  it.each(["claim", "publication"])("rechecks the controller before %s", async boundary => {
    const sourcePresent: boolean[] = [];
    const refreshCurrent = vi.fn(async () => {
      sourcePresent.push(existsSync(source));
      return boundary === "publication" && sourcePresent.length === 1;
    });
    const sessionId = "transfer";
    const remoteControllerAuthority = bindRemoteControllerToSession({
      kind: "tailnet-controller", actorId: "tailnet:owner",
      pairedShare: { pairingId: "pair", pairingEpoch: 1, shareId: "share", shareEpoch: 1, scope: "scope" },
      pairedShareGuard: { isCurrent: () => true, refreshCurrent },
    }, sessionId);
    const transfer = runWithEffectGateContext({
      headless: false, toolName: "moveWorkerOutput", sessionId, permissionContext: { remoteControllerAuthority },
    }, () => move());
    await expect(transfer).rejects.toThrow(/refused/);
    expect(sourcePresent).toEqual(boundary === "claim" ? [true] : [true, false]);
    expect(readFileSync(target, "utf8")).toBe("previous");
    expect(readFileSync(source, "utf8")).toBe("output");
    expect(readdirSync(dirname(state))).toEqual(["encoder"]);
    expect(readdirSync(data)).toEqual(["segments"]);
    expect(audit).toHaveBeenCalledWith("plugin_worker_output_transfer", expect.objectContaining({ outcome: "refused" }), "warn");
  });

  it.each(["claim", "publication"])("refuses an expired plugin incarnation before %s", async boundary => {
    const observations: boolean[] = [];
    const active = () => {
      observations.push(existsSync(source));
      if (boundary === "claim" || observations.length === 2) throw new Error("Inactive");
    };
    await expect(move(destination, "one", "encoder", active)).rejects.toThrow(/refused/);
    expect(observations).toEqual(boundary === "claim" ? [true] : [true, false]);
    expect(readFileSync(target, "utf8")).toBe("previous");
    expect(readFileSync(source, "utf8")).toBe("output");
    expect(readdirSync(dirname(state))).toEqual(["encoder"]);
    expect(readdirSync(data)).toEqual(["segments"]);
  });

  it.each(["../other", "/abs", "C:/abs", "out:stream", "..\\other", "dir/../one"])("rejects destination %s", async rel => {
    await expect(move(rel)).rejects.toThrow(/refused/);
  });

  it("rejects a nested file and another plugin's state or data", async () => {
    await expect(move(destination, "sub/one")).rejects.toThrow(/refused/);
    await expect(move(destination, "one", "../../peer/workers/encoder")).rejects.toThrow(/refused/);
    await expect(moveWorkerOutput("peer", data, destination, "encoder", "one", () => {})).rejects.toThrow(/refused/);
    expect(readFileSync(target, "utf8")).toBe("previous");
  });

  it("rejects a hard link added after the copy and removes the temporary file", async () => {
    const addLink = vi.fn(() => linkOutput("second"));
    await expect(move(destination, "one", "encoder", addLink)).rejects.toThrow(/refused/);
    expect(addLink).toHaveBeenCalledOnce();
    expect(readFileSync(target, "utf8")).toBe("previous");
    expect(readdirSync(data)).toEqual(["segments"]);
  });

  it("rejects multiple names for the same opened file", async () => {
    linkOutput("two");
    await expect(move()).rejects.toThrow(/refused/);
  });

  it("rejects a symbolic link to another output", async () => {
    const link = join(state, "link");
    publishAveHomeAuthority(bindAveHomeAuthority(link), () => symlinkSync(source, link, "file"));
    await expect(move(destination, "link")).rejects.toThrow(/refused/);
  });

  it("rejects redirected state and destination directories", async () => {
    const type = process.platform === "win32" ? "junction" : "dir";
    for (const link of [join(dirname(state), "alias"), join(data, "alias")]) {
      publishAveHomeAuthority(bindAveHomeAuthority(link), () => symlinkSync(state, link, type));
    }
    await expect(move(destination, "one", "alias")).rejects.toThrow(/refused/);
    await expect(move("alias/two")).rejects.toThrow(/refused/);
    expect(existsSync(join(state, "two"))).toBe(false);
  });

  it("rejects a source over 64 MiB before staging", async () => {
    publishAveHomeAuthority(bindAveHomeAuthority(source), () => truncateSync(source, 64 * 1024 * 1024 + 1));
    await expect(move()).rejects.toThrow(/refused/);
    expect(readFileSync(target, "utf8")).toBe("previous");
  });
});
