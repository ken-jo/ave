export interface CiJobSelection {
  windows_arm64_path_kind: boolean;
  windows_payload_packaging: boolean;
  windows_nsis_smoke: boolean;
  windows_script_tests: boolean;
  windows_dev_boot: boolean;
  background_ui: boolean;
  linux_confinement_x64: boolean;
  packaged_smoke_linux: boolean;
  reason: string;
}

export function planCiJobs(input: {
  eventName: string;
  baseRef?: string;
  plan: unknown;
  changedPaths: readonly string[] | null;
  platformChecks: boolean;
  windowsTierTests: boolean;
}): CiJobSelection;

export function windowsNativeCaptureUiSelected(input: { eventName: string; changedPaths: readonly string[] | null; platformChecks: boolean }): boolean;
