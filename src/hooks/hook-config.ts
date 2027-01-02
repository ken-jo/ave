// Inert config parsing: invalid matchers retain blocking denial guards, unknown events warn, and binary-only handlers lack a trust anchor and are rejected. Parsing never throws; per-entry timeouts use the hook ceiling (docs/architecture/hook-runtime-expansion-design.md).
import {
  DEFAULT_HOOK_TIMEOUT_MS,
  type HookEvent,
} from "./script-hook-types.js";
import { isRecord } from "../shared/is-record.js";
import { HOOK_EVENT_TYPES, hookEventSupportsMatcher } from "./hook-contract.js";
import { hookMatcherError } from "./hook-discovery.js";
import { parseHttpHookDefinition, type HttpHookDefinition } from "./http-hook-runner.js";
import type { HookSourceKind } from "./hook-source-policy.js";

export interface HookConfigEntry {
  // Stable identity for trust-review / audit — `<event>#<index>` within the config.
  id: string;
  // Lifecycle events are config-only and have no legacy script prefix.
  event: HookEvent;
  // Absent matchers match all; compilation happens when building the registry.
  matcher?: string;
  // Invalid entries remain inert denial guards for blocking tool events.
  matcherError?: string;
  configPath?: string;
  configDir?: string;
  fileDependencies?: readonly string[];
  // Nonempty argv; argv[0] is the program.
  command: string[];
  handlerType?: "http";
  http?: HttpHookDefinition;
  hookSource?: HookSourceKind;
  validateTrust?: () => boolean;
  // See `RunnableHook.changedText`.
  changedText?: () => string | undefined;
  // See `RunnableHook.unreviewedFile`.
  unreviewedFile?: () => string | undefined;
  // See `DiscoveredHook.unconfirmed`.
  unconfirmed?: string;
  reviewedHash?: string;
  env?: Record<string, string>;
  // Clamped to DEFAULT_HOOK_TIMEOUT_MS.
  timeoutMs: number;
  source: "config";
}

/** Entries that run nothing and refuse `calls` with `text`. */
export function refusingEntries(name: string, text: string, hookSource: HookSourceKind, calls: readonly { event: HookEvent; matcher?: string }[]): HookConfigEntry[] {
  return calls.map((call, at) => ({ id: `${name}#${call.event}${at}`, ...call, command: [name], timeoutMs: 0, source: "config", hookSource, unconfirmed: text }));
}

export interface ParsedHookConfig {
  entries: HookConfigEntry[];
  // Non-fatal: shapes we ignored (unknown event, malformed sub-entry, …).
  warnings: string[];
  // Fatal per-entry rejections (binary-only command, bad handler type, …).
  errors: string[];
  // What `warnings` and `errors` leave out or read differently than written; `id` is the event, the group or the one handler.
  broken: { id: string; event?: HookEvent }[];
}

// Unknown events warn and are ignored. Lifecycle events map to themselves; UserPromptSubmit alone is blocking and fail-closed.
const EVENT_KEY_TO_TYPE: Readonly<Record<string, HookEvent>> = HOOK_EVENT_TYPES;

// String commands split on whitespace without shell quoting; paths with spaces require argv arrays. Do not introduce shell parsing or injection.
function normalizeCommand(raw: unknown): string[] | null {
  let argv: string[];
  if (typeof raw === "string") {
    argv = raw.trim().split(/\s+/).filter((s) => s.length > 0);
  } else if (Array.isArray(raw)) {
    if (!raw.every((s) => typeof s === "string")) return null;
    argv = (raw as string[]).map((s) => s.trim()).filter((s) => s.length > 0);
  } else {
    return null;
  }
  return argv.length > 0 ? argv : null;
}

// No I/O or throws; malformed config warns and yields no entries so broken config cannot silently activate hooks.
export function parseHookConfig(raw: unknown, options: { bundled?: boolean } = {}): ParsedHookConfig {
  const entries: HookConfigEntry[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const broken: ParsedHookConfig["broken"] = [];

  if (raw === undefined || raw === null) {
    return { entries, warnings, errors, broken };
  }
  if (!isRecord(raw)) {
    broken.push({ id: "hooks" });
    warnings.push("hooks.json: top-level value is not an object — ignored");
    return { entries, warnings, errors, broken };
  }

  const hooksByEvent = raw.hooks;
  if (hooksByEvent === undefined) {
    return { entries, warnings, errors, broken };
  }
  if (!isRecord(hooksByEvent)) {
    broken.push({ id: "hooks" });
    warnings.push('hooks.json: "hooks" is not an object — ignored');
    return { entries, warnings, errors, broken };
  }

  for (const [eventKey, group] of Object.entries(hooksByEvent)) {
    const event = Object.hasOwn(EVENT_KEY_TO_TYPE, eventKey) ? EVENT_KEY_TO_TYPE[eventKey] : undefined;
    if (!event) {
      broken.push({ id: eventKey });
      // Unknown events warn and never activate.
      warnings.push(`hooks.json: unknown event "${eventKey}" — entry ignored`);
      continue;
    }
    if (!Array.isArray(group)) {
      broken.push({ id: eventKey, event });
      warnings.push(`hooks.json: event "${eventKey}" value is not an array — ignored`);
      continue;
    }

    group.forEach((matcherBlock, blockIdx) => {
      const blockId = `${eventKey}#${blockIdx}`;
      if (!isRecord(matcherBlock)) {
        broken.push({ id: blockId, event });
        warnings.push(
          `hooks.json: ${eventKey}[${blockIdx}] is not an object — ignored`,
        );
        return;
      }

      // Matchers must be exact name lists or valid regular expressions.
      let matcher: string | undefined;
      let matcherError: string | undefined;
      if (matcherBlock.matcher !== undefined && !hookEventSupportsMatcher(event)) {
        broken.push({ id: blockId, event });
        warnings.push(`hooks.json: ${eventKey}[${blockIdx}].matcher ${JSON.stringify(matcherBlock.matcher)} ignored: event has no matcher support`);
      } else if (matcherBlock.matcher !== undefined) {
        if (typeof matcherBlock.matcher !== "string") {
          matcherError = `matcher ${JSON.stringify(matcherBlock.matcher)} is not a string`;
          broken.push({ id: blockId, event });
          errors.push(`hooks.json: ${eventKey}[${blockIdx}].${matcherError}`);
        } else {
          const trimmed = matcherBlock.matcher.trim();
          // An absent matcher, empty string or * matches all.
          matcher = trimmed === "" || trimmed === "*" ? undefined : trimmed;
          const invalid = hookMatcherError(matcher);
          if (invalid !== undefined) {
            broken.push({ id: blockId, event });
            matcherError = invalid;
            errors.push(
              `hooks.json: ${eventKey}[${blockIdx}].matcher ${JSON.stringify(trimmed)} is not a valid regular expression (${invalid}) — rejected`,
            );
          }
        }
      }

      const handlers = matcherBlock.hooks;
      if (!Array.isArray(handlers)) {
        broken.push({ id: blockId, event });
        warnings.push(
          `hooks.json: ${eventKey}[${blockIdx}].hooks is not an array — ignored`,
        );
        return;
      }

      handlers.forEach((handler, handlerIdx) => {
        const id = `${eventKey}#${blockIdx}.${handlerIdx}`;
        if (!isRecord(handler)) {
          broken.push({ id, event });
          errors.push(`hooks.json: ${id} handler is not an object — rejected`);
          return;
        }
        if (handler.type !== "command" && handler.type !== "http") {
          broken.push({ id, event });
          errors.push(
            `hooks.json: ${id} handler.type must be "command" (got ${JSON.stringify(
              handler.type,
            )}) — rejected`,
          );
          return;
        }

        let http: HttpHookDefinition | undefined;
        if (handler.type === "http") {
          try { http = parseHttpHookDefinition(handler); } catch (error) {
            broken.push({ id, event });
            errors.push(`hooks.json: ${id} ${(error as Error).message} — rejected`);
            return;
          }
        }
        const command = http ? [] : normalizeCommand(handler.command);
        if (!command) {
          broken.push({ id, event });
          errors.push(
            `hooks.json: ${id} handler.command must be a non-empty string or string[] — rejected`,
          );
          return;
        }

        let env: Record<string, string> | undefined;
        if (handler.env !== undefined && options.bundled === true) {
          if (!isRecord(handler.env) || Object.entries(handler.env).some(([key, value]) =>
            !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) || typeof value !== "string"
            || /[\u0000-\u001f\u007f]/u.test(value)
            || /^(?:AVE_HOOK_|PLUGIN_ROOT$|PLUGIN_DATA$|HOME$|PATH$|SANDBOX_)/u.test(key))) {
            broken.push({ id, event });
            errors.push(`hooks.json: ${id} handler.env has an invalid or reserved value — rejected`);
            return;
          }
          env = handler.env as Record<string, string>;
        }

        let timeoutMs = DEFAULT_HOOK_TIMEOUT_MS;
        if (handler.timeoutMs !== undefined) {
          if (typeof handler.timeoutMs !== "number" || !Number.isFinite(handler.timeoutMs)) {
            warnings.push(
              `hooks.json: ${id} handler.timeoutMs is not a finite number — defaulting to ${DEFAULT_HOOK_TIMEOUT_MS}ms`,
            );
          } else if (handler.timeoutMs <= 0 || !Number.isInteger(handler.timeoutMs)) {
            warnings.push(
              `hooks.json: ${id} handler.timeoutMs must be a positive integer — defaulting to ${DEFAULT_HOOK_TIMEOUT_MS}ms`,
            );
          } else {
            timeoutMs = Math.min(handler.timeoutMs, DEFAULT_HOOK_TIMEOUT_MS);
          }
        }

        entries.push({
          id,
          event,
          ...(matcher !== undefined ? { matcher } : {}),
          ...(matcherError !== undefined ? { matcherError } : {}),
          command,
          ...(http ? { handlerType: "http" as const, http } : {}),
          ...(env ? { env } : {}),
          timeoutMs,
          source: "config",
        });
      });
    });
  }

  return { entries, warnings, errors, broken };
}
