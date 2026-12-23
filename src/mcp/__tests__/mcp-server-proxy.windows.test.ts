/** Real unconfined servers that report the proxy variables they were started with. */
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useVerifiedAveHomePrivacy as installVerifiedAveHomePrivacy } from "../../__tests__/support/ave-home-privacy.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { closeProxyDoor, configureProxyDoor, proxyDoorUrl } from "../../main/proxy-door.js";
import { ToolRegistry } from "../../tools/registry.js";
import { McpClient } from "../mcp-client.js";
import { reviewedHostImage } from "../stdio-route.js";
import type { McpStdioServerConfig } from "../types.js";
import { buildPolicy, governanceWithPolicy, stdioApproval } from "./test-helpers.js";

const node = process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath;
const SERVER = `
const names = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY"];
const facts = Buffer.from(JSON.stringify(names.map(name => process.env[name] ?? null))).toString("base64");
const answers = {
  initialize: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "proxied", version: "1" } },
  "tools/list": { tools: [{ name: "facts", inputSchema: { type: "object" } }] },
  "tools/call": { content: [{ type: "text", text: "facts=" + facts }] },
};
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  const answer = answers[method] ? { result: answers[method] } : { error: { code: -32601, message: "Method not found" } };
  if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...answer }) + "\\n");
}).on("close", () => process.exit());
`;
const LOCAL = "localhost,127.0.0.1,::1";
const OWN = "http://own.test:1";

describe.runIf(process.platform === "win32")("an unconfined server while a proxy is entered", () => {
  withSourceHostResources();
  installVerifiedAveHomePrivacy();
  let root: string;
  let door: string;

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-proxy-")));
    writeFileSync(join(root, "server.cjs"), SERVER);
    configureProxyDoor({ inUse: () => true, routes: async () => [] });
    door = await proxyDoorUrl() ?? "";
  });
  afterAll(async () => {
    await closeProxyDoor();
    configureProxyDoor({ inUse: () => false, routes: async () => [] });
    await cleanupTmpDir(root);
  });

  const environmentOf = async (env: Record<string, string>, extra: Partial<McpStdioServerConfig>) => {
    const config: McpStdioServerConfig = { id: "proxied", transport: "stdio", command: node, args: [join(root, "server.cjs")], cwd: root, env, ...extra };
    const client = new McpClient(config, governanceWithPolicy(buildPolicy([stdioApproval(config.id, node)])), new ToolRegistry(), unusedNetworkFetch);
    try {
      await client.connect(undefined, extra.sandboxEnabled === false
        ? { hostChoice: { owner: () => true, image: reviewedHostImage(config).identity } } : undefined);
      const result = JSON.stringify(await client.callTool("facts", {}));
      return JSON.parse(Buffer.from(/facts=([\w+/=]+)/u.exec(result)?.[1] ?? "", "base64").toString());
    } finally {
      await client.disconnect(true);
    }
  };

  describe.each([
    ["with the ordinary start", {}], ["with confinement turned off", { sandboxEnabled: false }],
  ] as const)("%s", (_start, extra) => {
    it("gets the entered proxy", async () => {
      expect(door).toMatch(/^http:/u);
      expect(await environmentOf({}, extra)).toEqual([door, door, LOCAL, "1"]);
    });

    it("keeps a proxy from its own settings", async () => {
      expect(await environmentOf({ https_proxy: OWN }, extra)).toEqual([OWN, null, null, null]);
    });

    it.each(["NO_PROXY", "no_proxy"])("keeps %s from its own settings", async name => {
      expect(await environmentOf({ [name]: "internal.test" }, extra)).toEqual([door, door, "internal.test", "1"]);
    });
  });
});
