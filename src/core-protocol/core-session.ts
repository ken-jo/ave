import { CoreProtocolError } from "./errors.js";
import { coreNotification, coreRequest, type CoreOutboundFrame, type DecodedCoreFrame } from "./framing.js";
import { acceptInitializeReply } from "./handshake.js";
import type { JsonObject, JsonValue } from "./json.js";
import type { InitializeParams } from "./messages.js";
import { CoreFrameChannel, type CoreCloseReason, type CoreTransport } from "./transport.js";
import { CORE_PROTOCOL_VERSION } from "./version.js";

function record(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface Pending {
  receive: (reply: DecodedCoreFrame) => void;
  fail: (error: Error) => void;
}

/** The private control channel for one process epoch. No reconnect or request replay. */
export class CoreSession {
  readonly #channel: CoreFrameChannel;
  readonly #pending = new Map<number, Pending>();
  #state: "new" | "starting" | "ready" | "stopping" | "closed" = "new";
  #nextId = 1;
  #waitingReady?: number;

  constructor(transport: CoreTransport, onClosed?: (reason: CoreCloseReason) => void) {
    this.#channel = new CoreFrameChannel(transport, "main");
    this.#channel.onClose(reason => {
      this.#state = "closed";
      for (const call of this.#pending.values()) {
        call.fail(new CoreProtocolError(reason.code === "closed" ? "peer-lost" : reason.code, reason.message));
      }
      onClosed?.(reason);
    });
    this.#channel.onFrame(message => {
      const id = message.kind === "notification" ? this.#waitingReady : message.frame.id;
      const pending = typeof id === "number" && this.#pending.get(id);
      if (!pending || message.kind === "request") return this.#refuse();
      try {
        pending.receive(message);
      } catch (error) {
        pending.fail(error instanceof Error ? error : new Error("Core callback failed"));
        this.#refuse();
      }
    });
  }

  #refuse(): void {
    this.close({ code: "frame-malformed", message: "Unexpected core control frame" });
  }

  #exchange<T>(id: number, frame: CoreOutboundFrame, deadlineMs: number, read: (reply: DecodedCoreFrame) => T): Promise<T> {
    return new Promise((resolve, reject) => {
      if (this.#state === "closed") throw new CoreProtocolError("channel-closed", "Core session ended");
      if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0 || deadlineMs > 0x7fff_ffff) {
        throw new CoreProtocolError("timeout", "Invalid core deadline");
      }
      const timer = setTimeout(() => this.close({ code: "timeout", message: "Core control timeout" }), deadlineMs);
      const done = () => {
        clearTimeout(timer);
        this.#pending.delete(id);
      };
      this.#pending.set(id, {
        receive: reply => {
          const result = read(reply);
          done();
          resolve(result);
        },
        fail: error => {
          done();
          reject(error);
        },
      });
      try {
        this.#channel.send(frame);
      } catch (error) {
        done();
        reject(error);
        this.close();
      }
    });
  }

  /** This stage cannot own a desktop, a boot verdict, or an instance lock. */
  async start(params: Omit<InitializeParams, "protocolVersion">): Promise<string> {
    if (this.#state !== "new" || params.host.singleInstanceLock || params.latchedBootVerdict !== null) {
      throw new CoreProtocolError("core-internal", "Control session cannot take ownership");
    }
    this.#state = "starting";
    try {
      const { deadlineMs, epoch } = params;
      const id = this.#nextId++;
      const request = coreRequest("main", id, "initialize", { ...params, protocolVersion: CORE_PROTOCOL_VERSION });
      const version = await this.#exchange(id, request, deadlineMs, reply => {
        const result = acceptInitializeReply(this.#channel, id, reply);
        if (!record(result.capabilities) || result.capabilities.lifecycle !== true ||
          result.instanceLock !== "refused:not-requested" || typeof result.coreVersion !== "string" || !result.coreVersion) {
          throw new CoreProtocolError("frame-malformed", "Unexpected core capabilities");
        }
        return result.coreVersion;
      });
      this.#waitingReady = this.#nextId++;
      await this.#exchange(this.#waitingReady, coreNotification("main", "initialized", { epoch }), deadlineMs, reply => {
        if (reply.kind !== "notification" || reply.frame.method !== "core/ready" || reply.frame.params.services !== "ready" ||
          !record(reply.frame.params.bootStatus) || reply.frame.params.bootStatus.lifecycleOnly !== true) {
          throw new CoreProtocolError("frame-malformed", "Expected core readiness");
        }
        this.#waitingReady = undefined;
        this.#state = "ready";
      });
      return version;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  async ping(deadlineMs: number): Promise<void> {
    if (this.#state !== "ready") throw new CoreProtocolError("channel-closed", "Core is not ready");
    const id = this.#nextId++;
    await this.#exchange(id, coreRequest("main", id, "core/ping", { deadlineMs }), deadlineMs, reply => {
      if (reply.kind !== "result" || reply.frame.result !== null) throw new CoreProtocolError("frame-malformed", "Invalid pong");
    });
  }

  async shutdown(deadlineMs: number): Promise<void> {
    if (this.#state !== "ready") throw new CoreProtocolError("channel-closed", "Core is not ready");
    this.#state = "stopping";
    const id = this.#nextId++;
    try {
      await this.#exchange(id, coreRequest("main", id, "core/shutdown", { deadlineMs }), deadlineMs, reply => {
        if (reply.kind !== "result" || !record(reply.frame.result) ||
          !record(reply.frame.result.receipt) || reply.frame.result.receipt.stopped !== true) {
          throw new CoreProtocolError("frame-malformed", "Missing shutdown receipt");
        }
      });
    } finally {
      this.close();
    }
  }

  close(reason: CoreCloseReason = { code: "closed", message: "Core session closed" }): void {
    this.#channel.close(reason);
  }
}
