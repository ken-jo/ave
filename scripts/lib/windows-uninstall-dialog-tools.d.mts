export type UninstallDialogToolName =
  | "uninstallDialogObserver"
  | "ownerFlowProbe"
  | "uninstallDialogProbe";

export type StageableUninstallDialogProbeName = "ownerFlowProbe" | "uninstallDialogProbe";

export interface ResolvedUninstallDialogTool {
  path: string;
  binarySha256: string;
  receiptSha256: string;
}

export interface ResolveUninstallDialogToolOptions {
  root?: string;
  arch?: string;
  expectedReceiptSha256?: string;
}

export function resolveUninstallDialogTool(
  tool: UninstallDialogToolName,
  options?: ResolveUninstallDialogToolOptions,
): ResolvedUninstallDialogTool;

export function stageFilteredUninstallDialogProbe(
  tool: StageableUninstallDialogProbeName,
  directory: string,
  options?: ResolveUninstallDialogToolOptions,
): ResolvedUninstallDialogTool;
