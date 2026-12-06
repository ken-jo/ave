import type { SandboxViolationRecord } from "../../permissions/os-sandbox.js";

export class TestViolationStore {
  private records: readonly SandboxViolationRecord[] = [];
  private listeners = new Set<(records: readonly SandboxViolationRecord[]) => void>();

  subscribe(listener: (records: readonly SandboxViolationRecord[]) => void): () => void {
    this.listeners.add(listener);
    listener(this.records);
    return () => { this.listeners.delete(listener); };
  }

  addViolation(record: SandboxViolationRecord): void {
    this.records = [...this.records, record];
    for (const listener of this.listeners) listener(this.records);
  }
}
