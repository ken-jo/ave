/** The container check can pass while a plugin is being started: the start then begins again once, prepared for the container. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface StartedChild { readonly contained: boolean; readonly python: boolean }
const children = vi.hoisted(() => ({ made: [] as StartedChild[], beforeChild: undefined as (() => void) | undefined }));
vi.mock("../../isolation/out-of-process-plugin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../isolation/out-of-process-plugin.js")>();
  const { isMxcExtensionBackendSelected } = await import("../../../sandbox/wrap-bundled-command.js");
  const { MxcNativeEntryRequiredError } = await import("../../../permissions/mxc-extension-errors.js");
  return {
    ...actual,
    createOutOfProcessPluginFactory: (spec: Parameters<typeof actual.createOutOfProcessPluginFactory>[0]) => async () => {
      children.beforeChild?.();
      const contained = spec.prepareMxcChild !== undefined;
      // The start guard refuses an ordinary child once a container is selected.
      if (!contained && isMxcExtensionBackendSelected()) throw new MxcNativeEntryRequiredError();
      children.made.push({ contained, python: spec.managedPython !== undefined });
      return { handlers: { late_ping: async () => "pong" } };
    },
  };
});

import { planWindowsSandbox } from "../../../boot/steps/windows-sandbox-plan.js";
import { __resetWindowsSandboxSubstrateForTest, setPluginWorkerConfinementRequestedAtBoot, setWindowsSandboxSubstrate } from "../../../permissions/sandbox-capability.js";
import { isMxcExtensionBackendSelected } from "../../../sandbox/wrap-bundled-command.js";
import { agentPluginsDocument, makeTestPluginRuntime, stopTestPluginRuntimes } from "../../__tests__/test-helpers.js";
import { HOST_PROTOCOL_VERSION } from "../../isolation/host-api-wire.js";
import { buildInstallReceipt } from "../../plugin-install-receipt.js";
import type { PluginRuntimeOptions } from "../../runtime.js";
import { canonicalJSON } from "../../secret-access/canonical-json.js";
import type { PluginManifest } from "../../types.js";

const ID = "late-route";
const manifest: PluginManifest = {
  id: ID, name: ID, version: "1.0.0", entry: "entry.mjs", description: "Late route fixture.",
  requires: { hostProtocol: HOST_PROTOCOL_VERSION }, python: { managedBy: "ave" },
  tools: [{ name: "late_ping", description: "Return a ping reply.", inputSchema: { type: "object", properties: {} }, _meta: { ui: { visibility: ["model"] } } }],
};

function publish(state: "late" | "ready"): void {
  setWindowsSandboxSubstrate(planWindowsSandbox({
    shellRequested: false, workerRequested: true, mxc: { state: "available" }, windowsBuild: null,
    extensionMxc: state === "ready" ? { state: "available" } : { state: "unavailable", reason: "readiness-deadline" },
  }).substrate);
}

let root: string;
let afterPreparation: (() => void) | undefined;
const prepare = vi.fn<NonNullable<PluginRuntimeOptions["preparePluginStart"]>>(async () => {
  const confined = isMxcExtensionBackendSelected();
  await Promise.resolve();
  afterPreparation?.();
  return { configOverride: { pythonExecutable: "python" }, ...(confined ? { managedPython: {} as never } : {}) };
});

async function install() {
  const pluginsRoot = join(root, "plugins");
  const pluginRoot = join(pluginsRoot, ID);
  const cacheRoot = join(root, "cache");
  const document = agentPluginsDocument(manifest);
  await mkdir(pluginRoot, { recursive: true });
  await mkdir(join(cacheRoot, ID), { recursive: true });
  await writeFile(join(pluginRoot, "plugin.json"), JSON.stringify(document), "utf8");
  await writeFile(join(pluginRoot, "entry.mjs"), "export default async () => ({ handlers: {} });\n", "utf8");
  const { receipt } = await buildInstallReceipt(pluginRoot, {
    pluginId: ID, version: manifest.version, installSource: "marketplace", artifactSha256: "a".repeat(64),
    signerKeyId: "test-v1", files: ["entry.mjs", "plugin.json"], installedAt: new Date(0).toISOString(),
  });
  const receiptRaw = JSON.stringify(receipt);
  const registryEntry = { installSource: "user" as const, manifestSha256: createHash("sha256").update(canonicalJSON(document)).digest("hex") };
  const registryPath = join(pluginsRoot, "registry.json");
  await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ id: ID, manifestPath: `${ID}/plugin.json`, ...registryEntry }] }), "utf8");
  await writeFile(join(cacheRoot, ID, "install-receipt.json"), receiptRaw, "utf8");
  const runtime = makeTestPluginRuntime({ rootDir: root, registryPath, pluginsRoot }, { installReceiptCacheRoot: cacheRoot, preparePluginStart: prepare });
  const durableCommit = vi.fn(async () => "committed");
  const activate = () => runtime.activatePreparedArtifact({ installId: ID, pluginRoot, manifest, receiptRaw, registryEntry, durableCommit });
  return { runtime, activate, durableCommit };
}

/** The container becomes ready once, at the given moment of the next start. */
function becomesReady(moment: "preparation" | "child"): void {
  const once = () => { afterPreparation = children.beforeChild = undefined; publish("ready"); };
  if (moment === "preparation") afterPreparation = once;
  else children.beforeChild = once;
}

const UNCONFINED = { contained: false, python: false };
const ISOLATED = { contained: true, python: true };

describe.runIf(process.platform === "win32")("a container that becomes ready during a plugin start", () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ave-late-route-"));
    setPluginWorkerConfinementRequestedAtBoot(true);
    publish("late");
  });
  afterEach(async () => {
    await stopTestPluginRuntimes();
    __resetWindowsSandboxSubstrateForTest();
    setPluginWorkerConfinementRequestedAtBoot(false);
    afterPreparation = children.beforeChild = undefined;
    children.made.length = 0;
    prepare.mockClear();
    await rm(root, { recursive: true, force: true });
  });

  it.each(["preparation", "child"] as const)("isolates a marketplace activation with its Python (ready after the %s)", async (moment) => {
    const { activate, durableCommit } = await install();
    becomesReady(moment);
    await (await activate()).retirement;
    expect(children.made).toEqual([ISOLATED]);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(durableCommit).toHaveBeenCalledOnce();
  });

  it.each(["preparation", "child"] as const)("isolates a restart with its Python (ready after the %s)", async (moment) => {
    const { runtime, activate } = await install();
    await (await activate()).retirement;
    becomesReady(moment);
    await expect(runtime.restartPlugin(ID)).resolves.not.toBe("failed");
    expect(children.made).toEqual([UNCONFINED, ISOLATED]);
  });

  it.each(["preparation", "child"] as const)("isolates a boot start with its Python (ready after the %s)", async (moment) => {
    const { runtime } = await install();
    becomesReady(moment);
    await runtime.startAll();
    await vi.waitFor(() => expect(children.made).toEqual([ISOLATED]));
    await vi.waitFor(async () => expect(await runtime.call("late_ping")).toBe("pong"));
  });

  it("fails a start for another reason once, without a second try", async () => {
    const { activate } = await install();
    children.beforeChild = () => { throw new Error("entry is broken"); };
    await expect(activate()).rejects.toThrow("entry is broken");
    expect(prepare).toHaveBeenCalledOnce();
  });

  it("gives a plugin that runs without a container one when it is turned off and on", async () => {
    const { runtime, activate } = await install();
    await (await activate()).retirement;
    publish("ready");
    await runtime.setPluginEnabled(ID, false);
    await runtime.setPluginEnabled(ID, true);
    expect(children.made).toEqual([UNCONFINED, ISOLATED]);
  });
});
