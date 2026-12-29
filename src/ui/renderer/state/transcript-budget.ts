const MIB = 1024 * 1024;

// Includes parsed fields, strings, object headers and transient validation copies.
export function transcriptPageCost(bytes: number) {
  return bytes * 12 + 512 * 1024;
}

type Credit = { session: string; cost: number; sharedKey?: string };
const budgets = new WeakMap<Document, TranscriptBudget>();

export function transcriptBudget(document: Document) {
  let budget = budgets.get(document);
  if (!budget) {
    budget = new TranscriptBudget();
    budgets.set(document, budget);
  }
  return budget;
}

// Reservations never own page contents. The caller owns the ticket, and must
// release it on cancellation, replacement and teardown.
export class TranscriptBudget extends Map<object, Credit> {
  available(ticket: object, session: string) {
    let global = 64 * MIB;
    let local = 24 * MIB;
    for (const [other, held] of this) {
      if (ticket === other) continue;
      global -= held.cost;
      if (held.session === session) local -= held.cost;
    }
    return Math.max(0, Math.min(global, local));
  }
}
