// Only the host's app-control card approver mints this mark; a card carrying one may also be answered on the Tailnet
// owner page. It is an object identity, so no JSON payload from IPC or HTTP can carry it.
const issued = new WeakSet<object>();

export type AppControlCardMark = Readonly<{ appControlCard: true }>;

export function issueAppControlCardMark(): AppControlCardMark {
  const mark = Object.freeze({ appControlCard: true as const });
  issued.add(mark);
  return mark;
}

export function isIssuedAppControlCardMark(value: unknown): value is AppControlCardMark {
  return typeof value === "object" && value !== null && issued.has(value);
}
