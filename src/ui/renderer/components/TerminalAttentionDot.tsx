import { useTranslation } from "../../../i18n/react.js";
import { StatusDot } from "./PendingAnswerDot.js";

/** A terminal's unread notification: the program in it asked for the user, so it is the "needs you" signal dot, like the
 * pane frame's halo and the sidebar row's notice; the shell message supplies the tooltip. */
export function TerminalAttentionDot({ testId, message }: { testId: string; message: string }) {
  const { t } = useTranslation();
  const label = t("mainPanels.terminalUnread");
  return (
    <StatusDot
      tone={{ signal: "terminal" }}
      label={label}
      title={message ? `${label}: ${message}` : label}
      testId={testId}
      placement="inline"
    />
  );
}
