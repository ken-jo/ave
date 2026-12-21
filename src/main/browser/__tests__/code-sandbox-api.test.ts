import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { buildBrowserCodeSandboxChild } from "../../../__tests__/support/browser-code-sandbox-bundle.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import * as children from "../../managed-child-processes.js";
import { runCodeInChild } from "../browser-code-sandbox-process.js";
import * as protocol from "../browser-code-sandbox-protocol.js";

const runtime = vi.hoisted(() => ({ mainDir: "" }));
vi.mock("../../main-paths.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../main-paths.js")>(),
  get mainDir() { return runtime.mainDir; },
}));
// Route every launch through spawnManaged so the same spy covers all platforms.
vi.mock("../browser-code-holder-admission.js", () => ({
  browserCodeHolderUnavailableReason: () => "offline-holder-inactive",
}));

beforeAll(async () => {
  runtime.mainDir = mkdtempSync(join(tmpdir(), "ave-code-api-"));
  await buildBrowserCodeSandboxChild(runtime.mainDir);
});
afterAll(() => cleanupTmpDir(runtime.mainDir));
afterEach(() => vi.restoreAllMocks());

const INVALID_APIS = [
  { namespace: "unknown", methods: ["tabs"] },
  { namespace: "browser", methods: ["tabs", "toString"] },
] as const;
const CODE = "return await browser.tabs({})";

it.each(INVALID_APIS)("rejects $namespace with $methods before launch", async api => {
  const launch = vi.spyOn(children, "spawnManaged");
  const dispatch = vi.fn();
  // @ts-expect-error Exercise runtime validation outside the closed API.
  await expect(runCodeInChild({ ...api, code: CODE, dispatch }))
    .rejects.toMatchObject({ code: "sandbox-protocol", message: "Invalid code sandbox API" });
  expect(launch).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

// Change only the wire frame after host validation, leaving the host's method set intact.
function sendRunWithApi(api: { readonly namespace: string; readonly methods: readonly string[] }): void {
  const encode = protocol.encodeCodeSandboxFrame;
  vi.spyOn(protocol, "encodeCodeSandboxFrame").mockImplementationOnce(message => {
    if (message.type !== "run") throw new Error("Expected a run frame");
    return encode({ ...message, ...api } as protocol.CodeSandboxHostMessage);
  });
}

it.each(INVALID_APIS)("rejects $namespace with $methods in the child", async api => {
  const launch = vi.spyOn(children, "spawnManaged");
  const dispatch = vi.fn();
  sendRunWithApi(api);
  await expect(runCodeInChild({ namespace: "browser", methods: ["tabs"], code: CODE, dispatch }))
    .rejects.toMatchObject({ code: "sandbox-protocol", message: "Invalid run payload" });
  expect(launch).toHaveBeenCalledOnce();
  expect(dispatch).not.toHaveBeenCalled();
});

it("refuses a valid method outside the run's subset before dispatch", async () => {
  const dispatch = vi.fn();
  sendRunWithApi({ namespace: "browser", methods: ["snapshot", "tabs"] });
  await expect(runCodeInChild({ namespace: "browser", methods: ["snapshot"], code: CODE, dispatch }))
    .rejects.toMatchObject({ code: "sandbox-protocol", message: "Invalid browser call request from sandbox" });
  expect(dispatch).not.toHaveBeenCalled();
});
