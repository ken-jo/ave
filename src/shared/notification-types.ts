export const NOTIFICATION_HISTORY_LIMIT = 50;

/** Main caps a notification body at this many code points and appends "…" when it cuts. Every surface shows that text as sent. */
export const NOTIFICATION_BODY_MAX_CHARS = 80;

export type NotificationKind = "turn-end" | "turn-failed" | "routine" | "ask-user" | "approval" | "plugin" | "alert" | "system";

export interface NotificationContextRef {
  sessionId?: string;
  routineId?: string;
  questionId?: string;
  approvalId?: string;
  /** The extension whose settings the notice opens. */
  pluginId?: string;
}

/** Session identity and arrival time remain unchanged when history is restored. */
export interface NotificationToastPayload {
  id: string;
  createdAt: number;
  kind: NotificationKind;
  title: string;
  body: string;
  contextRef?: NotificationContextRef;
  sticky?: true;
}

export interface NotificationClickPayload {
  kind: NotificationKind;
  contextRef?: NotificationContextRef;
}
