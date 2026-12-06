import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, lstatSync, promises as fs, readlinkSync, statSync, unlinkSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix } from "node:path";
import type { DocumentEngineInstallationError, DocumentEngineInstallationState } from "../shared/document-engine.js";
import { fetchPublicHttpResponse } from "../core/network-guard.js";
import type { AtomicFileIdentity } from "../lib/atomic-file.js";
import { isLinuxSocketFilterProven } from "../permissions/mxc-linux.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { openFeatureNamespace, writeFileAtomicAtPathIf, type FeatureNamespaceHandle } from "./storage/feature-namespace.js";
import { assertCodexLocations, captureNativePathRoute } from "./codex-executable-location.js";
import { hashExecutableFile, openExecutableFile } from "./codex-executable-artifact.js";
import { DOCUMENT_ENGINE_IMPORT_EXTENSION } from "./document-engine-release-pins.js";
import { verifyDocumentEngineAppSignature, type DocumentEngineSignaturePurpose, type DocumentEngineSignatureTiming } from "./document-engine-signature.js";
import { runDocumentEngineSystemCommand } from "./document-engine-system-command.js";
import { hostPlatform } from "../shared/platform.js";

/**
 * The document engine is LibreOffice as the user installed it, like any other app (owner decision 2026-11-28): Ave
 * neither downloads nor confines it, and the document feature runs only while it is installed. Ave verifies the app it
 * finds (the publisher's code signature on macOS, a system-owned location on Linux) and supplies only the
 * pinned HWP import extension, which it downloads into its own namespace.
 */

export class DocumentEngineInstallError extends Error {
  constructor(readonly code: DocumentEngineInstallationError, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DocumentEngineInstallError";
  }
}

export interface DocumentEngineVerificationTiming extends DocumentEngineSignatureTiming {
  extensionMs?: number;
}

export interface VerifiedDocumentEngineInstallation {
  readonly root: string;
  readonly executable: string;
  readonly unopkg: string;
  readonly version: string;
  readonly extensionPath: string;
  readonly extensionSha256: string;
  assertCurrent(): void;
  /** Rechecks the app identity, the macOS bundle seal and the pinned extension bytes. Same-user in-place writes
   * between the recheck and process creation are outside this guarantee on every platform. */
  verifyBeforeSpawn(signal: AbortSignal, timing?: DocumentEngineVerificationTiming): Promise<void>;
}

interface AdmittedDocumentEngineInstallation extends VerifiedDocumentEngineInstallation {
  verifyMacReadiness(signal: AbortSignal): Promise<void>;
}

/** Where the app was found; nothing here is trusted until it is admitted. */
interface InstalledApp { readonly root: string; readonly executable: string; readonly unopkg: string }

/** Schema 3 records only Ave's own part: the slot holding the pinned extension. Schema 2 was the Ave-installed engine. */
interface InstallationReceipt { schema: 2 | 3; slot: string }
interface ReadInstallationReceipt extends InstallationReceipt { readonly identity: PathIdentity }
interface Admission { readonly promise: Promise<AdmittedDocumentEngineInstallation>; settled: boolean }
interface DownloadPin { url: string; bytes: number; sha256?: string }
interface PathIdentity {
  readonly path: string;
  readonly stat: BigIntStats;
  readonly target?: string;
  readonly follow?: true;
  readonly ancestor?: true;
}
type ProgressState = DocumentEngineInstallationState & {
  phase: Exclude<DocumentEngineInstallationState["phase"], "ready" | "unsupported">;
  version: "";
};

const namespace = openFeatureNamespace("document-engine", undefined, { role: "ordinary" });
/** Per app and extension identity; a failed admission stays failed until its inputs or the lifecycle change. */
const installations = new Map<string, Admission>();
let networkFetch: typeof fetch | undefined;
let installing = false;
let uninstalling = false;
let lifecycleGeneration = 0;
let transientState: { root: string; state: ProgressState } | undefined;

/** The host supplies its proxy-aware, credential-free single-hop transport. */
export function initializeDocumentEngineInstallationNetwork(fetchImpl: typeof fetch): void {
  networkFetch = fetchImpl;
}

let candidatesForTest: readonly InstalledApp[] | undefined;

/** @internal tests only: install locations in place of the platform's standard ones. */
export function _setDocumentEngineAppCandidatesForTest(candidates: readonly InstalledApp[] | undefined): void {
  candidatesForTest = candidates;
}

function unsupportedReason(): "unsupported-platform" | "linux-socket-filter-unavailable" | undefined {
  if (process.platform === "linux") return isLinuxSocketFilterProven() ? undefined : "linux-socket-filter-unavailable";
  if (process.platform !== "darwin" && candidatesForTest === undefined) return "unsupported-platform";
  return undefined;
}

function assertEngineSupported(): void {
  const reason = unsupportedReason();
  if (reason !== undefined) throw new DocumentEngineInstallError(reason, reason === "linux-socket-filter-unavailable"
    ? "Linux Unix socket filtering is unavailable" : "Document engine platform is unsupported");
}

/** The app's standard locations. Discovery is independent of the current boot's execution gate. */
function appCandidates(): readonly InstalledApp[] {
  if (candidatesForTest !== undefined) return candidatesForTest;
  if (process.platform === "linux") {
    return ["/usr/lib/libreoffice", "/usr/lib64/libreoffice"].map(root => ({
      root, executable: join(root, "program", "soffice"), unopkg: join(root, "program", "unopkg"),
    }));
  }
  if (process.platform !== "darwin") return [];
  return ["/Applications/LibreOffice.app", join(homedir(), "Applications", "LibreOffice.app")].map(root => ({
    root, executable: join(root, "Contents", "MacOS", "soffice"), unopkg: join(root, "Contents", "MacOS", "unopkg"),
  }));
}

/** A regular file this process may execute (the effective permission, not the mode bits alone). */
async function isExecutableFile(path: string): Promise<boolean> {
  const stat = await fs.stat(path).catch(() => undefined);
  return stat?.isFile() === true && await fs.access(path, constants.X_OK).then(() => true, () => false);
}

/** Find the first complete app. Linux keeps the original spelling so admission also checks symbolic link routes. */
async function findInstalledApp(): Promise<InstalledApp | undefined> {
  for (const candidate of appCandidates()) {
    if (!await isExecutableFile(candidate.executable) || !await isExecutableFile(candidate.unopkg)) continue;
    if (process.platform === "linux") return candidate;
    return { root: await fs.realpath(candidate.root), executable: await fs.realpath(candidate.executable),
      unopkg: await fs.realpath(candidate.unopkg) };
  }
  return undefined;
}

/** Whether the user installed LibreOffice where Ave looks for it; nothing is verified or written. */
export async function isDocumentEngineAppInstalled(): Promise<boolean> {
  return unsupportedReason() === undefined && await findInstalledApp() !== undefined && unsupportedReason() === undefined;
}

function captureIdentity(path: string): PathIdentity {
  const stat = lstatSync(path, { bigint: true });
  return Object.freeze({ path, stat, ...(stat.isSymbolicLink() ? { target: readlinkSync(path) } : {}) });
}

function statIdentity(stat: BigIntStats, ancestor?: true): string {
  const protection = [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid];
  // Unrelated entries under a system directory can change without changing its protection.
  return (ancestor ? protection : [...protection, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs]).join(":");
}

function assertIdentities(identities: readonly PathIdentity[]): void {
  for (const identity of identities) {
    const current = (identity.follow ? statSync : lstatSync)(identity.path, { bigint: true });
    if (statIdentity(identity.stat, identity.ancestor) !== statIdentity(current, identity.ancestor)
      || identity.target !== undefined && readlinkSync(identity.path) !== identity.target) {
      throw new Error("Document engine identity changed after verification");
    }
  }
}

async function capturePathIdentities(path: string, paths?: typeof posix): Promise<readonly PathIdentity[]> {
  const components: PathIdentity[] = [];
  const { leaf } = await captureNativePathRoute(path, component => {
    const identity = captureIdentity(component);
    components.push(identity);
    return identity;
  }, paths);
  return [
    ...components.map((entry): PathIdentity => entry !== leaf && entry.stat.isDirectory() ? { ...entry, ancestor: true } : entry),
    { path, stat: leaf.stat, follow: true },
  ];
}

async function captureAppIdentities(app: InstalledApp): Promise<readonly PathIdentity[]> {
  const paths = [app.root, app.executable, app.unopkg];
  if (process.platform === "darwin") paths.push(appVersionPath(app));
  const pathModule = process.platform === "linux" ? posix : undefined;
  const routes = await Promise.all(paths.map(path => capturePathIdentities(path, pathModule)));
  return routes.flat();
}

function appVersionPath(app: Pick<InstalledApp, "root">): string {
  return join(app.root, "Contents", "Info.plist");
}

async function readAppVersion(app: InstalledApp, signal: AbortSignal): Promise<string> {
  const version = (await runDocumentEngineSystemCommand("/usr/bin/plutil",
    ["-extract", "CFBundleShortVersionString", "raw", appVersionPath(app)], signal)).trim();
  if (!/^\d+(\.\d+){1,3}$/u.test(version)) throw new Error("Document engine version is unreadable");
  return version;
}

async function assertMacAppSignature(root: string, signal: AbortSignal, purpose: DocumentEngineSignaturePurpose,
  invalidate?: (error: DocumentEngineInstallError) => DocumentEngineInstallError,
  timing?: DocumentEngineSignatureTiming): Promise<void> {
  try { await verifyDocumentEngineAppSignature(root, signal, purpose, timing); }
  catch (error) {
    signal.throwIfAborted();
    const failure = new DocumentEngineInstallError("signature-failed", "Document engine app signer is invalid", { cause: error });
    throw invalidate ? invalidate(failure) : failure;
  }
}

/** Verify the install and both program routes before executing the installed app. */
async function assertLinuxAppLocation(app: InstalledApp): Promise<void> {
  await assertCodexLocations([
    { path: app.root, kind: "directory" },
    { path: app.executable, kind: "executable" },
    { path: app.unopkg, kind: "executable" },
  ], { requireRootOwnership: true });
  const [root, executable, unopkg] = await Promise.all([
    fs.realpath(app.root), fs.realpath(app.executable), fs.realpath(app.unopkg),
  ]);
  const program = posix.join(root, "program");
  if (posix.dirname(executable) !== program || posix.dirname(unopkg) !== program) {
    throw new Error("Document engine executables are outside the system installation");
  }
}

function assertLinuxAppExecutables(app: InstalledApp, identities: readonly PathIdentity[]): void {
  accessSync(app.executable, constants.X_OK);
  accessSync(app.unopkg, constants.X_OK);
  // Compare the protected route, leaf mode and owner against the snapshot taken before probing access.
  assertIdentities(identities);
}

/**
 * Admit the app once per identity. On macOS both executables must be the bundle's own (their real
 * paths directly in the canonical root's Contents/MacOS), and the publisher's seal (TDF Developer ID and Gatekeeper) is
 * verified over that whole bundle, so neither executable nor the version it reports comes from outside it.
 */
async function admitInstalledApp(app: InstalledApp, identities: readonly PathIdentity[], signal: AbortSignal): Promise<string> {
  if (process.platform === "linux") {
    await assertLinuxAppLocation(app);
    assertLinuxAppExecutables(app, identities);
    const output = await runDocumentEngineSystemCommand(app.executable, ["--version"], signal, () => {
      assertEngineSupported();
      assertLinuxAppExecutables(app, identities);
    });
    const version = /^LibreOffice (\d+(?:\.\d+){1,3})(?:\s|$)/mu.exec(output)?.[1];
    if (version === undefined) throw new Error("Document engine version is unreadable");
    return version;
  }
  const macos = join(app.root, "Contents", "MacOS");
  if (dirname(app.executable) !== macos || dirname(app.unopkg) !== macos) {
    throw new DocumentEngineInstallError("signature-failed", "Document engine executables are outside the signed app bundle");
  }
  const versionPath = appVersionPath(app);
  if (await fs.realpath(versionPath) !== versionPath || !(await fs.lstat(versionPath)).isFile()) {
    throw new DocumentEngineInstallError("signature-failed", "Document engine version is outside the signed app bundle");
  }
  await assertMacAppSignature(app.root, signal, "admission");
  assertIdentities(identities);
  return readAppVersion(app, signal);
}

async function assertNamespace(): Promise<boolean> {
  try {
    const info = await fs.lstat(namespace.dir);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new DocumentEngineInstallError("integrity-failed", "Document engine namespace is not a plain directory");
    await assertCodexLocations([{ path: namespace.dir, kind: "private-directory", routeKind: "native" }]);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function assertPrivateSlot(slot: string): Promise<void> {
  try {
    if (!await assertNamespace()) throw new Error("Document engine namespace is missing");
    await assertCodexLocations([{ path: slot, kind: "private-directory", routeKind: "native" }]);
  } catch (error) {
    throw new DocumentEngineInstallError("integrity-failed", "Document engine private slot could not be verified", { cause: error });
  }
}

/**
 * The receipt of the confined Linux x64 payload earlier Ave builds installed, validated as they validated it (seven keys,
 * schema 2, their release identity, a slot name and two digests). Accepted only for removal.
 */
function isLegacyLinuxReceipt(receipt: Record<string, unknown>): boolean {
  const digest = (value: unknown): boolean => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  return process.platform === "linux" && process.arch === "x64" && Object.keys(receipt).length === 7 && receipt.schema === 2
    && receipt.version === "26.8.1" && receipt.platform === "linux" && receipt.arch === "x64"
    && typeof receipt.slot === "string" && /^slot-[a-f0-9-]{36}$/.test(receipt.slot)
    && digest(receipt.treeDigest) && digest(receipt.identityDigest);
}

/** Receipt validation is independent of whether this Linux boot can use the engine. */
async function readReceipt(): Promise<ReadInstallationReceipt | null> {
  if (!await assertNamespace()) return null;
  const path = join(namespace.dir, "installation.json");
  let handle;
  try { handle = await fs.open(path, constants.O_RDONLY | hostPlatform.posixOpenFlags(constants.O_NOFOLLOW)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new DocumentEngineInstallError("integrity-failed", "Document engine receipt cannot be opened", { cause: error });
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size > 4_096n) throw new Error("Invalid receipt file");
    const buffer = Buffer.alloc(4_097);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const after = await handle.stat({ bigint: true });
    if (BigInt(bytesRead) !== info.size || statIdentity(info) !== statIdentity(after)) {
      throw new Error("Receipt changed during read");
    }
    const raw: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid receipt");
    const receipt = raw as Record<string, unknown>;
    const identity = { path, stat: info };
    // Linux schema 2 is the old x64 payload. Its full identity is required, even on a boot offering the new engine.
    if (process.platform === "linux" && receipt.schema === 2) {
      if (!isLegacyLinuxReceipt(receipt)) throw new Error("Invalid legacy receipt identity");
      return { schema: 2, slot: receipt.slot as string, identity };
    }
    if (process.platform !== "linux" && unsupportedReason() !== undefined) {
      throw new Error("Receipt on an unsupported platform");
    }
    if ((receipt.schema !== 2 && receipt.schema !== 3) || typeof receipt.slot !== "string" || !/^slot-[a-f0-9-]{36}$/.test(receipt.slot)
      || receipt.schema === 3 && Object.keys(receipt).length !== 2) throw new Error("Invalid receipt identity");
    return { schema: receipt.schema, slot: receipt.slot, identity };
  } catch (error) { throw new DocumentEngineInstallError("integrity-failed", "Document engine receipt is invalid", { cause: error }); }
  finally { await handle.close(); }
}

async function verifyFile(path: string, bytes: number, sha256: string, signal: AbortSignal): Promise<PathIdentity> {
  signal.throwIfAborted();
  const handle = await openExecutableFile(path);
  let stat: BigIntStats;
  try {
    stat = await handle.stat({ bigint: true });
    if (stat.nlink !== 1n || stat.size !== BigInt(bytes) || await hashExecutableFile(handle) !== sha256
      || statIdentity(stat) !== statIdentity(await handle.stat({ bigint: true }))) {
      throw new DocumentEngineInstallError("integrity-failed", "Document engine artifact hash does not match its release pin");
    }
  } finally { await handle.close(); }
  signal.throwIfAborted();
  return { path, stat };
}

/** An unsupported platform reports exactly main's payload, so its card and status read as they did before. */
const UNSUPPORTED_STATE = Object.freeze({ phase: "unsupported", version: "26.8.1",
  downloadBytes: DOCUMENT_ENGINE_IMPORT_EXTENSION.bytes, downloadedBytes: 0, installedBytes: 0 });

function stateFor(phase: ProgressState["phase"]): ProgressState {
  const bytes = DOCUMENT_ENGINE_IMPORT_EXTENSION.bytes;
  return { phase, version: "", downloadBytes: bytes, downloadedBytes: 0, installedBytes: bytes };
}

function assertCurrentReceipt(receipt: ReadInstallationReceipt): void {
  try { assertIdentities([receipt.identity]); }
  catch (error) {
    throw new DocumentEngineInstallError("integrity-failed", "Document engine receipt changed after verification", { cause: error });
  }
}

function matchesCommittedReceipt(stat: BigIntStats | undefined, identity: AtomicFileIdentity): boolean {
  return stat?.isFile() === true && stat.dev === identity.dev && stat.ino === identity.ino
    && stat.birthtimeNs === identity.birthtimeNs;
}

async function publishDocumentEngineState<T>(admission: AdmittedDocumentEngineInstallation, receipt: ReadInstallationReceipt,
  publish: (state: DocumentEngineInstallationState) => T, signal = new AbortController().signal): Promise<T> {
  await assertPrivateSlot(dirname(admission.extensionPath));
  if (process.platform === "darwin") await admission.verifyMacReadiness(signal);
  signal.throwIfAborted();
  admission.assertCurrent();
  assertCurrentReceipt(receipt);
  const bytes = DOCUMENT_ENGINE_IMPORT_EXTENSION.bytes;
  return publish({ phase: "ready", version: admission.version, downloadBytes: bytes, downloadedBytes: bytes, installedBytes: bytes });
}

function bindInstallation(app: InstalledApp, version: string, extensionPath: string, key: string,
  anchors: readonly PathIdentity[]): AdmittedDocumentEngineInstallation {
  const generation = lifecycleGeneration;
  const namespaceRoot = namespace.dir;
  let failure: DocumentEngineInstallError | undefined;
  const current = (): boolean => generation === lifecycleGeneration && namespace.dir === namespaceRoot && !uninstalling;
  /** Replace the successful cache entry and revoke this admission wherever it has already been handed out. */
  const invalidate = (error: DocumentEngineInstallError): DocumentEngineInstallError => {
    if (!current()) return error;
    if (failure) return failure;
    failure = error;
    const rejected = Promise.reject(failure);
    rejected.catch(() => undefined);
    installations.set(key, { promise: rejected, settled: true });
    return failure;
  };
  const assertCurrent = (): void => {
    assertEngineSupported();
    if (!current()) throw new DocumentEngineInstallError("integrity-failed", "Document engine installation is no longer current");
    if (failure) throw failure;
    try {
      if (process.platform === "linux") assertLinuxAppExecutables(app, anchors);
      else assertIdentities(anchors);
    }
    catch (error) {
      throw invalidate(new DocumentEngineInstallError("integrity-failed", "Document engine changed after verification", { cause: error }));
    }
  };
  const verifyMacReadiness = (signal: AbortSignal): Promise<void> =>
    assertMacAppSignature(app.root, signal, "readiness", invalidate);
  return Object.freeze({ ...app, version, assertCurrent, verifyMacReadiness,
    extensionPath, extensionSha256: DOCUMENT_ENGINE_IMPORT_EXTENSION.sha256,
    async verifyBeforeSpawn(signal: AbortSignal, timing?: DocumentEngineVerificationTiming): Promise<void> {
      try {
        assertCurrent();
        if (process.platform === "linux") await assertLinuxAppLocation(app);
        const started = performance.now();
        try {
          await verifyFile(extensionPath, DOCUMENT_ENGINE_IMPORT_EXTENSION.bytes, DOCUMENT_ENGINE_IMPORT_EXTENSION.sha256, signal);
        } finally {
          if (timing) timing.extensionMs = performance.now() - started;
        }
        if (process.platform === "darwin") await assertMacAppSignature(app.root, signal, "launch", invalidate, timing);
        signal.throwIfAborted();
        assertCurrent();
      } catch (error) {
        signal.throwIfAborted();
        const refused = error instanceof DocumentEngineInstallError ? error
          : new DocumentEngineInstallError("integrity-failed", "Document engine verification failed", { cause: error });
        throw refused.code === "integrity-failed" ? invalidate(refused) : refused;
      }
    },
  });
}

async function admissionFor(app: InstalledApp, receipt: InstallationReceipt): Promise<Admission> {
  const slot = join(namespace.dir, receipt.slot);
  const extensionPath = join(slot, DOCUMENT_ENGINE_IMPORT_EXTENSION.filename);
  let appIdentities: readonly PathIdentity[];
  let slotIdentities: readonly PathIdentity[];
  let extension: PathIdentity;
  try {
    appIdentities = await captureAppIdentities(app);
    slotIdentities = await capturePathIdentities(slot);
    extension = captureIdentity(extensionPath);
  }
  catch (error) {
    throw new DocumentEngineInstallError("integrity-failed", "Document engine installation could not be verified", { cause: error });
  }
  const key = JSON.stringify([...appIdentities, ...slotIdentities, extension].map(({ path, stat, target, follow, ancestor }) =>
    [path, statIdentity(stat, ancestor), target, follow]));
  const existing = installations.get(key);
  if (existing) return existing;
  const signal = new AbortController().signal;
  const admission: Admission = {
    settled: false,
    promise: (async () => {
      await assertPrivateSlot(slot);
      const verifiedExtension = await verifyFile(extensionPath, DOCUMENT_ENGINE_IMPORT_EXTENSION.bytes,
        DOCUMENT_ENGINE_IMPORT_EXTENSION.sha256, signal);
      if (statIdentity(verifiedExtension.stat) !== statIdentity(extension.stat)) {
        throw new Error("Document engine extension changed before verification");
      }
      const version = await admitInstalledApp(app, appIdentities, signal);
      const installation = bindInstallation(app, version, extensionPath, key,
        [...appIdentities, ...slotIdentities, verifiedExtension]);
      installation.assertCurrent();
      return installation;
    })().catch((error: unknown) => {
      if (error instanceof DocumentEngineInstallError) throw error;
      throw new DocumentEngineInstallError("integrity-failed", "Document engine installation could not be verified", { cause: error });
    }),
  };
  admission.promise.then(() => { admission.settled = true; }, () => { admission.settled = true; });
  installations.set(key, admission);
  return admission;
}

function awaitAdmission<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * The engine is absent to its consumers while it is not installed, while Ave's extension is being installed or removed,
 * or when an earlier Ave-installed engine is all that is recorded; only a present installation that fails verification
 * is an error.
 */
export async function getVerifiedDocumentEngineInstallation(signal: AbortSignal): Promise<VerifiedDocumentEngineInstallation | null> {
  signal.throwIfAborted();
  if (installing || uninstalling || unsupportedReason() !== undefined) return null;
  const generation = lifecycleGeneration;
  const app = await findInstalledApp();
  if (!app) return null;
  const receipt = await readReceipt();
  if (receipt?.schema !== 3 || installing || uninstalling || generation !== lifecycleGeneration) return null;
  assertEngineSupported();
  let installation: VerifiedDocumentEngineInstallation;
  try { installation = await awaitAdmission((await admissionFor(app, receipt)).promise, signal); }
  catch (error) {
    signal.throwIfAborted();
    // A lifecycle change invalidates the admission it raced; the installation is then absent, not corrupt.
    if (generation !== lifecycleGeneration || installing || uninstalling) return null;
    throw error;
  }
  if (generation !== lifecycleGeneration || installing || uninstalling) return null;
  installation.assertCurrent();
  assertCurrentReceipt(receipt);
  return installation;
}

async function linuxRemovalOptions(): Promise<Pick<DocumentEngineInstallationState, "legacyPayload" | "removableExtension">> {
  if (process.platform !== "linux" || uninstalling) return {};
  const receipt = await readReceipt().catch(() => null);
  if (uninstalling) return {};
  if (receipt?.schema === 2) return { legacyPayload: true };
  return receipt?.schema === 3 ? { removableExtension: true } : {};
}

export function getDocumentEngineInstallationState(): Promise<DocumentEngineInstallationState> {
  return readDocumentEngineInstallationState(state => state);
}

/** Form the consumer's synchronous response at the admission check. Pending admissions report `verifying-installation`. */
export async function readDocumentEngineInstallationState<T>(publish: (state: DocumentEngineInstallationState) => T): Promise<T> {
  let unsupported = unsupportedReason();
  if (unsupported === undefined) {
    try {
      const result = await readSupportedInstallationState();
      unsupported = unsupportedReason();
      if (unsupported === undefined) {
        if ("phase" in result) return publish(result);
        return await publishDocumentEngineState(result.installation, result.receipt, publish);
      }
    } catch (error) {
      unsupported = unsupportedReason();
      if (unsupported === undefined) throw error;
    }
  }
  return publish({ ...UNSUPPORTED_STATE, ...(unsupported === "linux-socket-filter-unavailable" ? { error: unsupported } : {}),
    ...await linuxRemovalOptions() });
}

async function readSupportedInstallationState(): Promise<DocumentEngineInstallationState | {
  installation: AdmittedDocumentEngineInstallation; receipt: ReadInstallationReceipt;
}> {
  if (transientState?.root === namespace.dir && transientState.state.phase !== "absent") {
    return { ...transientState.state };
  }
  const app = await findInstalledApp();
  if (!app) {
    return { ...stateFor("app-missing"), ...await linuxRemovalOptions() };
  }
  if (uninstalling) return stateFor("absent");
  const receipt = await readReceipt();
  if (receipt?.schema !== 3) return process.platform === "linux" && receipt?.schema === 2
    ? { ...stateFor("absent"), legacyPayload: true } : stateFor("absent");
  assertEngineSupported();
  const admission = await admissionFor(app, receipt);
  if (!admission.settled) return stateFor("verifying-installation");
  return { installation: await admission.promise, receipt };
}

function assertDownloadOrigin(url: URL): void {
  const allowed = url.protocol === "https:" && !url.username && !url.password && !url.port && (
    (url.hostname === "github.com" && url.pathname === "/ebandal/H2Orestart/releases/download/v0.8.0/H2Orestart.oxt")
      || (url.hostname === "release-assets.githubusercontent.com" && url.pathname.startsWith("/github-production-release-asset/")));
  if (!allowed) throw new DocumentEngineInstallError("download-failed", "Document engine download destination is not allowed");
}

async function downloadArtifact(ns: FeatureNamespaceHandle, name: string, pin: DownloadPin,
  onBytes: (bytes: number) => void, signal: AbortSignal): Promise<void> {
  if (!networkFetch) throw new DocumentEngineInstallError("download-failed", "Document engine network transport is not initialized");
  const response = await fetchPublicHttpResponse(pin.url, { fetchImpl: networkFetch, method: "GET", credentials: "omit",
    signal, timeoutMs: TOOL_TIMEOUT_POLICY.networkFetchDefaultMs, maxRedirects: 2,
    authorizeTarget: async (url) => assertDownloadOrigin(url), headers: { accept: "application/octet-stream" } });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new DocumentEngineInstallError("download-failed", "Document engine download did not return an artifact");
  }
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) !== pin.bytes) {
    await response.body.cancel();
    throw new DocumentEngineInstallError("integrity-failed", "Document engine download length differs from its release pin");
  }
  const handle = await ns.createFile(name);
  const reader = response.body.getReader();
  const hash = createHash("sha256");
  let received = 0;
  let stall: ReturnType<typeof setTimeout> | undefined;
  let stalled = false;
  let complete = false;
  const cancel = (): void => { void reader.cancel(signal.reason).catch(() => undefined); };
  const armStall = (): void => {
    clearTimeout(stall);
    stall = setTimeout(() => { stalled = true; void reader.cancel(new Error("Document engine download stalled")).catch(() => undefined); },
      TOOL_TIMEOUT_POLICY.documentEngineDownloadStallMs);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    armStall();
    for (;;) {
      signal.throwIfAborted();
      const next = await reader.read();
      signal.throwIfAborted();
      if (stalled) throw new DocumentEngineInstallError("download-failed", "Document engine download stalled");
      if (next.done) break;
      received += next.value.byteLength;
      if (received > pin.bytes) throw new DocumentEngineInstallError("integrity-failed", "Document engine download exceeded its release pin");
      hash.update(next.value);
      await handle.writeFile(next.value);
      onBytes(next.value.byteLength);
      armStall();
    }
    if (received !== pin.bytes || pin.sha256 !== undefined && hash.digest("hex") !== pin.sha256) {
      throw new DocumentEngineInstallError("integrity-failed", "Document engine download hash or length does not match its release pin");
    }
    await handle.sync();
    complete = true;
  } finally {
    clearTimeout(stall);
    signal.removeEventListener("abort", cancel);
    if (!complete) await reader.cancel();
    reader.releaseLock();
    await handle.close();
  }
}

/** Remove a recorded slot Ave owns; a link or a non-directory is refused, never followed. */
async function removeSlot(slotName: string): Promise<void> {
  const slot = join(namespace.dir, slotName);
  const stat = await fs.lstat(slot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new DocumentEngineInstallError("integrity-failed", "Document engine installation directory is invalid");
  await assertCodexLocations([{ path: slot, kind: "private-directory", routeKind: "native" }]);
  await fs.rm(slot, { recursive: true, force: false });
}

/**
 * Installs Ave's part, the pinned HWP import extension, beside the LibreOffice the user installed. An engine an earlier
 * Ave version installed into this namespace is removed first: the app the user installed replaces it.
 */
export async function installDocumentEngine(onProgress: (state: DocumentEngineInstallationState) => void, signal: AbortSignal): Promise<void> {
  if (installing || uninstalling) throw new DocumentEngineInstallError("install-failed", "Document engine installation is already running");
  assertEngineSupported();
  signal.throwIfAborted();
  installing = true;
  const slotName = `slot-${randomUUID()}`;
  let ownedSlot: string | undefined;
  let committedReceipt: AtomicFileIdentity | undefined;
  const state = stateFor("downloading");
  const publish = (next = state): void => { transientState = { root: namespace.dir, state: { ...next } }; onProgress({ ...next }); };
  const controller = new AbortController();
  const handleAbort = (): void => controller.abort(signal.reason);
  const deadline = setTimeout(() => controller.abort(new DocumentEngineInstallError("install-failed", "Document engine installation timed out")),
    TOOL_TIMEOUT_POLICY.documentEngineInstallMs);
  signal.addEventListener("abort", handleAbort, { once: true });
  if (signal.aborted) handleAbort();
  try {
    const app = await findInstalledApp();
    assertEngineSupported();
    if (!app) throw new DocumentEngineInstallError("app-missing", "LibreOffice is not installed");
    const previous = await readReceipt();
    assertEngineSupported();
    if (previous?.schema === 3) throw new DocumentEngineInstallError("install-failed", "Document engine is already installed");
    lifecycleGeneration += 1;
    installations.clear();
    if (previous) {
      await removeSlot(previous.slot);
      await fs.unlink(join(namespace.dir, "installation.json"));
    }
    ownedSlot = await namespace.childDir(slotName, { exclusive: true });
    await assertNamespace();
    publish();
    const onBytes = (bytes: number): void => { state.downloadedBytes += bytes; publish(); };
    await downloadArtifact(namespace, `${slotName}/${DOCUMENT_ENGINE_IMPORT_EXTENSION.filename}`, DOCUMENT_ENGINE_IMPORT_EXTENSION, onBytes, controller.signal);
    state.phase = "verifying"; publish();
    const receipt: InstallationReceipt = { schema: 3, slot: slotName };
    const admission = await admissionFor(app, receipt);
    const installation = await awaitAdmission(admission.promise, controller.signal);
    const assertCanCommit = (): void => {
      controller.signal.throwIfAborted();
      installation.assertCurrent();
    };
    assertCanCommit();
    const receiptPath = join(namespace.dir, "installation.json");
    let readyPublished = false;
    try {
      await writeFileAtomicAtPathIf(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, () => {
        assertCanCommit();
        return true;
      }, identity => { committedReceipt = identity; });
      const selected = await readReceipt();
      controller.signal.throwIfAborted();
      if (!committedReceipt || selected?.schema !== receipt.schema || selected.slot !== receipt.slot
        || !matchesCommittedReceipt(selected.identity.stat, committedReceipt)) {
        throw new DocumentEngineInstallError("integrity-failed", "Document engine receipt changed after commit");
      }
      await publishDocumentEngineState(installation, selected, ready => {
        readyPublished = true;
        transientState = undefined;
        onProgress(ready);
      }, controller.signal);
    } catch (error) {
      if (!readyPublished && committedReceipt) {
        try {
          const current = lstatSync(receiptPath, { bigint: true, throwIfNoEntry: false });
          if (matchesCommittedReceipt(current, committedReceipt)) unlinkSync(receiptPath);
          committedReceipt = undefined;
        } catch (rollbackError) {
          throw new DocumentEngineInstallError("integrity-failed", "Document engine receipt rollback failed", {
            cause: new AggregateError([error, rollbackError]),
          });
        }
      }
      throw error;
    }
  } catch (error) {
    const failure = signal.aborted ? new DocumentEngineInstallError("cancelled", "Document engine installation cancelled", { cause: error })
      : error instanceof DocumentEngineInstallError ? error
      : new DocumentEngineInstallError("install-failed", "Document engine installation failed", { cause: error });
    state.phase = "error"; state.error = failure.code; publish();
    throw failure;
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", handleAbort);
    if (!committedReceipt) {
      installations.clear();
      if (ownedSlot) await fs.rm(ownedSlot, { recursive: true, force: true });
    }
    installing = false;
  }
}

/** Removes Ave's part only; the app stays the user's. The runtime owner must drain converter sessions first. */
export async function uninstallDocumentEngine(beforeRemove?: () => Promise<void>): Promise<void> {
  if (installing || uninstalling) throw new DocumentEngineInstallError("install-failed", "Document engine installation is running");
  uninstalling = true;
  lifecycleGeneration += 1;
  installations.clear();
  try {
    await beforeRemove?.();
    const receipt = await readReceipt();
    if (!receipt) { transientState = undefined; return; }
    await removeSlot(receipt.slot);
    await fs.unlink(join(namespace.dir, "installation.json"));
    transientState = { root: namespace.dir, state: stateFor("absent") };
  } finally { uninstalling = false; }
}
