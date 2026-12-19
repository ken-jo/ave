export function buildOracle(scratch: string, modes: readonly (string | null)[]): Map<string | null, string>;
export function checkReceiptVerifier(scratch: string): void;
export function runParity(otherVolume?: string, log?: (message: string) => void): Promise<{
  passed: number;
  exits: Record<string, number>;
}>;
