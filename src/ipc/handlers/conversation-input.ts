import { ConversationInputQueue } from "../../engine/conversation-input-queue.js";
import { ConversationInputCommandSchema } from "../../shared/conversation-input-command.js";

/** Tracks the queue across renderer attachments to a single live session holder. */
export class ConversationInputBinding {
  private queue = new ConversationInputQueue();
  private epoch: number;

  constructor(private readonly sessionEpoch: () => number) {
    this.epoch = sessionEpoch();
  }

  current(): ConversationInputQueue {
    const epoch = this.sessionEpoch();
    if (epoch !== this.epoch) {
      this.queue.retire();
      this.queue = new ConversationInputQueue();
      this.epoch = epoch;
    }
    return this.queue;
  }

  retire(): void {
    this.queue.retire();
    this.queue = new ConversationInputQueue();
  }

  command(raw: unknown, allowSteering: boolean, isHeld: () => boolean) {
    const parsed = ConversationInputCommandSchema.safeParse(raw);
    if (!parsed.success) return { ok: false as const, error: "invalid-input" };
    const command = parsed.data;
    const queue = this.current();
    if (command.kind !== "snapshot" && command.generation !== queue.generation) {
      return { ok: false as const, error: "session-changed" };
    }
    switch (command.kind) {
      case "snapshot": break;
      case "add": {
        if ((!allowSteering && (command.mode === "steer" || command.appSource !== undefined))
          || queue.add(command.text, command.mode, command.appSource) === undefined) {
          return { ok: false as const, error: "invalid-input" };
        }
        break;
      }
      case "edit": queue.edit(command.id, command.text); break;
      case "remove": queue.remove(command.id); break;
      case "move": queue.move(command.id, command.direction); break;
      case "select": queue.select(command.id, command.selected); break;
      case "resume": queue.resume(); break;
    }
    return { ok: true as const, snapshot: queue.snapshot(), held: isHeld() };
  }
}
