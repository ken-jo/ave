import { t } from "../i18n/index.js";
import { isProjectFileEdit } from "../permissions/decision-pipeline.js";
import { isNativeShellRequest } from "../permissions/headless-decisions.js";
import type { ToolSource } from "./types.js";

export function headlessNoApproverNotice(name: string, source: ToolSource = "builtin", fallback?: string): string {
  if (isNativeShellRequest({ name, source, kind: "shell" })) return t("be_executor.headlessShellNoApprover");
  if (isProjectFileEdit({ name, source })) return t("be_executor.headlessEditNoApprover");
  return fallback ?? t("be_executor.headlessNoApprover");
}
