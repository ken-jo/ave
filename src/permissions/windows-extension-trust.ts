import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { SecretStore } from "../lib/protected-secret-store.js";
import { createSerialQueue } from "../lib/with-file-lock.js";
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
      await secrets.write(WINDOWS_EXTENSION_FINGERPRINT_SECRET, key.toString("hex"));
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
  write(value: TrustFile, current: () => boolean, committed: () => void): void | Promise<void>;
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
  async write(value, current, committed) {
    const path = join(namespace.dir, WINDOWS_EXTENSION_TRUST_FILE);
    assertAveHomeInputWritable(path);
    const saved = await namespace.writeExistingJson(WINDOWS_EXTENSION_TRUST_FILE, value, () => {
      assertAveHomeInputWritable(path);
      return current();
    }, committed);
    if (!saved) throw new Error("Windows extension trust decision is stale");
  },
};

/** Exact receipts under docs/design/windows-extension-policy-contract.md#trusted-windows-host-launch. */
export class WindowsExtensionTrust {
  private readonly serialize = createSerialQueue();
  private readonly failedWrites = new Set<string>();
  private readonly revoking = new Map<string, symbol>();
  private clearing = 0;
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
    return !this.clearing && !this.revoking.has(id) && !this.failedWrites.has(id) && Object.hasOwn(receipts, id) ? receipts[id] : undefined;
  }

  remember(id: string, isCurrent: () => boolean, committed?: (revision: string) => void): Promise<string> {
    const epoch = this.generation;
    return this.serialize(async () => {
      const receipts = this.receipts();
      const current = () => epoch === this.generation && !this.revoking.has(id) && isCurrent();
      if (!DEFINITION_ID.test(id) || !current()) throw new Error("Windows extension trust decision is stale");
      const revision = randomUUID();
      await this.write(id, receipts, { ...receipts, [id]: revision }, current, () => committed?.(revision));
      return revision;
    });
  }

  revoke(id: string): Promise<boolean> {
    // Invalidate outstanding permits immediately, even while another write holds the queue.
    const token = Symbol();
    this.revoking.set(id, token);
    return this.serialize(async () => {
      try {
        const before = this.receipts();
        const receipts = { ...before };
        if (!Object.hasOwn(receipts, id)) return false;
        delete receipts[id];
        await this.write(id, before, receipts, () => true);
        return true;
      } finally { if (this.revoking.get(id) === token) this.revoking.delete(id); }
    });
  }

  revokeAll(): Promise<void> {
    this.generation++;
    this.clearing++;
    return this.serialize(async () => {
      try {
        const before = this.receipts();
        const ids = Object.keys(before);
        if (ids.length === 0) return;
        for (const id of ids) this.failedWrites.add(id);
        await this.store.write({ version: 1, receipts: {} }, () => this.matches(before), () => {});
        this.failedWrites.clear();
      } finally { this.clearing--; }
    });
  }

  private matches(before: TrustFile["receipts"]): boolean {
    const now = this.receipts();
    return Object.keys(now).length === Object.keys(before).length
      && Object.entries(before).every(([id, revision]) => now[id] === revision);
  }

  private async write(
    id: string, before: TrustFile["receipts"], receipts: TrustFile["receipts"], current: () => boolean, committed?: () => void,
  ): Promise<void> {
    try {
      await this.store.write({ version: 1, receipts }, () => this.matches(before) && current(), () => {
        this.failedWrites.delete(id);
        committed?.();
      });
    } catch (error) {
      this.failedWrites.add(id);
      throw error;
    }
  }
}
