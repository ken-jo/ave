import type { ProjectIdentity } from "../../../../shared/project-identity.js";
import type { AveApi } from "../../types.js";
import { useParkedToolApprovals } from "../work-approvals/ApprovalLanes.js";
import { WorkApprovalStack, type WorkApprovalActions, type WorkApprovalStackProps } from "../work-approvals/WorkApprovalStack.js";

/**
 * The project home's 확인 필요 card: the board's own stack, hosted as is, with the same parked tool approvals the board counts
 * (`useParkedToolApprovals`, for the mode the stack is in), so the home and the board always show one number. The all-projects
 * home opens the stack in its all-projects mode, with every project's parked approvals.
 */
export function HomeWorkApprovals({ api, project, allProjects, actions, onOpenApproval, onCountChange }: {
  api: WorkApprovalStackProps["api"] & Pick<AveApi, "getWorkBoardItem">;
  /** The project the home shows (the default project when none is chosen); undefined until the project list has loaded. */
  project: ProjectIdentity | undefined;
  allProjects: boolean;
  actions: WorkApprovalActions;
  onOpenApproval: (key: string, projectRoot: string | undefined) => void;
  /** The stack's own count (parked tool approvals included) and its oldest arrival, for the home's recommended starts. */
  onCountChange?: WorkApprovalStackProps["onCountChange"];
}) {
  const parked = useParkedToolApprovals(api, project);
  return (
    <WorkApprovalStack
      // The mode is where the stack starts; a home that switches between one project and all projects starts it again.
      key={allProjects ? "all" : `project:${project?.projectRoot ?? ""}`}
      api={api}
      project={project}
      actions={actions}
      showAllProjects={allProjects}
      parkedToolApprovals={parked}
      onOpenApproval={onOpenApproval}
      onCountChange={onCountChange}
    />
  );
}
