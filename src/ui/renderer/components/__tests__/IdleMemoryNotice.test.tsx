import { act, fireEvent, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { NotificationHistoryContext } from "../../context/NotificationHistoryContext.js";
import { createNotificationHistory } from "../../notification-history.js";
import { requiredFixture } from "../../../../__tests__/support/required-fixture.js";
import { IdleMemoryNotice } from "../IdleMemoryNotice.js";

function mount() {
  const history = createNotificationHistory();
  const calls = { onSeen: vi.fn(), onOpenSettings: vi.fn(), onOpenMemory: vi.fn() };
  const view = (visible: boolean) => <NotificationHistoryContext.Provider value={history}><IdleMemoryNotice visible={visible} dueSoonReminderOn={false} {...calls} /></NotificationHistoryContext.Provider>;
  const { rerender } = render(view(true));
  return { history, ...calls, show: (visible: boolean) => rerender(view(visible)) };
}

it("stays in the notices until it is opened: reading the list does not settle it", () => {
  const { history, onSeen, onOpenSettings, show } = mount();
  expect(history.getSnapshot()).toHaveLength(1);
  act(() => { history.setOpen(true); });
  expect(onSeen).not.toHaveBeenCalled();
  act(() => { requiredFixture(history.getSnapshot()[0]?.actions?.find(({ key }) => key === "settings")).run(); });
  expect(onSeen).toHaveBeenCalledOnce();
  expect(onOpenSettings).toHaveBeenCalledOnce();
  show(false);
  expect(history.getSnapshot()).toHaveLength(0);
});

it("counts clearing the row, or all rows, as seen", () => {
  const one = mount();
  act(() => { one.history.clear("idle-memory"); });
  expect(one.onSeen).toHaveBeenCalledOnce();
  const all = mount();
  act(() => { all.history.clearAll(); });
  expect(all.onSeen).toHaveBeenCalledOnce();
});

it("records that the person used the window with the entry in the inbox, once, and not while it is absent", () => {
  const onDelivered = vi.fn();
  const history = createNotificationHistory();
  const view = (visible: boolean) => <NotificationHistoryContext.Provider value={history}>
    <IdleMemoryNotice visible={visible} dueSoonReminderOn onSeen={vi.fn()} onOpenSettings={vi.fn()} onOpenMemory={vi.fn()} onDelivered={onDelivered} />
  </NotificationHistoryContext.Provider>;
  const { rerender } = render(view(false));
  fireEvent.pointerDown(document.body);
  rerender(view(true));
  expect(onDelivered).not.toHaveBeenCalled();
  expect(history.getSnapshot()[0]?.message).toContain("업무 보드 마감");
  fireEvent.keyDown(document.body, { key: "a" });
  fireEvent.pointerDown(document.body);
  expect(onDelivered).toHaveBeenCalledOnce();
});
