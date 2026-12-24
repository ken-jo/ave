import { useEffect, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";

/** How long a share still runs, in whole minutes counted up so the last one reads 1; null runs until it is stopped. */
export function useTimeLeft(endsAt: number | null): string {
  const { t } = useTranslation();
  const [, setTick] = useState(0);
  useEffect(() => {
    if (endsAt === null) return;
    const timer = setInterval(() => setTick((tick) => tick + 1), 10_000);
    return () => clearInterval(timer);
  }, [endsAt]);
  return endsAt === null ? t("artifactShare.untilStopped") : t("artifactShare.minutesLeft", { minutes: Math.max(1, Math.ceil((endsAt - Date.now()) / 60_000)) });
}
