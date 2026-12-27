import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";
/** Create signed artifact stores only when verified downloads are available. */
import { McpGovernance } from "../../mcp/mcp-governance.js";
import { McpManager } from "../../mcp/mcp-manager.js";
import { AuthRedirectCatchers } from "../../main/auth-redirect-catcher.js";
import { requireDesktopHost } from "../host-runtime.js";
import { createElicitationResolverFactory } from "../../mcp/mcp-elicitation-resolver.js";
// External and loopback servers share the disconnect sink and event shape.
import { createLogger } from "../../lib/logger.js";
import { registerSavedWriteFolderSource } from "../../permissions/saved-write-folders.js";
import type { BootContext } from "../context.js";

const log = createLogger("ave");

export async function setupMcp(ctx: BootContext, registerDisconnect: (disconnect: () => Promise<void>) => void): Promise<void> {
  const { approvalGate, toolRegistry } = ctx;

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
    ctx.host.desktop?.serverDisconnected,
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
  registerSavedWriteFolderSource(() => mcpManager.savedWriteFolders());
  // An interrupted boot can own a process before discovery publishes any tools.
  let stopped = false;
  registerDisconnect(() => {
    stopped = true;
    return mcpManager.disconnectAll();
  });
  try {
    const configs = await mcpManager.loadFromConfig(process.platform === "win32" ? { boot: true } : undefined);
    if (!stopped && (configs.length > 0 || process.platform === "win32")) {
      await mcpManager.connectAll();
      log.info("boot: MCP servers connected");
    }
  } catch (err) {
    log.warn("boot: MCP initialization failed (non-fatal): %s", (err as Error).message);
  }
  if (!stopped) mcpGovernance.startPolicyRefresh((revokedIds) => {
    void mcpManager.handlePolicyWithdrawal(revokedIds).catch((err) => {
      log.error({ err }, "boot: MCP policy withdrawal failed");
    });
  });

  ctx.mcpGovernance = mcpGovernance;
  ctx.mcpManager = mcpManager;
}
