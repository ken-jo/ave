// Mocks filesystem and child processes without accessing the real trust store.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  CORP_CA_G2_PEM,
  CORP_CA_PEM,
} from "../../__tests__/support/corp-ca-fixtures.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { loadMainStartupDependencies } from "../startup-dependencies.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(),
}));

// The file system is faked, so the trust store tool is resolved by name rather than looked up on this host.
vi.mock("../../shared/host-program-path.js", () => ({ resolveHostProgram: (name: string) => `/usr/bin/${name}` }));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  closeSync: vi.fn(),
  fstatSync: vi.fn(),
  fsyncSync: vi.fn(),
  mkdirSync: vi.fn(),
  openSync: vi.fn(),
  readFileSync: vi.fn(),
}));

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  open: vi.fn(async () => ({
    writeFile: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  })),
  rm: vi.fn(async () => undefined),
}));

vi.mock("../storage/feature-namespace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../storage/feature-namespace.js")>()),
  writeAuthorityFileAtomicAtPath: vi.fn(async () => undefined),
}));

import * as cpMock from "node:child_process";
import * as fsMock from "node:fs";
import * as fspMock from "node:fs/promises";
import { writeAuthorityFileAtomicAtPath } from "../storage/feature-namespace.js";

const mockedExecFile = vi.mocked(cpMock.execFile);
const mockedCloseSync = vi.mocked(fsMock.closeSync);
const mockedFstatSync = vi.mocked(fsMock.fstatSync);
const mockedOpenSync = vi.mocked(fsMock.openSync);
const mockedReadFileSync = vi.mocked(fsMock.readFileSync);
const mockedMkdirSync = vi.mocked(fsMock.mkdirSync);
const mockedOpen = vi.mocked(fspMock.open);

// Use real throwaway certificates because acquisition parses and verifies subjects, rejecting merely PEM-shaped text.
const SAMPLE_PEM = CORP_CA_PEM;

function mockCacheWriter() {
  mockedOpen.mockResolvedValue({
    writeFile: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  } as never);
}

function makeFreshStat(): ReturnType<typeof fsMock.fstatSync> {
  return { mtimeMs: Date.now() - 1000 } as ReturnType<typeof fsMock.fstatSync>;
}

function makeStalestat(): ReturnType<typeof fsMock.fstatSync> {
  // 8 days ago — beyond 7-day TTL
  return { mtimeMs: Date.now() - 8 * 24 * 60 * 60 * 1000 } as ReturnType<typeof fsMock.fstatSync>;
}

function mockExecFileStdout(stdout: string): void {
  mockedExecFile.mockImplementation(((...args: unknown[]) => {
    const callback = args.at(-1) as (err: Error | null, stdout: string, stderr: string) => void;
    callback(null, stdout, "");
    return {} as ReturnType<typeof cpMock.execFile>;
  }) as never);
}

function mockExecFileError(err: Error): void {
  mockedExecFile.mockImplementation(((...args: unknown[]) => {
    const callback = args.at(-1) as (err: Error | null, stdout: string, stderr: string) => void;
    callback(err, "", "");
    return {} as ReturnType<typeof cpMock.execFile>;
  }) as never);
}

const REAL_PLATFORM = process.platform;

describe("writeSubprocessTrustBundle", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("writes the platform roots together with the corporate certificate", async () => {
    // The whole point of the file. `SSL_CERT_FILE` REPLACES the trust set, so a bundle holding only the corporate root would make every public download fail
    // verification in the child that reads it.
    const written: string[] = [];
    vi.mocked(fspMock.open).mockResolvedValue({
      writeFile: vi.fn(async (data: string) => { written.push(data); }),
      close: vi.fn(async () => undefined),
    } as unknown as Awaited<ReturnType<typeof fspMock.open>>);

    const { writeSubprocessTrustBundle } = await import("../corp-ca-runtime.js");
    await writeSubprocessTrustBundle("-----BEGIN CERTIFICATE-----\ncorp\n-----END CERTIFICATE-----");

    if (process.platform === "win32") {
      for (const [, body] of vi.mocked(writeAuthorityFileAtomicAtPath).mock.calls) written.push(String(body));
    }
    expect(written).toHaveLength(1);
    const bundle = written[0]!;
    expect(bundle).toContain("corp");
    // ...and the platform's own roots are all still in there.
    const tls = await import("node:tls");
    for (const root of tls.rootCertificates) expect(bundle).toContain(root);
    expect(vi.mocked(fspMock.rm)).not.toHaveBeenCalled();
  });

  it("removes a bundle left by an earlier launch when there is no corporate certificate", async () => {
    // A child that keeps reading a bundle nothing refreshes verifies against the roots of the day it was written. No file is better than a stale one.
    const { writeSubprocessTrustBundle } = await import("../corp-ca-runtime.js");
    await writeSubprocessTrustBundle(null, "/certs/corp-ca.pem");

    expect(vi.mocked(fspMock.rm)).toHaveBeenCalledWith("/certs/corp-ca.pem", { force: true });
    expect(vi.mocked(fspMock.open)).not.toHaveBeenCalled();
  });
});

describe("ensureCorporateCa", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Pin the platform to 'darwin' so extractCorporateCa() dispatches to the macOS trust-store reader, whose child process is the one mocked here —
    // otherwise these tests would read the CI host's own trust store.
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true, writable: true });
    // default: openSync throws ENOENT (no cache)
    mockedOpenSync.mockImplementation(() => {
      const err = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      throw err;
    });
    // default: execFile returns empty string
    mockExecFileStdout("");
    // mkdirSync no-op
    mockedMkdirSync.mockReturnValue(undefined);
    mockedCloseSync.mockReturnValue(undefined);
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: REAL_PLATFORM, configurable: true, writable: true });
    vi.resetModules();
  });

  it("execFile returns empty string → { pem: null, source: 'none' }", async () => {
    mockExecFileStdout("");

    const { ensureCorporateCa } = await import("../corp-ca-runtime.js");
    const result = await ensureCorporateCa();

    expect(result.pem).toBeNull();
    expect(result.source).toBe("none");
    expect(result.certCount).toBe(0);
  });

  it("execFile returns valid PEM → { source: 'extracted' } + cache written", async () => {
    mockExecFileStdout(SAMPLE_PEM);

    const writtenChunks: string[] = [];
    const mockFd = {
      writeFile: vi.fn(async (data: string) => { writtenChunks.push(data); }),
      close: vi.fn(async () => undefined),
    };
    mockedOpen.mockResolvedValue(mockFd as never);

    const { ensureCorporateCa } = await import("../corp-ca-runtime.js");
    const result = await ensureCorporateCa();

    expect(result.pem).toBe(SAMPLE_PEM);
    expect(result.source).toBe("extracted");
    expect(result.certCount).toBe(1);
    // cache should have been written
    expect(mockedOpen).toHaveBeenCalledWith(
      // The cache file is keyed by the common name it was extracted for, so changing the name in Settings is not shadowed by the previous CA's cache for up to seven days.
      expect.stringMatching(/corp-ca-[0-9a-f]{16}\.pem$/),
      "w",
      0o600,
    );
    expect(mockFd.writeFile).toHaveBeenCalledWith(SAMPLE_PEM, "utf-8");
    expect(mockFd.close).toHaveBeenCalled();
  });

  it("cache file fresh (mtime < 7d) → execFile NOT called, source: 'cache'", async () => {
    mockedOpenSync.mockReturnValue(42 as never);
    mockedFstatSync.mockReturnValue(makeFreshStat());
    mockedReadFileSync.mockReturnValue(SAMPLE_PEM as never);

    const { ensureCorporateCa } = await import("../corp-ca-runtime.js");
    const result = await ensureCorporateCa();

    expect(result.source).toBe("cache");
    expect(result.pem).toBe(SAMPLE_PEM);
    expect(mockedExecFile).not.toHaveBeenCalled();
  });

  it("cache file stale (mtime > 7d) → re-extracts, source: 'extracted'", async () => {
    mockedOpenSync.mockReturnValue(42 as never);
    mockedFstatSync.mockReturnValue(makeStalestat());
    // stale cache content (still valid PEM — but older than 7d)
    mockedReadFileSync.mockReturnValue(SAMPLE_PEM as never);
    // execFile returns fresh PEM
    mockExecFileStdout(SAMPLE_PEM);

    mockCacheWriter();

    const { ensureCorporateCa } = await import("../corp-ca-runtime.js");
    const result = await ensureCorporateCa();

    expect(mockedExecFile).toHaveBeenCalledTimes(1);
    expect(result.source).toBe("extracted");
  });

  it("counts every distinct certificate that matched", async () => {
    // An organization mid-rollover has two roots under one name. Repeating the SAME certificate would count once — selection deduplicates by fingerprint —
    // so this uses the second, genuinely different one.
    const twoCerts = SAMPLE_PEM + CORP_CA_G2_PEM;
    mockExecFileStdout(twoCerts);
    mockCacheWriter();

    const { ensureCorporateCa } = await import("../corp-ca-runtime.js");
    const result = await ensureCorporateCa();

    expect(result.certCount).toBe(2);
  });

  it("execFile returns an error (keychain access error) → { pem: null, source: 'none' } without throwing", async () => {
    mockExecFileError(new Error("security: No matching certificate found"));

    const { ensureCorporateCa } = await import("../corp-ca-runtime.js");
    // must NOT throw
    const result = await ensureCorporateCa();

    expect(result.pem).toBeNull();
    expect(result.source).toBe("none");
  });

  describe("ensureCorporateCaInjected", () => {
    afterEach(() => {
      vi.doUnmock("undici");
      vi.doUnmock("node:https");
    });

    it("clears stale child trust without loading the dispatcher when no certificate is found", async () => {
      const loadDispatcher = vi.fn(() => { throw new Error("dispatcher unavailable"); });
      vi.doMock("undici", loadDispatcher);

      const { ensureCorporateCaInjected } = await import("../corp-ca-runtime.js");
      await ensureCorporateCaInjected();

      expect(vi.mocked(fspMock.rm)).toHaveBeenCalledWith(
        expect.stringMatching(/corp-ca\.pem$/),
        { force: true },
      );
      expect(loadDispatcher).not.toHaveBeenCalled();
    });

    it("propagates dispatcher load failure when a certificate is available", async () => {
      const failure = new Error("dispatcher unavailable");
      vi.doMock("undici", () => { throw failure; });
      mockExecFileStdout(SAMPLE_PEM);
      mockCacheWriter();

      const { ensureCorporateCaInjected } = await import("../corp-ca-runtime.js");
      // The module mock loader retains the original error as its cause.
      await expect(ensureCorporateCaInjected()).rejects.toHaveProperty("cause", failure);
    });

    it("installs the same trust roots on both HTTP clients using the emitted chunk's default export", async () => {
      const httpsOptions = {};
      vi.doMock("node:https", () => ({ globalAgent: { options: httpsOptions } }));
      const setGlobalDispatcher = vi.fn();
      class Agent {
        constructor(readonly options: unknown) {}
      }
      vi.doMock("undici", () => ({ default: { Agent, setGlobalDispatcher } }));
      mockExecFileStdout(SAMPLE_PEM);
      mockCacheWriter();

      const { rootCertificates } = await import("node:tls");
      const { ensureCorporateCaInjected } = await import("../corp-ca-runtime.js");
      await ensureCorporateCaInjected();

      const ca = [...rootCertificates, SAMPLE_PEM];
      expect(setGlobalDispatcher).toHaveBeenCalledWith(new Agent({ connect: { ca } }));
      expect(httpsOptions).toEqual({ ca });
    });

    it("holds the resolved boot module and bootstrap until the dispatcher is installed", async () => {
      const httpsOptions = {};
      vi.doMock("node:https", () => ({ globalAgent: { options: httpsOptions } }));
      const setGlobalDispatcher = vi.fn();
      class Agent {}
      const dispatcherExports = { default: { Agent, setGlobalDispatcher } };
      const dispatcherRequested = deferred<void>();
      const dispatcherImport = deferred<typeof dispatcherExports>();
      vi.doMock("undici", () => {
        dispatcherRequested.resolve();
        return dispatcherImport.promise;
      });
      mockExecFileStdout(SAMPLE_PEM);
      mockCacheWriter();

      const { ensureCorporateCaInjected } = await import("../corp-ca-runtime.js");
      const bootstrap = vi.fn();
      const bootModule = { bootstrap };
      const bootImport = Promise.resolve(bootModule);
      const prepareCorporateCa = vi.fn(() => ensureCorporateCaInjected());
      const onCorporateCaReady = vi.fn();
      const receiveBootModule = vi.fn((loaded: typeof bootModule) => loaded.bootstrap());
      const startup = loadMainStartupDependencies(
        () => bootImport,
        prepareCorporateCa,
        onCorporateCaReady,
      ).then(receiveBootModule);

      try {
        await Promise.race([dispatcherRequested.promise, startup]);
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(receiveBootModule).not.toHaveBeenCalled();
        expect(bootstrap).not.toHaveBeenCalled();
        expect(setGlobalDispatcher).not.toHaveBeenCalled();
        expect(onCorporateCaReady).not.toHaveBeenCalled();
      } finally {
        dispatcherImport.resolve(dispatcherExports);
        await Promise.all([startup, prepareCorporateCa.mock.results[0]?.value]);
      }

      expect(setGlobalDispatcher).toHaveBeenCalledExactlyOnceWith(expect.any(Agent));
      expect(onCorporateCaReady).toHaveBeenCalledOnce();
      expect(receiveBootModule).toHaveBeenCalledExactlyOnceWith(bootModule);
      expect(bootstrap).toHaveBeenCalledOnce();
      expect(setGlobalDispatcher).toHaveBeenCalledBefore(onCorporateCaReady);
      expect(onCorporateCaReady).toHaveBeenCalledBefore(receiveBootModule);
      expect(setGlobalDispatcher).toHaveBeenCalledBefore(bootstrap);
    });
  });
});
