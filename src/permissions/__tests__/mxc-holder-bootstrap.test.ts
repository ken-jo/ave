import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { assertMxcBootstrapDigest } from "../mxc-holder-bootstrap.js";
import { MxcImagePathUnverifiedError } from "../mxc-extension-errors.js";

let root: string;
let helper: string;
const bytes = "release helper bytes";
const digest = createHash("sha256").update(bytes).digest("hex");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mxc-helper-trust-"));
  helper = join(root, "ave-job.exe");
  writeFileSync(helper, bytes);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("accepts the certified digest", () => {
  expect(() => assertMxcBootstrapDigest(helper, digest)).not.toThrow();
});

it("detects replacement on a digest recheck", () => {
  assertMxcBootstrapDigest(helper, digest);
  writeFileSync(helper, "changed helper bytes");
  expect(() => assertMxcBootstrapDigest(helper, digest)).toThrow(MxcImagePathUnverifiedError);
});
