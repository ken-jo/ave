export function macSignature(file: string, timeout?: number): { hash: string; team: string | undefined; runtime: boolean };
export function verifyDaemonSignature(file: string, team: string | undefined, timeout?: number): string;
