export interface CodesignResult {
  error?: Error;
  status: number | null;
  stdout?: string;
  stderr?: string;
}

export type CodesignRunner = (
  command: string,
  args: string[],
  options: { encoding: "utf8"; shell: false },
) => CodesignResult;

export function macKeychainArgs(signatureInfo: string): string[];
export function readMacAppSignatureInfo(appBundle: string, run?: CodesignRunner): string;
