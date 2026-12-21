// All platform readers feed the same certificate selector before Node TLS receives any extra trust anchors.
import { execFile } from "node:child_process";
import { resolveHostProgram } from "../shared/host-program-path.js";
import { createHash, X509Certificate } from "node:crypto";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createLogger } from "../lib/logger.js";
import type { CorpCaConfig } from "../shared/corp-ca-config.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { windowsSystemRoot } from "../shared/windows-system-path.js";
import { windowsHelper } from "../shared/windows-native-host.js";
import { withWindowsPathKindHelper } from "./windows-path-kind-launcher.js";

const log = createLogger("corp-ca");
const execFileAsync = promisify(execFile);

const PEM_BEGIN = "-----BEGIN CERTIFICATE-----";
const PEM_END = "-----END CERTIFICATE-----";

// Cap on how much certificate text is read from any one source.
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

// Cap on how many matching certificates are injected.
const MAX_MATCHES = 32;

// What a lookup needs to know. `enabled` is the caller's business — by the time a reader runs, the decision to look at all has been made.
export type CorpCaLookup = Pick<CorpCaConfig, "commonName" | "debugLog">;

// Split a PEM blob into individual certificate blocks. Anything outside the BEGIN/END markers is dropped — trust bundles routinely carry human-readable
// headers between certificates, and `X509Certificate` rejects a block that still has them attached.
export function splitPemBlocks(pem: string): string[] {
  const blocks: string[] = [];
  let index = 0;
  for (;;) {
    const begin = pem.indexOf(PEM_BEGIN, index);
    if (begin === -1) break;
    const end = pem.indexOf(PEM_END, begin);
    if (end === -1) break;
    blocks.push(pem.slice(begin, end + PEM_END.length) + "\n");
    index = end + PEM_END.length;
  }
  return blocks;
}

// How many certificates a PEM blob holds. The one answer to that question: the cache reader, the log lines, and the result count all ask it, and a
// `BEGIN` tally would count a truncated block that nothing can parse.
export function countCertificates(pem: string): number {
  return splitPemBlocks(pem).length;
}

// Match case-insensitive substrings on the CN attribute only; matching organization or locality could inject an unintended certificate.
export function subjectHasCommonName(subject: string, commonName: string): boolean {
  const needle = commonName.toLowerCase();
  for (const line of subject.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.toLowerCase().startsWith("cn=")) continue;
    if (trimmed.slice(3).toLowerCase().includes(needle)) return true;
  }
  return false;
}

// All platform output passes one parser/CN selector and fingerprint deduplicator; skip malformed entries without losing valid later certificates.
export function selectCertificatesByCommonName(pem: string, commonName: string): string[] {
  const matches: string[] = [];
  const seen = new Set<string>();
  for (const block of splitPemBlocks(pem)) {
    if (matches.length >= MAX_MATCHES) break;
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(block);
    } catch {
      continue;
    }
    if (!subjectHasCommonName(cert.subject, commonName)) continue;
    const fingerprint = cert.fingerprint256;
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    matches.push(block);
  }
  return matches;
}

// Missing or refused trust-store tools are nonfatal; log error text only, never certificate stdout or the configured name.
async function runTrustStoreTool(
  file: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  try {
    const output = await execFileAsync(resolveHostProgram(file, env ?? process.env), [...args], {
      encoding: "utf8",
      timeout: 20_000,
      maxBuffer: MAX_SOURCE_BYTES,
      windowsHide: true,
      ...(env === undefined ? {} : { env }),
    }) as unknown;
    const stdout =
      typeof output === "object" && output !== null && "stdout" in output
        ? (output as { stdout?: string | Buffer }).stdout
        : output;
    return Buffer.isBuffer(stdout) ? stdout.toString("utf8") : String(stdout ?? "");
  } catch (err) {
    log.warn("%s lookup failed: %s", file, (err as Error).message);
    return "";
  }
}

async function readMacosTrustStore(lookup: CorpCaLookup): Promise<string> {
  // `-c` is the tool's own name filter; the shared selector re-checks the CN anyway, so the two platforms that cannot pre-filter behave identically.
  return await runTrustStoreTool("security", [
    "find-certificate",
    "-a",
    "-c",
    lookup.commonName,
    "-p",
    "/Library/Keychains/System.keychain",
  ]);
}

function hasCompleteDer(der: Buffer): boolean {
  if (der.length < 2 || der[0] !== 0x30) return false;
  const length = der.readUInt8(1);
  if (length < 0x80) return der.length === 2 + length;
  const lengthBytes = length & 0x7f;
  if (lengthBytes === 0 || lengthBytes > 3 || der.length < 2 + lengthBytes || der[2] === 0) return false;
  const contentBytes = der.readUIntBE(2, lengthBytes);
  return contentBytes >= 0x80 && der.length === 2 + lengthBytes + contentBytes;
}

function validateWindowsReply(stdout: Buffer, stderr: Buffer): string {
  if (stdout.length > MAX_SOURCE_BYTES) throw new Error("Windows CA reply exceeds its byte limit");
  const digest = createHash("sha256").update(stdout).digest("hex");
  if (!stderr.equals(Buffer.from(`CA1 ${stdout.length} ${digest}\n`))) {
    throw new Error("Invalid Windows CA completion record");
  }
  // Latin-1 keeps every byte distinct so high-bit bytes cannot masquerade as ASCII.
  const pem = stdout.toString("latin1");
  const begin = `${PEM_BEGIN}\r\n`;
  const end = `${PEM_END}\r\n`;
  const blocks = pem.split(end);
  if (blocks.pop() !== "") throw new Error("Incomplete Windows CA PEM");
  for (const block of blocks) {
    if (!block.startsWith(begin) || !block.endsWith("\r\n")) throw new Error("Invalid Windows CA PEM");
    const body = block.slice(begin.length);
    const der = Buffer.from(body, "base64");
    const canonical = der.toString("base64").match(/.{1,76}/gu)?.join("\r\n");
    if (canonical === undefined || body !== `${canonical}\r\n` || !hasCompleteDer(der)
      || !new X509Certificate(der).raw.equals(der)) {
      throw new Error("Invalid Windows CA certificate");
    }
  }
  return pem;
}

async function readWindowsTrustStore(lookup: CorpCaLookup): Promise<string> {
  windowsSystemRoot();
  try {
    const request = Buffer.from(lookup.commonName, "utf16le");
    const read = windowsHelper?.read(TOOL_TIMEOUT_POLICY.windowsCorpCaLookupMs);
    if (read) {
      const reply = await withWindowsPathKindHelper(() => read.exec(["--corp-ca-v1"], MAX_SOURCE_BYTES + 128, request));
      if (reply) {
        if (reply.status !== 0) throw new Error("Windows CA lookup failed");
        return validateWindowsReply(reply.stdout, reply.stderr);
      }
    }
    return await withWindowsPathKindHelper(helper => new Promise<string>((resolve, reject) => {
      const child = execFile(helper, ["--corp-ca-v1"], {
        encoding: "buffer",
        timeout: read?.remaining() ?? TOOL_TIMEOUT_POLICY.windowsCorpCaLookupMs,
        maxBuffer: MAX_SOURCE_BYTES,
        windowsHide: true,
      }, (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        try {
          resolve(validateWindowsReply(stdout, stderr));
        } catch (cause) {
          reject(cause);
        }
      });
      if (!child.stdin) {
        child.kill();
        reject(new Error("Windows CA request pipe unavailable"));
        return;
      }
      child.stdin.once("error", reject);
      child.stdin.end(request);
    }));
  } catch {
    log.warn("Windows certificate trust store lookup failed");
    return "";
  }
}

// Where distributions keep trust anchors. Bundles first (one file, everything the system trusts), then the drop-in directories an administrator or an
// MDM writes a corporate root into.
const LINUX_TRUST_SOURCES: readonly string[] = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/usr/local/share/ca-certificates",
  "/usr/share/ca-certificates",
  "/etc/pki/ca-trust/source/anchors",
  "/etc/ca-certificates/trust-source/anchors",
];

// Check size and read through one descriptor; separate path stat/read operations permit a trust-store file swap.
async function readCertFile(path: string): Promise<string> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch {
    return "";
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_SOURCE_BYTES) return "";
    return await handle.readFile("utf-8");
  } catch {
    return "";
  } finally {
    await handle.close().catch(() => undefined);
  }
}

// One file, or every certificate file one directory deep. "" when unreadable.
async function readCertSource(path: string): Promise<string> {
  const fileText = await readCertFile(path);
  if (fileText !== "") return fileText;
  // Not a readable regular file — the other thing a trust source can be is a directory of drop-in anchors. `readdir` fails for everything else, which is
  // the same "" this returns for an unreadable file.
  let entries: string[];
  try {
    entries = await readdir(path);
  } catch {
    return "";
  }
  const parts: string[] = [];
  for (const entry of entries.sort()) {
    if (!/\.(crt|pem|cer)$/i.test(entry)) continue;
    parts.push(await readCertSource(join(path, entry)));
  }
  return parts.join("\n");
}

// Linux bundles and drop-in files may duplicate anchors; shared fingerprint selection deduplicates them.
export async function readLinuxTrustStore(
  _lookup: CorpCaLookup,
  sources: readonly string[] = LINUX_TRUST_SOURCES,
): Promise<string> {
  const parts: string[] = [];
  for (const source of sources) {
    const text = await readCertSource(source);
    if (text !== "") parts.push(text);
  }
  return parts.join("\n");
}

type TrustStoreReader = (lookup: CorpCaLookup) => Promise<string>;

// The only place platform is branched on. Adding a platform means adding a reader here; it cannot mean adding another idea of what a match is.
const TRUST_STORE_READERS: Partial<Record<NodeJS.Platform, TrustStoreReader>> = {
  darwin: readMacosTrustStore,
  win32: readWindowsTrustStore,
  linux: readLinuxTrustStore,
};

// No corporate CA is normal: return null and preserve default verification. Inject readers to test without the machine trust store.
export async function extractCorporateCa(
  lookup: CorpCaLookup,
  platform: NodeJS.Platform = process.platform,
  readers: Partial<Record<NodeJS.Platform, TrustStoreReader>> = TRUST_STORE_READERS,
): Promise<string | null> {
  const read = readers[platform];
  if (read === undefined) {
    log.warn("unsupported platform %s — skipping the certificate lookup", platform);
    return null;
  }
  const matches = selectCertificatesByCommonName(await read(lookup), lookup.commonName);
  if (matches.length === 0) {
    // Not warned about here: the caller already says once, unconditionally, that no corporate CA was found and that verification is unchanged. A second line
    // for the same fact would be noise on every launch of every machine that has no such certificate, which is most of them.
    if (lookup.debugLog) {
      log.info("%s: no certificate in the trust store matched the configured name", platform);
    }
    return null;
  }
  if (lookup.debugLog) {
    log.info("%s: %d certificate(s) matched", platform, matches.length);
  }
  return matches.join("");
}
