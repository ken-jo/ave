import { rm } from "node:fs/promises";
import type { PluginStartPreparationReturn } from "../runtime/types.js";
import {
  makeTestPluginRuntime, makeTestPluginRuntimeFixture, stopTestPluginRuntimes, writeTestPlugin, writeTestPluginRegistry,
} from "./test-helpers.js";

/** A real runtime with one started plugin; `config()` is the configuration its running code was given. */
export async function startPreparedRuntime(
  pluginId: string,
  prepare: () => PluginStartPreparationReturn = () => ({ configOverride: { preparedTool: "/prepared/tool" } }),
) {
  const fixture = await makeTestPluginRuntimeFixture({ prefix: "ave-runtime-prepared-" });
  const { manifestPath } = await writeTestPlugin(fixture, {
    id: pluginId,
    tools: ["config_read"],
    entrySource: `export default async function createPlugin(ctx) {
  return { handlers: { "config_read": async () => JSON.stringify(ctx.config) } };
}
`,
    manifest: { name: pluginId },
  });
  await writeTestPluginRegistry(fixture, [{ id: pluginId, manifestPath, enabled: true }]);
  const runtime = makeTestPluginRuntime(fixture, { preparePluginStart: prepare });
  await runtime.startAll();
  return {
    runtime,
    config: async () => JSON.parse(String(await runtime.call("config_read"))) as Record<string, unknown>,
    stop: async () => {
      await stopTestPluginRuntimes();
      await rm(fixture.rootDir, { recursive: true, force: true });
    },
  };
}
