import { aveHome } from "../shared/ave-home.js";
import { readAveHomeInput } from "../shared/ave-home-trust.js";
import { McpGovernance } from "./mcp-governance.js";
import { normalizedServers } from "./server-config.js";
import { userServerFingerprint, userServerTrustSecretId } from "./user-server-trust.js";
import { mcpSelectedCredentialKey, mcpSelectionPath, parseMcpSelection, selectedMcpPackageMatchesLaunch, usesWindowsMcpSelection } from "./windows-mcp-selection.js";

/** Boot reads demand only. Migration, secret updates and server registration belong to the manager. */
export async function hasMcpHolderDemand(readSecret: (key: string) => Promise<string | null>, path = mcpSelectionPath(aveHome())): Promise<boolean> {
  const input = await readAveHomeInput(path);
  if (input.status !== "trusted") return false;
  const document = JSON.parse(input.bytes.toString("utf8"));
  const servers = normalizedServers(document).filter(server => server.sandboxEnabled === true);
  if (!servers.length) return false;
  const policy = new McpGovernance();
  const selection = usesWindowsMcpSelection(path) ? parseMcpSelection(document) : undefined;
  for (const server of servers) {
    if (!policy.validateUserConfig(server).valid || selection && !selectedMcpPackageMatchesLaunch(selection, server)) continue;
    const key = userServerTrustSecretId(server.id);
    const revision = selection?.credentials[key];
    if (selection && !revision) continue;
    if (await readSecret(revision ? mcpSelectedCredentialKey(key, revision) : key) === userServerFingerprint(server)) return true;
  }
  return false;
}
