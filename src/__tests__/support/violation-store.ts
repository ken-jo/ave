import type { AsrtViolationRecord } from "../../permissions/asrt-sandbox.js";

export class TestViolationStore {
  private records: readonly AsrtViolationRecord[] = [];
  private listeners = new Set<(records: readonly AsrtViolationRecord[]) => void>();

  subscribe(listener: (records: readonly AsrtViolationRecord[]) => void): () => void {
    this.listeners.add(listener);
    listener(this.records);
    return () => { this.listeners.delete(listener); };
  }

  addViolation(record: AsrtViolationRecord): void {
    this.records = [...this.records, record];
    for (const listener of this.listeners) listener(this.records);
  }
}
