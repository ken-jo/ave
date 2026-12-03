import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AGENT_PLUGINS_SCHEMA_URL, AVE_EXTENSION_NAMESPACE } from "../../../src/plugins/public-contract.js";

export const LINKED_EXTENSION_ID = "linked-hello";
export const LINKED_EXTENSION_ENTRY = "dist/hostPlugin.js";
export const LINKED_EXTENSION_TOOL = "linked_hello";
export const LINKED_EXTENSION_VERSION = "1.0.0";
export const INSTALLED_EXTENSION_VERSION = "2.0.0";
export const INSTALLED_SOURCE_ID = "linked-hello-fixtures";

const AUTHORITY = {
  capabilities: [],
  requires: { hostProtocol: "5", minAppVersion: "0.15.0" },
};

export function linkedExtensionEntry(greeting: "v1" | "v2" | "installed"): string {
  return `export default function createPlugin() {
  return {
    handlers: {
      ${LINKED_EXTENSION_TOOL}: async () => ({ greeting: ${JSON.stringify(greeting)} }),
    },
  };
}
`;
}

async function writeExtension(folder: string, version: string, greeting: "v1" | "installed"): Promise<void> {
  const entry = join(folder, LINKED_EXTENSION_ENTRY);
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(entry, linkedExtensionEntry(greeting));
  await writeFile(join(folder, "plugin.json"), JSON.stringify({
    $schema: AGENT_PLUGINS_SCHEMA_URL,
    name: LINKED_EXTENSION_ID,
    version,
    description: "Return a versioned greeting.",
    extensions: {
      [AVE_EXTENSION_NAMESPACE]: {
        ...AUTHORITY,
        entry: LINKED_EXTENSION_ENTRY,
        tools: [{
          name: LINKED_EXTENSION_TOOL,
          description: "Return the active build's greeting.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          annotations: { readOnlyHint: true },
          _meta: { ui: { visibility: ["model", "app"] } },
        }],
      },
    },
  }));
}

export async function writeLinkedExtension(folder: string): Promise<void> {
  await writeExtension(folder, LINKED_EXTENSION_VERSION, "v1");
}

export async function writeInstalledExtensionSource(folder: string): Promise<void> {
  const packagePath = `plugins/${LINKED_EXTENSION_ID}`;
  const packageFolder = join(folder, packagePath);
  await writeExtension(packageFolder, INSTALLED_EXTENSION_VERSION, "installed");
  await writeFile(join(folder, "marketplace.json"), JSON.stringify({
    schemaVersion: 2,
    name: INSTALLED_SOURCE_ID,
    displayName: "Linked Extension Fixtures",
    packages: [{ kind: "plugin", name: LINKED_EXTENSION_ID, path: packagePath }],
  }));
  await writeFile(join(packageFolder, "ave-package.json"), JSON.stringify({
    schemaVersion: 2,
    kind: "plugin",
    name: LINKED_EXTENSION_ID,
    version: INSTALLED_EXTENSION_VERSION,
    minAppVersion: AUTHORITY.requires.minAppVersion,
    hostProtocol: AUTHORITY.requires.hostProtocol,
    payload: { authority: AUTHORITY, artifact: { tree: packagePath } },
  }));
}
