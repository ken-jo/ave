import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { getAveHomeTrustReview } from "../ave-home-trust.js";
import * as native from "../windows-path-facts.js";
import { registerAveHomeTrustFixture } from "./ave-home-trust-fixture.js";

vi.mock("../sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());

const { home, put, boot } = registerAveHomeTrustFixture();
const platform = process.platform;
const user = "S-1-5-21-1-2-3-1001";
const other = "S-1-5-21-1-2-3-1002";

afterEach(() => {
  setProcessPlatform(platform);
  vi.restoreAllMocks();
});

function inventory() {
  const dir = home();
  put(dir, "AGENTS.md", "# instructions");
  boot(dir);
  const parent = join(dir, "agents");
  const a = put(dir, "agents/a.md", "a");
  const b = put(dir, "agents/b.md", "b");
  function row(path: string, owner = user, stamp = "1"): native.WindowsDaclFacts {
    const directory = {
      exists: true, directory: true, fileId: "parent", volumeSerial: "1", changeTime: "1", canonical: parent,
      attributes: 16, reparseTag: 0, reparseTarget: null, fileIndex: "1", volumeSerialNumber: "1",
    };
    const identity = { volumeSerial: "1", fileId: path === parent ? "parent" : path };
    return {
      ...directory, ...identity, canonical: path, directory: path === parent,
      ancestors: path === a || path === b ? [{ ...directory, changeTime: stamp }] : [],
      currentUserSid: user, elevated: false,
      dacl: { identity, owner, protected: true, nullDacl: false, aces: [{ sid: user, type: 0, mask: 0x1f01ff, flags: 0 }] },
    };
  }
  setProcessPlatform("win32");
  const read = vi.spyOn(native, "readWindowsDacls").mockImplementation(paths => paths.map(path => row(path)));
  return { a, b, parent, row, read };
}

function expectBothWithdrawn(review: ReturnType<typeof getAveHomeTrustReview>) {
  for (const key of ["agents/a.md", "agents/b.md"]) {
    expect(review?.rows.find(item => item.key === key)).toMatchObject({ reason: "foreign-owner", approvable: false });
  }
}

describe("Windows shared parent evidence", () => {
  it.skipIf(process.platform !== "win32")("matches retained native ancestors for a folder of sibling agents", () => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    boot(dir);
    const parent = join(dir, "agents");
    const files = Array.from({ length: 32 }, (_, index) => put(dir, `agents/${index}.md`, "agent"));
    const read = vi.spyOn(native, "readWindowsDacls");
    expect(getAveHomeTrustReview()?.approveAllOffered).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0].filter(path => path === parent || files.includes(path))).toHaveLength(files.length + 1);
  });

  it("reads the same parent once per review and applies a changed owner to every sibling", () => {
    const { parent, a, b, read, row } = inventory();
    expect(getAveHomeTrustReview()?.approveAllOffered).toBe(true);
    read.mockImplementation(paths => paths.map(path => row(path, path === parent ? other : user)));
    const review = getAveHomeTrustReview();
    expect(read).toHaveBeenCalledTimes(2);
    for (const [paths] of read.mock.calls) {
      expect(paths.filter(path => [parent, a, b].includes(path)).sort()).toEqual([parent, a, b].sort());
    }
    expectBothWithdrawn(review);
  });

  it("retains both observations after drift and replays all parent operands in order", () => {
    const { parent, a, b, read, row } = inventory();
    read.mockImplementationOnce(paths => paths.map(path => row(path, path === a ? other : user, path === b ? "2" : "1")));
    read.mockImplementationOnce(paths => paths.map((path, index) => row(path, path === parent && paths[index - 1] === b ? other : user)));
    const review = getAveHomeTrustReview();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]?.[0].filter(path => path === parent)).toHaveLength(2);
    expectBothWithdrawn(review);
  });

  it("retains a foreign parent for both keys even if the drift recheck fails", () => {
    const { parent, b, read, row } = inventory();
    read.mockImplementationOnce(paths => paths.map(path => row(path, path === parent ? other : user, path === b ? "2" : "1")));
    read.mockImplementationOnce(() => { throw new Error("read failed"); });
    const review = getAveHomeTrustReview();
    expect(read).toHaveBeenCalledTimes(2);
    expectBothWithdrawn(review);
  });

  it.each(["fileId", "changeTime", "volumeSerial"] as const)("withholds bulk approval on %s drift even if the retry is clean", field => {
    const { b, read, row } = inventory();
    read.mockImplementationOnce(paths => paths.map(path => {
      const item = row(path);
      return path === b ? { ...item, ancestors: item.ancestors.map(parent => ({ ...parent, [field]: "2" })) } : item;
    }));
    expect(getAveHomeTrustReview()?.approveAllOffered).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("rechecks missing parent permissions and retains newly observed foreign access", () => {
    const { parent, read, row } = inventory();
    read.mockImplementationOnce(paths => paths.map(path => path === parent ? { ...row(path), dacl: null } : row(path)));
    read.mockImplementationOnce(paths => paths.map(path => row(path, path === parent ? other : user)));
    expectBothWithdrawn(getAveHomeTrustReview());
  });

  it("does not shift an incomplete reply onto unrelated keys", () => {
    const { read, row } = inventory();
    read.mockImplementationOnce(paths => paths.slice(1).map(path => row(path, other)));
    const review = getAveHomeTrustReview();
    expect(review?.approveAllOffered).toBe(false);
    expect(review?.rows.some(item => item.reason === "foreign-owner")).toBe(false);
  });
});
