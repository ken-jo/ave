export const NOTIFICATION_HISTORY_LIMIT = 50;

/** Main caps a notification body at this many code points and appends "…" when it cuts. Every surface shows that text as sent. */
export const NOTIFICATION_BODY_MAX_CHARS = 80;
/** The inbox row has more room, and still an end: an alert or an extension can send any length. */
export const NOTIFICATION_DETAIL_MAX_CHARS = 600;

export type NotificationKind = "turn-end" | "turn-failed" | "routine" | "ask-user" | "approval" | "plugin" | "alert" | "system";

export interface NotificationContextRef {
  sessionId?: string;
  routineId?: string;
  questionId?: string;
  approvalId?: string;
}

/** Session identity and arrival time remain unchanged when history is restored. */
export interface NotificationToastPayload {
  id: string;
  createdAt: number;
  kind: NotificationKind;
  title: string;
  body: string;
  /** The uncut text, when `body` was cut and the notice opens nothing that shows it. */
  detail?: string;
  /** Main knows a file this notice is about and shows it in its folder when asked with the notice's id. The path stays in main. */
  hasFile?: true;
  contextRef?: NotificationContextRef;
  sticky?: true;
}

/** A notice without a place of its own shows its full text in the inbox instead of a link. */
export function noticeOpensPlace(notice: NotificationClickPayload): boolean {
  return notice.contextRef !== undefined || notice.kind === "routine";
}

export interface NotificationClickPayload {
  kind: NotificationKind;
  contextRef?: NotificationContextRef;
}
