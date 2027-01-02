import { cleanupAfterClosing } from "../../__tests__/support/fixture-cleanup.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeBootHost } from "../node-host-runtime.js";
import type { BootHost } from "../host-runtime.js";
import { createPermissionPathEvidence } from "../../permissions/sensitive-paths.js";

function settingsProtection(path: string, root: string) {
  return createPermissionPathEvidence(root)({ lexical: path, canonical: path, effect: "write" }).protectedControl;
}
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { unavailableSecretEncryption } from "../../__tests__/support/host-runtime.js";
import { secretsFilePath } from "../../data/settings-file-path.js";

const runtime = vi.hoisted(() => ({ closeFailed: false }));
vi.mock("../../data/node-secret-encryption.js", () => ({ createNodeSecretEncryption: () => unavailableSecretEncryption }));
vi.mock("../../main/corp-ca-runtime.js", () => ({ ensureCorporateCaInjected: async () => {} }));
vi.mock("undici", async (original) => ({
  ...await original<typeof import("undici")>(),
  EnvHttpProxyAgent: class {
    compose() { return this; }
    async destroy() { if (runtime.closeFailed) throw new Error("Dispatcher close failed"); }
  },
  setGlobalDispatcher: () => {},
}));

let directory: string;
const hosts: BootHost[] = [];
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "runtime-settings-scope-")); });
afterEach(async () => {
  runtime.closeFailed = false;
  await cleanupAfterClosing(hosts.splice(0).map((host) => () => host.close()), [() => cleanupTmpDir(directory)]);
});

describe("host-owned key file write protection", () => {
  it("releases protection even when host teardown fails", async () => {
    const host = await createNodeBootHost({ userDataPath: join(directory, "profile"), resourcePath: directory, isPackaged: false });
    hosts.push(host);
    runtime.closeFailed = true;
    await expect(host.close()).rejects.toThrow("Dispatcher close failed");
    expect(settingsProtection(secretsFilePath(host.userDataPath), directory)).toBeUndefined();
  });
  it("protects overlapping live hosts until the final owner closes", async () => {
    const userDataPath = join(directory, "profile");
    const keysPath = secretsFilePath(userDataPath);
    const options = { userDataPath, resourcePath: directory, isPackaged: false };
    const first = await createNodeBootHost(options);
    hosts.push(first);
    const second = await createNodeBootHost(options);
    hosts.push(second);
    expect(settingsProtection(keysPath, directory)).toBe("runtime-settings-file");
    expect(settingsProtection(userDataPath, directory)).toBe("runtime-settings-file");
    expect(settingsProtection(directory, directory)).toBeUndefined();
    await first.close();
    await first.close();
    expect(settingsProtection(keysPath, directory)).toBe("runtime-settings-file");
    await second.close();
    expect(settingsProtection(keysPath, directory)).toBeUndefined();
    expect(settingsProtection(userDataPath, directory)).toBeUndefined();
  });
});
