import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configureHostResources, getConfiguredHostResources } from "../../main/host-resources.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { assertMxcBootstrapDigest, resolveMxcHolderBootstrap } from "../mxc-holder-bootstrap.js";
import { MxcImagePathUnverifiedError } from "../mxc-extension-errors.js";

let root: string;
let helper: string;
withSourceHostResources();

const bytes = "built helper bytes";
const digest = createHash("sha256").update(bytes).digest("hex");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mxc-helper-trust-"));
  helper = join(root, "ave-job.exe");
  writeFileSync(helper, bytes);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("accepts the pinned digest", () => {
  expect(() => assertMxcBootstrapDigest(helper, digest)).not.toThrow();
});

it("detects replacement on a digest recheck", () => {
  assertMxcBootstrapDigest(helper, digest);
  writeFileSync(helper, "changed helper bytes");
  expect(() => assertMxcBootstrapDigest(helper, digest)).toThrow(MxcImagePathUnverifiedError);
});

it.runIf(process.platform === "win32" && /^(x64|arm64)$/u.test(process.arch))(
  "resolves the packaged helper from the bundle pin",
  () => {
    const previous = getConfiguredHostResources();
    const resourcePath = join(root, "resources");
    const bootstrap = join(resourcePath, "windows-job", process.arch, "ave-job.exe");
    mkdirSync(dirname(bootstrap), { recursive: true });
    writeFileSync(bootstrap, bytes);
    configureHostResources({ resourcePath, isPackaged: true });
    vi.stubGlobal("__AVE_WINDOWS_JOB_SHA256__", digest);
    try {
      expect(resolveMxcHolderBootstrap()).toEqual({ path: bootstrap, sha256: digest });
      writeFileSync(bootstrap, "changed helper bytes");
      expect(resolveMxcHolderBootstrap).toThrow(MxcImagePathUnverifiedError);
    } finally {
      vi.unstubAllGlobals();
      if (previous !== undefined) configureHostResources(previous);
    }
  },
);
