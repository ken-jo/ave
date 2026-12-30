export interface WindowsPathKindBuild {
  binarySha256: string;
  /** Signing-stable digest of the helper image. */
  imageSha256: string;
  pathFactsImageSha256: string;
  pathFactsBinarySha256: string;
  ownerClaimImageSha256: string;
  ownerClaimBinarySha256: string;
  receiptSha256: string;
  helper: string;
  fixture?: string;
  fixtureSha256?: string;
  holdFixtureSha256?: string;
}

export interface WindowsUninstallDialogToolsBuild {
  directory: string;
  receiptPath: string;
  receiptSha256: string;
  uninstallDialogObserverSha256: string;
  ownerFlowProbeSha256: string;
  uninstallDialogProbeSha256: string;
}

export interface WindowsJobRootProbeBuild {
  probe: string;
  receiptPath: string;
  receiptSha256: string;
  binarySha256: string;
}

export function buildWindowsPathKind(options: {
  root?: string;
  arch?: string;
  jobRootProbe: true;
}): WindowsJobRootProbeBuild;
export function buildWindowsPathKind(options: {
  root?: string;
  arch?: string;
  uninstallDialogTools: true;
}): WindowsUninstallDialogToolsBuild;
export function buildWindowsPathKind(options?: {
  root?: string;
  arch?: string;
  fixture?: boolean;
  outDir?: string;
  gitArch?: boolean;
  uninstallDialogTools?: false;
  jobRootProbe?: false;
}): WindowsPathKindBuild;
