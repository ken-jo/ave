import type { ProjectIdentity } from "../../../../shared/project-identity.js";
import type { AveApi } from "../../types.js";
import { useParkedToolApprovals } from "../work-approvals/ApprovalLanes.js";
import { WorkApprovalStack, type WorkApprovalActions, type WorkApprovalStackProps } from "../work-approvals/WorkApprovalStack.js";

/**
 * The project home's 확인 필요 card: the board's own stack, hosted as is, with the same parked tool approvals the board counts
 * (`parkedApprovalsByItem` over the window queue, for the same scope), so the home and the board always show one number. The
 * all-projects home opens the stack in its all-projects mode; like the all-projects board, it then has no single project whose
 * parked approvals it holds.
 */
export function HomeWorkApprovals({ api, project, allProjects, actions, onOpenApproval }: {
  api: WorkApprovalStackProps["api"] & Pick<AveApi, "getWorkBoardItem">;
  /** The project the home shows (the default project when none is chosen); undefined until the project list has loaded. */
  project: ProjectIdentity | undefined;
  allProjects: boolean;
  actions: WorkApprovalActions;
  onOpenApproval: (key: string, projectRoot: string | undefined) => void;
}) {
  const parked = useParkedToolApprovals(api, allProjects ? undefined : project?.projectRoot, project?.isDefault === true);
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
    />
  );
}
