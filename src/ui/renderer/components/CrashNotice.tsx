import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { getApi } from "../api-client.js";
import { useBannerNotice } from "../context/NotificationHistoryContext.js";
import type { NoticeInput } from "../notification-history.js";
import { ReportProblemDialog } from "./ReportProblem.js";

const CRASH = { kind: "crash" } as const;
const settle = () => void getApi().getErrorReportContext("crash-notice-settled").catch(() => undefined);

/** One inbox entry when the run before this one ended in a crash, until the person opens or clears it. */
export function CrashNotice() {
  const { t } = useTranslation();
  const [crashed, setCrashed] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let alive = true;
    void getApi().getErrorReportContext("crash-notice").then((result) => { if (alive && result.ok && result.context) setCrashed(true); }, () => undefined);
    return () => { alive = false; };
  }, []);
  const notice = useMemo<NoticeInput | null>(() => crashed ? {
    severity: "info",
    message: t("errorReport.crashNotice"),
    actions: [{ key: "report", label: t("errorReport.button"), run: () => { setOpen(true); settle(); } }],
    onClear: settle,
  } : null, [crashed, t]);
  useBannerNotice("previous-crash", notice);
  return <ReportProblemDialog problem={CRASH} scope="previous" open={open} onOpenChange={setOpen} />;
}
