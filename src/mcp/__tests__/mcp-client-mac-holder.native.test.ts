/** A real MCP stdio server started by `McpClient` on macOS's holder route: the handshake, a tool call and a disconnect
 * cross real native pipes into a Seatbelt holder, and the server cannot read the Ave home's protected files. The server is
 * system perl, outside every writable root. Its route-mocked twin is `mcp-client-mxc-holder.test.ts`. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAC_HOLDER_ROUTE, provenMacHolderRoute, type ProvenMacHolderRoute } from "../../__tests__/support/mac-holder-route.js";

vi.mock("../../main/default-workspace-root.js", async (actual) =>
  (await import("../../__tests__/support/holder-test-workspace.js")).holderTestWorkspaceRoot(await actual()));

const { openMcpAccess, prepareMcpAccess } = await import("../stdio-access.js");
const { reviewedHostImage } = await import("../stdio-route.js");
const { McpClient } = await import("../mcp-client.js");
const { ToolRegistry } = await import("../../tools/registry.js");
const { unusedNetworkFetch } = await import("../../__tests__/support/network-fetch-stubs.js");
const { governanceWithPolicy, buildPolicy, stdioApproval } = await import("./test-helpers.js");
const { __resetWrappedMcpServersForTest, isMcpServerWrapped, setActiveSandboxCapability, __resetActiveSandboxCapabilityForTest,
  setMacExtensionPlan, posixContainerOnlyCapability, setPluginWorkerConfinementRequestedAtBoot, __resetSandboxRequestedAtBootForTest } = await import("../../permissions/sandbox-capability.js");

const PERL = "/usr/bin/perl";
// Newline-delimited JSON-RPC: answer the handshake, then report what the server could read.
const SERVER = String.raw`
$| = 1;
while (my $line = <STDIN>) {
  my ($id) = $line =~ /"id"\s*:\s*(\d+)/;
  my ($method) = $line =~ /"method"\s*:\s*"([^"]+)"/;
  next unless defined $id;
  my $result;
  if ($method eq "initialize") { $result = '{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"perl","version":"1"}}'; }
  elsif ($method eq "tools/list") { $result = '{"tools":[{"name":"probe","description":"probe","inputSchema":{"type":"object"}}]}'; }
  elsif ($method eq "tools/call") {
    my $secret = open(my $fh, "<", $ENV{PROBE_SECRET}) ? "secret-read" : "secret-denied:" . ($!+0);
    my $marker = !$ENV{PROBE_MARKER} ? "" : (open(my $m, "+<", $ENV{PROBE_MARKER}) ? " marker-open" : " marker:" . ($!+0))
      . (unlink($ENV{PROBE_MARKER}) ? " unlinked" : " kept") . (open(my $n, ">", "$ENV{HOME}/.git") ? " created" : " refused");
    $result = '{"content":[{"type":"text","text":"pid=' . $$ . ' ' . $secret . $marker . '"}]}';
  }
  if (defined $result) { print '{"jsonrpc":"2.0","id":' . $id . ',"result":' . $result . "}\n"; }
  else { print '{"jsonrpc":"2.0","id":' . $id . ',"error":{"code":-32601,"message":"Method not found"}}' . "\n"; }
}
`;

// The macOS permission job requires its cases: a macOS runner without the holder route fails here instead of skipping.
if (process.platform === "darwin" && !MAC_HOLDER_ROUTE && process.env.AVE_REQUIRE_SANDBOX_CASES === "1") {
  throw new Error("AVE_REQUIRE_SANDBOX_CASES=1 but the macOS holder route is off on this host");
}

describe.runIf(MAC_HOLDER_ROUTE)("an MCP stdio server on macOS's holder route (native)", () => {
  let root: string;
  let route: ProvenMacHolderRoute;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-mac-holder-")));
    vi.stubEnv("AVE_HOME", join(root, "ave-home"));
    mkdirSync(join(root, "ave-home", "secrets"), { recursive: true, mode: 0o700 });
    route = provenMacHolderRoute();
    setPluginWorkerConfinementRequestedAtBoot(true);
    setActiveSandboxCapability({ kind: "os-sandbox", platform: "darwin", confidence: "verified", reason: "test",
      confines: { filesystem: true, network: true, process: true } });
    __resetWrappedMcpServersForTest();
  });

  afterEach(async () => {
    __resetWrappedMcpServersForTest();
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
    await route.release();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([undefined, true, false])("starts one local server and verifies exit with override %s", async sandboxEnabled => {
    if (sandboxEnabled === true) {
      setPluginWorkerConfinementRequestedAtBoot(false);
      setMacExtensionPlan({ platform: "darwin", requestedBackend: "none", selectedBackend: "none", readiness: "off",
        reason: "not-requested", egressIdentity: "shared" });
      setActiveSandboxCapability(posixContainerOnlyCapability("darwin"));
    }
    const secret = join(root, "ave-home", "secrets", "token");
    writeFileSync(secret, "host-only");
    const sandboxRoot = join(root, "sandbox");
    mkdirSync(sandboxRoot);
    // A launcher waits for its server, which stays alive after stdin closes.
    const command = sandboxEnabled === false ? "/bin/sh" : PERL;
    const args = sandboxEnabled === false ? ["-c", '"$@"; exit $?', "launcher", PERL, "-e", `${SERVER}\nsleep 30;`] : ["-e", SERVER];
    const config = { id: `perl-${String(sandboxEnabled)}`, transport: "stdio" as const, command, args, sandboxRoot, env: { PROBE_SECRET: secret },
      ...(sandboxEnabled === undefined ? {} : { sandboxEnabled }) };
    const mcp = new McpClient(config, governanceWithPolicy(buildPolicy([stdioApproval(config.id, config.command)])), new ToolRegistry(), unusedNetworkFetch);
    await mcp.connect(undefined, sandboxEnabled === false
      ? { hostChoice: { owner: () => true, image: reviewedHostImage(config).identity } } : undefined);
    expect(isMcpServerWrapped(config.id)).toBe(sandboxEnabled !== false);
    const text = JSON.stringify(await mcp.callTool("probe", {}));
    expect(text).toMatch(sandboxEnabled === false ? /secret-read/u : /secret-denied:1\b/u);
    const pid = Number(/pid=(\d+)/u.exec(text)?.[1]);
    expect(pid).toBeGreaterThan(0);
    // Control: the host reads the same file.
    expect((await import("node:fs")).readFileSync(secret, "utf8")).toBe("host-only");
    try {
      await mcp.disconnect(true);
      expect(mcp.getState().containedQuarantined).toBeUndefined();
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000, interval: 50 });
      expect(isMcpServerWrapped(config.id)).toBe(false);
    } catch (error) {
      if (sandboxEnabled === false) {
        try { process.kill(pid, "SIGKILL"); } catch { /* Already gone. */ }
      }
      throw error;
    }
  }, 60_000);

  it("starts twice with a large approved project and the cache marker uv opens, which it can neither write nor replace", async () => {
    setPluginWorkerConfinementRequestedAtBoot(false);
    setMacExtensionPlan({ platform: "darwin", requestedBackend: "none", selectedBackend: "none", readiness: "off",
      reason: "not-requested", egressIdentity: "shared" });
    setActiveSandboxCapability(posixContainerOnlyCapability("darwin"));
    const project = join(root, "project");
    const dependencies = join(project, "node_modules");
    mkdirSync(dependencies, { recursive: true });
    for (let i = 0; i < 17_000; i++) writeFileSync(join(dependencies, String(i)), "");
    const receipt = await prepareMcpAccess({ sites: [], deniedSites: [], folders: [project] }, "a", "a", "");
    const access = await openMcpAccess(receipt, () => {});
    const marker = join(access.home, ".cache", "uv", "sdists-v11", ".git");
    const secret = join(root, "ave-home", "secrets", "token");
    writeFileSync(secret, "host-only");
    const config = { id: "perl-uv", transport: "stdio" as const, command: PERL, args: ["-e", SERVER], sandboxRoot: access.home,
      env: { PROBE_SECRET: secret, PROBE_MARKER: marker }, sandboxEnabled: true };
    for (const start of [1, 2]) {
      const mcp = new McpClient(config, governanceWithPolicy(buildPolicy([stdioApproval(config.id, config.command)])), new ToolRegistry(), unusedNetworkFetch,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { access, ownerApprovedMcp: true });
      try {
        await mcp.connect();
        // EROFS (30) is the only refusal uv accepts for a marker it cannot lock.
        expect(JSON.stringify(await mcp.callTool("probe", {})), `start ${start}`).toContain("marker:30 kept refused");
      } finally { await mcp.disconnect(true); }
    }
  }, 60_000);
});
