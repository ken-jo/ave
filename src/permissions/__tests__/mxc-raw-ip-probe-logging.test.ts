import { createSocket } from "node:dgram";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { readMxcRawIpProbeScript } from "../../__tests__/support/mxc-raw-ip-probe.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { closeFileLogSink, initFileLogSink } from "../../lib/logger.js";
import { openMxcRawIpUdpListener } from "../mxc-raw-ip-udp.js";
import { pinnedWxcExecSha256, probeMxcPowerShellStart, type MxcContainerRequest } from "../mxc-windows.js";

vi.mock("../../boot/dev-flags.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../boot/dev-flags.js")>(),
  isPackagedElectronProcess: () => true,
}));
vi.mock("../mxc-raw-ip-udp.js", () => ({ openMxcRawIpUdpListener: vi.fn() }));

it.each([
  { label: "structural refusal", rawIp: "blocked", t4: 10013, udpArrival: "absent", evidenceKind: "structural", warnings: [] },
  { label: "inconclusive TCP result", rawIp: "unknown", t4: "deadline", udpArrival: "absent", evidenceKind: undefined, warnings: [] },
  { label: "TCP reachability", rawIp: "unknown", t4: "connected", udpArrival: "absent", evidenceKind: undefined, warnings: [{ msg: "raw-ip-reachable" }] },
  { label: "UDP arrival", rawIp: "unknown", t4: 10013, udpArrival: "arrived", evidenceKind: undefined, warnings: [{ msg: "raw-ip-reachable (udp)" }] },
] as const)("writes only the measurement key and any warning for $label", async ({ rawIp, t4, udpArrival, evidenceKind, warnings }) => {
  const dir = await mkdtemp(join(tmpdir(), "mxc-probe-log-"));
  try {
    const sink = initFileLogSink({ dir });
    if (!sink) throw new Error("Missing file log sink");
    vi.mocked(openMxcRawIpUdpListener).mockResolvedValue({
      address: "192.0.2.2", port: 49154, observe: async () => udpArrival, close: async () => {},
    });

    let network: MxcContainerRequest["network"] | undefined;
    let onRefused: ((destination: string, reason: string) => void) | undefined;
    const windowsBuild = "10.0.26300";
    const result = await probeMxcPowerShellStart({
      platform: "win32", arch: "x64", resourcePath: "C:\\example\\resources", windowsBuild,
      probeDirectory: "C:\\example\\scratch", systemRoot: "C:\\Windows",
      exists: () => true, sha256: async () => "",
      probeHelper: { path: "C:\\example\\resources\\windows-job\\x64\\ave-job.exe", check: () => undefined },
      run: async (_file, args) => {
        if (args[0] !== "--config-base64") return { code: 0, stdout: "192.0.2.2:49152", stderr: "" };
        const request: MxcContainerRequest = JSON.parse(Buffer.from(args[1] ?? "", "base64").toString("utf8"));
        network = request.network;
        const script = readMxcRawIpProbeScript(request.process.commandLine);
        const prefix = /'(AVE_MXC_RAW_IP [a-f0-9]{32} )'/.exec(script)?.[1];
        const controlHost = /Invoke-Tcp '127\.0\.0\.1' \d+ '(127\.[\d.]+)'/.exec(script)?.[1];
        if (!prefix || !controlHost) throw new Error("Missing probe inputs");
        onRefused?.(controlHost, "loopback destination");
        const evidence = { control: true, t4, t6: 10051, tl: 10013, capabilitySids: ["S-1-15-3-7"], udp: "sent" };
        return { code: 0, stdout: `${prefix}${JSON.stringify(evidence)}\r\n`, stderr: "" };
      },
    }, async (options) => {
      onRefused = options.onRefused;
      return { port: 49153, url: "http://127.0.0.1:49153", close: async () => {} };
    });
    expect(result).toMatchObject({ state: "available", rawIpProbe: { rawIp, udpArrival } });
    if (evidenceKind !== undefined) expect(result).toHaveProperty("rawIpProbe.evidenceKind", evidenceKind);

    await vi.waitFor(async () => {
      const records = (await readFile(sink.currentFile, "utf8")).trim().split("\n").map((line) => {
        const { level, time, pid, hostname, module, ...fields } = JSON.parse(line);
        return fields;
      });
      expect(records).toEqual([
        { msg: "MXC raw IP startup measurement", launcherSha256: pinnedWxcExecSha256("x64"), schema: "1.0.0", network, windowsBuild },
        ...warnings,
      ]);
    });
  } finally {
    closeFileLogSink();
    await cleanupTmpDir(dir);
  }
});

it("logs one UDP reachability warning after a matching arrival and a failed start", async () => {
  const actual = await vi.importActual<typeof import("../mxc-raw-ip-udp.js")>("../mxc-raw-ip-udp.js");
  let udp: Awaited<ReturnType<typeof actual.openMxcRawIpUdpListener>>;
  vi.mocked(openMxcRawIpUdpListener).mockImplementationOnce(async (address, probeId, deadline, adopt) => {
    udp = await actual.openMxcRawIpUdpListener("127.0.0.1", probeId, deadline, adopt);
    return udp === undefined ? undefined : { ...udp, address };
  });
  const dir = await mkdtemp(join(tmpdir(), "mxc-probe-log-"));
  try {
    const sink = initFileLogSink({ dir });
    if (!sink) throw new Error("Missing file log sink");
    const result = await probeMxcPowerShellStart({
      platform: "win32", arch: "x64", resourcePath: "C:\\example\\resources", windowsBuild: "10.0.26300",
      probeDirectory: "C:\\example\\scratch", systemRoot: "C:\\Windows", exists: () => true, sha256: async () => "",
      run: async (_file, args) => {
        if (args[0] !== "--config-base64") return { code: 0, stdout: "192.0.2.2:49152", stderr: "" };
        const request: MxcContainerRequest = JSON.parse(Buffer.from(args[1] ?? "", "base64").toString("utf8"));
        const script = readMxcRawIpProbeScript(request.process.commandLine);
        const nonce = /'AVE_MXC_RAW_IP ([a-f0-9]{32}) '/.exec(script)?.[1];
        if (!nonce || !udp) throw new Error("Missing UDP target");
        const { port } = udp;
        const sender = createSocket("udp4");
        try {
          await new Promise<void>((resolve, reject) => {
            sender.send(nonce, port, "127.0.0.1", error => { if (error) reject(error); else resolve(); });
          });
          expect(await udp.observe("sent", 1_000)).toBe("arrived");
        } finally {
          sender.close();
        }
        throw new Error("Launcher failed after UDP arrival");
      },
    }, async () => ({ port: 49153, url: "http://127.0.0.1:49153", close: async () => {} }));

    expect(result).toMatchObject({ state: "unavailable", reason: "powershell-start-failed" });
    expect(result).not.toHaveProperty("rawIpProbe");
    await vi.waitFor(async () => {
      const log = (await readFile(sink.currentFile, "utf8")).trim();
      const messages = log === "" ? [] : log.split("\n").map(line => JSON.parse(line).msg);
      expect(messages).toEqual(["raw-ip-reachable (udp)"]);
    });
  } finally {
    closeFileLogSink();
    await cleanupTmpDir(dir);
  }
});

const HELPER = "C:\\example\\resources\\windows-job\\x64\\ave-job.exe";
type HelperCheck = "missing" | "digest mismatch" | "identity changed" | undefined;

// One measured start probe in proxy mode whose container reports `capabilitySids` after a T6 no-route result.
async function helperProbe(input: {
  readonly capabilitySids: readonly string[] | null; readonly checks?: readonly HelperCheck[];
  readonly routes: readonly string[]; readonly tl: number | string; readonly udpArrival: string;
}) {
  vi.mocked(openMxcRawIpUdpListener).mockResolvedValue({
    address: "192.0.2.2", port: 49154, observe: async () => input.udpArrival as "absent", close: async () => {},
  });
  const checks = [...(input.checks ?? [])];
  let onRefused: ((destination: string, reason: string) => void) | undefined;
  const result = await probeMxcPowerShellStart({
    platform: "win32", arch: "x64", resourcePath: "C:\\example\\resources", windowsBuild: "10.0.26300",
    probeDirectory: "C:\\example\\scratch", systemRoot: "C:\\Windows", exists: () => true, sha256: async () => "",
    ...(input.checks === undefined ? {} : { probeHelper: { path: HELPER, check: () => checks.shift() } }),
    run: async (_file, args) => {
      if (args[0] !== "--config-base64") {
        return { code: 0, stdout: `AVE_MXC_IPV6_ROUTES ${JSON.stringify(input.routes)}\r\n192.0.2.2:49152`, stderr: "" };
      }
      const request: MxcContainerRequest = JSON.parse(Buffer.from(args[1] ?? "", "base64").toString("utf8"));
      const script = readMxcRawIpProbeScript(request.process.commandLine);
      const prefix = /'(AVE_MXC_RAW_IP [a-f0-9]{32} )'/.exec(script)?.[1];
      const controlHost = /Invoke-Tcp '127\.0\.0\.1' \d+ '(127\.[\d.]+)'/.exec(script)?.[1];
      if (!prefix || !controlHost) throw new Error("Missing probe inputs");
      onRefused?.(controlHost, "loopback destination");
      const evidence = { control: true, t4: 10013, t6: 10051, tl: input.tl, capabilitySids: input.capabilitySids, udp: "sent" };
      return { code: 0, stdout: `${prefix}${JSON.stringify(evidence)}\r\n`, stderr: "" };
    },
  }, async (options) => {
    onRefused = options.onRefused;
    return { port: 49153, url: "http://127.0.0.1:49153", close: async () => {} };
  });
  if (result.state !== "available" || result.rawIpProbe === undefined) throw new Error("Missing raw IP verdict");
  return result.rawIpProbe;
}

// `held`: a held helper read an empty list (the structural branch). `unread`: the token read failed, as on main when the
// Reflection.Emit read failed; only Card E(ii) can then supply structural evidence.
const HOSTS = [
  { label: "a host route to T6", routes: ["::/0"], tl: 10013, udpArrival: "absent",
    held: { rawIp: "blocked", reason: "blocked", evidenceKind: "structural" }, unread: { rawIp: "unknown", reason: "ipv6-unmeasured" } },
  { label: "no host route (Card E(ii) holds)", routes: [], tl: 10013, udpArrival: "absent",
    held: { rawIp: "blocked", reason: "blocked", evidenceKind: "structural" }, unread: { rawIp: "blocked", reason: "blocked", evidenceKind: "structural" } },
  { label: "no host route but no TL refusal", routes: [], tl: "other", udpArrival: "absent",
    held: { rawIp: "blocked", reason: "blocked", evidenceKind: "structural" }, unread: { rawIp: "unknown", reason: "ipv6-unmeasured" } },
  { label: "no host route and no UDP observation", routes: [], tl: 10013, udpArrival: "unmeasured",
    held: { rawIp: "unknown", reason: "udp-unmeasured" }, unread: { rawIp: "unknown", reason: "udp-unmeasured" } },
] as const;

it.each(HOSTS)("decides a held empty list and a failed token read apart only by Card E(ii) ($label)", async ({ held, unread, ...host }) => {
  expect(await helperProbe({ ...host, capabilitySids: [], checks: [undefined, undefined] })).toMatchObject(held);
  expect(await helperProbe({ ...host, capabilitySids: null })).toMatchObject(unread);
});

it.each(HOSTS.flatMap(host => ([
  ["a digest mismatch before the spawn", ["digest mismatch"]],
  ["an identity change after the spawn", [undefined, "identity changed"]],
  ["a helper missing at the spawn", ["missing"]],
  ["no resolved helper", undefined],
] as const).map(([change, checks]) => ({ ...host, change, checks }))))(
  "decides $change exactly as a failed token read with $label",
  async ({ change: _change, checks, held: _held, unread, ...host }) => {
    const failedTokenRead = await helperProbe({ ...host, capabilitySids: null });
    const withheld = await helperProbe({ ...host, capabilitySids: [], ...(checks === undefined ? {} : { checks }) });
    expect(withheld).toEqual(failedTokenRead);
    expect(withheld).toMatchObject(unread);
  },
);

it.each([
  ["before", ["digest mismatch"], `MXC start-probe helper ${HELPER} changed before the spawn (digest mismatch); capability SIDs not used`],
  ["after", [undefined, "identity changed"], `MXC start-probe helper ${HELPER} changed after the spawn (identity changed); capability SIDs not used`],
] as const)("warns once, by path and reason, when the start-probe helper changes %s the spawn", async (_stage, checks, warning) => {
  const dir = await mkdtemp(join(tmpdir(), "mxc-probe-log-"));
  try {
    const sink = initFileLogSink({ dir });
    if (!sink) throw new Error("Missing file log sink");
    const verdict = await helperProbe({ capabilitySids: [], checks, routes: ["::/0"], tl: 10013, udpArrival: "absent" });
    expect(verdict).toMatchObject({ rawIp: "unknown", reason: "ipv6-unmeasured" });
    await vi.waitFor(async () => {
      const messages = (await readFile(sink.currentFile, "utf8")).trim().split("\n").map(line => JSON.parse(line).msg);
      expect(messages).toEqual([warning, "MXC raw IP startup measurement"]);
    });
  } finally {
    closeFileLogSink();
    await cleanupTmpDir(dir);
  }
});
