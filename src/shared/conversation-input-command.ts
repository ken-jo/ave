import { z } from "zod";
import type { ConversationInputQueue } from "../engine/conversation-input-queue.js";

const InputId = z.string().uuid();
const InputText = z.string().max(8000);

export const ConversationInputCommandSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("snapshot") }),
  z.object({ kind: z.literal("add"), generation: InputId, mode: z.enum(["steer", "queue"]), text: InputText, appSource: z.string().max(256).optional() }),
  z.object({ kind: z.literal("edit"), generation: InputId, id: InputId, text: InputText }),
  z.object({ kind: z.literal("remove"), generation: InputId, id: InputId }),
  z.object({ kind: z.literal("move"), generation: InputId, id: InputId, direction: z.union([z.literal(-1), z.literal(1)]) }),
  z.object({ kind: z.literal("select"), generation: InputId, id: InputId, selected: z.boolean() }),
  z.object({ kind: z.literal("resume"), generation: InputId }),
]);

export type ConversationInputCommand = z.infer<typeof ConversationInputCommandSchema>;
export type ConversationInputReply =
  | { readonly ok: true; readonly snapshot: ReturnType<ConversationInputQueue["snapshot"]>; readonly held: boolean }
  | { readonly ok: false; readonly error: string };
