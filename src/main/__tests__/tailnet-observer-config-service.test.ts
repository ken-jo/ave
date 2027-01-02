import { DEFAULT_TAILNET_OBSERVER_PORT, parseTailnetObserverSnapshot, TAILNET_OBSERVER_PORT_BLOCKED } from "../../shared/tailnet-observer-config.js";
import { describe, expect, it, vi } from "vitest";
import * as sandbox from "../../permissions/os-sandbox.js";
import { createTailnetObserverConfigService } from "../tailnet-observer-config-service.js";
import { loadTailnetObserverConfig } from "../tailnet-surface-server.js";
import type {
  TailnetObserverConfigFile,
  TailscaleEnvironment,
  TailscaleServeOutcome,
} from "../tailnet-surface-server.js";
import type {
  TailnetAuthorization,
  TailnetObserverConfigView,
} from "../../shared/tailnet-observer-config.js";

const CAPABILITY = "ave.example.com/cap/conversation-observer";
const DNS_NAME = "desk.example-tailnet.ts.net";
const WEB_ORIGIN = "https://" + DNS_NAME;

// A signed-in node with a MagicDNS name — the case everything else varies from.
function readyEnvironment(overrides: Partial<TailscaleEnvironment> = {}): TailscaleEnvironment {
  return {
    state: "ready",
    cliPath: "tailscale",
    login: "owner@example.com",
    dnsName: DNS_NAME,
    tailnetName: "example-tailnet.ts.net",
    serveConfigured: false,
    serveTargetPort: null,
    privateServePort: null,
    detail: null,
    ...overrides,
  };
}
const APP_CAPABILITY = Object.freeze({ kind: "app-capability" as const, capability: CAPABILITY });
const TAILNET_IDENTITY = Object.freeze({ kind: "tailnet-identity" as const });

function service(options: {
  file?: TailnetObserverConfigFile | null;
  readConfigFile?: () => Promise<TailnetObserverConfigFile | null>;
  env?: NodeJS.ProcessEnv;
  listeningPort?: number | null;
  activeConfig?: {
    port: number;
    authorization: TailnetAuthorization;
    controllerEnabled: boolean;
    pairedSharingEnabled: boolean;
    webOrigin?: string;
  } | null;
  lastStartError?: string | null;
  pairedSharingBootstrapFailed?: boolean;
  sharing?: { start?: () => Promise<boolean>; end?: () => Promise<void> };
  writeConfigFile?: (file: TailnetObserverConfigFile) => Promise<void>;
  environment?: TailscaleEnvironment;
  probeEnvironment?: () => Promise<TailscaleEnvironment>;
  restartListener?: () => Promise<unknown>;
  closeListener?: () => Promise<void>;
  choosePort?: (preferred: number) => Promise<number | null>;
  runServe?: (input: { cliPath: string; port: number }) => Promise<TailscaleServeOutcome>;
  ownDeviceAdmission?: boolean;
  readOwnDeviceAdmission?: () => Promise<boolean | null>;
  writeOwnDeviceAdmission?: (enabled: boolean) => Promise<void>;
} = {}) {
  return createTailnetObserverConfigService({
    sharing: { start: async () => true, end: async () => undefined, ...options.sharing, failed: () => options.pairedSharingBootstrapFailed === true },
    readConfigFile: options.readConfigFile ?? (async () => options.file ?? null),
    writeConfigFile: options.writeConfigFile ?? (async () => undefined),
    env: options.env ?? {},
    runtimeState: () => ({
      listeningPort: options.listeningPort ?? null,
      activeConfig: options.activeConfig ?? null,
      lastStartError: options.lastStartError ?? null,
      portBlock: null,
    }),
    // The probe and the listener lifecycle are injected so this matrix stays a question about the configuration surface, not about whether the machine
    // running it happens to have Tailscale installed and a listener bound.
    probeEnvironment: options.probeEnvironment ?? (async () => options.environment ?? readyEnvironment()),
    restartListener: options.restartListener ?? (async () => undefined),
    closeListener: options.closeListener ?? (async () => undefined),
    // Injected for the same reason: the admission record is real host state, and reading it would make this matrix depend on the developer's own.
    readOwnDeviceAdmission: options.readOwnDeviceAdmission ?? (async () => options.ownDeviceAdmission === true),
    writeOwnDeviceAdmission: options.writeOwnDeviceAdmission ?? (async () => undefined),
    choosePort: options.choosePort,
    ...(options.runServe === undefined ? {} : { runServe: options.runServe as never }),
  });
}

const OFF_VIEW: TailnetObserverConfigView = Object.freeze({
  enabled: false,
  authorization: TAILNET_IDENTITY,
  port: DEFAULT_TAILNET_OBSERVER_PORT,
  controllerEnabled: false,
  pairedSharingEnabled: false,
  webEnabled: false,
  webOrigin: "",
});

function enabledView(overrides: Partial<TailnetObserverConfigView> = {}): TailnetObserverConfigView {
  return { ...OFF_VIEW, enabled: true, authorization: APP_CAPABILITY, pairedSharingEnabled: true, ...overrides };
}

describe("Tailnet observer configuration service", () => {
  it.each(["apply", "guidedSetup"] as const)("round-trips the explicit default port through %s", async action => {
    const port = DEFAULT_TAILNET_OBSERVER_PORT;
    let file: TailnetObserverConfigFile = { enabled: true, authorization: TAILNET_IDENTITY, port };
    const settings = service({
      readConfigFile: async () => file,
      writeConfigFile: async next => { file = next; },
      listeningPort: port,
      environment: readyEnvironment({ serveConfigured: true, serveTargetPort: port }),
    });

    if (action === "apply") await settings.apply((await settings.snapshot()).saved);
    else await expect(settings.guidedSetup()).resolves.toMatchObject({ ok: true, port });

    expect(file.port).toBe(port);
    await expect(settings.snapshot()).resolves.toMatchObject({ saved: { port }, provenance: { port: "file" } });
  });

  it("preserves the previously saved listener port", async () => {
    const savedPort = 46_173;
    const writeConfigFile = vi.fn();
    const settings = service({
      file: { enabled: true, authorization: TAILNET_IDENTITY, port: savedPort },
      writeConfigFile,
    });

    const snapshot = await settings.snapshot();
    expect(snapshot.saved.port).toBe(savedPort);
    expect(snapshot.effective.port).toBe(savedPort);
    await settings.apply(snapshot.saved);
    expect(writeConfigFile).toHaveBeenCalledWith(expect.objectContaining({ port: savedPort }));
  });

  it("exposes the named port refusal in guided setup and keeps the saved settings editable", async () => {
    const port = OFF_VIEW.port;
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const range = vi.spyOn(sandbox, "getWindowsProxyPortRange").mockReturnValue([port, port]);
    const error = "tailnet-observer-port-confined-worker-range";
    const writeConfigFile = vi.fn();
    try {
      const settings = service({ file: { enabled: true, authorization: TAILNET_IDENTITY, port }, lastStartError: error, writeConfigFile });
      await expect(settings.guidedSetup()).resolves.toEqual({ ok: false, error, output: null });
      await expect(settings.apply(enabledView({ port }))).rejects.toThrow(error);
      expect(writeConfigFile).not.toHaveBeenCalled();
      await expect(settings.snapshot()).resolves.toMatchObject({ saved: { port }, lastStartError: error });
    } finally {
      range.mockRestore();
      platform.mockRestore();
    }
  });

  it("reports a never-configured observer as off, not as missing", async () => {
    const snapshot = await service().snapshot();

    expect(snapshot.saved).toEqual(OFF_VIEW);
    expect(snapshot.effective.enabled).toBe(false);
    expect(snapshot.listeningPort).toBeNull();
    expect(snapshot.configFileError).toBeNull();
  });

  it("separates what is saved from what the environment makes effective", async () => {
    const snapshot = await service({
      file: { enabled: true, authorization: APP_CAPABILITY, port: 46_500 },
      env: { AVE_TAILNET_OBSERVER_PORT: "47000" },
    }).snapshot();

    expect(snapshot.saved.port).toBe(46_500);
    expect(snapshot.effective.port).toBe(47_000);
    expect(snapshot.provenance.port).toBe("env-override");
  });

  it("surfaces the boot failure a log line used to be the only record of", async () => {
    const snapshot = await service({
      lastStartError: "tailnet-web-origin-missing-or-invalid",
      pairedSharingBootstrapFailed: true,
    }).snapshot();

    expect(snapshot.lastStartError).toBe("tailnet-web-origin-missing-or-invalid");
    expect(snapshot.pairedSharingBootstrapFailed).toBe(true);
  });

  it("persists only what was chosen, not the negatives", async () => {
    const writeConfigFile = vi.fn(async () => undefined);
    await service({ writeConfigFile }).apply(enabledView());

    expect(writeConfigFile).toHaveBeenCalledWith({
      enabled: true,
      authorization: APP_CAPABILITY,
      port: DEFAULT_TAILNET_OBSERVER_PORT,
      pairedSharingEnabled: true,
    });
  });

  describe("web origin derivation", () => {
    it("puts the probed MagicDNS name in the snapshot instead of asking for it", async () => {
      const snapshot = await service().snapshot();

      expect(snapshot.environment.dnsName).toBe(DNS_NAME);
      expect(snapshot.derivedWebOrigin).toBe(WEB_ORIGIN);
    });

    it("persists the derived origin and ignores whatever the proposal carried", async () => {
      const writeConfigFile = vi.fn(async () => undefined);
      await service({ writeConfigFile }).apply(enabledView({ webEnabled: true, webOrigin: "https://someone-typed-this.ts.net" }));

      expect(writeConfigFile).toHaveBeenCalledWith(expect.objectContaining({
        webEnabled: true,
        webOrigin: WEB_ORIGIN,
      }));
    });

    it("refuses the web surface when there is no name to derive an origin from", async () => {
      const writeConfigFile = vi.fn(async () => undefined);
      const surface = service({
        writeConfigFile,
        environment: readyEnvironment({ dnsName: null }),
      });

      expect((await surface.snapshot()).derivedWebOrigin).toBeNull();
      await expect(surface.apply(enabledView({ webEnabled: true, webOrigin: "" }))).rejects.toThrow("tailnet-web-origin-underivable");
      expect(writeConfigFile).not.toHaveBeenCalled();
    });
  });

  describe("a damaged configuration file", () => {
    const damaged = async (): Promise<TailnetObserverConfigFile | null> => {
      throw new Error("tailnet-observer-config-file-invalid");
    };

    it("names the damage and still produces a saveable snapshot", async () => {
      const snapshot = await service({ readConfigFile: damaged }).snapshot();

      // The whole point: a draft exists, so Save is reachable. This used to throw, leaving the section with a Refresh button and no way forward.
      expect(snapshot.configFileError).toBe("tailnet-observer-config-file-invalid");
      expect(snapshot.saved).toEqual(OFF_VIEW);
      expect(snapshot.effective.enabled).toBe(false);
    });

    it("reports an unreadable file distinctly from an unparseable one", async () => {
      const snapshot = await service({
        readConfigFile: async () => {
          throw new Error("tailnet-observer-config-file-unreadable");
        },
      }).snapshot();

      expect(snapshot.configFileError).toBe("tailnet-observer-config-file-unreadable");
    });

    it("does not echo a failure that is not one of its own codes", async () => {
      const snapshot = await service({
        readConfigFile: async () => {
          throw new Error("EACCES: permission denied, open '/home/example/tailnet/observer.json'");
        },
      }).snapshot();

      expect(snapshot.configFileError).toBe("tailnet-observer-config-file-unreadable");
    });

    it("lets a save write over the damaged bytes", async () => {
      const writeConfigFile = vi.fn(async () => undefined);
      await service({ readConfigFile: damaged, writeConfigFile }).apply(OFF_VIEW);

      // Not `{}` any more: the boundary has no implicit default, so a file that named none would be invalid the moment the listener is enabled. Starting over
      // therefore writes the default boundary out explicitly.
      expect(writeConfigFile).toHaveBeenCalledWith({ authorization: TAILNET_IDENTITY, port: DEFAULT_TAILNET_OBSERVER_PORT });
    });
  });

  describe("applying without a relaunch", () => {
    it("restarts the listener after the file is written", async () => {
      const order: string[] = [];
      await service({
        writeConfigFile: async () => { order.push("write"); },
        restartListener: async () => { order.push("restart"); },
      }).apply(OFF_VIEW);

      expect(order).toEqual(["write", "restart"]);
    });

    it.each([["off", false], ["changed", true]] as const)("closes the listener when it cannot save that it is %s only if that means off", async (_name, enabled) => {
      const closeListener = vi.fn(async () => undefined);
      const restartListener = vi.fn(async () => undefined);
      await expect(service({
        writeConfigFile: async () => { throw new Error("locked"); }, closeListener, restartListener,
      }).apply({ ...OFF_VIEW, enabled })).rejects.toThrow(enabled ? "locked" : "ended-not-saved");
      expect(closeListener).toHaveBeenCalledTimes(enabled ? 0 : 1);
      expect(restartListener).not.toHaveBeenCalled();
    });

    it("surfaces a restart failure rather than reporting a save that did nothing", async () => {
      await expect(service({
        restartListener: async () => {
          throw new Error("tailnet-observer-authorization-missing-or-invalid");
        },
      }).apply(OFF_VIEW)).rejects.toThrow("tailnet-observer-authorization-missing-or-invalid");
    });
  });

  describe("configuring Tailscale Serve", () => {
    it("offers the exact command for the port the listener actually bound", async () => {
      const snapshot = await service({ listeningPort: 46_500 }).snapshot();

      expect(snapshot.serveCommand)
        .toBe("tailscale serve --bg --https=443 http://127.0.0.1:46500");
    });

    it("offers no command while nothing is listening", async () => {
      expect((await service().snapshot()).serveCommand).toBeNull();
    });

    it("runs it for the listening port and hands back the reachable URL", async () => {
      const runServe = vi.fn(async () => ({ ok: true as const }));
      const result = await service({ listeningPort: 46_500, runServe }).configureServe();

      expect(runServe).toHaveBeenCalledWith({ cliPath: "tailscale", port: 46_500 });
      expect(result).toEqual({ ok: true, url: WEB_ORIGIN + "/" });
    });

    it("refuses before running anything when no listener is up", async () => {
      const runServe = vi.fn(async () => ({ ok: true as const }));
      const result = await service({ runServe }).configureServe();

      expect(result).toEqual({ ok: false, error: "tailnet-serve-not-listening", output: null });
      expect(runServe).not.toHaveBeenCalled();
    });

    it("refuses when Tailscale is not signed in, and says which state it is in", async () => {
      const runServe = vi.fn(async () => ({ ok: true as const }));
      const result = await service({
        listeningPort: DEFAULT_TAILNET_OBSERVER_PORT,
        environment: readyEnvironment({ state: "logged-out" }),
        runServe,
      }).configureServe();

      expect(result).toEqual({
        ok: false,
        error: "tailnet-serve-tailscale-logged-out",
        output: null,
      });
      expect(runServe).not.toHaveBeenCalled();
    });

    it("refuses when there is no MagicDNS name to serve", async () => {
      const result = await service({
        listeningPort: DEFAULT_TAILNET_OBSERVER_PORT,
        environment: readyEnvironment({ dnsName: null }),
        runServe: async () => ({ ok: true as const }),
      }).configureServe();

      expect(result).toEqual({
        ok: false,
        error: "tailnet-serve-magic-dns-missing",
        output: null,
      });
    });

    it("carries what Tailscale printed when the command fails", async () => {
      const result = await service({
        listeningPort: DEFAULT_TAILNET_OBSERVER_PORT,
        runServe: async () => ({
          ok: false as const,
          reason: "command-failed" as const,
          output: "HTTPS is not enabled on this tailnet",
        }),
      }).configureServe();

      expect(result).toEqual({
        ok: false,
        error: "tailnet-serve-command-failed",
        output: "HTTPS is not enabled on this tailnet",
      });
    });
  });
  describe("guided setup", () => {
    it("refuses every environment state but ready, and writes nothing", async () => {
      const writeConfigFile = vi.fn(async () => undefined);
      const result = await service({
        writeConfigFile,
        environment: readyEnvironment({ state: "logged-out" }),
      }).guidedSetup();

      expect(result).toEqual({ ok: false, error: "tailnet-guided-setup-not-ready", output: null });
      expect(writeConfigFile).not.toHaveBeenCalled();
    });

    it("writes the recommended configuration and restarts before running Serve", async () => {
      const order: string[] = [];
      const writeConfigFile = vi.fn(async () => { order.push("write"); });
      const runServe = vi.fn(async () => { order.push("serve"); return { ok: true as const }; });
      const result = await service({
        writeConfigFile,
        restartListener: async () => { order.push("restart"); },
        runServe,
        listeningPort: DEFAULT_TAILNET_OBSERVER_PORT,
      }).guidedSetup();

      expect(order).toEqual(["write", "restart", "serve"]);
      expect(writeConfigFile).toHaveBeenCalledWith({
        enabled: true,
        authorization: TAILNET_IDENTITY,
        port: DEFAULT_TAILNET_OBSERVER_PORT,
        controllerEnabled: true,
        pairedSharingEnabled: true,
        webEnabled: true,
        webOrigin: WEB_ORIGIN,
      });
      expect(result).toEqual(expect.objectContaining({
        ok: true,
        port: DEFAULT_TAILNET_OBSERVER_PORT,
        serve: "configured",
        webOrigin: WEB_ORIGIN,
      }));
    });

    it("keeps a blocked environment override out of the saved configuration", async () => {
      const env = { AVE_TAILNET_OBSERVER_PORT: "29999" };
      let file: TailnetObserverConfigFile | null = null;
      const readConfigFile = async () => file;
      const runServe = vi.fn();
      const settings = service({
        env,
        readConfigFile,
        writeConfigFile: async next => { file = next; },
        choosePort: async preferred => preferred,
        restartListener: async () => {
          const { config } = await loadTailnetObserverConfig({ env, readConfigFile });
          expect(config?.port).toBe(29_999);
          throw new Error(TAILNET_OBSERVER_PORT_BLOCKED);
        },
        runServe,
      });

      await expect(settings.guidedSetup()).resolves.toMatchObject({
        ok: false,
        error: TAILNET_OBSERVER_PORT_BLOCKED,
      });
      expect(runServe).not.toHaveBeenCalled();
      await expect(loadTailnetObserverConfig({ env: {}, readConfigFile })).resolves.toMatchObject({
        config: { port: DEFAULT_TAILNET_OBSERVER_PORT },
      });
    });

    it("leaves Serve alone when it already forwards to this exact port", async () => {
      const runServe = vi.fn(async () => ({ ok: true as const }));
      const result = await service({
        listeningPort: DEFAULT_TAILNET_OBSERVER_PORT,
        environment: readyEnvironment({ serveConfigured: true, serveTargetPort: DEFAULT_TAILNET_OBSERVER_PORT }),
        runServe,
      }).guidedSetup();

      expect(runServe).not.toHaveBeenCalled();
      expect(result).toEqual(expect.objectContaining({ ok: true, serve: "already-configured" }));
    });

    it("re-runs Serve when it forwards somewhere else", async () => {
      const runServe = vi.fn(async () => ({ ok: true as const }));
      const result = await service({
        listeningPort: DEFAULT_TAILNET_OBSERVER_PORT,
        environment: readyEnvironment({ serveConfigured: true, serveTargetPort: 45_000 }),
        runServe,
      }).guidedSetup();

      expect(runServe).toHaveBeenCalledWith({ cliPath: "tailscale", port: DEFAULT_TAILNET_OBSERVER_PORT });
      expect(result).toEqual(expect.objectContaining({ ok: true, serve: "configured" }));
    });

    it("hands back the resolver's own code when the restart refuses", async () => {
      const result = await service({
        restartListener: async () => {
          throw new Error("tailnet-paired-sharing-runtime-unavailable");
        },
      }).guidedSetup();

      expect(result).toEqual({
        ok: false,
        error: "tailnet-paired-sharing-runtime-unavailable",
        output: null,
      });
    });

    it("does not echo a failure that is not one of its own codes", async () => {
      const result = await service({
        writeConfigFile: async () => {
          throw new Error("EACCES: permission denied, open '/home/example/tailnet/observer.json'");
        },
      }).guidedSetup();

      expect(result).toEqual({ ok: false, error: "tailnet-observer-write-failed", output: null });
    });

    it("reports a Serve failure instead of claiming the setup finished", async () => {
      const result = await service({
        listeningPort: DEFAULT_TAILNET_OBSERVER_PORT,
        runServe: async () => ({
          ok: false as const,
          reason: "command-failed" as const,
          output: "HTTPS is not enabled on this tailnet",
        }),
      }).guidedSetup();

      // Tailscale's own sentence survives: the message for this code says its output is below, and the certificate case cannot be acted on without it.
      expect(result).toEqual({
        ok: false,
        error: "tailnet-serve-command-failed",
        output: "HTTPS is not enabled on this tailnet",
      });
    });

    it("writes over a damaged file rather than refusing to set up", async () => {
      const writeConfigFile = vi.fn(async () => undefined);
      const result = await service({
        readConfigFile: async () => {
          throw new Error("tailnet-observer-config-file-invalid");
        },
        writeConfigFile,
        listeningPort: DEFAULT_TAILNET_OBSERVER_PORT,
        runServe: async () => ({ ok: true as const }),
      }).guidedSetup();

      expect(result.ok).toBe(true);
      expect(writeConfigFile).toHaveBeenCalled();
    });
  });

  describe("own-device admission", () => {
    it("reports whether this desktop's own devices skip the approval click", async () => {
      await expect(service().snapshot()).resolves.toMatchObject({ ownDeviceAdmission: false });
      await expect(service({ ownDeviceAdmission: true }).snapshot())
        .resolves.toMatchObject({ ownDeviceAdmission: true });
    });

    it("keeps verified on/off and unreadable distinct across the snapshot boundary", async () => {
      for (const state of [false, true, null]) {
        const snapshot = await service({ readOwnDeviceAdmission: async () => state }).snapshot();
        expect(parseTailnetObserverSnapshot(snapshot)?.ownDeviceAdmission).toBe(state);
        expect(parseTailnetObserverSnapshot({ ...snapshot, ownDeviceAdmission: "off" })).toBeNull();
      }
    });

    it("passes the direction to the host and never restarts the listener for it", async () => {
      const writeOwnDeviceAdmission = vi.fn(async () => undefined);
      const restartListener = vi.fn(async () => undefined);
      const target = service({ writeOwnDeviceAdmission, restartListener });

      await target.setOwnDeviceAdmission(true);
      await target.setOwnDeviceAdmission(false);

      expect(writeOwnDeviceAdmission.mock.calls).toEqual([[true], [false]]);
      // A live remote must not be dropped to change who may skip an approval.
      expect(restartListener).not.toHaveBeenCalled();
    });
  });
});

it("projects an origin only when the live Web listener matches the verified private route", async () => {
  const port = DEFAULT_TAILNET_OBSERVER_PORT;
  const dnsName = "desk.example-tailnet.ts.net";
  const webOrigin = `https://${dnsName}`;
  const live = {
    listeningPort: port,
    activeConfig: {
      port,
      authorization: { kind: "tailnet-identity" as const },
      controllerEnabled: false,
      pairedSharingEnabled: true,
      webOrigin,
    },
  };
  const environment = readyEnvironment({ dnsName, serveConfigured: true, serveTargetPort: port, privateServePort: port });
  expect((await service({ ...live, environment }).snapshot()).verifiedWebOrigin).toBe(webOrigin);
  const publicOrUnverified = { ...environment, privateServePort: null };
  expect((await service({ ...live, environment: publicOrUnverified }).snapshot()).verifiedWebOrigin).toBeNull();
  const changed = { ...live, activeConfig: { ...live.activeConfig, webOrigin: "https://other.ts.net" } };
  expect((await service({ ...changed, environment }).snapshot()).verifiedWebOrigin).toBeNull();
});

it.each(["environment probe", "admission read"] as const)("discards forwarding evidence when the listener stops during the %s", async boundary => {
  const port = DEFAULT_TAILNET_OBSERVER_PORT;
  const dnsName = "desk.example-tailnet.ts.net";
  const live = {
    listeningPort: port as number | null,
    activeConfig: {
      port,
      authorization: TAILNET_IDENTITY,
      controllerEnabled: false,
      pairedSharingEnabled: true,
      webOrigin: `https://${dnsName}`,
    },
    probeEnvironment: async () => {
      if (boundary === "environment probe") live.listeningPort = null;
      return readyEnvironment({ dnsName, privateServePort: port });
    },
    readOwnDeviceAdmission: async () => {
      if (boundary === "admission read") live.listeningPort = null;
      return false;
    },
  };
  expect(await service(live).snapshot()).toMatchObject({ listeningPort: null, verifiedWebOrigin: null });
});

describe("the phone connection follows the person's press", () => {
  const view = (over: Partial<TailnetObserverConfigView>): TailnetObserverConfigView => ({
    enabled: true, authorization: { kind: "tailnet-identity" }, port: 47_800, controllerEnabled: true, pairedSharingEnabled: true, webEnabled: false, webOrigin: "", ...over,
  });
  const setup = (sharing?: { start?: () => Promise<boolean> }, over: Parameters<typeof service>[0] = {}) => {
    const steps: string[] = [];
    const config = service({
      listeningPort: 47_800,
      writeConfigFile: async () => { steps.push("save"); },
      restartListener: async () => { steps.push("listener"); },
      sharing: { start: async () => { steps.push("start"); return true; }, end: async () => { steps.push("end"); }, ...sharing },
      ...over,
    });
    return { config, steps };
  };

  it("starts it before saving and before the listener", async () => {
    const { config, steps } = setup();
    await config.apply(view({}));
    expect(steps).toEqual(["start", "save", "listener"]);
  });

  it("saves nothing when it cannot start", async () => {
    const { config, steps } = setup({ start: async () => { throw new Error("tailnet-paired-sharing-runtime-unavailable"); } });
    await expect(config.apply(view({}))).rejects.toThrow("tailnet-paired-sharing-runtime-unavailable");
    expect(steps).toEqual([]);
  });

  it("ends it after the listener let go", async () => {
    const { config, steps } = setup();
    await config.apply(view({ enabled: false }));
    expect(steps).toEqual(["save", "listener", "end"]);
  });

  it.each([[undefined, true], [{ enabled: true, authorization: { kind: "tailnet-identity" as const }, pairedSharingEnabled: true }, false]])("guided setup lets phones act, and keeps an earlier off (%o)", async (file, expected) => {
    let saved: TailnetObserverConfigFile | undefined;
    await service({ file: file ?? null, listeningPort: 47_800, writeConfigFile: async (next) => { saved = next; } }).guidedSetup();
    expect(saved?.controllerEnabled === true).toBe(expected);
  });

  const GUIDED: TailnetObserverConfigFile = {
    enabled: true, authorization: TAILNET_IDENTITY, port: 47_800, controllerEnabled: true, pairedSharingEnabled: true, webEnabled: true, webOrigin: WEB_ORIGIN,
  };

  it.each(["stopped", "logged-out", "cli-not-found", "cli-failed", "no answer"] as const)("switches off while Tailscale is %s, and keeps the page address for the next on", async (state) => {
    let file: TailnetObserverConfigFile = GUIDED;
    let environment: TailscaleEnvironment | null = state === "no answer" ? null : readyEnvironment({ state, dnsName: null, login: null });
    const { config, steps } = setup({}, {
      readConfigFile: async () => file, writeConfigFile: async (next) => { file = next; },
      probeEnvironment: () => environment ? Promise.resolve(environment) : new Promise(() => undefined),
    });
    const saved = view({ webEnabled: true, webOrigin: WEB_ORIGIN });
    await config.apply({ ...saved, enabled: false });
    expect(steps).toEqual(["listener", "end"]);
    expect(file).toEqual({ ...GUIDED, enabled: undefined });

    environment = readyEnvironment();
    await config.apply(saved);
    expect(file).toEqual(GUIDED);
  });

  describe("when a press comes before the last one is through", () => {
    /** A service whose start waits, and a listener that runs while the saved configuration says so. */
    const slow = () => {
      const state = { file: null as TailnetObserverConfigFile | null, running: false, listening: false, stored: [] as boolean[] };
      const starts: Array<() => void> = [];
      const config = createTailnetObserverConfigService({
        env: {},
        sharing: {
          start: () => new Promise((resolve) => { starts.push(() => { const wasOff = !state.running; state.running = true; resolve(wasOff); }); }),
          end: async () => { state.running = false; }, failed: () => false,
        },
        readConfigFile: async () => state.file, writeConfigFile: async (next) => { state.file = next; state.stored.push(next.enabled === true); },
        restartListener: async () => { state.listening = state.file?.enabled === true; },
        runtimeState: () => ({ listeningPort: state.listening ? 47_800 : null, activeConfig: null, lastStartError: null, portBlock: null }),
        choosePort: async () => 47_800, runServe: async () => ({ ok: true }) as never,
        probeEnvironment: async () => readyEnvironment(), readOwnDeviceAdmission: async () => false,
      });
      const begun = (count: number) => vi.waitFor(() => expect(starts).toHaveLength(count));
      return { state, starts, begun, config };
    };
    const press = { card: "guidedSetup", form: "apply" } as const;

    it.each(["card", "form"] as const)("stays off when off is the last one, and the %s had been pressed first", async (where) => {
      const { config, state, starts, begun } = slow();
      const first = press[where] === "apply" ? config.apply(view({})) : config.guidedSetup();
      await begun(1);
      const off = config.apply(view({ enabled: false }));
      starts[0]?.();
      await expect(off).resolves.toEqual({ outcome: "observer-off", restartNeeded: false });
      await expect(first).resolves.toEqual(where === "form" ? { outcome: "observer-off", restartNeeded: false } : { ok: false, error: "tailnet-serve-not-listening", output: null });
      expect(state).toMatchObject({ running: false, listening: false, stored: [false] });
    });

    it.each(["card", "form"] as const)("comes on when the %s is the last one", async (where) => {
      const { config, state, starts, begun } = slow();
      const first = config.apply(view({}));
      await begun(1);
      const off = config.apply(view({ enabled: false }));
      const last = press[where] === "apply" ? config.apply(view({})) : config.guidedSetup();
      starts[0]?.();
      await begun(2);
      expect(state).toMatchObject({ running: false, listening: false });
      starts[1]?.();
      await expect(last).resolves.toMatchObject(where === "form" ? { outcome: "applied" } : { ok: true });
      await Promise.all([first, off]);
      expect(state).toMatchObject({ running: true, listening: true, file: { enabled: true } });
    });

    it("stays off when on was still being saved", async () => {
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let file: TailnetObserverConfigFile | null = null;
      const writing = vi.fn();
      const { config } = setup({}, {
        listeningPort: null, readConfigFile: async () => file,
        writeConfigFile: async (next) => { writing(); if (next.enabled) await held; file = next; },
      });
      const on = config.apply(view({}));
      await vi.waitFor(() => expect(writing).toHaveBeenCalledOnce());
      const off = config.apply(view({ enabled: false }));
      await new Promise((done) => setTimeout(done, 20));
      release();
      await Promise.all([on, off]);
      expect(file).not.toHaveProperty("enabled");
    });

    it("does not come on by a card whose question to Tailscale was overtaken by off", async () => {
      let answer: (environment: TailscaleEnvironment) => void = () => undefined;
      let file: TailnetObserverConfigFile | null = null;
      const { config, steps } = setup({}, {
        probeEnvironment: () => new Promise((resolve) => { answer = resolve; }), listeningPort: null,
        readConfigFile: async () => file, writeConfigFile: async (next) => { file = next; }, choosePort: async () => 47_800,
      });
      const connecting = config.guidedSetup();
      await config.apply(view({ enabled: false }));
      answer(readyEnvironment());
      await expect(connecting).resolves.toMatchObject({ ok: false });
      expect(steps).toEqual(["listener", "end"]);
      expect(file).not.toHaveProperty("enabled");
    });
  });
});
