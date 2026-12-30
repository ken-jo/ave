// Fixtures use real throwaway certificates so subject parsing cannot pass through PEM-text matching alone.
import { createHash, X509Certificate } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  countCertificates,
  extractCorporateCa,
  readLinuxTrustStore,
  selectCertificatesByCommonName,
  splitPemBlocks,
  subjectHasCommonName,
} from "../corp-ca-extract.js";
import {
  CORP_CA_G2_PEM,
  CORP_CA_PEM,
  ORG_ONLY_PEM,
  PUBLIC_ROOT_PEM,
} from "../../__tests__/support/corp-ca-fixtures.js";
import { DEFAULT_CORP_CA_COMMON_NAME } from "../../shared/corp-ca-common-name.js";
import { withPlantedProgram } from "../../__tests__/support/planted-program.js";

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), launch: vi.fn(), warn: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  mocks.execFile.mockImplementation(original.execFile);
  return { ...original, execFile: mocks.execFile };
});
vi.mock("../windows-paths/path-kind-launcher.js", () => ({ withWindowsPathKindHelper: mocks.launch }));
vi.mock("../../lib/logger.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../lib/logger.js")>();
  return { ...original, createLogger: (name: string) => name === "corp-ca"
    ? { warn: mocks.warn, info: vi.fn() } : original.createLogger(name) };
});

const CORP_CN = DEFAULT_CORP_CA_COMMON_NAME;
// The distinctive first line of CORP_CA_PEM's base64, for identity checks.
const CORP_CA_MARKER = "MIIDYTCCAkmgAwIBAgIULfTi5U5zbPkWOxKz15PeAvlDy60wDQYJKoZIhvcNAQEL";

describe("splitPemBlocks", () => {
  it("returns one block per certificate", () => {
    expect(splitPemBlocks(CORP_CA_PEM + PUBLIC_ROOT_PEM)).toHaveLength(2);
  });

  it("drops the human-readable text a trust bundle puts between certificates", () => {
    // `/etc/ssl/certs/ca-certificates.crt` is exactly this shape, and X509Certificate rejects a block that still has the heading attached.
    const bundle =
      `# Corporate Root CA\nissuer=Example\n${CORP_CA_PEM}\n# Unrelated\n${PUBLIC_ROOT_PEM}junk`;
    const blocks = splitPemBlocks(bundle);
    expect(blocks).toHaveLength(2);
    for (const block of blocks) {
      expect(block.startsWith("-----BEGIN CERTIFICATE-----")).toBe(true);
      expect(block.trimEnd().endsWith("-----END CERTIFICATE-----")).toBe(true);
    }
  });

  it("returns nothing for text that holds no certificate", () => {
    expect(splitPemBlocks("")).toEqual([]);
    expect(splitPemBlocks("-----BEGIN CERTIFICATE-----\ntruncated")).toEqual([]);
  });
});

describe("countCertificates", () => {
  it("counts complete blocks, not opening markers", () => {
    // A cache truncated mid-write has the marker and nothing usable; the runtime treats that as a miss and re-extracts, which is why this counts parseable
    // blocks rather than tallying BEGIN lines.
    expect(countCertificates(CORP_CA_PEM + CORP_CA_G2_PEM)).toBe(2);
    expect(countCertificates("-----BEGIN CERTIFICATE-----\nMIIDYTCC")).toBe(0);
    expect(countCertificates("")).toBe(0);
  });
});

describe("subjectHasCommonName", () => {
  const subject = "C=US\nO=Example Corp\nCN=Corporate Root CA";

  it("matches part of the common name, ignoring case", () => {
    expect(subjectHasCommonName(subject, "Corporate Root CA")).toBe(true);
    expect(subjectHasCommonName(subject, "corporate root")).toBe(true);
    expect(subjectHasCommonName(subject, "CA")).toBe(true);
  });

  it("does not match an attribute other than the common name", () => {
    expect(subjectHasCommonName(subject, "Example Corp")).toBe(false);
    expect(subjectHasCommonName(subject, "US")).toBe(false);
  });

  it("does not match a different certificate", () => {
    expect(subjectHasCommonName("C=US\nCN=Unrelated Public Root", CORP_CN)).toBe(false);
  });
});

describe("selectCertificatesByCommonName", () => {
  it("keeps only the certificates whose CN matches", () => {
    const selected = selectCertificatesByCommonName(
      PUBLIC_ROOT_PEM + CORP_CA_PEM + CORP_CA_G2_PEM,
      CORP_CN,
    );
    expect(selected).toHaveLength(2);
    expect(selected[0]).toContain(CORP_CA_MARKER);
  });

  it("does not select a certificate that only matches on the organization", () => {
    expect(selectCertificatesByCommonName(ORG_ONLY_PEM, CORP_CN)).toEqual([]);
  });

  it("returns the same certificate once however many times the sources list it", () => {
    // Every distribution ships the same anchor in a bundle AND as a drop-in file; injecting it twice would be pointless work on every request.
    expect(selectCertificatesByCommonName(CORP_CA_PEM + CORP_CA_PEM + CORP_CA_PEM, CORP_CN))
      .toHaveLength(1);
  });

  it("skips a block that does not parse instead of giving up on the rest", () => {
    const corrupt =
      "-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydGlmaWNhdGU=\n-----END CERTIFICATE-----\n";
    expect(selectCertificatesByCommonName(corrupt + CORP_CA_PEM, CORP_CN)).toHaveLength(1);
  });

  it("finds nothing when the name is not in the store", () => {
    expect(selectCertificatesByCommonName(PUBLIC_ROOT_PEM, CORP_CN)).toEqual([]);
  });
});

describe("extractCorporateCa on Linux", () => {
  let root = "";
  let bundlePath = "";
  let anchorsDir = "";

  // Use the real reader through extractCorporateCa to cover shared selection, deduplication, and caps.
  const extractFrom = async (
    commonName: string,
    sources: readonly string[],
  ): Promise<string | null> =>
    extractCorporateCa({ commonName, debugLog: false }, "linux", {
      linux: (lookup) => readLinuxTrustStore(lookup, sources),
    });

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "ave-corp-ca-"));
    // A system bundle holding public roots plus the corporate one, and a drop-in anchors directory holding the corporate one again — the layout an
    // administrator or an MDM actually produces.
    bundlePath = join(root, "ca-certificates.crt");
    await writeFile(bundlePath, `${PUBLIC_ROOT_PEM}# Corporate Root CA\n${CORP_CA_PEM}`, "utf-8");
    anchorsDir = join(root, "anchors");
    await mkdir(anchorsDir);
    await writeFile(join(anchorsDir, "corp.crt"), CORP_CA_PEM, "utf-8");
    await writeFile(join(anchorsDir, "public.pem"), PUBLIC_ROOT_PEM, "utf-8");
    // Neither of these is a certificate; the reader must not choke on them.
    await writeFile(join(anchorsDir, "README"), "not a certificate", "utf-8");
    await writeFile(join(anchorsDir, "corp.crt.bak"), "junk", "utf-8");
  });

  afterAll(async () => {
    if (root !== "") await rm(root, { recursive: true, force: true });
  });

  it("finds the corporate certificate in a bundle file", async () => {
    const pem = await extractFrom(CORP_CN, [bundlePath]);
    expect(pem).not.toBeNull();
    expect(countCertificates(pem ?? "")).toBe(1);
    expect(pem).toContain(CORP_CA_MARKER);
  });

  it("finds it in a drop-in anchors directory too", async () => {
    expect(countCertificates((await extractFrom(CORP_CN, [anchorsDir])) ?? "")).toBe(1);
  });

  it("returns the certificate once when several sources carry it", async () => {
    expect(countCertificates((await extractFrom(CORP_CN, [bundlePath, anchorsDir])) ?? "")).toBe(1);
  });

  it("returns null when no anchor matches, which is the ordinary case", async () => {
    expect(await extractFrom("No Such Root CA", [bundlePath, anchorsDir])).toBeNull();
  });

  it("returns null instead of throwing when the paths do not exist", async () => {
    // The default source list names seven paths; a given distribution has one.
    expect(await extractFrom(CORP_CN, [join(root, "absent")])).toBeNull();
  });
});

describe("extractCorporateCa", () => {
  const lookup = { commonName: CORP_CN, debugLog: false };

  it("refuses a Windows trust-store launch without a system root even with a planted PATH", async () => {
    mocks.launch.mockClear();
    const planted = await mkdtemp(join(tmpdir(), "ave-ca-shell-"));
    await writeFile(join(planted, "ave-path-kind.exe"), "planted");
    vi.stubEnv("PATH", planted);
    for (const name of ["SystemRoot", "SYSTEMROOT", "windir", "WINDIR"]) vi.stubEnv(name, undefined);
    try {
      await expect(extractCorporateCa(lookup, "win32")).rejects.toThrow(/system root/i);
      expect(mocks.launch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      await rm(planted, { recursive: true, force: true });
    }
  });

  it("filters what a platform reader returns rather than trusting it", async () => {
    // The guarantee that lets the three readers stay this thin: a reader that returns more than it was asked for — a store filter that matched loosely, a
    // tool whose output shape changed — cannot widen what gets injected.
    const pem = await extractCorporateCa(lookup, "linux", {
      linux: async () => PUBLIC_ROOT_PEM + CORP_CA_PEM + ORG_ONLY_PEM + "garbage",
    });
    expect(countCertificates(pem ?? "")).toBe(1);
    expect(pem).toContain(CORP_CA_MARKER);
  });

  it("returns null when the reader finds nothing", async () => {
    expect(await extractCorporateCa(lookup, "linux", { linux: async () => "" })).toBeNull();
  });

  it("returns null on a platform with no reader instead of throwing", async () => {
    // Boot must survive an OS this build has no lookup for; the caller keeps the default verification and says so.
    expect(await extractCorporateCa(lookup, "aix")).toBeNull();
  });
});

describe.runIf(process.platform !== "win32")("trust store tool lookup", () => {
  it("never runs a trust store tool planted in the cwd or reached through an empty or relative PATH entry", async () => {
    await withPlantedProgram(["security"], async (planted) => {
      expect(await extractCorporateCa({ commonName: DEFAULT_CORP_CA_COMMON_NAME, debugLog: false }, "darwin")).toBeNull();
      expect(planted.ran()).toBe(false);
    });
  });
});

describe("Windows certificate trust store reader", () => {
  const lookup = { commonName: CORP_CN, debugLog: false };
  const helper = "C:\\resources\\ave-path-kind.exe";
  const first = nativePem(new X509Certificate(CORP_CA_PEM).raw);
  const second = nativePem(new X509Certificate(CORP_CA_G2_PEM).raw);
  const complete = Buffer.from(first + second);
  const read = () => extractCorporateCa(lookup, "win32");

  function nativePem(der: Buffer): string {
    const body = der.toString("base64").match(/.{1,76}/gu)?.join("\r\n");
    return ["-----BEGIN CERTIFICATE-----", body, "-----END CERTIFICATE-----", ""].join("\r\n");
  }

  function completion(stdout: Buffer): Buffer {
    return Buffer.from(`CA1 ${stdout.length} ${createHash("sha256").update(stdout).digest("hex")}\n`);
  }

  function respond(stdout: Buffer, stderr = completion(stdout), error: Error | null = null) {
    const input = new EventEmitter();
    const end = vi.fn(() => queueMicrotask(() => callback(error, stdout, stderr)));
    let callback: (error: Error | null, stdout: Buffer, stderr: Buffer) => void;
    mocks.execFile.mockImplementationOnce((_file, _args, _options, finish: typeof callback) => {
      callback = finish;
      return { stdin: Object.assign(input, { end }) };
    });
    return end;
  }

  beforeEach(() => {
    vi.stubEnv("SystemRoot", "C:\\Windows");
    mocks.execFile.mockClear();
    mocks.warn.mockClear();
    mocks.launch.mockReset().mockImplementation((launch: (file: string) => unknown) => {
      expect(mocks.execFile).not.toHaveBeenCalled();
      const result = launch(helper);
      expect(mocks.execFile).toHaveBeenCalledOnce();
      return result;
    });
  });

  afterEach(() => { vi.unstubAllEnvs(); });

  it("launches inside the helper lock and awaits the UTF-16LE request and complete reply", async () => {
    const end = respond(complete);
    const pending = read();
    expect(mocks.launch).toHaveBeenCalledOnce();
    expect(mocks.execFile).toHaveBeenCalledWith(helper, ["--corp-ca-v1"], {
      encoding: "buffer", timeout: 20_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    }, expect.any(Function));
    expect(end).toHaveBeenCalledWith(Buffer.from(CORP_CN, "utf16le"));
    expect(await pending).toBe(`${first.slice(0, -2)}\n${second.slice(0, -2)}\n`);
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it("returns no certificates for a complete empty reply", async () => {
    respond(Buffer.alloc(0));
    expect(await read()).toBeNull();
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it.each(["missing helper", "pin mismatch"])("returns none when the pinned launcher reports %s", async (failure) => {
    mocks.launch.mockImplementationOnce(() => { throw new Error(`${failure} private path`); });
    expect(await read()).toBeNull();
    expect(mocks.execFile).not.toHaveBeenCalled();
    expect(mocks.warn.mock.calls).toEqual([["Windows certificate trust store lookup failed"]]);
  });

  it.each([
    ["spawn failure", "ENOENT"],
    ["timeout", "ETIMEDOUT"],
    ["overflow", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"],
    ["nonzero exit", 4],
  ])("discards stdout on %s", async (_failure, code) => {
    respond(complete, completion(complete), Object.assign(new Error("private path and stdout"), { code }));
    expect(await read()).toBeNull();
    expect(mocks.execFile).toHaveBeenCalledOnce();
    expect(mocks.warn.mock.calls).toEqual([["Windows certificate trust store lookup failed"]]);
  });

  it("discards stdout on a broken request pipe", async () => {
    const input = new EventEmitter();
    mocks.execFile.mockImplementationOnce(() => ({
      stdin: Object.assign(input, {
        end: () => input.emit("error", new Error("private request pipe")),
      }),
    }));
    expect(await read()).toBeNull();
    expect(mocks.warn.mock.calls).toEqual([["Windows certificate trust store lookup failed"]]);
  });

  it.each([
    ["missing completion", complete, Buffer.alloc(0)],
    ["extra stderr", complete, Buffer.concat([completion(complete), Buffer.from("\n")])],
    ["wrong byte count", complete, Buffer.from(completion(complete).toString().replace(/CA1 \d+/u, "CA1 0"))],
    ["wrong digest", complete, completion(Buffer.alloc(complete.length))],
    ["truncation between two valid certificates", Buffer.from(first), completion(complete)],
    ["incomplete PEM after a valid certificate", Buffer.from(`${first}-----BEGIN CERTIFICATE-----\r\n`), undefined],
    ["noncanonical Base64 after a valid certificate", Buffer.from(first + second.replace(/\r\n/u, "\r\n ")), undefined],
    ["invalid DER after a valid certificate", Buffer.from(first + nativePem(Buffer.from([0x30, 0x01, 0x00]))), undefined],
    ["trailing DER data after a valid certificate", Buffer.from(first + nativePem(Buffer.concat([
      new X509Certificate(CORP_CA_G2_PEM).raw, Buffer.from([0]),
    ]))), undefined],
  ] as const)("discards the whole reply on %s", async (_failure, stdout, stderr) => {
    respond(stdout, stderr);
    expect(await read()).toBeNull();
    expect(mocks.warn.mock.calls).toEqual([["Windows certificate trust store lookup failed"]]);
  });
});
