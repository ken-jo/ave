import "../../../../../test/renderer/setup.js";
import { act, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import type { RemoteUse } from "../../../../shared/own-computers.js";
import type { AveApi } from "../../types.js";
import { RemoteUseIndicator } from "../RemoteUseIndicator.js";

it("names the computer that works here, says what is open from it, and ends the connection", async () => {
  let use: RemoteUse | null = null;
  let changed = () => {};
  const cut = vi.fn(async () => ({ ok: true }));
  const api = { ownComputers: {
    snapshot: async () => ({ ok: true, snapshot: { incoming: [{ id: "i1", name: "studio", lastUsedAt: 0, use }] } }),
    onChanged: (handler: () => void) => { changed = handler; return () => undefined; }, cut,
  } } as unknown as AveApi;
  render(<TooltipProvider><RemoteUseIndicator api={api} iconOnly={false} /></TooltipProvider>);
  const becomes = async (next: RemoteUse | null) => {
    use = next;
    await act(async () => { changed(); });
  };
  expect(screen.queryByTestId("remote-use-indicator")).toBeNull();
  await becomes({ connected: true, conversations: true, terminals: 1 });
  const line = await screen.findByTestId("remote-use-indicator");
  expect(line).toHaveTextContent("studio에서 사용 중");
  await userEvent.click(line);
  expect(await screen.findByText(/대화 열림 · 터미널 1개 열림\. 끊으면/)).toBeInTheDocument();
  await userEvent.click(screen.getByTestId("remote-use-cut"));
  await waitFor(() => expect(cut).toHaveBeenCalledWith("i1"));
  await becomes({ connected: false, conversations: false, terminals: 1 });
  expect(screen.getByTestId("remote-use-indicator")).toHaveTextContent("studio에서 연 작업 있음");
  await becomes(null);
  await waitFor(() => expect(screen.queryByTestId("remote-use-indicator")).toBeNull());
});
