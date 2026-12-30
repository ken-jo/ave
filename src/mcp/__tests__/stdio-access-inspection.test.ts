import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { inspectUnlinkedLocalPaths } from "../../shared/local-path-io.js";
import * as drives from "../../shared/windows-drive-locality.js";
import { openMcpAccess, prepareMcpAccess, unavailableMcpFolders } from "../stdio-access.js";

describe("MCP write folder inspection", () => {
  let root: string;

  beforeEach(async () => {
    root = realpathSync.native(await mkdtemp(join(tmpdir(), "ave-mcp-inspection-")));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  const review = (folders: string[]) => prepareMcpAccess({ sites: [], deniedSites: [], folders }, "trust", "definition", "");

  it("sorts and deduplicates folders without losing the corresponding pins", async () => {
    const a = join(root, "a");
    const b = join(root, "b");
    await mkdir(a);
    await mkdir(b);
    const receipt = await review([b, a, b]);
    expect(receipt.scope.folders).toEqual([a, b]);
    await expect(unavailableMcpFolders(receipt)).resolves.toBeUndefined();
    await rename(b, join(root, "old"));
    await mkdir(b);
    await expect(unavailableMcpFolders(receipt)).resolves.toEqual([b]);
  });

  it.runIf(process.platform === "win32")("queries once for 64 folders without blocking and checks the drive again at dispatch", async () => {
    const paths = Array.from({ length: 64 }, (_, i) => join(root, String(i).padStart(2, "0")));
    await Promise.all(paths.map(path => mkdir(path)));
    const pending = deferred<boolean>();
    const asyncDrive = vi.spyOn(drives, "inspectLocalWindowsDrive").mockResolvedValue(true).mockReturnValueOnce(pending.promise);
    const syncDrive = vi.spyOn(drives, "queryDriveIdentity").mockReturnValue({ local: true });
    const input = [...paths];
    const preparing = review(input);
    input.length = 0;
    pending.resolve(true);
    const receipt = await preparing;
    expect(receipt.scope.folders).toEqual(paths);
    expect(asyncDrive).toHaveBeenCalledTimes(1);
    await expect(unavailableMcpFolders(receipt)).resolves.toBeUndefined();
    expect(asyncDrive).toHaveBeenCalledTimes(2);
    expect(syncDrive).not.toHaveBeenCalled();
    const access = await openMcpAccess(receipt, () => {});
    syncDrive.mockClear();
    access.assertCurrent();
    expect(syncDrive).toHaveBeenCalledTimes(1);
    syncDrive.mockReturnValue({ local: false, absent: false, root: "\\\\remote\\share" });
    expect(access.assertCurrent).toThrow("invalid-mcp-access");
    expect(syncDrive).toHaveBeenCalledTimes(2);
  });

  it.runIf(process.platform === "win32")("never treats a second drive or a junction as part of the inspected volume", async () => {
    const drive = root.slice(0, 2).toUpperCase();
    const other = drive === "Z:" ? "Y:" : "Z:";
    const alias = join(root, "alias");
    const target = join(root, "target");
    await mkdir(target);
    await symlink(target, alias, "junction");
    const asyncDrive = vi.spyOn(drives, "inspectLocalWindowsDrive").mockImplementation(async letter => letter === drive);
    const syncDrive = vi.spyOn(drives, "queryDriveIdentity");
    const inspect = vi.fn((path: string) => path);
    const paths = [root, alias, `${other}\\work`, "\\\\remote\\share"];
    await expect(inspectUnlinkedLocalPaths(paths, inspect)).resolves.toEqual([root, undefined, undefined, undefined]);
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(asyncDrive.mock.calls.map(([letter]) => letter)).toEqual([drive, other]);
    expect(syncDrive).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "win32")("fails closed when inspection fails, without a blocking retry or a retained grant", async () => {
    const asyncDrive = vi.spyOn(drives, "inspectLocalWindowsDrive").mockResolvedValueOnce(true).mockRejectedValue(new Error("unavailable"));
    const syncDrive = vi.spyOn(drives, "queryDriveIdentity");
    const receipt = await review([root]);
    await expect(unavailableMcpFolders(receipt)).resolves.toEqual([root]);
    await expect(review([root])).rejects.toThrow("invalid-mcp-access");
    expect(asyncDrive).toHaveBeenCalledTimes(3);
    expect(syncDrive).not.toHaveBeenCalled();
  });
});
