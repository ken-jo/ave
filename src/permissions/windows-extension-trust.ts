import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { SecretStore } from "../lib/protected-secret-store.js";
import { openFeatureNamespace, prepareAuthorityFileDirectory } from "../main/storage/feature-namespace.js";
import { assertAveHomeInputWritable, readAveHomeInputSync } from "../shared/ave-home-trust.js";
import { canonicalStringify } from "../shared/canonical-json.js";
import type { TrustedHostCause } from "./windows-extension-launch.js";

export interface WindowsLaunchPathIdentity {
  readonly path: string;
  readonly volumeSerial: string;
  readonly fileId: string;
}

interface WindowsLaunchFileIdentity extends WindowsLaunchPathIdentity {
  readonly digest: string;
}

export interface ExactLaunchDefinition {
  readonly owner: string;
  readonly project: { readonly kind: "user" } | { readonly kind: "project"; readonly id: string; readonly root: WindowsLaunchPathIdentity };
  readonly kind: "plugin-child" | "mcp-stdio" | "plugin-hook";
  readonly componentId: string;
  readonly source: string;
  readonly generation: string;
  readonly command?: string;
  readonly packageHash?: string | null;
  readonly image: WindowsLaunchFileIdentity;
  readonly scripts: readonly WindowsLaunchFileIdentity[];
  readonly packagedBootstrap?: { readonly archive: WindowsLaunchPathIdentity; readonly member: string; readonly digest: string };
  readonly argv: readonly string[];
  readonly environmentFingerprint: string;
  readonly cwd: WindowsLaunchPathIdentity;
  readonly route: "ordinary-windows";
  readonly cause: TrustedHostCause;
}

const WINDOWS_EXTENSION_TRUST_FILE = "windows-extension-trust.json";
const WINDOWS_EXTENSION_FINGERPRINT_SECRET = "permissions.windowsExtensionFingerprint";
const DEFINITION_ID = /^[a-f0-9]{64}$/u;
const RECEIPT_REVISION = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

export async function windowsExtensionFingerprintKey(secrets: SecretStore): Promise<Buffer> {
  let saved = secrets.read(WINDOWS_EXTENSION_FINGERPRINT_SECRET, 64);
  if (saved === null) {
    const key = randomBytes(32);
    if (!secrets.createIfAbsent) {
      secrets.write(WINDOWS_EXTENSION_FINGERPRINT_SECRET, key.toString("hex"));
      return key;
    }
    if (await secrets.createIfAbsent(WINDOWS_EXTENSION_FINGERPRINT_SECRET, key.toString("hex"))) return key;
    saved = secrets.read(WINDOWS_EXTENSION_FINGERPRINT_SECRET, 64);
  }
  if (!saved || !DEFINITION_ID.test(saved)) throw new Error("Windows extension trust key is invalid");
  return Buffer.from(saved, "hex");
}

export function fingerprintWindowsExtensionEnvironment(env: Readonly<NodeJS.ProcessEnv>, key: Buffer): string {
  return createHmac("sha256", key).update("windows-extension-environment-v1\0").update(canonicalStringify(env)).digest("hex");
}

export function sealWindowsExtensionDefinition(definition: ExactLaunchDefinition, key: Buffer): string {
  return createHmac("sha256", key).update("windows-extension-definition-v1\0").update(canonicalStringify(definition)).digest("hex");
}

interface TrustFile {
  readonly version: 1;
  readonly receipts: Readonly<Record<string, string>>;
}

interface TrustStorage {
  /** Undefined represents a trusted absence. All other read errors must throw. */
  read(): unknown;
  write(value: TrustFile): void;
}

const namespace = openFeatureNamespace("permissions", undefined, { role: "authority" });

export function prepareWindowsExtensionTrustStorage(): Promise<void> {
  return prepareAuthorityFileDirectory(join(namespace.dir, WINDOWS_EXTENSION_TRUST_FILE));
}

const storage: TrustStorage = {
  read() {
    const input = readAveHomeInputSync(join(namespace.dir, WINDOWS_EXTENSION_TRUST_FILE), { requireRegularFile: true });
    if (input.status === "absent") return undefined;
    if (input.status !== "trusted") throw new Error("Windows extension trust file is unverified");
    return JSON.parse(input.bytes.toString("utf8")) as unknown;
  },
  write(value) {
    assertAveHomeInputWritable(join(namespace.dir, WINDOWS_EXTENSION_TRUST_FILE));
    namespace.writeExistingJsonSync(WINDOWS_EXTENSION_TRUST_FILE, value);
  },
};

/** Exact receipts under docs/design/windows-extension-policy-contract.md#trusted-windows-host-launch. */
export class WindowsExtensionTrust {
  private readonly failedWrites = new Set<string>();
  private generation = 0;

  get epoch(): number { return this.generation; }

  constructor(private readonly store: TrustStorage = storage) {}

  private receipts(): TrustFile["receipts"] {
    const value = this.store.read();
    if (value === undefined) return {};
    if (typeof value === "object" && value !== null && "version" in value && value.version === 1 && "receipts" in value) {
      const { receipts } = value;
      if (typeof receipts === "object" && receipts !== null && !Array.isArray(receipts) &&
        Object.entries(receipts).every(([id, revision]) => DEFINITION_ID.test(id) && typeof revision === "string" && RECEIPT_REVISION.test(revision))) {
        return receipts as TrustFile["receipts"];
      }
    }
    throw new Error("Windows extension trust file is invalid");
  }

  revision(id: string): string | undefined {
    const receipts = this.receipts();
    return !this.failedWrites.has(id) && Object.hasOwn(receipts, id) ? receipts[id] : undefined;
  }

  remember(id: string, isCurrent: () => boolean): string {
    const receipts = this.receipts();
    if (!DEFINITION_ID.test(id) || !isCurrent()) throw new Error("Windows extension trust decision is stale");
    const revision = randomUUID();
    this.write(id, { ...receipts, [id]: revision });
    return revision;
  }

  revoke(id: string): boolean {
    const receipts = { ...this.receipts() };
    if (!Object.hasOwn(receipts, id)) return false;
    delete receipts[id];
    this.write(id, receipts);
    return true;
  }

  revokeAll(): void {
    const ids = Object.keys(this.receipts());
    this.generation++;
    if (ids.length === 0) return;
    for (const id of ids) this.failedWrites.add(id);
    this.store.write({ version: 1, receipts: {} });
    this.failedWrites.clear();
  }

  private write(id: string, receipts: TrustFile["receipts"]): void {
    this.failedWrites.add(id);
    this.store.write({ version: 1, receipts });
    this.failedWrites.delete(id);
  }
}
