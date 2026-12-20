import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configureHostResources, getConfiguredHostResources } from "../../main/host-resources.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import {
  assertMxcBootstrapDigest, mxcProbeHelperPath, mxcProbeHelperWarning, mxcStartProbeHelper, resolveMxcHolderBootstrap, resolveOptionalMxcProbeBootstrap, verifyMxcProbeBootstrap,
} from "../mxc-holder-bootstrap.js";
import { protectedReadDenyCovering } from "../os-sandbox.js";
import { resolveWindowsJobLauncher } from "../../main/windows-job-launcher.js";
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

it("verifies the start-probe helper as one ordinary pinned file and never throws", () => {
  expect(verifyMxcProbeBootstrap(helper, digest)).toMatchObject({ kind: "verified", path: helper, sha256: digest });
  expect(verifyMxcProbeBootstrap(helper, "0".repeat(64))).toEqual({ kind: "unverified", path: helper, reason: "digest mismatch" });
  expect(verifyMxcProbeBootstrap(join(root, "missing.exe"), digest)).toEqual({ kind: "absent" });
  expect(verifyMxcProbeBootstrap(root, digest)).toEqual({ kind: "unverified", path: root, reason: "not an ordinary file" });
});

it.runIf(process.platform !== "win32")("refuses a symbolic link to the pinned helper", () => {
  const link = join(root, "link.exe");
  symlinkSync(helper, link);
  expect(verifyMxcProbeBootstrap(link, digest)).toEqual({ kind: "unverified", path: link, reason: "not an ordinary file" });
});

it("finds the start-probe helper where the host launches jobs from, in the packaged and the dev layout", () => {
  expect(mxcProbeHelperPath({ resourcePath: "C:\\Program Files\\Ave\\resources", isPackaged: true }, "x64"))
    .toBe("C:\\Program Files\\Ave\\resources\\windows-job\\x64\\ave-job.exe");
  expect(mxcProbeHelperPath({ resourcePath: "D:\\src\\ave\\resources", isPackaged: false }, "arm64"))
    .toBe("D:\\src\\ave\\resources\\windows-job\\arm64\\ave-job.exe");
});

it.runIf(process.platform === "win32" && /^(x64|arm64)$/u.test(process.arch))(
  "verifies the dev checkout's job launcher against the pin, as in the packaged layout",
  () => {
    const previous = getConfiguredHostResources();
    const resources = join(root, "checkout", "resources");
    const launcher = join(resources, "windows-job", process.arch, "ave-job.exe");
    mkdirSync(dirname(launcher), { recursive: true });
    writeFileSync(launcher, bytes);
    try {
      for (const isPackaged of [false, true]) {
        configureHostResources({ resourcePath: resources, isPackaged });
        expect(resolveWindowsJobLauncher()).toBe(launcher);
        vi.stubGlobal("__AVE_WINDOWS_JOB_SHA256__", digest);
        expect(resolveOptionalMxcProbeBootstrap()).toMatchObject({ kind: "verified", path: launcher });
        vi.stubGlobal("__AVE_WINDOWS_JOB_SHA256__", "0".repeat(64));
        expect(resolveOptionalMxcProbeBootstrap()).toEqual({ kind: "unverified", path: launcher, reason: "digest mismatch" });
        vi.unstubAllGlobals();
      }
    } finally {
      vi.unstubAllGlobals();
      if (previous !== undefined) configureHostResources(previous);
    }
  },
);

it("resolves no start-probe helper without a bundle pin", () => {
  vi.stubGlobal("__AVE_WINDOWS_JOB_SHA256__", null);
  try {
    expect(resolveOptionalMxcProbeBootstrap()).toEqual({ kind: "absent" });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("names the path and reason, never file contents, when the start-probe helper is not the pinned file", () => {
  writeFileSync(helper, "secret-looking helper bytes");
  const found = verifyMxcProbeBootstrap(helper, digest);
  if (found.kind !== "unverified") throw new Error("Expected an unverified helper");
  const warning = mxcProbeHelperWarning(found.path, found.reason, "resolve");
  expect(warning).toBe(`MXC start-probe helper ${helper} is not the pinned ave-job.exe (digest mismatch); capability SIDs not used`);
  expect(warning).not.toContain("secret-looking");
});

it("reports a replaced or touched start-probe helper as no longer intact", () => {
  const granted = mxcStartProbeHelper(verifyMxcProbeBootstrap(helper, digest), () => undefined);
  expect(granted?.path).toBe(helper);
  expect(granted?.check()).toBeUndefined();
  utimesSync(helper, new Date(2001, 0, 1), new Date(2001, 0, 1));
  expect(granted?.check()).toBe("identity changed");
  const again = mxcStartProbeHelper(verifyMxcProbeBootstrap(helper, digest), () => undefined);
  writeFileSync(helper, "changed helper bytes");
  expect(again?.check()).toBe("digest mismatch");
  rmSync(helper);
  expect(again?.check()).toBe("missing");
});

it("withholds the start-probe grant when the protected read floor covers either spelling or cannot be checked", () => {
  const verified = verifyMxcProbeBootstrap(helper, digest);
  const floorRoot = join(root, "protected");
  const covering = (path: string) => protectedReadDenyCovering(path, [floorRoot, root]);
  expect(mxcStartProbeHelper(verified, covering)).toBeUndefined();
  const canonicalOnly = (path: string) => protectedReadDenyCovering(path, [floorRoot]);
  expect(mxcStartProbeHelper(verified, canonicalOnly, () => join(floorRoot, "ave-job.exe"))).toBeUndefined();
  expect(mxcStartProbeHelper(verified, canonicalOnly, () => { throw new Error("unresolvable"); })).toBeUndefined();
  expect(mxcStartProbeHelper(verified, canonicalOnly)?.path).toBe(helper);
  expect(mxcStartProbeHelper(verified, () => { throw new Error("floor unreadable"); })).toBeUndefined();
  expect(mxcStartProbeHelper({ kind: "absent" }, () => undefined)).toBeUndefined();
  expect(mxcStartProbeHelper({ kind: "unverified", path: helper, reason: "digest mismatch" }, () => undefined)).toBeUndefined();
});
