import "../../../../../test/renderer/setup.js";
import { DEFAULT_TAILNET_OBSERVER_PORT } from "../../../../shared/tailnet-observer-config.js";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLocale, setLocale, t } from "../../../../i18n/runtime.js";
import type {
  TailnetObserverApplyResult,
  TailnetObserverConfigView,
  TailnetObserverSnapshot,
  TailnetServeResult,
  TailscaleEnvironmentView,
} from "../../../../shared/tailnet-observer-config.js";
import type { AveApi } from "../../types.js";
import { TailnetObserverSection, tailnetObserverErrorText } from "../TailnetObserverSection.js";

it("maps a confined-worker port refusal to its localized settings message", () => {
  expect(tailnetObserverErrorText("tailnet-observer-port-confined-worker-range", key => key))
    .toBe("tailnetObserver.errorPortConfinedWorkerRange");
});

it.each(["en", "ko"] as const)("localizes the unverified installed permit refusal in %s", locale => {
  const previous = getLocale();
  try {
    setLocale(locale);
    const key = "tailnetObserver.errorConfinedRangeUnverified";
    expect(tailnetObserverErrorText("tailnet-observer-confined-range-unverified", name => name)).toBe(key);
    expect(t(key)).not.toBe(key);
  } finally {
    setLocale(previous);
  }
});

const CAPABILITY = "ave.example.com/cap/conversation-observer";

const OFF: TailnetObserverConfigView = {
  enabled: false,
  authorization: { kind: "tailnet-identity" },
  port: DEFAULT_TAILNET_OBSERVER_PORT,
  controllerEnabled: false,
  pairedSharingEnabled: false,
  webEnabled: false,
  webOrigin: "",
};

const DNS_NAME = "desk.example-tailnet.ts.net";

const READY_ENVIRONMENT: TailscaleEnvironmentView = {
  state: "ready",
  login: "owner@example.com",
  dnsName: DNS_NAME,
  tailnetName: "example-tailnet.ts.net",
  serveConfigured: false,
  serveTargetPort: null,
  detail: null,
};

function snapshotOf(overrides: Partial<TailnetObserverSnapshot> = {}): TailnetObserverSnapshot {
  return {
    saved: OFF,
    effective: OFF,
    provenance: {
      enabled: "unset",
      authorization: "unset",
      port: "unset",
      controllerEnabled: "unset",
      pairedSharingEnabled: "unset",
      webEnabled: "unset",
      webOrigin: "unset",
    },
    listeningPort: null,
    lastStartError: null,
    portBlock: null,
    pairedSharingBootstrapFailed: false,
    ownDeviceAdmission: false,
    environment: READY_ENVIRONMENT,
    derivedWebOrigin: "https://" + DNS_NAME,
    verifiedWebOrigin: null,
    serveCommand: null,
    configFileError: null,
    ...overrides,
  };
}

function makeApi(
  snapshot: TailnetObserverSnapshot,
  applyResult: TailnetObserverApplyResult = { ok: true, outcome: "applied", restartNeeded: false },
  serveResult: TailnetServeResult = { ok: true, url: "https://" + DNS_NAME + "/" },
) {
  const apply = vi.fn(async () => applyResult);
  const configureServe = vi.fn(async () => serveResult);
  const api = {
    tailnetObserver: {
      snapshot: vi.fn(async () => ({ ok: true as const, snapshot })),
      apply,
      configureServe,
    },
  } as unknown as AveApi;
  return { api, apply, configureServe };
}

let localeBeforeTest = getLocale();

beforeEach(() => {
  localeBeforeTest = getLocale();
  setLocale("en");
});

afterEach(() => {
  setLocale(localeBeforeTest);
});

describe("TailnetObserverSection", () => {
  it("offers the controls even when nothing is configured yet", async () => {
    const { api } = makeApi(snapshotOf());

    render(<TailnetObserverSection api={api} />);

    // The dead end this section removes: with sharing unavailable the tab used to render only "not enabled on this desktop",
    // with nothing to act on.
    await waitFor(() => expect(screen.getByTestId("tailnet-observer-enabled")).toBeTruthy());
    expect(screen.getByTestId("tailnet-observer-status").textContent).toContain("Not listening");
  });

  it("proposes the edited configuration as one whole", async () => {
    const { api, apply } = makeApi(snapshotOf());

    render(<TailnetObserverSection api={api} />);
    await waitFor(() => expect(screen.getByTestId("tailnet-observer-app-capability")).toBeTruthy());

    // The capability field exists only once the advanced boundary is chosen: the beginner path never has to know the tailnet
    // policy file exists.
    expect(screen.queryByTestId("tailnet-observer-capability")).toBeNull();

    fireEvent.click(screen.getByTestId("tailnet-observer-enabled"));
    fireEvent.click(screen.getByTestId("tailnet-observer-app-capability"));
    await waitFor(() => expect(screen.getByTestId("tailnet-observer-capability")).toBeTruthy());
    fireEvent.change(screen.getByTestId("tailnet-observer-capability"), {
      target: { value: CAPABILITY },
    });
    fireEvent.click(screen.getByTestId("tailnet-observer-apply"));

    await waitFor(() => expect(apply).toHaveBeenCalledWith({
      ...OFF,
      enabled: true,
      authorization: { kind: "app-capability", capability: CAPABILITY },
    }));
  });

  it("proposes the identity boundary without asking for a capability", async () => {
    const { api, apply } = makeApi(snapshotOf());

    render(<TailnetObserverSection api={api} />);
    await waitFor(() => expect(screen.getByTestId("tailnet-observer-enabled")).toBeTruthy());

    fireEvent.click(screen.getByTestId("tailnet-observer-enabled"));
    fireEvent.click(screen.getByTestId("tailnet-observer-apply"));

    await waitFor(() => expect(apply).toHaveBeenCalledWith({
      ...OFF,
      enabled: true,
      authorization: { kind: "tailnet-identity" },
    }));
  });

  it("confirms a save that applied, rather than saying nothing at all", async () => {
    const { api } = makeApi(snapshotOf());

    render(<TailnetObserverSection api={api} />);
    fireEvent.click(await screen.findByTestId("tailnet-observer-apply"));

    // The refresh that follows a save clears feedback, so a confirmation set before it never reached the screen.
    const feedback = await screen.findByTestId("tailnet-observer-feedback");
    expect(feedback.textContent).toContain("saved and applied");
  });

  it.each([
    { locale: "en", restartText: "Restart the app" },
    { locale: "ko", restartText: "앱을 다시 시작" },
  ] as const)("shows restart guidance and keeps the blocked port visible in $locale", async ({ locale, restartText }) => {
    setLocale(locale);
    const initial = snapshotOf({
      saved: { ...OFF, port: 46_173 },
      effective: { ...OFF, enabled: true, port: 46_173 },
      provenance: { ...snapshotOf().provenance, enabled: "env-override" },
      lastStartError: "tailnet-observer-port-blocked",
      portBlock: { code: "EADDRINUSE", port: 46_173, hint: null },
    });
    const deferredSave = { ok: true, outcome: "restart-needed", restartNeeded: true } as const;
    const { api, apply } = makeApi(initial, deferredSave);
    vi.mocked(api.tailnetObserver.snapshot).mockResolvedValueOnce({ ok: true, snapshot: initial });
    vi.mocked(api.tailnetObserver.snapshot).mockResolvedValue({
      ok: true,
      snapshot: {
        ...initial,
        saved: { ...OFF, port: DEFAULT_TAILNET_OBSERVER_PORT },
        effective: { ...initial.effective, port: DEFAULT_TAILNET_OBSERVER_PORT },
        provenance: { ...initial.provenance, port: "file" },
      },
    });
    render(<TailnetObserverSection api={api} />);

    const port = await screen.findByTestId("tailnet-observer-port");
    expect(screen.getByRole("alert").textContent).toContain("46173");
    fireEvent.change(port, { target: { value: String(DEFAULT_TAILNET_OBSERVER_PORT) } });
    fireEvent.click(screen.getByTestId("tailnet-observer-apply"));

    const feedback = await screen.findByTestId("tailnet-observer-feedback");
    expect(apply).toHaveBeenCalledWith(OFF);
    expect(screen.getByRole("alert").textContent).toContain("46173");
    expect(feedback.textContent).toContain(restartText);
  });

  it.each([
    { locale: "en", outcome: "observer-off", text: "Listener settings saved. The observer is off." },
    { locale: "ko", outcome: "observer-off", text: "리스너 설정을 저장했습니다. 옵저버가 꺼져 있습니다." },
    { locale: "en", outcome: "saved", text: "Listener settings saved." },
  ] as const)("shows $outcome feedback in $locale", async ({ locale, outcome, text }) => {
    setLocale(locale);
    const initial = snapshotOf({
      effective: { ...OFF, enabled: outcome === "saved" },
      listeningPort: outcome === "saved" ? OFF.port : null,
      lastStartError: "tailnet-observer-port-blocked",
      portBlock: { code: "EADDRINUSE", port: 46_173, hint: null },
    });
    const { api } = makeApi(initial, { ok: true, outcome, restartNeeded: false });
    vi.mocked(api.tailnetObserver.snapshot).mockResolvedValueOnce({ ok: true, snapshot: initial });
    vi.mocked(api.tailnetObserver.snapshot).mockResolvedValue({
      ok: true,
      snapshot: outcome === "observer-off" ? snapshotOf() : initial,
    });
    render(<TailnetObserverSection api={api} />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByTestId("tailnet-observer-apply"));

    expect((await screen.findByTestId("tailnet-observer-feedback")).textContent).toBe(text);
    expect(screen.queryByRole("alert") !== null).toBe(outcome === "saved");
  });

  it("renders the host's rejection code as guidance, not as a code", async () => {
    const { api } = makeApi(snapshotOf(), {
      ok: false,
      error: "tailnet-controller-requires-paired-sharing",
    });

    render(<TailnetObserverSection api={api} />);
    await waitFor(() => expect(screen.getByTestId("tailnet-observer-apply")).toBeTruthy());
    fireEvent.click(screen.getByTestId("tailnet-observer-apply"));

    const feedback = await screen.findByTestId("tailnet-observer-feedback");
    expect(feedback.textContent).toContain("connected devices");
    expect(feedback.textContent).not.toContain("tailnet-controller");
  });

  it("says when the environment is overriding the saved configuration", async () => {
    const { api } = makeApi(snapshotOf({
      provenance: {
        ...snapshotOf().provenance,
        port: "env-override",
      },
    }));

    render(<TailnetObserverSection api={api} />);

    await waitFor(() => expect(screen.getByTestId("tailnet-observer-env-override")).toBeTruthy());
  });

  it("surfaces a boot failure the log used to be the only record of", async () => {
    const { api } = makeApi(snapshotOf({
      lastStartError: "tailnet-observer-authorization-missing-or-invalid",
    }));

    render(<TailnetObserverSection api={api} />);

    const error = await screen.findByTestId("tailnet-observer-start-error");
    expect(error.textContent).toContain("who may reach this listener");
  });

  it("gives a start failure its own sentence instead of the save failure's", async () => {
    const { api } = makeApi(snapshotOf({
      lastStartError: "tailnet-controller-command-port-unavailable",
    }));

    render(<TailnetObserverSection api={api} />);

    const error = await screen.findByTestId("tailnet-observer-start-error");
    // A failed post-save probe must not claim the settings save failed.
    expect(error.textContent).toContain("Remote commands cannot start");
    expect(error.textContent).not.toContain("could not be saved");
  });

  describe("what this desktop's Tailscale says", () => {
    it("states the login and node name rather than asking for them", async () => {
      const { api } = makeApi(snapshotOf());

      render(<TailnetObserverSection api={api} />);

      const line = await screen.findByTestId("tailnet-observer-environment");
      expect(line.textContent).toContain("owner@example.com");
      expect(line.textContent).toContain(DNS_NAME);
      expect(line.textContent).toContain("example-tailnet.ts.net");
    });

    it("does not print the tailnet twice when it is named after the login", async () => {
      const { api } = makeApi(snapshotOf({
        environment: { ...READY_ENVIRONMENT, tailnetName: "owner@example.com" },
      }));

      render(<TailnetObserverSection api={api} />);

      const line = await screen.findByTestId("tailnet-observer-environment");
      expect(line.textContent?.match(/owner@example\.com/g)).toHaveLength(1);
    });

    it("says what to do when Tailscale is present but signed out", async () => {
      const { api } = makeApi(snapshotOf({
        environment: { ...READY_ENVIRONMENT, state: "logged-out", login: null, dnsName: null },
        derivedWebOrigin: null,
        verifiedWebOrigin: null,
      }));

      render(<TailnetObserverSection api={api} />);

      const line = await screen.findByTestId("tailnet-observer-environment");
      expect(line.textContent).toContain("not signed in");
      expect(line.textContent).toContain("Sign in to Tailscale");
    });

    it("says Tailscale is absent rather than reporting an empty tailnet", async () => {
      const { api } = makeApi(snapshotOf({
        environment: {
          ...READY_ENVIRONMENT,
          state: "cli-not-found",
          login: null,
          dnsName: null,
          tailnetName: null,
        },
        derivedWebOrigin: null,
        verifiedWebOrigin: null,
      }));

      render(<TailnetObserverSection api={api} />);

      const line = await screen.findByTestId("tailnet-observer-environment");
      expect(line.textContent).toContain("not installed");
    });

    it("shows the derived web origin and never offers a field to type one", async () => {
      const { api } = makeApi(snapshotOf());

      render(<TailnetObserverSection api={api} />);

      const origin = await screen.findByTestId("tailnet-observer-web-origin");
      expect(origin.textContent).toContain("https://" + DNS_NAME);
      expect(origin.tagName).not.toBe("INPUT");
      expect(origin.querySelector("input")).toBeNull();
    });

    it("closes the web surface off when there is no MagicDNS name to derive from", async () => {
      const { api } = makeApi(snapshotOf({
        environment: { ...READY_ENVIRONMENT, dnsName: null },
        derivedWebOrigin: null,
        verifiedWebOrigin: null,
      }));

      render(<TailnetObserverSection api={api} />);

      const toggle = await screen.findByTestId("tailnet-observer-web");
      expect(toggle.getAttribute("disabled")).not.toBeNull();
      expect(screen.getByTestId("tailnet-observer-web-origin").textContent)
        .toContain("MagicDNS");
    });
  });

  describe("a damaged configuration file", () => {
    const damaged = () => snapshotOf({
      configFileError: "tailnet-observer-config-file-invalid",
    });

    it("keeps the form usable so Save is reachable", async () => {
      const { api } = makeApi(damaged());

      render(<TailnetObserverSection api={api} />);

      // Keep a usable setup draft when the status probe fails.
      await waitFor(() => expect(screen.getByTestId("tailnet-observer-apply")).toBeTruthy());
      expect(screen.getByTestId("tailnet-observer-enabled")).toBeTruthy();
      expect(screen.queryByTestId("tailnet-observer-error")).toBeNull();
    });

    it("says what is wrong and what resetting will do", async () => {
      const { api } = makeApi(damaged());

      render(<TailnetObserverSection api={api} />);

      const banner = await screen.findByTestId("tailnet-observer-config-file-error");
      expect(banner.textContent).toContain("could not be read");
      expect(banner.textContent).toContain("switched-off configuration");
    });

    it("writes a fresh switched-off configuration over the damaged bytes", async () => {
      const { api, apply } = makeApi(damaged());

      render(<TailnetObserverSection api={api} />);
      const reset = await screen.findByTestId("tailnet-observer-reset");
      fireEvent.click(reset);

      await waitFor(() => expect(apply).toHaveBeenCalledWith(OFF));
    });
  });

  describe("putting the listener on the tailnet", () => {
    const listening = (overrides: Partial<TailnetObserverSnapshot> = {}) => snapshotOf({
      listeningPort: DEFAULT_TAILNET_OBSERVER_PORT,
      serveCommand: `tailscale serve --bg --https=443 http://127.0.0.1:${DEFAULT_TAILNET_OBSERVER_PORT}`,
      ...overrides,
    });

    it("shows the exact command before anything runs", async () => {
      const { api, configureServe } = makeApi(listening());

      render(<TailnetObserverSection api={api} />);

      const command = await screen.findByTestId("tailnet-observer-serve-command");
      expect(command.textContent)
        .toBe(`tailscale serve --bg --https=443 http://127.0.0.1:${DEFAULT_TAILNET_OBSERVER_PORT}`);
      // Shown, not run: nothing executes until the owner asks for it.
      expect(configureServe).not.toHaveBeenCalled();
    });

    it("offers no command while nothing is listening", async () => {
      const { api } = makeApi(snapshotOf());

      render(<TailnetObserverSection api={api} />);
      await waitFor(() => expect(screen.getByTestId("tailnet-observer-apply")).toBeTruthy());

      expect(screen.queryByTestId("tailnet-observer-serve")).toBeNull();
    });

    it("runs it on approval and hands back the reachable URL", async () => {
      const { api, configureServe } = makeApi(listening());

      render(<TailnetObserverSection api={api} />);
      fireEvent.click(await screen.findByTestId("tailnet-observer-serve-run"));

      await waitFor(() => expect(configureServe).toHaveBeenCalledTimes(1));
      const url = await screen.findByTestId("tailnet-observer-serve-url");
      expect(url.textContent).toContain("https://" + DNS_NAME + "/");
    });

    it("shows what Tailscale printed when the command fails", async () => {
      const { api } = makeApi(listening(), { ok: true, outcome: "applied", restartNeeded: false }, {
        ok: false,
        error: "tailnet-serve-command-failed",
        output: "HTTPS is not enabled on this tailnet",
      });

      render(<TailnetObserverSection api={api} />);
      fireEvent.click(await screen.findByTestId("tailnet-observer-serve-run"));

      const output = await screen.findByTestId("tailnet-observer-serve-output");
      expect(output.textContent).toBe("HTTPS is not enabled on this tailnet");
      expect((await screen.findByTestId("tailnet-observer-feedback")).textContent)
        .toContain("did not complete the Serve command");
    });
  });
});
