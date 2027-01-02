import "../../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLocale, setLocale } from "../../../../i18n/runtime.js";
import type { TelegramConnectionSnapshot } from "../../../../shared/telegram-connection.js";
import type { AveApi } from "../../types.js";
import { TelegramConnectionContent } from "../TelegramConnectionContent.js";

const PAIRING_ID = "33333333-3333-4333-8333-333333333333";
const APPROVAL_ID = "44444444-4444-4444-8444-444444444444";
const CODE_ID = "55555555-5555-4555-8555-555555555555";
const BOT_TOKEN = "123456789:abcdefghijklmnopqrstuvwxyz_ABCDEF";
const RAW_CODE = `ave-tg-v1.${"A".repeat(43)}`;

function snapshotOf(
  overrides: Partial<TelegramConnectionSnapshot> = {},
): TelegramConnectionSnapshot {
  return {
    state: "disconnected",
    botUsername: null,
    ownerUserId: "123456789",
    pairing: null,
    approval: null,
    pendingCode: null,
    lastErrorCode: null,
    ...overrides,
  };
}

function makeApi(initial: TelegramConnectionSnapshot) {
  let current = initial;
  const snapshot = vi.fn(async () => ({ ok: true as const, snapshot: current }));
  const connect = vi.fn(async () => ({ ok: true as const }));
  const setOwnerUserId = vi.fn(async (ownerUserId: string) => { current = { ...current, ownerUserId }; return { ok: true as const }; });
  const createPairingCode = vi.fn(async () => ({
    ok: true as const,
    pairingCode: {
      id: CODE_ID,
      code: RAW_CODE,
      expiresAt: 1_800_000_000_000,
      botUsername: "my_assistant_bot",
    },
  }));
  const approveCurrentConversation = vi.fn(async () => ({ ok: true as const }));
  const pause = vi.fn(async () => ({ ok: true as const }));
  const resume = vi.fn(async () => ({ ok: true as const }));
  const api = {
    telegramConnection: {
      snapshot,
      connect,
      setOwnerUserId,
      disconnect: vi.fn(async () => ({ ok: true as const })),
      pause,
      resume,
      createPairingCode,
      revokePairing: vi.fn(async () => ({ ok: true as const })),
      approveCurrentConversation,
      revokeApproval: vi.fn(async () => ({ ok: true as const })),
      onChanged: vi.fn(() => () => undefined),
    },
  } as unknown as AveApi;

  return {
    api,
    connect,
    setOwnerUserId,
    createPairingCode,
    approveCurrentConversation,
    pause,
    resume,
    setSnapshot(next: TelegramConnectionSnapshot) {
      current = next;
    },
  };
}

let localeBeforeTest = getLocale();

beforeEach(() => {
  localeBeforeTest = getLocale();
  setLocale("en");
});

afterEach(() => {
  setLocale(localeBeforeTest);
});

describe("TelegramConnectionContent", () => {
  it("requires the owner to explicitly register a numeric user ID before pairing", async () => {
    const { api, setOwnerUserId, createPairingCode } = makeApi(snapshotOf({ state: "connected-unpaired", ownerUserId: null }));
    const onCompleted = vi.fn();
    render(<TelegramConnectionContent api={api} onCompleted={onCompleted} />);
    expect(await screen.findByTestId("telegram-connection-owner-required")).toHaveTextContent("Remote access is suspended");
    expect(screen.queryByTestId("telegram-connection-create-pairing-code")).toBeNull();
    const input = screen.getByTestId("telegram-connection-owner-user-id");
    fireEvent.change(input, { target: { value: "@someone" } });
    expect(screen.getByTestId("telegram-connection-save-owner")).toBeDisabled();
    fireEvent.change(input, { target: { value: "123456789" } });
    expect(setOwnerUserId).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("telegram-connection-save-owner"));
    await waitFor(() => expect(setOwnerUserId).toHaveBeenCalledWith("123456789"));
    expect(await screen.findByTestId("telegram-connection-create-pairing-code")).toBeVisible();
    expect(createPairingCode).not.toHaveBeenCalled();
    expect(onCompleted).not.toHaveBeenCalled();
    expect(screen.getByTestId("telegram-connection-owner-form")).toHaveTextContent("Only your own account");
  });

  it("shows the registered owner ID and explains that changing it removes old shares", async () => {
    const { api } = makeApi(snapshotOf());
    render(<TelegramConnectionContent api={api} />);
    await waitFor(() => expect(screen.getByTestId("telegram-connection-owner-user-id")).toHaveValue("123456789"));
    expect(screen.getByTestId("telegram-connection-owner-form")).toHaveTextContent("Changing it removes the current pairing and conversation shares");
    expect(screen.getByTestId("telegram-connection-save-owner")).toBeDisabled();
  });

  it("keeps a field on screen while a connection event reads the connection again", async () => {
    const { api } = makeApi(snapshotOf());
    let changed: () => void = () => {};
    vi.mocked(api.telegramConnection.onChanged).mockImplementation((listener) => { changed = listener as () => void; return () => undefined; });
    render(<TelegramConnectionContent api={api} />);
    const field = await screen.findByTestId("telegram-connection-owner-user-id");
    field.focus();
    let answer: (value: { ok: true; snapshot: TelegramConnectionSnapshot }) => void = () => {};
    vi.mocked(api.telegramConnection.snapshot).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    act(() => changed());
    expect(screen.queryByTestId("telegram-connection-loading")).toBeNull();
    expect(field).toHaveFocus();
    await act(async () => { answer({ ok: true, snapshot: snapshotOf({ state: "connected-unpaired", botUsername: "my_assistant_bot" }) }); });
    expect(field).toHaveFocus();
  });

  it("keeps remote sharing available without an automatic approval grant", async () => {
    const { api } = makeApi(snapshotOf({ state: "active", botUsername: "assistant_bot", pairing: { id: PAIRING_ID, accountFingerprint: "abc123def456" }, approval: { id: APPROVAL_ID, expiresAt: 1_800_000_000_000, matchesCurrentConversation: true } }));
    render(<TelegramConnectionContent api={api} />);
    expect(await screen.findByTestId("telegram-connection-pause")).toBeVisible();
    expect(screen.queryByTestId("away-authority-content")).toBeNull();
    expect(screen.queryByTestId("away-authority-open-arm-dialog")).toBeNull();
  });

  it("offers no way to connect when this machine cannot store the token", async () => {
    const { api, connect } = makeApi(snapshotOf({ state: "unsupported" }));
    render(<TelegramConnectionContent api={api} />);

    expect(await screen.findByTestId("telegram-connection-state")).toHaveTextContent(
      "Not available on this machine",
    );
    expect(screen.queryByTestId("telegram-connection-connect")).toBeNull();
    expect(screen.queryByTestId("telegram-connection-bot-token")).toBeNull();
    expect(connect).not.toHaveBeenCalled();
  });

  it("discloses the continuous connection before the token is submitted", async () => {
    const { api, connect } = makeApi(snapshotOf());
    render(<TelegramConnectionContent api={api} />);

    fireEvent.click(await screen.findByTestId("telegram-connection-connect"));
    const form = await screen.findByTestId("telegram-connection-connect-form");
    expect(form).toHaveTextContent("keeps a connection open to Telegram");
    expect(form).toHaveTextContent("discarded, not replayed");
    expect(connect).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId("telegram-connection-bot-token"), {
      target: { value: BOT_TOKEN },
    });
    fireEvent.click(screen.getByTestId("telegram-connection-submit-token"));

    await waitFor(() => expect(connect).toHaveBeenCalledWith(BOT_TOKEN));
    // The field is the only renderer home of the token and must not retain it.
    await waitFor(() => {
      expect(screen.queryByTestId("telegram-connection-bot-token")).toBeNull();
    });
  });

  it("masks the bot token field so it is never rendered as readable text", async () => {
    const { api } = makeApi(snapshotOf());
    render(<TelegramConnectionContent api={api} />);
    fireEvent.click(await screen.findByTestId("telegram-connection-connect"));

    expect(await screen.findByTestId("telegram-connection-bot-token")).toHaveAttribute(
      "type",
      "password",
    );
  });

  it("shows a minted pairing code once and drops it when it is no longer pending", async () => {
    const harness = makeApi(snapshotOf({ state: "connected-unpaired", botUsername: "my_assistant_bot" }));
    render(<TelegramConnectionContent api={harness.api} />);

    expect(screen.queryByTestId("telegram-connection-issued-code")).toBeNull();
    harness.setSnapshot(snapshotOf({
      state: "pairing-pending",
      botUsername: "my_assistant_bot",
      pendingCode: { id: CODE_ID, expiresAt: 1_800_000_000_000, attemptsRemaining: 5 },
    }));
    fireEvent.click(await screen.findByTestId("telegram-connection-create-pairing-code"));

    expect(await screen.findByTestId("telegram-connection-pairing-code")).toHaveTextContent(RAW_CODE);

    // Once main reports the code redeemed or replaced, the renderer copy goes.
    harness.setSnapshot(snapshotOf({
      state: "paired-unapproved",
      botUsername: "my_assistant_bot",
      pairing: { id: PAIRING_ID, accountFingerprint: "abc123def456" },
    }));
    fireEvent.click(screen.getByTestId("telegram-connection-refresh"));
    await waitFor(() => {
      expect(screen.queryByTestId("telegram-connection-pairing-code")).toBeNull();
    });
  });

  it("stops claiming a paired account once this machine can no longer recognize it", async () => {
    // Positive control first: the reading the owner had before the rotation.
    const paired = makeApi(snapshotOf({
      state: "active",
      botUsername: "my_assistant_bot",
      pairing: { id: PAIRING_ID, accountFingerprint: "abc123def456" },
      approval: { id: APPROVAL_ID, expiresAt: 1_800_000_000_000, matchesCurrentConversation: true },
    }));
    const first = render(<TelegramConnectionContent api={paired.api} />);
    // The bridge admits only the registered owner's own account, so the line names it and shows no fingerprint.
    expect((await screen.findByTestId("telegram-connection-pairing")).textContent).toBe("My Telegram account");
    expect(screen.getByTestId("telegram-connection-state")).not.toHaveTextContent("abc123def456");
    expect(screen.queryByTestId("telegram-connection-pairing-unrecognized")).toBeNull();
    first.unmount();

    const harness = makeApi(snapshotOf({
      state: "pairing-unrecognized",
      botUsername: "my_assistant_bot",
    }));
    render(<TelegramConnectionContent api={harness.api} />);

    // No fingerprint, an explanation, and the one repair that works.
    expect(await screen.findByTestId("telegram-connection-pairing-unrecognized")).toBeInTheDocument();
    expect(screen.queryByTestId("telegram-connection-pairing")).toBeNull();
    expect(screen.getByTestId("telegram-connection-state")).not.toHaveTextContent("abc123def456");
    fireEvent.click(screen.getByTestId("telegram-connection-create-pairing-code"));
    await waitFor(() => expect(harness.createPairingCode).toHaveBeenCalled());
  });

  it("keeps pairing and sharing as separate owner actions", async () => {
    const harness = makeApi(snapshotOf({
      state: "paired-unapproved",
      botUsername: "my_assistant_bot",
      pairing: { id: PAIRING_ID, accountFingerprint: "abc123def456" },
    }));
    render(<TelegramConnectionContent api={harness.api} />);

    // Paired but nothing shared: the pairing summary is visible and the share action is a separate, still-unclicked control.
    expect(await screen.findByTestId("telegram-connection-pairing")).toHaveTextContent("My Telegram account");
    expect(harness.approveCurrentConversation).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("telegram-connection-approve"));
    await waitFor(() => expect(harness.approveCurrentConversation).toHaveBeenCalledWith("8h"));
  });

  it("says the share survives while its conversation is closed", async () => {
    const { api } = makeApi(snapshotOf({
      state: "active",
      botUsername: "my_assistant_bot",
      pairing: { id: PAIRING_ID, accountFingerprint: "abc123def456" },
      approval: {
        id: APPROVAL_ID,
        expiresAt: 1_800_000_000_000,
        matchesCurrentConversation: false,
      },
    }));
    render(<TelegramConnectionContent api={api} />);

    const content = await screen.findByTestId("telegram-connection-content");
    expect(await screen.findByTestId("telegram-connection-shared-conversation-closed"))
      .toHaveTextContent("stays shared, including after a restart");
    // Named as a share that is not running, never as a lost or paused one.
    expect(screen.getByTestId("telegram-connection-state"))
      .toHaveTextContent("that conversation is not open");
    // Nothing invites the owner to "start" a conversation that cannot run.
    expect(content).not.toHaveTextContent("Send a message from Telegram to start");
    // The owner can share the conversation they now have open instead.
    expect(screen.getByTestId("telegram-connection-approve")).toBeTruthy();
  });

  it("says the shared conversation is gone rather than telling the owner to reopen it", async () => {
    const { api } = makeApi(snapshotOf({
      state: "shared-conversation-missing",
      botUsername: "my_assistant_bot",
      pairing: { id: PAIRING_ID, accountFingerprint: "abc123def456" },
      approval: {
        id: APPROVAL_ID,
        expiresAt: 1_800_000_000_000,
        // Identical to the closed-conversation snapshot above. Only the state differs, which is the whole point: the surface must
        // not read this flag and guess.
        matchesCurrentConversation: false,
      },
    }));
    render(<TelegramConnectionContent api={api} />);

    expect(await screen.findByTestId("telegram-connection-shared-conversation-missing"))
      .toHaveTextContent("has been deleted");
    expect(screen.getByTestId("telegram-connection-state"))
      .toHaveTextContent("no longer exists");
    // The "it stays shared, reopen it" advice belongs to the other reading and would send the owner looking for something that
    // is gone.
    expect(screen.queryByTestId("telegram-connection-shared-conversation-closed")).toBeNull();
    // Naming a problem without offering the repair would be worse than silence.
    expect(screen.getByTestId("telegram-connection-approve")).toBeTruthy();
  });

  it("offers no re-share while the shared conversation is the open one", async () => {
    const { api } = makeApi(snapshotOf({
      state: "active",
      botUsername: "my_assistant_bot",
      pairing: { id: PAIRING_ID, accountFingerprint: "abc123def456" },
      approval: {
        id: APPROVAL_ID,
        expiresAt: 1_800_000_000_000,
        matchesCurrentConversation: true,
      },
    }));
    render(<TelegramConnectionContent api={api} />);

    expect(await screen.findByTestId("telegram-connection-state"))
      .toHaveTextContent("Sharing this conversation");
    expect(screen.queryByTestId("telegram-connection-shared-conversation-closed")).toBeNull();
    expect(screen.queryByTestId("telegram-connection-approve")).toBeNull();
  });

  it("states what pausing and disconnecting cannot undo", async () => {
    const { api } = makeApi(snapshotOf({
      state: "active",
      botUsername: "my_assistant_bot",
      pairing: { id: PAIRING_ID, accountFingerprint: "abc123def456" },
      approval: {
        id: APPROVAL_ID,
        expiresAt: 1_800_000_000_000,
        matchesCurrentConversation: true,
      },
    }));
    render(<TelegramConnectionContent api={api} />);

    const content = await screen.findByTestId("telegram-connection-content");
    expect(content).toHaveTextContent("cannot be recalled");
    expect(content).toHaveTextContent("does not change anything on Telegram's side");
    expect(content).toHaveTextContent("Tool approvals stay on this desktop");
  });

  it("surfaces a provider conflict as a localized message, not a raw code", async () => {
    const { api } = makeApi(snapshotOf({ state: "error", lastErrorCode: "telegram-poll-conflict" }));
    render(<TelegramConnectionContent api={api} />);

    const error = await screen.findByTestId("telegram-connection-last-error");
    expect(error).toHaveTextContent("Another app or machine is already receiving");
    expect(error).not.toHaveTextContent("telegram-poll-conflict");
  });

  it("offers a retry from a connection problem rather than only a disconnect", async () => {
    // Preserve pairing after failed activation and offer retry instead of requiring disconnect.
    const { api, resume, pause } = makeApi(snapshotOf({
      state: "error",
      botUsername: "my_assistant_bot",
      pairing: { id: PAIRING_ID, accountFingerprint: "abc123def456" },
      lastErrorCode: "telegram-connection-unavailable",
    }));
    render(<TelegramConnectionContent api={api} />);

    const retry = await screen.findByTestId("telegram-connection-retry");
    expect(retry).toHaveTextContent("Try again");
    // Pausing a bridge that is already not receiving says nothing.
    expect(screen.queryByTestId("telegram-connection-pause")).toBeNull();

    fireEvent.click(retry);
    await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    expect(pause).not.toHaveBeenCalled();
  });

  it("says it is reconnecting, with the reason, and offers both retry-now and pause", async () => {
    const { api, resume } = makeApi(snapshotOf({
      state: "reconnecting",
      botUsername: "my_assistant_bot",
      pairing: { id: PAIRING_ID, accountFingerprint: "abc123def456" },
      lastErrorCode: "telegram-provider-unreachable",
    }));
    render(<TelegramConnectionContent api={api} />);

    expect(await screen.findByTestId("telegram-connection-state")).toHaveTextContent("Reconnecting");
    expect(screen.getByTestId("telegram-connection-last-error")).not.toHaveTextContent("telegram-provider-unreachable");
    // Main retries on its own; the owner can still say "now" or stop it.
    expect(screen.getByTestId("telegram-connection-pause")).toBeTruthy();
    fireEvent.click(screen.getByTestId("telegram-connection-retry"));
    await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
  });

  it("says that an ending was not saved", async () => {
    const { api } = makeApi(snapshotOf({
      state: "paired-unapproved",
      botUsername: "my_assistant_bot",
      pairing: { id: PAIRING_ID, accountFingerprint: "abc123def456" },
    }));
    vi.spyOn(api.telegramConnection, "pause").mockResolvedValueOnce({ ok: false, error: "ended-not-saved" });
    render(<TelegramConnectionContent api={api} />);
    fireEvent.click(await screen.findByTestId("telegram-connection-pause"));
    expect(await screen.findByTestId("telegram-connection-feedback")).toHaveTextContent("Disconnected for now, but this could not be saved.");
  });

  it("offers the pause control while the connection is healthy", async () => {
    // The control for the case above: same block, same buttons, and only the state differs.
    const { api, resume } = makeApi(snapshotOf({
      state: "paired-unapproved",
      botUsername: "my_assistant_bot",
      pairing: { id: PAIRING_ID, accountFingerprint: "abc123def456" },
    }));
    render(<TelegramConnectionContent api={api} />);

    expect(await screen.findByTestId("telegram-connection-pause")).toBeTruthy();
    expect(screen.queryByTestId("telegram-connection-retry")).toBeNull();
    expect(resume).not.toHaveBeenCalled();
  });
});
