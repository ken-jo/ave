import type { UseOnboardingTourControllerResult } from "../hooks/use-onboarding-tour-controller.js";
import type { GuideDestination } from "../onboarding/getting-started.js";
import { SurfaceGuideHost } from "./SurfaceGuide.js";

interface OnboardingEducationProps {
  onboarding: Pick<UseOnboardingTourControllerResult, "tourState" | "educationReady" | "guideRequest" | "closeEducationReplay" | "autoTip" | "recordGuide">;
  onOpenDestination: (destination: GuideDestination) => void;
}

export function OnboardingEducation({ onboarding, onOpenDestination }: OnboardingEducationProps) {
  return (
    <SurfaceGuideHost
      tourState={onboarding.tourState}
      autoReady={onboarding.educationReady}
      replay={onboarding.guideRequest}
      onReplayClosed={onboarding.closeEducationReplay}
      autoTip={onboarding.autoTip}
      record={onboarding.recordGuide}
      onOpenDestination={onOpenDestination}
    />
  );
}
