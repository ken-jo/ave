import { AsyncLocalStorage } from "node:async_hooks";

const transportStartAdmission = new AsyncLocalStorage<() => void>();

export function withMcpStartAdmission<T>(admit: (() => void) | undefined, action: () => T): T {
  if (process.platform !== "win32" || !admit) return action();
  return transportStartAdmission.run(admit, action);
}

export function getMcpStartAdmission(): (() => void) | undefined {
  return process.platform === "win32" ? transportStartAdmission.getStore() : undefined;
}
