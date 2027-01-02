import { deferred } from "../../../../__tests__/support/deferred.js";
import "../../../../../test/renderer/setup.js";
import { DEFAULT_TAILNET_OBSERVER_PORT } from "../../../../shared/tailnet-observer-config.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLocale, setLocale, t } from "../../../../i18n/runtime.js";
import type { TailnetSharingSnapshot } from "../../../../shared/tailnet-sharing.js";
import type { AveApi } from "../../types.js";
import { encode } from "../../../../../resources/vendor/qr/encoder.mjs";
import { projectTailnetPairingSteps } from "../tailnet-pairing-steps.js";
import { TailnetAccessContent } from "../TailnetAccessContent.js";

const PAIRING_ID = "11111111-1111-4111-8111-111111111111";
const INVITATION_EXPIRES_AT = Date.now() + 600_000;
const INVITATION_ID = "22222222-2222-4222-8222-222222222222";

const SAFE_SNAPSHOT: TailnetSharingSnapshot = {
  invitations: [{ id: INVITATION_ID, expiresAt: INVITATION_EXPIRES_AT }],
  pairings: [{
    id: PAIRING_ID,
    actorFingerprint: "a1b2c3d4e5f6",
    label: null,
    lastSeenAt: null,
    claimedAt: null,
    state: "active",
    expiresAt: null,
  }],
  shares: [],
};

const OBSERVER_OFF = {
  enabled: false,
  authorization: { kind: "tailnet-identity" as const },
  port: DEFAULT_TAILNET_OBSERVER_PORT,
  controllerEnabled: false,
  pairedSharingEnabled: false,
  webEnabled: false,
  webOrigin: "",
};

const OBSERVER_DNS_NAME = "desk.example-tailnet.ts.net";

/** A never-configured observer on a signed-in node — the setup flow's entry state. */
function observerSnapshot() {
  return {
    saved: OBSERVER_OFF,
    effective: OBSERVER_OFF,
    provenance: {
      enabled: "unset" as const,
      authorization: "unset" as const,
      port: "unset" as const,
      controllerEnabled: "unset" as const,
      pairedSharingEnabled: "unset" as const,
      webEnabled: "unset" as const,
      webOrigin: "unset" as const,
    },
    listeningPort: null,
    lastStartError: null,
    portBlock: null,
    pairedSharingBootstrapFailed: false,
    ownDeviceAdmission: false,
    environment: {
      state: "ready" as const,
      login: "owner@example.com",
      dnsName: OBSERVER_DNS_NAME,
      tailnetName: "example-tailnet.ts.net",
      serveConfigured: false,
      serveTargetPort: null,
      detail: null,
    },
    derivedWebOrigin: "https://" + OBSERVER_DNS_NAME,
    verifiedWebOrigin: null,
    serveCommand: null,
    configFileError: null,
  };
}

function configuredObserver() {
  const observer = observerSnapshot();
  return {
    ...observer,
    effective: {
      ...observer.effective,
      enabled: true,
      pairedSharingEnabled: true,
      webEnabled: true,
      webOrigin: observer.derivedWebOrigin,
    },
    verifiedWebOrigin: observer.derivedWebOrigin,
    listeningPort: DEFAULT_TAILNET_OBSERVER_PORT,
    environment: {
      ...observer.environment,
      serveConfigured: true,
      serveTargetPort: DEFAULT_TAILNET_OBSERVER_PORT,
    },
  };
}

function makeApi(options: { observerUnavailable?: boolean; sharingDisabled?: boolean; setupNeeded?: boolean } = {}) {
  const snapshot = vi.fn(async () =>
    options.sharingDisabled === true
      ? { ok: false as const, error: "tailnet-sharing-disabled" as const }
      : { ok: true as const, snapshot: SAFE_SNAPSHOT },
  );
  const createInvitation = vi.fn(async () => ({
    ok: true as const,
    invitation: {
      id: INVITATION_ID,
      code: `ave-pair-v1.${"A".repeat(43)}`,
      expiresAt: INVITATION_EXPIRES_AT,
    },
  }));
  const createCurrentConversationShare = vi.fn(async () => ({ ok: true as const }));
  const api = {
    // The bridge is always there — the preload exposes it unconditionally. What varies is whether the host can answer, which
    // is what the reader sees.
    tailnetObserver: {
      snapshot: vi.fn(async () =>
        options.observerUnavailable === true
          ? { ok: false as const, error: "tailnet-observer-unavailable" as const }
          : { ok: true as const, snapshot: options.setupNeeded ? observerSnapshot() : configuredObserver() },
      ),
      apply: vi.fn(async () => ({ ok: true as const, outcome: "applied" as const, restartNeeded: false })),
      setOwnDeviceAdmission: vi.fn(async () => ({ ok: true as const })),
      configureServe: vi.fn(async () => ({
        ok: true as const,
        url: "https://" + OBSERVER_DNS_NAME + "/",
      })),
      guidedSetup: vi.fn(async () => ({
        ok: true as const,
        snapshot: configuredObserver(),
        webOrigin: "https://" + OBSERVER_DNS_NAME,
        port: DEFAULT_TAILNET_OBSERVER_PORT,
        serve: "configured" as const,
      })),
    },
    tailnetSharing: {
      snapshot,
      createInvitation,
      activatePairing: vi.fn(async () => ({ ok: true as const })),
      createCurrentConversationShare,
      revokeShare: vi.fn(async () => ({ ok: true as const })),
      revokePairing: vi.fn(async () => ({ ok: true as const })),
      onChanged: vi.fn(() => () => undefined),
    },
  } as unknown as AveApi;

  return { api, snapshot, createInvitation, createCurrentConversationShare };
}

let localeBeforeTest = getLocale();

beforeEach(() => {
  localeBeforeTest = getLocale();
  setLocale("en");
});

afterEach(() => {
  setLocale(localeBeforeTest);
});

describe("TailnetAccessContent", () => {
  // ConnectionRow already names the section; inner content must not repeat its heading.
  it("gives no section inside the row the row's own label as its heading", async () => {
    expect(t("tailnetSetup.sectionTitle")).not.toBe(t("remoteSurfacesTab.tailnetSectionTitle"));
    expect(t("tailnetAccessTab.disabledTitle")).not.toBe(t("remoteSurfacesTab.tailnetSectionTitle"));

    const { api } = makeApi({ sharingDisabled: true });
    render(<TailnetAccessContent api={api} />);

    // The unavailable state names itself, and the setup card names the step it performs — neither restates the row.
    await waitFor(() => expect(screen.getByTestId("tailnet-access-step-2")).toHaveAttribute("data-reason", "sharing-unavailable"));
    expect(screen.getByText(t("tailnetSetup.sectionTitle"))).toBeTruthy();
    expect(screen.queryByText(t("remoteSurfacesTab.tailnetSectionTitle"))).toBeNull();
  });

  // The setup flow owns the observer anchor now: the full listener form is reachable only through it, so a deep link to the
  // section has to land on the thing a reader can actually act on.
  it("puts the guided setup surface at the observer anchor", async () => {
    const { api } = makeApi({ observerUnavailable: true });
    const { container } = render(<TailnetAccessContent api={api} />);

    await screen.findByTestId("tailnet-access-create-invitation");
    const anchor = container.querySelector("[data-settings-section='remote-tailnet-observer']");
    expect(anchor).not.toBeNull();
    // The host could not answer for the observer. The section says so in one sentence at the anchor rather than taking the tab
    // down with it.
    expect(await screen.findByTestId("tailnet-setup-error")).toBeInTheDocument();
    expect(container.querySelectorAll("[data-settings-section='remote-tailnet-observer']"))
      .toHaveLength(1);
  });

  // The finished panel ends with "now let someone in", and the one-use code that does it already has a home below. Focus
  // moves there rather than a second minting control appearing inside the flow.
  it("moves the reader to the invitation control when setup asks for a code", async () => {
    const { api } = makeApi({ setupNeeded: true });
    render(<TailnetAccessContent api={api} />);

    const create = await screen.findByTestId("tailnet-access-create-invitation");
    create.scrollIntoView = vi.fn();

    fireEvent.click(await screen.findByTestId("tailnet-setup-connect"));
    fireEvent.click(await screen.findByTestId("tailnet-setup-create-invitation"));

    expect(create).toHaveFocus();
  });

  it("renders the verified origin as the whole QR payload, with the code beside it", async () => {
    const { api } = makeApi();
    render(<TailnetAccessContent api={api} />);
    fireEvent.click(await screen.findByTestId("tailnet-access-create-invitation"));
    const invite = await screen.findByTestId("tailnet-access-issued-invitation");
    const svg = await within(invite).findByRole("img", { name: t("tailnetAccessTab.qrLabel") });
    const origin = configuredObserver().derivedWebOrigin;
    const expected = encode(origin, { border: 4 });
    const actual = Array.from(svg.querySelector("path")?.getAttribute("d")?.matchAll(/M(\d+) (\d+)h1v1h-1z/g) ?? [],
      ([, x, y]) => [Number(x), Number(y)]);
    const expectedModules = expected.data.flatMap((row, y) => row.flatMap((dark, x) => dark ? [[x, y]] : []));
    expect(svg).toHaveAttribute("viewBox", `0 0 ${expected.size} ${expected.size}`);
    expect(svg.querySelector("rect")).toHaveAttribute("fill", "hsl(var(--qr-quiet-zone))");
    expect(svg.querySelector("path")).toHaveAttribute("fill", "hsl(var(--qr-module))");
    expect(actual).toEqual(expectedModules);
  });

  it("rechecks the observer at QR issuance and preserves the code if forwarding is lost", async () => {
    const { api } = makeApi();
    render(<TailnetAccessContent api={api} />);
    await screen.findByTestId("tailnet-setup-status-url");
    const probe = deferred<Awaited<ReturnType<typeof api.tailnetObserver.snapshot>>>();
    vi.mocked(api.tailnetObserver.snapshot).mockReturnValueOnce(probe.promise);
    fireEvent.click(screen.getByTestId("tailnet-access-create-invitation"));

    const invite = await screen.findByTestId("tailnet-access-issued-invitation");
    await waitFor(() => expect(api.tailnetObserver.snapshot).toHaveBeenCalledTimes(2));
    await act(async () => {
      probe.resolve({ ok: true, snapshot: { ...configuredObserver(), verifiedWebOrigin: null } });
    });
    expect(within(invite).queryByRole("img")).toBeNull();
    expect(within(invite).getByTestId("tailnet-access-invitation-code")).toBeVisible();
  });

  it("publishes the code and enables actions while the QR check is held", async () => {
    const { api } = makeApi();
    render(<TailnetAccessContent api={api} />);
    await screen.findByTestId("tailnet-setup-status-url");
    const probe = deferred<Awaited<ReturnType<typeof api.tailnetObserver.snapshot>>>();
    vi.mocked(api.tailnetObserver.snapshot).mockReturnValueOnce(probe.promise);
    const create = screen.getByTestId("tailnet-access-create-invitation");
    fireEvent.click(create);
    const invite = await screen.findByTestId("tailnet-access-issued-invitation");
    expect(within(invite).getByTestId("tailnet-access-invitation-code")).toBeVisible();
    expect(within(invite).queryByRole("img")).toBeNull();
    await waitFor(() => expect(create).toBeEnabled());
    await act(async () => { probe.resolve({ ok: true, snapshot: configuredObserver() }); });
    expect(await within(invite).findByRole("img")).toBeVisible();
  });

  it("invalidates an issued QR on a lost observer snapshot even if forwarding is restored", async () => {
    const { api } = makeApi();
    render(<TailnetAccessContent api={api} />);
    await screen.findByTestId("tailnet-setup-status-url");
    fireEvent.click(screen.getByTestId("tailnet-access-create-invitation"));
    const invite = await screen.findByTestId("tailnet-access-issued-invitation");
    expect(await within(invite).findByRole("img")).toBeVisible();

    vi.mocked(api.tailnetObserver.snapshot).mockResolvedValueOnce({
      ok: true, snapshot: { ...configuredObserver(), verifiedWebOrigin: null },
    });
    const refresh = screen.getByRole("button", { name: t("tailnetAccessTab.refresh") });
    fireEvent.click(refresh);
    await waitFor(() => expect(within(invite).queryByRole("img")).toBeNull());
    fireEvent.click(refresh);
    await screen.findByTestId("tailnet-setup-status-url");
    expect(within(invite).queryByRole("img")).toBeNull();
  });

  it("expires the QR verification while the invitation code is still valid", async () => {
    const { api } = makeApi();
    const clock = Date.now();
    vi.useFakeTimers({ now: clock, toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      render(<TailnetAccessContent api={api} />);
      await screen.findByTestId("tailnet-setup-status-url");
      fireEvent.click(screen.getByTestId("tailnet-access-create-invitation"));
      const invite = await screen.findByTestId("tailnet-access-issued-invitation");
      expect(await within(invite).findByRole("img")).toBeVisible();

      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(within(invite).queryByRole("img")).toBeNull();
      expect(within(invite).getByTestId("tailnet-access-invitation-code")).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a raw invitation code only after the local owner creates it", async () => {
    const { api, createInvitation } = makeApi();
    render(<TailnetAccessContent api={api} />);

    const create = await screen.findByTestId("tailnet-access-create-invitation");
    expect(screen.queryByTestId("tailnet-access-invitation-code")).toBeNull();

    fireEvent.click(create);

    await waitFor(() => expect(createInvitation).toHaveBeenCalledWith("10m"));
    expect(await screen.findByTestId("tailnet-access-issued-invitation")).toHaveTextContent(
      `ave-pair-v1.${"A".repeat(43)}`,
    );
  });

  it("shares only the current conversation through the selected active pairing", async () => {
    const { api, createCurrentConversationShare } = makeApi();
    render(<TailnetAccessContent api={api} />);

    fireEvent.click(await screen.findByRole("button", { name: "Share current conversation" }));

    await waitFor(() => {
      expect(createCurrentConversationShare).toHaveBeenCalledWith(PAIRING_ID, "control", "8h");
    });
    fireEvent.change(screen.getByTestId("tailnet-access-share-duration"), { target: { value: "until-off" } });
    fireEvent.click(await screen.findByRole("button", { name: "Share current conversation" }));
    await waitFor(() => expect(createCurrentConversationShare).toHaveBeenLastCalledWith(PAIRING_ID, "control", "until-off"));
  });

  it("shares the conversation with control at one press and offers no watch-only choice", async () => {
    const { api, createCurrentConversationShare } = makeApi();
    render(<TailnetAccessContent api={api} />);
    fireEvent.click(await screen.findByTestId("tailnet-access-create-share"));
    await waitFor(() => expect(createCurrentConversationShare).toHaveBeenCalledWith(PAIRING_ID, "control", "8h"));
    expect(screen.queryByTestId("tailnet-access-share-permission")).toBeNull();
  });

  it("shows nothing red and only titles while sharing is not switched on yet", async () => {
    const { api } = makeApi();
    vi.mocked(api.tailnetSharing.snapshot).mockResolvedValue({ ok: false, error: "tailnet-sharing-disabled" });
    const fresh = configuredObserver();
    vi.mocked(api.tailnetObserver.snapshot).mockResolvedValue({ ok: true, snapshot: { ...fresh, listeningPort: null, verifiedWebOrigin: null, effective: { ...fresh.effective, enabled: false } } });
    render(<TailnetAccessContent api={api} />);
    const step = await screen.findByTestId("tailnet-access-step-4");
    await waitFor(() => expect(api.tailnetSharing.snapshot).toHaveBeenCalled());
    expect(screen.queryByTestId("tailnet-access-feedback")).toBeNull();
    expect(step).not.toHaveTextContent(t("tailnetAccessTab.disabled"));
  });

  it.each(["en", "ko"] as const)("states owner-only account access in %s", async locale => {
    setLocale(locale);
    const { api } = makeApi();
    render(<TailnetAccessContent api={api} />);
    await screen.findByTestId("tailnet-access-create-invitation");
    expect(screen.getByText(t("tailnetAccessTab.pageDescription"))).toBeVisible();
  });

  it.each([
    ["tailnet-owner-identity-unavailable", "tailnetAccessTab.errorOwnerIdentityUnavailable"],
    ["tailnet-owner-identity-mismatch", "tailnetAccessTab.errorOwnerIdentityMismatch"],
  ] as const)("surfaces existing binding suspension or revocation: %s", async (error, messageKey) => {
    const { api, snapshot } = makeApi();
    snapshot.mockResolvedValue({ ok: true, snapshot: { ...SAFE_SNAPSHOT, ownerIdentityError: error } });
    render(<TailnetAccessContent api={api} />);
    const warning = await screen.findByTestId("tailnet-access-identity-warning");
    expect(warning).toHaveAttribute("role", "alert");
    expect(warning).toHaveTextContent(t(messageKey));
  });

  // A paired device is shown by its name. Its fingerprint is Ave's own handle for it and says nothing to a person.
  it("names a paired device and the device a conversation is shared with, never by a fingerprint", async () => {
    const { api, snapshot } = makeApi();
    const [pairing] = SAFE_SNAPSHOT.pairings;
    snapshot.mockResolvedValue({ ok: true, snapshot: {
      ...SAFE_SNAPSHOT, pairings: [{ ...pairing, label: "거실 노트북" }],
      shares: [{ id: "33333333-3333-4333-8333-333333333333", pairingId: PAIRING_ID, actorFingerprint: pairing.actorFingerprint, permission: "observe", expiresAt: INVITATION_EXPIRES_AT, isCurrentConversation: true }],
    } });
    const { container } = render(<TailnetAccessContent api={api} />);
    await screen.findByTestId("tailnet-access-active-pairings");
    expect(screen.getAllByText("거실 노트북").length).toBeGreaterThanOrEqual(2);
    expect(container.textContent).not.toContain(pairing.actorFingerprint);
  });

  it("allows releasing saved own-device admission while owner verification is unavailable", async () => {
    const { api, snapshot } = makeApi();
    const observer = configuredObserver();
    let ownDeviceAdmission = true;
    const setOwnDeviceAdmission = vi.mocked(api.tailnetObserver.setOwnDeviceAdmission);
    setOwnDeviceAdmission.mockImplementation(async enabled => {
      ownDeviceAdmission = enabled;
      return { ok: true };
    });
    vi.mocked(api.tailnetObserver.snapshot).mockImplementation(async () => ({
      ok: true,
      snapshot: { ...observer, ownDeviceAdmission },
    }));
    snapshot.mockResolvedValue({
      ok: true,
      snapshot: { ...SAFE_SNAPSHOT, ownerIdentityError: "tailnet-owner-identity-unavailable" },
    });

    render(<TailnetAccessContent api={api} />);
    const warning = await screen.findByTestId("tailnet-access-identity-warning");
    const release = await screen.findByTestId("tailnet-own-device-admission-release");
    expect(warning).toBeVisible();
    expect(release).toBeEnabled();
    expect(screen.getByTestId("tailnet-access-create-invitation")).toBeEnabled();
    expect(screen.getByTestId("tailnet-access-create-share")).toBeEnabled();

    fireEvent.click(release);
    expect(setOwnDeviceAdmission).toHaveBeenCalledWith(false);
    await waitFor(() => expect(release).not.toBeInTheDocument());
    expect(screen.getByTestId("tailnet-own-device-admission-allow")).toBeEnabled();
    expect(warning).toBeVisible();
  });

  it("sends Allow to the host while the sharing snapshot is unavailable", async () => {
    const { api } = makeApi();
    vi.mocked(api.tailnetSharing.snapshot).mockResolvedValue({ ok: false, error: "tailnet-sharing-unavailable" });
    render(<TailnetAccessContent api={api} />);

    const approval = within(screen.getByTestId("tailnet-access-step-3"));
    const allow = await approval.findByTestId("tailnet-own-device-admission-allow");
    expect(await approval.findByText(t("tailnetAccessTab.disabled"))).toBeVisible();
    expect(allow).toBeEnabled();

    await act(async () => { fireEvent.click(allow); });
    expect(api.tailnetObserver.setOwnDeviceAdmission).toHaveBeenCalledWith(true);
  });

  it("creates an invitation after identity recovers without a sharing snapshot refresh first", async () => {
    const { api, snapshot, createInvitation } = makeApi();
    snapshot.mockResolvedValueOnce({
      ok: true, snapshot: { ...SAFE_SNAPSHOT, ownerIdentityError: "tailnet-owner-identity-unavailable" },
    });
    render(<TailnetAccessContent api={api} />);

    const invitation = within(screen.getByTestId("tailnet-access-step-2"));
    await invitation.findByText(t("tailnetAccessTab.errorOwnerIdentityUnavailable"));
    const create = invitation.getByTestId("tailnet-access-create-invitation");
    expect(create).toBeEnabled();
    expect(snapshot).toHaveBeenCalledTimes(1);
    fireEvent.click(create);
    expect(createInvitation).toHaveBeenCalledWith("10m");
    expect(await invitation.findByTestId("tailnet-access-invitation-code")).toBeVisible();
  });

  it("keeps Refresh enabled while retrying an unavailable sharing snapshot", async () => {
    const { api } = makeApi();
    const snapshot = vi.mocked(api.tailnetSharing.snapshot);
    const retry = deferred<Awaited<ReturnType<typeof snapshot>>>();
    snapshot.mockResolvedValueOnce({ ok: false, error: "tailnet-sharing-unavailable" });
    snapshot.mockReturnValueOnce(retry.promise);

    await act(async () => { render(<TailnetAccessContent api={api} />); });
    const refresh = { name: t("tailnetAccessTab.refresh"), exact: true };
    expect(screen.getByRole("button", refresh)).toBeEnabled();
    fireEvent.click(screen.getByRole("button", refresh));

    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", refresh)).toBeEnabled();
  });

  it.each([
    ["tailnet-owner-identity-unavailable", "tailnetAccessTab.errorOwnerIdentityUnavailable"],
    ["tailnet-owner-identity-mismatch", "tailnetAccessTab.errorOwnerIdentityMismatch"],
  ] as const)("explains the owner identity rejection on mutation: %s", async (error, messageKey) => {
    const { api } = makeApi();
    vi.spyOn(api.tailnetSharing, "createInvitation").mockResolvedValueOnce({ ok: false, error });
    render(<TailnetAccessContent api={api} />);
    fireEvent.click(await screen.findByTestId("tailnet-access-create-invitation"));
    expect(await screen.findByTestId("tailnet-access-feedback")).toHaveTextContent(t(messageKey));
    expect(screen.queryByTestId("tailnet-access-issued-invitation")).toBeNull();
  });

  it("says that an ending was not saved", async () => {
    const { api } = makeApi();
    vi.spyOn(api.tailnetSharing, "revokePairing").mockResolvedValueOnce({ ok: false, error: "ended-not-saved" });
    const shown: Element[] = [];
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { shown.push(this); };
    try {
      render(<TailnetAccessContent api={api} />);
      fireEvent.click((await screen.findAllByRole("button", { name: t("tailnetAccessTab.revokePairing") }))[0]);
      const feedback = await screen.findByTestId("tailnet-access-feedback");
      expect(feedback).toHaveTextContent(t("formatIpcError.endedNotSaved"));
      expect(shown).toEqual([feedback]);
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  });
});

describe("Tailnet pairing step projection", () => {
  const setup = configuredObserver();
  const empty = { invitations: [], pairings: [], shares: [] };
  const [pairing] = SAFE_SNAPSHOT.pairings;
  if (pairing === undefined) throw new Error("Missing fixture pairing");

  it("asks to share an old watch-only conversation again once phones may act", () => {
    const old = { id: "old", pairingId: pairing.id, permission: "observe" as const, expiresAt: null, isCurrentConversation: true } as (typeof SAFE_SNAPSHOT.shares)[number];
    const active = { ...pairing, state: "active" as const, expiresAt: null };
    const share = (controllerEnabled: boolean) => projectTailnetPairingSteps({
      observer: { ...setup, effective: { ...setup.effective, controllerEnabled } },
      sharing: { ...empty, pairings: [active], shares: [old] }, loading: false, now: Date.now(),
    }).share;
    expect(share(true)).toEqual({ status: "current", reason: "share-again" });
    expect(share(false)).toEqual({ status: "done" });
  });
  const pending: TailnetSharingSnapshot = {
    ...empty,
    pairings: [{ ...pairing, state: "pending", expiresAt: INVITATION_EXPIRES_AT }],
  };
  const shared: TailnetSharingSnapshot = {
    ...SAFE_SNAPSHOT,
    shares: [{
      id: "33333333-3333-4333-8333-333333333333", pairingId: PAIRING_ID,
      actorFingerprint: "a1b2c3d4e5f6", permission: "observe", expiresAt: INVITATION_EXPIRES_AT, isCurrentConversation: true,
    }],
  };
  const cases = [
    ["checking", undefined, null, true, ["checking", "checking", "checking", "checking", "checking"]],
    ["unavailable", null, null, false, ["observer-unavailable", "sharing-unavailable", "sharing-unavailable", "sharing-unavailable", "sharing-unavailable"]],
    ["no tailnet", { ...setup, verifiedWebOrigin: null, environment: { ...setup.environment, state: "cli-not-found" as const } }, null, false, ["tailnet-not-ready", "sharing-unavailable", "sharing-unavailable", "sharing-unavailable", "sharing-unavailable"]],
    ["needs setup", observerSnapshot(), null, false, ["setup-required", "sharing-unavailable", "sharing-unavailable", "sharing-unavailable", "sharing-unavailable"]],
    ["unverified origin", { ...setup, verifiedWebOrigin: null }, empty, false, ["web-unavailable", "web-unavailable", "web-unavailable", "no-active-pairing", "no-devices"]],
    ["sharing disabled", setup, null, false, [undefined, "sharing-unavailable", "sharing-unavailable", "sharing-unavailable", "sharing-unavailable"]],
    ["identity unavailable", setup, { ...empty, ownerIdentityError: "tailnet-owner-identity-unavailable" as const }, false, [undefined, "identity", "identity", "identity", "identity"]],
    ["create code", setup, empty, false, [undefined, "create-code", "await-visit", "no-active-pairing", "no-devices"]],
    ["invite", setup, { ...empty, invitations: SAFE_SNAPSHOT.invitations }, false, [undefined, "enter-code", "await-visit", "no-active-pairing", "no-devices"]],
    ["approve", setup, pending, false, [undefined, "paired", "approve", "no-active-pairing", "approve"]],
    ["automatic", { ...setup, ownDeviceAdmission: true }, empty, false, [undefined, "own-device", "own-device", "no-active-pairing", "no-devices"]],
    ["ready to share", setup, { ...SAFE_SNAPSHOT, invitations: [] }, false, [undefined, "paired", undefined, "create-share", "create-share"]],
    ["shared", setup, { ...shared, invitations: [] }, false, [undefined, "paired", undefined, undefined, undefined]],
  ] as const;

  it.each(cases)("%s", (_name, observer, sharing, loading, reasons) => {
    const steps = projectTailnetPairingSteps({ observer, sharing, loading, now: 1000 });
    expect([steps.setup, steps.invite, steps.approval, steps.share, steps.devices].map(step => step.reason)).toEqual(reasons);
    if (_name === "create code") expect(steps.invite.status).toBe("waiting");
    if (_name === "automatic") expect(steps.approval.status).toBe("done");
    if (_name === "identity unavailable") expect(steps.approval.status).toBe("blocked");
  });

  const parityCases = [
    ...cases.map(([name, observer, sharing, loading]) => ({ name, observer, sharing: loading ? undefined : sharing })),
    { name: "observer checking with sharing ready", observer: undefined, sharing: shared },
    { name: "sharing checking with observer ready", observer: setup, sharing: undefined },
    {
      name: "identity warning alongside existing pairing and share actions", observer: setup,
      sharing: {
        ...shared, ownerIdentityError: "tailnet-owner-identity-mismatch" as const,
        pairings: [pairing, ...pending.pairings.map(entry => ({ ...entry, id: INVITATION_ID }))],
      },
    },
    {
      name: "expired pairings and share still in the snapshot", observer: setup,
      sharing: {
        ...shared,
        pairings: [{ ...pairing, expiresAt: 2000 }, ...pending.pairings.map(entry => ({ ...entry, id: INVITATION_ID, expiresAt: 2000 }))],
        shares: shared.shares.map(share => ({ ...share, expiresAt: 2000 })),
      },
    },
    {
      name: "share still in the snapshot without an active pairing", observer: setup,
      sharing: { ...shared, pairings: [] },
    },
  ];

  it.each(parityCases)("keeps every action main enables for $name", async ({ name, observer, sharing }) => {
    const { api } = makeApi();
    const observerReply = vi.mocked(api.tailnetObserver.snapshot);
    if (observer === undefined) observerReply.mockReturnValue(deferred<Awaited<ReturnType<typeof observerReply>>>().promise);
    else observerReply.mockResolvedValue(observer === null
      ? { ok: false, error: "tailnet-observer-unavailable" }
      : { ok: true, snapshot: observer });

    const sharingReply = vi.mocked(api.tailnetSharing.snapshot);
    if (sharing === undefined) sharingReply.mockReturnValue(deferred<Awaited<ReturnType<typeof sharingReply>>>().promise);
    else sharingReply.mockResolvedValue(sharing === null
      ? { ok: false, error: name === "sharing disabled" ? "tailnet-sharing-disabled" : "tailnet-sharing-unavailable" }
      : { ok: true, snapshot: sharing });

    await act(async () => { render(<TailnetAccessContent api={api} />); });

    // Main makes setup actions from the observer reply and sharing actions from the unfiltered sharing reply.
    const expected: string[] = [];
    if (observer?.effective.enabled && observer.listeningPort !== null) {
      expected.push(t("tailnetSetup.reconfigure"), t("tailnetSetup.manualShow"));
      if (observer.derivedWebOrigin !== null) expected.push(t("tailnetObserver.copy"));
      if (observer.effective.pairedSharingEnabled) {
        expected.push(t(observer.ownDeviceAdmission ? "tailnetSetup.ownDeviceAdmissionRelease" : "tailnetSetup.ownDeviceAdmissionAllow"));
      }
    } else if (observer !== undefined) {
      expected.push(t("tailnetSetup.connect"));
      if (observer?.environment.state === "ready") expected.push(t("tailnetSetup.manualShow"));
    }
    if (sharing !== undefined) expected.push(t("tailnetAccessTab.refresh"));
    if (sharing) {
      expected.push(t("tailnetAccessTab.createInvitation"));
      for (const entry of sharing.pairings) {
        if (entry.state === "pending") expected.push(t("tailnetAccessTab.activate"));
        else expected.push(t("tailnetAccessTab.createShare"), t("tailnetAccessTab.revokePairing"));
      }
      expected.push(...sharing.shares.map(() => t("tailnetAccessTab.revokeShare")));
    }

    const enabled = screen.queryAllByRole("button")
      .filter(button => !button.matches(':disabled, [data-testid="settings-section-help"]'));
    for (const action of new Set(expected)) {
      const count = expected.filter(name => name === action).length;
      expect(enabled.filter(button => button.textContent?.trim() === action).length, action).toBeGreaterThanOrEqual(count);
    }
  });

  it("stops projecting expired invitations, pending approvals and shares", () => {
    const expired = projectTailnetPairingSteps({ observer: setup, sharing: { ...pending, invitations: SAFE_SNAPSHOT.invitations }, loading: false, now: INVITATION_EXPIRES_AT });
    expect(expired.invite.reason).toBe("create-code");
    expect(expired.pending).toEqual([]);
    const expiredShare = projectTailnetPairingSteps({ observer: setup, sharing: shared, loading: false, now: INVITATION_EXPIRES_AT });
    expect(expiredShare.share.reason).toBe("create-share");
    expect(expiredShare.shares).toEqual([]);
  });
});
