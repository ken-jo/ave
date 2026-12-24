import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { win32SystemBinary } from "../../shared/windows-system-path.js";
import { readWindowsDacls, type WindowsDaclFacts } from "../../shared/windows-path-facts.js";

type Reply = { id: number; identity: string | null; elapsedMs: number };
const h = vi.hoisted(() => ({ port: undefined as unknown, walked: [] as string[], walks: 0 }));
vi.mock("node:worker_threads", async (original) => ({ ...await original<typeof import("node:worker_threads")>(), get parentPort() { return h.port; } }));
vi.mock("../../main/host-resources.js", async (original) => ({ ...await original<typeof import("../../main/host-resources.js")>(), adoptHostResources: () => {} }));
// A temporary tree is never a protected installation, so only the verdict is stood in; the facts it observed are the real ones.
vi.mock("../../shared/verified-executable.js", async (original) => ({
  ...await original<typeof import("../../shared/verified-executable.js")>(),
  proveWindowsInstallationIdentity: (_executable: string, _roots: readonly string[], observe: (path: string, facts: WindowsDaclFacts) => void) => {
    h.walks += 1;
    readWindowsDacls(h.walked).forEach((facts, index) => { observe(h.walked[index] ?? "", facts); });
    return "volume:image";
  },
}));

withSourceHostResources();

describe.runIf(process.platform === "win32")("Windows installation proof worker", () => {
  let port: EventEmitter;
  let root: string;
  let folder: string;
  let dependency: string;
  const ask = (id: number, validationOf?: number, progress?: true, reports: unknown[] = []): Reply => {
    const replies: Reply[] = [];
    Object.assign(port, { postMessage: (reply: Reply | { id: number; progress: true }) => { if ("progress" in reply) reports.push(reply); else replies.push(reply); } });
    port.emit("message", { id, executable: join(root, "tool.exe"), roots: [root], validationOf, progress });
    const [reply] = replies;
    if (reply === undefined) throw new Error("The worker did not reply");
    return reply;
  };

  beforeEach(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "installation-worker-")));
    folder = join(root, "modules");
    dependency = join(folder, "startup.dll");
    mkdirSync(folder);
    writeFileSync(join(root, "tool.exe"), "image");
    writeFileSync(dependency, "library");
    h.walked = [root, join(root, "tool.exe"), folder, dependency];
    h.walks = 0;
    port = new EventEmitter();
    h.port = port;
    vi.resetModules();
    await import("../rules/windows-installation-proof-worker-main.js");
    expect(ask(1).identity).toBe("volume:image");
    // The unchanged tree passes, so each refusal below is the change's.
    expect(ask(2, 1).identity).toBe("volume:image");
  });

  afterEach(() => cleanupTmpDir(root));

  it("reports progress during a walk only when asked, at most once a second", () => {
    const now = vi.spyOn(performance, "now");
    let clock = 0;
    now.mockImplementation(() => clock += 600);
    try {
      const reports: unknown[] = [];
      expect(ask(3, undefined, undefined, reports).identity).toBe("volume:image");
      expect(reports).toEqual([]);
      expect(ask(4, undefined, true, reports).identity).toBe("volume:image");
      expect(reports).toEqual([{ id: 4, progress: true }, { id: 4, progress: true }]);
    } finally {
      now.mockRestore();
    }
  });

  it.each([
    ["a permission change on a checked folder", () => { execFileSync(win32SystemBinary("icacls.exe"), [folder, "/grant", "*S-1-5-32-545:(RX)"], { windowsHide: true }); }],
    ["a new file in a checked folder", () => writeFileSync(join(folder, "planted.dll"), "planted")],
    ["a replaced file", () => { writeFileSync(join(root, "next.dll"), "library"); renameSync(join(root, "next.dll"), dependency); }],
    ["a file rewritten in place", () => writeFileSync(dependency, "changed")],
  ])("revalidation fails after %s and walks nothing again", (_label, change) => {
    change();
    expect(ask(3, 1).identity).toBeNull();
    // The refused snapshot is gone: it cannot pass later either.
    expect(ask(4, 1).identity).toBeNull();
    expect(h.walks).toBe(1);
  });
});
