// Dependency-free so the desktop entry can recognise an `ave` command before loading anything else.
export const APP_COMMAND_DOMAINS = ["conversation", "project", "settings", "permission", "plugin", "usage", "work", "routine", "message"] as const;
export type AppCommandDomain = (typeof APP_COMMAND_DOMAINS)[number];
