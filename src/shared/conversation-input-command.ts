import { z } from "zod";
import type { ConversationInputQueue } from "../engine/conversation-input-queue.js";
import { CONVERSATION_INPUT_MAX_CHARS, CONVERSATION_INPUT_MAX_ROWS } from "./conversation-input-limits.js";
import { MAX_TYPED_ADDRESS_LENGTH } from "./typed-own-address.js";

const InputId = z.string().uuid();
const TypedAddresses = z.array(z.string().max(MAX_TYPED_ADDRESS_LENGTH)).max(64).optional();
const InputText = z.string().max(CONVERSATION_INPUT_MAX_CHARS);

export const ConversationInputCommandSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("snapshot") }),
  z.object({
    kind: z.literal("add"), generation: InputId, mode: z.enum(["steer", "queue"]), text: InputText, appSource: z.string().max(256).optional(), typedAddresses: TypedAddresses,
    terminalDelivery: z.object({ command: InputId, mode: z.enum(["queue", "immediate"]) }).optional(),
  }),
  z.object({ kind: z.literal("edit"), generation: InputId, id: InputId, text: InputText }),
  z.object({ kind: z.literal("remove"), generation: InputId, id: InputId }),
  z.object({ kind: z.literal("move"), generation: InputId, id: InputId, direction: z.union([z.literal(-1), z.literal(1)]) }),
  z.object({ kind: z.literal("select"), generation: InputId, id: InputId, selected: z.boolean() }),
  z.object({ kind: z.literal("resume"), generation: InputId }),
  z.object({ kind: z.literal("clear"), generation: InputId }),
  z.object({
    kind: z.literal("interrupt"), generation: InputId, ids: z.array(InputId).max(CONVERSATION_INPUT_MAX_ROWS),
    afterStop: z.literal(true).optional(),
    draft: z.object({ text: InputText, appSource: z.string().max(256).optional(), typedAddresses: TypedAddresses }).strict().optional(),
  }).strict(),
]);

export type ConversationInputCommand = z.infer<typeof ConversationInputCommandSchema>;
/** Adds or changes a waiting row and nothing else: without a proof it still waits, only not as typed text. */
export function queueRowOnly(command: unknown): boolean {
  const { kind, terminalDelivery } = (command ?? {}) as { kind?: unknown; terminalDelivery?: unknown };
  return kind === "edit" || (kind === "add" && terminalDelivery === undefined);
}

export type ConversationInputMutation = ConversationInputCommand extends infer Command
  ? Command extends { generation: string } ? Omit<Command, "generation"> : never
  : never;
export interface ConversationInputState {
  /** Opaque identity of this pane's live authenticated agent command. Never a PTY capability. */
  readonly terminalCommand?: string;
  readonly sessionId: string;
  readonly snapshot: ReturnType<ConversationInputQueue["snapshot"]>;
  readonly held: boolean;
  readonly running: boolean;
  /** A main conversation is settling Stop and can hold a new typed draft until its turn lease closes. */
  readonly stopping?: true;
  /** Only this row will send when the old lease and input holds clear. */
  readonly afterStopId?: string;
  readonly revision: number;
}

export type ConversationInputReply =
  | ({ readonly ok: true } & ConversationInputState)
  | { readonly ok: false; readonly error: string };
