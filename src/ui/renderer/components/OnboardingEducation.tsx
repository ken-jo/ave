import type { UseOnboardingTourControllerResult } from "../hooks/use-onboarding-tour-controller.js";
import type { GuideDestination } from "../onboarding/getting-started.js";
import { ReleaseCornerCard } from "./ReleaseCornerCard.js";
import { SurfaceGuideHost } from "./SurfaceGuide.js";

interface OnboardingEducationProps {
  onboarding: Pick<UseOnboardingTourControllerResult, "appVersion" | "releaseLaunch" | "tourState" | "educationReady"
    | "releaseRequest" | "guideRequest" | "closeEducationReplay" | "autoTip" | "recordGuide">;
  onOpenDestination: (destination: GuideDestination) => void;
}

/** The shell's education slot. Each explicit replay suspends the other host as soon as this slot receives it. */
export function OnboardingEducation({ onboarding, onOpenDestination }: OnboardingEducationProps) {
  return (
    <>
      <ReleaseCornerCard
        version={onboarding.appVersion}
        launch={onboarding.releaseLaunch}
        tourState={onboarding.tourState}
        autoReady={onboarding.educationReady}
        replay={onboarding.releaseRequest}
        otherReplay={onboarding.guideRequest !== null}
        onReplayClosed={onboarding.closeEducationReplay}
        autoTip={onboarding.autoTip}
        record={onboarding.recordGuide}
      />
      <SurfaceGuideHost
        tourState={onboarding.tourState}
        autoReady={onboarding.educationReady}
        replay={onboarding.guideRequest}
        otherReplay={onboarding.releaseRequest !== null}
        onReplayClosed={onboarding.closeEducationReplay}
        autoTip={onboarding.autoTip}
        record={onboarding.recordGuide}
        onOpenDestination={onOpenDestination}
      />
    </>
  );
}
