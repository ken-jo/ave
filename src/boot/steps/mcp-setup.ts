import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";
/** Create signed artifact stores only when verified downloads are available. */
import { McpGovernance } from "../../mcp/mcp-governance.js";
import { McpManager } from "../../mcp/mcp-manager.js";
import { AuthRedirectCatchers } from "../../main/auth-redirect-catcher.js";
import { requireDesktopHost } from "../host-runtime.js";
import { createElicitationResolverFactory } from "../../mcp/mcp-elicitation-resolver.js";
// External and loopback servers share the disconnect sink and event shape.
import { createMcpServerDisconnectedSink } from "../../mcp/mcp-server-disconnect-sink.js";
import { createLogger } from "../../lib/logger.js";
import type { BootContext } from "../context.js";
import { raceWithAbort } from "../../shared/abortable-deadline.js";
import { pendingWindowsBootConfinement } from "../../permissions/windows-boot-confinement.js";

const log = createLogger("ave");

export async function setupMcp(ctx: BootContext, startupSignal?: AbortSignal): Promise<void> {
  const { approvalGate, toolRegistry } = ctx;
  ctx.mcpStartupSettled = undefined;
  ctx.stopMcpStartup = undefined;

  const mcpGovernance = new McpGovernance();
  // Route server elicitation through the host approval gate.
  const mcpInputResolverFactory = createElicitationResolverFactory({
    approvalGate,
    onApprovalFailure: (requestId, outcome) => logPermissionEvent("mcp_elicitation_refused", { sessionId: permissionLogId("mcp-elicitation"), requestId: permissionLogId(requestId, "uuid"), outcome: permissionLogId(outcome) }, "warn"),
  });
  const mcpManager = new McpManager(
    mcpGovernance,
    toolRegistry,
    ctx.singleHopNetworkFetch,
    undefined,
    mcpInputResolverFactory,
    // Resolve the window manager at emit time; it is installed after boot context creation.
    createMcpServerDisconnectedSink({ getAllWindows: () => ctx.host.desktop?.getAppWindows() ?? [] }),
    ctx.settingsService,
    {
      redirectCatchers: new AuthRedirectCatchers(),
      deviceCodePresentation: ctx.host.desktop?.deviceCodePresentation,
      openAuthorizationUrl: async (url, options) => {
        await requireDesktopHost(ctx.host).openOAuthLogin(url, options);
      },
      secrets: {
        getSecret: (key) => ctx.settingsService.getEncryptedSecret(key),
        // The session checks canStoreEncrypted() before any flow starts; this guard keeps a write fail-closed.
        setSecret: async (key, value) => {
          if (!await ctx.settingsService.isSecretStorageEncrypted()) throw new Error("MCP authorization requires encrypted storage");
          await ctx.settingsService.setSecret(key, value, { requireEncrypted: true });
        },
        deleteSecret: (key) => ctx.settingsService.deleteSecret(key),
        canStoreEncrypted: () => ctx.settingsService.isSecretStorageEncrypted(),
      },
    },
  );
  try {
    const configs = await mcpManager.loadFromConfig(process.platform === "win32" ? { boot: true } : undefined);
    if (configs.length > 0 || process.platform === "win32") {
      const connect = async (signal?: AbortSignal): Promise<void> => {
        if (signal?.aborted) return;
        await mcpManager.connectAll(signal);
        log.info("boot: MCP servers connected");
      };
      const startup = pendingWindowsBootConfinement();
      if (startup === undefined) await connect(startupSignal);
      else {
        const controller = new AbortController();
        const signal = startupSignal === undefined ? controller.signal : AbortSignal.any([startupSignal, controller.signal]);
        const settled = raceWithAbort(startup, signal).then(() => connect(signal)).catch((error: unknown) => {
          if (!signal.aborted) log.warn({ error }, "boot: MCP initialization failed (non-fatal)");
        });
        ctx.mcpStartupSettled = settled;
        ctx.stopMcpStartup = async () => {
          controller.abort();
          await settled;
        };
      }
    }
  } catch (err) {
    log.warn("boot: MCP initialization failed (non-fatal): %s", (err as Error).message);
  }
  mcpGovernance.startPolicyRefresh((revokedIds) => {
    void mcpManager.handlePolicyWithdrawal(revokedIds).catch((err) => {
      log.error({ err }, "boot: MCP policy withdrawal failed");
    });
  });

  ctx.mcpGovernance = mcpGovernance;
  ctx.mcpManager = mcpManager;
}
