import { existsSync, linkSync, readFileSync, readdirSync, symlinkSync, truncateSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalGate } from "../../permissions/approval-gate.js";
import { enforceMutatingEffects, runWithEffectGateContext } from "../../permissions/effect-enforcement.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { aveHome } from "../../shared/ave-home.js";
import { bindRemoteControllerToSession } from "../../shared/chat-origin.js";
import { initializeAveHomeFixture, protectAveHomeFixture } from "../../__tests__/support/ave-home-privacy.js";
import * as authority from "../../shared/ave-home-authority.js";
import { bindAveHomeAuthority, bindAveHomeFilesSync, publishAveHomeAuthority } from "../../shared/ave-home-authority.js";
import { resolvePluginWritableRoot } from "../plugin-storage-layout.js";
import { publishWorkerOutput } from "../worker-output.js";

const audit = vi.hoisted(() => vi.fn());
vi.mock("../../lib/permission-log.js", async original => ({
  ...await original<typeof import("../../lib/permission-log.js")>(), logPermissionEvent: audit,
}));

describe("publishing worker output to plugin data", () => {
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
  const publish = (rel = destination, file = "one", worker = "encoder", active = () => {}) =>
    publishWorkerOutput(plugin, data, rel, worker, file, active);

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

  it.each(["new", "existing"])("publishes a copy to a %s destination and audits it", async destinationKind => {
    if (destinationKind === "new") bindAveHomeFilesSync(target).unlink(target);
    const payload = Buffer.alloc(300_000, 0xab);
    bindAveHomeFilesSync(source).write(source, payload);
    const manager = new PermissionManager(join(aveHome(), "worker-policy.json"));
    manager.setMode("strict");
    const gated = enforceMutatingEffects({ publishWorkerOutput: publish }, {
      pluginId: plugin,
      approvalGate: new ApprovalGate(null),
      permissionManager: manager,
      resolveWorkerOutputPath: relative => join(data, relative),
      assertActive: () => {},
    });
    await runWithEffectGateContext({ headless: false, standalone: true, toolName: "publishWorkerOutput" },
      () => gated.publishWorkerOutput(destination, "one", "encoder"));
    expect(readFileSync(target).equals(payload)).toBe(true);
    expect(readFileSync(source).equals(payload)).toBe(true);
    expect(audit).toHaveBeenCalledWith("plugin_worker_output_publication", expect.objectContaining({ outcome: "published" }), "info");
  });

  function interceptCopy(onWrite: (chunk: number) => void) {
    const bind = authority.bindAveHomeFiles;
    let chunks = 0;
    return vi.spyOn(authority, "bindAveHomeFiles").mockImplementationOnce(path => {
      const writer = bind(path);
      return {
        ...writer,
        async createExclusive(name, mode) {
          const output = await writer.createExclusive(name, mode);
          return {
            ...output,
            async write(bytes) {
              onWrite(++chunks);
              await output.write(bytes);
            },
          };
        },
      };
    });
  }

  it.each(["replacement", "write failure"])("discards staging on %s during the copy", async fault => {
    const payload = Buffer.alloc(300_000, 0xab);
    bindAveHomeFilesSync(source).write(source, payload);
    const next = join(state, "next");
    const replace = fault === "replacement";
    if (replace) bindAveHomeFilesSync(next).write(next, "next output");
    const write = vi.fn((chunk: number) => {
      if (chunk !== 2) return;
      if (!replace) throw new Error("Disk full");
      const original = join(state, "original");
      bindAveHomeFilesSync(original).rename(source, original);
      bindAveHomeFilesSync(source).rename(next, source);
    });
    const spy = interceptCopy(write);
    try {
      await expect(publish()).rejects.toThrow(/refused/);
      expect(write).toHaveBeenCalledTimes(2);
      expect(readFileSync(target, "utf8")).toBe("previous");
      expect(readFileSync(source).equals(replace ? Buffer.from("next output") : payload)).toBe(true);
      expect(readdirSync(data)).toEqual(["segments"]);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["controller", "incarnation"])("preserves both files on final %s revocation", async revoked => {
    const observations: string[] = [];
    const observe = () => {
      const staged = readdirSync(data).find(name => name.startsWith(".worker-"));
      if (staged) observations.push(readFileSync(join(data, staged), "utf8"), readFileSync(source, "utf8"));
    };
    const refreshCurrent = async () => {
      if (revoked === "controller") observe();
      return revoked !== "controller";
    };
    const active = () => {
      if (revoked === "incarnation") {
        observe();
        throw new Error("Inactive");
      }
    };
    const sessionId = "publication";
    const remoteControllerAuthority = bindRemoteControllerToSession({
      kind: "tailnet-controller", actorId: "tailnet:owner",
      pairedShare: { pairingId: "pair", pairingEpoch: 1, shareId: "share", shareEpoch: 1, scope: "scope" },
      pairedShareGuard: { isCurrent: () => true, refreshCurrent },
    }, sessionId);
    const result = runWithEffectGateContext({
      headless: false, toolName: "publishWorkerOutput", sessionId, permissionContext: { remoteControllerAuthority },
    }, () => publish(destination, "one", "encoder", active));
    await expect(result).rejects.toThrow(/refused/);
    expect(observations).toEqual(["output", "output"]);
    expect(readFileSync(target, "utf8")).toBe("previous");
    expect(readFileSync(source, "utf8")).toBe("output");
    expect(readdirSync(data)).toEqual(["segments"]);
    expect(audit).toHaveBeenCalledWith("plugin_worker_output_publication", expect.objectContaining({ outcome: "refused" }), "warn");
  });

  it.each(["../other", "/abs", "C:/abs", "out:stream", "..\\other", "dir/../one"])("rejects destination %s", async rel => {
    await expect(publish(rel)).rejects.toThrow(/refused/);
  });

  it("rejects a nested file and another plugin's state or data", async () => {
    await expect(publish(destination, "sub/one")).rejects.toThrow(/refused/);
    await expect(publish(destination, "one", "../../peer/workers/encoder")).rejects.toThrow(/refused/);
    await expect(publishWorkerOutput("peer", data, destination, "encoder", "one", () => {})).rejects.toThrow(/refused/);
    expect(readFileSync(target, "utf8")).toBe("previous");
  });

  it("rejects a hard link added after the copy and removes the temporary file", async () => {
    const addLink = vi.fn(() => linkOutput("second"));
    await expect(publish(destination, "one", "encoder", addLink)).rejects.toThrow(/refused/);
    expect(addLink).toHaveBeenCalledOnce();
    expect(readFileSync(target, "utf8")).toBe("previous");
    expect(readdirSync(data)).toEqual(["segments"]);
  });

  it("rejects multiple names for the same opened file", async () => {
    linkOutput("two");
    await expect(publish()).rejects.toThrow(/refused/);
  });

  it("rejects a symbolic link to another output", async () => {
    const link = join(state, "link");
    publishAveHomeAuthority(bindAveHomeAuthority(link), () => symlinkSync(source, link, "file"));
    await expect(publish(destination, "link")).rejects.toThrow(/refused/);
  });

  it("rejects redirected state and destination directories", async () => {
    const type = process.platform === "win32" ? "junction" : "dir";
    for (const link of [join(dirname(state), "alias"), join(data, "alias")]) {
      publishAveHomeAuthority(bindAveHomeAuthority(link), () => symlinkSync(state, link, type));
    }
    await expect(publish(destination, "one", "alias")).rejects.toThrow(/refused/);
    await expect(publish("alias/two")).rejects.toThrow(/refused/);
    expect(existsSync(join(state, "two"))).toBe(false);
  });

  it("rejects a source over 64 MiB before staging", async () => {
    publishAveHomeAuthority(bindAveHomeAuthority(source), () => truncateSync(source, 64 * 1024 * 1024 + 1));
    await expect(publish()).rejects.toThrow(/refused/);
    expect(readFileSync(target, "utf8")).toBe("previous");
  });
});
