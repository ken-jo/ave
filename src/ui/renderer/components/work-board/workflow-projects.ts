import { createContext } from "react";
import { nativeProjectRootEquals, type ProjectIdentity } from "../../../../shared/project-identity.js";
import type { WorkflowTemplateDraftInput } from "../../../../shared/workflow-template-types.js";
import { revealHiddenCharacters } from "../../../../shared/display-safe-text.js";
import { hostPlatform } from "../../utils/host-platform.js";

export const WorkflowProjects = createContext<readonly ProjectIdentity[]>([]);

export function projectRootEquals(left: string | undefined, right: string | undefined): boolean {
  return nativeProjectRootEquals(left, right, hostPlatform() === "win32");
}

export function workflowProject(scope: WorkflowTemplateDraftInput["scope"], projects: readonly ProjectIdentity[]) {
  return scope.kind === "project" ? projects.find(project => projectRootEquals(project.projectRoot, scope.projectRoot)) : undefined;
}

export function projectLabel(project: ProjectIdentity, t: typeof import("../../../../i18n/runtime.js").t): string {
  return project.isDefault ? t("sidebar.defaultProject") : revealHiddenCharacters(project.projectName, { lineBreaks: true });
}

export function scopeLabel(scope: WorkflowTemplateDraftInput["scope"], projects: readonly ProjectIdentity[], t: typeof import("../../../../i18n/runtime.js").t): string {
  if (scope.kind === "all") return t("workflowTemplates.allProjects");
  const project = workflowProject(scope, projects);
  return project ? t("workflowTemplates.projectScope", { project: projectLabel(project, t) }) : t("workflowTemplates.projectUnavailable");
}
