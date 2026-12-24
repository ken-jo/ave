import "../../../../../test/renderer/setup.js";
import { act, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { NotificationHistoryContext } from "../../context/NotificationHistoryContext.js";
import { createNotificationHistory } from "../../notification-history.js";
import type { AveApi } from "../../types.js";
import { OwnComputerRequestNotice } from "../OwnComputerRequestNotice.js";

it("keeps one line that opens the page while a computer waits, and takes it away afterwards", async () => {
  let request: { name: string } | null = { name: "laptop" };
  let environmentRequest: { name: string } | null = null;
  let incoming: { name: string; isNew: boolean }[] = [{ name: "office", isNew: false }];
  let changed = () => {};
  const api = { ownComputers: {
    snapshot: async () => ({ ok: true, snapshot: { request, environmentRequest, incoming } }),
    onChanged: (handler: () => void) => { changed = handler; return () => undefined; },
  } } as unknown as AveApi;
  const history = createNotificationHistory();
  const onOpen = vi.fn();
  render(<NotificationHistoryContext.Provider value={history}><OwnComputerRequestNotice api={api} onOpen={onOpen} /></NotificationHistoryContext.Provider>);
  await waitFor(() => expect(history.getSnapshot()).toHaveLength(1));
  expect(history.getSnapshot()[0]?.message).toBe("laptop에서 이 컴퓨터를 원격으로 열려 합니다");
  history.getSnapshot()[0]?.actions?.[0]?.run();
  expect(onOpen).toHaveBeenCalledOnce();
  request = null;
  environmentRequest = { name: "studio" };
  await act(async () => { changed(); });
  await waitFor(() => expect(history.getSnapshot()[0]?.message).toBe("studio에서 이 컴퓨터를 원격으로 열려 합니다"));
  environmentRequest = null;
  await act(async () => { changed(); });
  await waitFor(() => expect(history.getSnapshot()).toHaveLength(0));
  incoming = [{ name: "office", isNew: false }, { name: "attic", isNew: true }];
  await act(async () => { changed(); });
  await waitFor(() => expect(history.getSnapshot()[0]?.message).toBe("attic에서 연결 키로 이 컴퓨터에 연결했습니다"));
  history.getSnapshot()[0]?.actions?.[0]?.run();
  expect(onOpen).toHaveBeenCalledTimes(2);
  incoming = [];
  await act(async () => { changed(); });
  await waitFor(() => expect(history.getSnapshot()).toHaveLength(0));
});
