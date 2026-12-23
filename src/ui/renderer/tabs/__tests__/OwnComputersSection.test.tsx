import "../../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { assert, describe, expect, it, vi } from "vitest";
import type { OwnComputersApi, OwnComputersSnapshot } from "../../../../shared/own-computers.js";
import type { AveApi } from "../../types.js";
import { OwnComputersSection } from "../OwnComputersSection.js";

const EMPTY: OwnComputersSnapshot = { available: [], outgoing: [], incoming: [], asking: null, request: null };
const REQUEST = {
  id: "request-1", name: "laptop", digits: "482913",
  folders: [{ id: "f1", name: "shop-api", path: "/work/shop-api" }, { id: "f2", name: "reports", path: "/work/reports" }],
};

async function open(first: OwnComputersSnapshot | null) {
  let current = first;
  let changed: (() => void) | undefined;
  const done = async () => ({ ok: true as const });
  const own = {
    snapshot: vi.fn(async () => current ? { ok: true as const, snapshot: current } : { ok: false as const, error: "own-computers-unavailable" }),
    ask: vi.fn(done), cancel: vi.fn(done), allow: vi.fn(done), decline: vi.fn(done), cut: vi.fn(done),
    onChanged: (handler: () => void) => { changed = handler; return () => { changed = undefined; }; },
  } satisfies OwnComputersApi;
  const openExternalUrl = vi.fn(async () => ({ ok: true }));
  const onSetUpTailscale = vi.fn();
  render(<OwnComputersSection api={{ ownComputers: own, openExternalUrl } as unknown as AveApi} onSetUpTailscale={onSetUpTailscale} />);
  await screen.findByTestId("own-computers");
  return { own, openExternalUrl, onSetUpTailscale, show: async (next: Partial<OwnComputersSnapshot>) => {
    current = { ...(current ?? EMPTY), ...next };
    await act(async () => { changed?.(); });
  } };
}

describe("OwnComputersSection", () => {
  it("chooses no folder by itself and allows only with one chosen", async () => {
    const { own } = await open({ ...EMPTY, request: REQUEST });
    const card = within(screen.getByTestId("own-computer-request"));
    expect(card.getByTestId("own-computer-digits")).toHaveTextContent("482 913");
    for (const box of card.getAllByRole("checkbox")) expect(box).toHaveAttribute("aria-checked", "false");
    fireEvent.click(card.getByRole("button", { name: "허용" }));
    expect(own.allow).not.toHaveBeenCalled();
    expect(card.getByRole("alert")).toHaveTextContent("폴더를 하나 이상 고르세요");
    fireEvent.click(card.getByLabelText("reports"));
    fireEvent.click(card.getByRole("button", { name: "허용" }));
    await waitFor(() => expect(own.allow).toHaveBeenCalledWith("request-1", ["f2"]));
  });

  it("starts a new request without the folders chosen for the one before", async () => {
    const { show } = await open({ ...EMPTY, request: REQUEST });
    fireEvent.click(screen.getByLabelText("reports"));
    await show({ request: { ...REQUEST, id: "request-2", digits: "000111" } });
    expect(screen.getByTestId("own-computer-digits")).toHaveTextContent("000 111");
    for (const box of screen.getAllByRole("checkbox")) expect(box).toHaveAttribute("aria-checked", "false");
  });

  it("asks a computer from the list, shows the digits, and withdraws on cancel", async () => {
    const { own, show } = await open({ ...EMPTY, available: [
      { nodeId: "n1", name: "office", online: true, paired: false },
      { nodeId: "n2", name: "attic", online: false, paired: false },
      { nodeId: "n3", name: "studio", online: true, paired: true },
    ] });
    fireEvent.click(screen.getByTestId("own-computers-add"));
    const dialog = within(await screen.findByTestId("own-computers-dialog"));
    expect(dialog.getByRole("button", { name: /attic/ })).toBeDisabled();
    expect(dialog.getByRole("button", { name: /studio/ })).toBeDisabled();
    fireEvent.click(dialog.getByRole("button", { name: /office/ }));
    await waitFor(() => expect(own.ask).toHaveBeenCalledWith("n1"));
    await show({ asking: { name: "office", digits: "007042", failure: null } });
    expect(dialog.getByTestId("own-computer-digits")).toHaveTextContent("007 042");
    fireEvent.click(dialog.getByRole("button", { name: "취소" }));
    await waitFor(() => expect(own.cancel).toHaveBeenCalledOnce());
  });

  it("closes by itself once the other computer allowed it", async () => {
    const { show } = await open({ ...EMPTY, available: [{ nodeId: "n1", name: "office", online: true, paired: false }] });
    fireEvent.click(screen.getByTestId("own-computers-add"));
    fireEvent.click(await screen.findByRole("button", { name: /office/ }));
    await show({ asking: { name: "office", digits: "007042", failure: null } });
    await show({ asking: null, outgoing: [{ id: "o1", name: "office", state: "connected", origin: null }] });
    await waitFor(() => expect(screen.queryByTestId("own-computers-dialog")).toBeNull());
  });

  it("says why a request ended and goes back to the list", async () => {
    const { own, show } = await open({ ...EMPTY, asking: { name: "office", digits: null, failure: "declined" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("office에서 거절했습니다.");
    fireEvent.click(screen.getByRole("button", { name: "뒤로" }));
    await waitFor(() => expect(own.cancel).toHaveBeenCalledOnce());
    await show({ asking: null, available: [{ nodeId: "n1", name: "office", online: true, paired: false }] });
    expect(screen.getByRole("button", { name: /office/ })).toBeEnabled();
  });

  it("cuts off after a question and opens the other computer's conversation only while it is on", async () => {
    const { own, openExternalUrl } = await open({ ...EMPTY,
      outgoing: [
        { id: "o1", name: "office", state: "connected", origin: "https://office.example.ts.net" },
        { id: "o2", name: "attic", state: "offline", origin: null },
      ],
      incoming: [{ id: "i1", name: "studio", folders: ["reports"], lastUsedAt: Date.now() }],
    });
    const [office, attic] = screen.getAllByRole("button", { name: "대화 열기" });
    assert(office && attic);
    expect(attic).toBeDisabled();
    fireEvent.click(office);
    expect(openExternalUrl).toHaveBeenCalledWith("https://office.example.ts.net");
    fireEvent.click(screen.getByRole("button", { name: "studio 끊기" }));
    const dialog = within(await screen.findByTestId("own-computers-cut-dialog"));
    expect(own.cut).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: "끊기" }));
    await waitFor(() => expect(own.cut).toHaveBeenCalledWith("i1"));
  });

  it("points to the Tailscale setup while it is missing", async () => {
    const { onSetUpTailscale } = await open(null);
    expect(screen.queryByTestId("own-computers-add")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "설정" }));
    expect(onSetUpTailscale).toHaveBeenCalledOnce();
  });
});
