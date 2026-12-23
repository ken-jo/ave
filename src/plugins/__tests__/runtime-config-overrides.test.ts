import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rm } from "node:fs/promises";
import {
  makeTestPluginRuntime,
  makeTestPluginRuntimeFixture,
  writeTestPlugin,
  writeTestPluginRegistry,
  type TestPluginRuntimeFixture,
  stopTestPluginRuntimes,
} from "./test-helpers.js";
import { startPreparedRuntime } from "./prepared-runtime.js";

describe("PluginRuntime config overrides", () => {
  let fixture: TestPluginRuntimeFixture;

  beforeEach(async () => {
    fixture = await makeTestPluginRuntimeFixture({ prefix: "ave-runtime-config-" });
  });

  afterEach(async () => {
    const stopped = await stopTestPluginRuntimes();
    await rm(fixture.rootDir, { recursive: true, force: true });
    expect(stopped).toEqual({ unfinished: [], leftHomes: [] });
  });

  async function installConfigPlugin(input: {
    id: string;
    tool: string;
    entrySource: string;
    manifest?: Record<string, unknown>;
  }): Promise<void> {
    const { manifestPath } = await writeTestPlugin(fixture, {
      id: input.id,
      tools: [input.tool],
      entrySource: input.entrySource,
      manifest: {
        name: input.id,
        ...input.manifest,
      },
    });
    await writeTestPluginRegistry(fixture, [
      { id: input.id, manifestPath, enabled: true },
    ]);
  }

  it("applies updated plugin config overrides after restartAll", async () => {
    await installConfigPlugin({
      id: "config-plugin",
      tool: "config_echo",
      entrySource: `export default async function createPlugin(ctx) {
  return { handlers: { "config_echo": async () => ctx.config.apiKey ?? "missing" } };
}
`,
      manifest: { name: "Config Plugin" },
    });

    const runtime = makeTestPluginRuntime(
      fixture,
      {
        configOverrides: {
          "config-plugin": { apiKey: "before" },
        },
      },
    );

    await runtime.startAll();
    await expect(runtime.call("config_echo")).resolves.toBe("before");

    runtime.setConfigOverride("config-plugin", { apiKey: "after" });
    await runtime.restartAll();

    await expect(runtime.call("config_echo")).resolves.toBe("after");
  });

  it("keeps what the host prepared when the user's options are saved, until the next preparation or the removal", async () => {
    let prepared: Record<string, unknown> | undefined = { preparedTool: "/prepared/tool" };
    const { runtime, config, stop } = await startPreparedRuntime("prepared-plugin", () => ({ configOverride: prepared }));
    try {
      await expect(config()).resolves.toEqual({ preparedTool: "/prepared/tool" });
      // As right after a start, the prepared value wins over a saved one of the same name.
      runtime.setConfigOverride("prepared-plugin", { limit: 3, preparedTool: "/saved/tool" });
      await expect(runtime.restartPlugin("prepared-plugin", { skipPreparation: true })).resolves.toBe("started");
      await expect(config()).resolves.toEqual({ limit: 3, preparedTool: "/prepared/tool" });

      runtime.setConfigOverride("prepared-plugin", {});
      prepared = { otherTool: "/prepared/other" };
      await expect(runtime.restartPlugin("prepared-plugin")).resolves.toBe("started");
      await expect(config()).resolves.toEqual({ otherTool: "/prepared/other" });

      prepared = undefined;
      await runtime.removePlugin("prepared-plugin");
      expect(runtime.getConfigOverride("prepared-plugin")).toBeUndefined();
      await runtime.addPlugin("prepared-plugin");
      await expect(config()).resolves.toEqual({});
      // Without a prepared value, the saved options are all there is.
      runtime.setConfigOverride("prepared-plugin", { limit: 4 });
      await expect(runtime.restartPlugin("prepared-plugin", { skipPreparation: true })).resolves.toBe("started");
      await expect(config()).resolves.toEqual({ limit: 4 });
    } finally {
      await stop();
    }
  });

  it("clears plugin-specific config overrides on removePlugin", async () => {
    await installConfigPlugin({
      id: "remove-config-plugin",
      tool: "remove_config_echo",
      entrySource: `export default async function createPlugin(ctx) {
  return { handlers: { "remove_config_echo": async () => ctx.config.apiKey ?? "missing" } };
}
`,
      manifest: { name: "Remove Config Plugin" },
    });

    const runtime = makeTestPluginRuntime(
      fixture,
      {
        configOverrides: {
          "remove-config-plugin": { apiKey: "stale" },
        },
      },
    );

    await runtime.startAll();
    await expect(runtime.call("remove_config_echo")).resolves.toBe("stale");

    await runtime.removePlugin("remove-config-plugin");
    await runtime.addPlugin("remove-config-plugin");

    await expect(runtime.call("remove_config_echo")).resolves.toBe("missing");
  });

  it("does not fire global onDisable while restartAll atomically replaces a generation", async () => {
    await installConfigPlugin({
      id: "cleanup-plugin",
      tool: "cleanup_echo",
      entrySource: `export default async function createPlugin() {
  return {
    handlers: {
      "cleanup_echo": async () => "ok",
    },
    stop: async () => {},
  };
}
`,
      manifest: {
        name: "Cleanup Plugin",
      },
    });

    const events: string[] = [];
    const runtime = makeTestPluginRuntime(fixture, {
      onDisable: (pluginId) => events.push(`disable:${pluginId}`),
    });

    await runtime.startAll();
    events.length = 0;
    await runtime.restartAll();

    // Publish the replacement before retiring predecessor effects; global onDisable would erase the new projection.
    expect(events).toEqual([]);
    await expect(runtime.call("cleanup_echo")).resolves.toBe("ok");
  });

  it("backfills configSchema defaults when neither manifest.config nor overrides set the key", async () => {
    await installConfigPlugin({
      id: "schema-default-plugin",
      tool: "schema_default_echo",
      entrySource: `export default async function createPlugin(ctx) {
  return { handlers: { "schema_default_echo": async () => ctx.config.hubServerUrl ?? "MISSING" } };
}
`,
      manifest: {
        name: "Schema Default Plugin",
        description: "Verifies host backfills configSchema.default.",
        configSchema: {
          properties: {
            hubServerUrl: {
              type: "string",
              default: "https://example.test",
            },
          },
        },
      },
    });
    // Runtime context must include schema defaults even when no saved override exists.
    const runtime = makeTestPluginRuntime(fixture, {
      configOverrides: {},
    });
    await runtime.startAll();
    await expect(runtime.call("schema_default_echo")).resolves.toBe(
      "https://example.test",
    );
  });

  it("plugin-specific override wins over configSchema default", async () => {
    await installConfigPlugin({
      id: "override-wins-plugin",
      tool: "override_wins_echo",
      entrySource: `export default async function createPlugin(ctx) {
  return { handlers: { "override_wins_echo": async () => ctx.config.hubServerUrl } };
}
`,
      manifest: {
        name: "Override Wins Plugin",
        description: "Verifies override > configSchema default.",
        configSchema: {
          properties: {
            hubServerUrl: {
              type: "string",
              default: "https://default.test",
            },
          },
        },
      },
    });
    const runtime = makeTestPluginRuntime(fixture, {
      configOverrides: {
        "override-wins-plugin": { hubServerUrl: "https://override.test" },
      },
    });
    await runtime.startAll();
    await expect(runtime.call("override_wins_echo")).resolves.toBe(
      "https://override.test",
    );
  });
});
