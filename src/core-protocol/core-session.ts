import { CoreProtocolError } from "./errors.js";
import { coreNotification, coreRequest, type CoreOutboundFrame, type DecodedCoreFrame } from "./framing.js";
import { acceptInitializeReply } from "./handshake.js";
import type { JsonObject, JsonValue } from "./json.js";
import type { CoreWindowsConfigurationParams, CoreWindowsConfigurationResult, CoreWindowsLocalApiOperation, CoreWindowsQueryParams, CoreWindowsRemoteTurnOperation, InitializeParams } from "./messages.js";
import { CoreFrameChannel, type CoreCloseReason, type CoreTransport } from "./transport.js";
import { CORE_PROTOCOL_VERSION } from "./version.js";

function record(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validDigest(value: string): boolean {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function turnReceipt(reply: DecodedCoreFrame, ticket: number): number | null {
  const result = reply.kind === "result" ? reply.frame.result : undefined;
  if (record(result) && Object.keys(result).length === 1) {
    const value = result.ticket;
    if (value === null || (typeof value === "number" && Number.isInteger(value) && value > 0 &&
        value <= 0xffff_ffff && (ticket === 0 || value === ticket))) return value;
  }
  throw new CoreProtocolError("frame-malformed", "Invalid turn receipt");
}

type WindowsOperation = CoreWindowsQueryParams["operation"];

function windowsParams(operation: WindowsOperation, drive: string | undefined, deadlineMs: number): CoreWindowsQueryParams {
  if (operation === "dosDevice" && typeof drive === "string" && /^[A-Za-z]:$/u.test(drive)) {
    return { operation, drive, deadlineMs };
  }
  if ((operation === "systemDirectory" || operation === "oemCodePage") && drive === undefined) {
    return { operation, deadlineMs };
  }
  throw new CoreProtocolError("frame-malformed", "Invalid Windows query");
}

function validWindowsValue(operation: WindowsOperation, value: JsonValue): value is string | null {
  if (value === null) return operation === "dosDevice";
  if (typeof value !== "string" || !value || /[\0\r\n]/u.test(value)) return false;
  switch (operation) {
    case "dosDevice": return value.length <= 1 << 20;
    case "systemDirectory": return value.length <= 32767 && /^[A-Za-z]:\\/u.test(value);
    case "oemCodePage": return /^[1-9][0-9]{0,4}$/u.test(value) && Number(value) <= 65535;
  }
}

/** Snapshot the operation before sending. Never correlate a reply using a caller's mutable object. */
function configurationParams(params: CoreWindowsConfigurationParams): CoreWindowsConfigurationParams {
  const { operation, transaction, deadlineMs } = params;
  if (typeof transaction === "string" && /^[0-9a-f]{32}$/u.test(transaction)) {
    const fields = Object.keys(params).length;
    if (fields === 3 && (operation === "grant" || operation === "cancel" || operation === "sealTranscript")) {
      return { operation, transaction, deadlineMs };
    }
    if (fields === 4 && (operation === "prepare" || operation === "migrate" || operation === "recover" ||
      operation === "prepareUpload" || operation === "transcriptPart" || operation === "settleJournal")) {
      const { message } = params;
      if (typeof message === "string") return { operation, transaction, deadlineMs, message };
    }
  }
  throw new CoreProtocolError("frame-malformed", "Invalid Windows configuration request");
}

function configurationResult(
  reply: DecodedCoreFrame,
  operation: CoreWindowsConfigurationParams["operation"],
  transaction: string,
): CoreWindowsConfigurationResult {
  const body = reply.kind === "result" ? reply.frame.result : undefined;
  if (record(body) && body.transaction === transaction) {
    const { status, output } = body;
    const fields = Object.keys(body).length;
    if (fields === 3 && typeof output === "string" &&
      ((operation === "migrate" && status === "migrated") || (operation === "recover" && status === "recovered"))) {
      return { transaction, status, output };
    }
    if (fields === 3 && operation === "grant" && status === "C" && typeof output === "string" &&
      output.length <= 256 && (/^[^\r\n]+\n[0-9]{1,20}\n[01]$/u.test(output)
        || ["archive-linked", "archive-rolled-back", "archive-copied", "archive-unsupported"].includes(output))) {
      return { transaction, status, output };
    }
    if (fields === 2) {
      if (status === "refused" || ((operation === "prepare" || operation === "sealTranscript") && status === "ready") ||
        ((operation === "prepare" || operation === "prepareUpload" || operation === "transcriptPart") && status === "uploading") ||
        (operation === "settleJournal" && (status === "retained" || status === "retired" || status === "settling")) ||
        (operation === "cancel" && status === "cancelled")) return { transaction, status };
      if ((operation === "prepare" || operation === "grant") &&
        (status === "C" || status === "B" || status === "A" || status === "F" || status === "X")) {
        return { transaction, status };
      }
    }
  }
  throw new CoreProtocolError("frame-malformed", "Unexpected Windows configuration result");
}

interface Pending {
  receive: (reply: DecodedCoreFrame) => void;
  fail: (error: Error) => void;
}

/** The private control channel for one process epoch. No reconnect or request replay. */
export class CoreSession {
  readonly #channel: CoreFrameChannel;
  readonly #pending = new Map<number, Pending>();
  #pendingChanged?: () => void;
  #state: "new" | "starting" | "ready" | "stopping" | "closed" = "new";
  #nextId = 1;
  #waitingReady?: number;
  #windowsQuery = false;
  #windowsConfiguration = false;
  #windowsProfile = false;
  #windowsLocalApi = false;
  #windowsRemoteTurn = false;
  #windowsTurn = false;
  #sessionControl = false;
  #sessionPolicy = false;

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
      const expire = () => this.close({ code: "timeout", message: "Core control timeout" });
      const timer = setTimeout(expire, deadlineMs);
      const done = () => {
        clearTimeout(timer);
        if (this.#pending.delete(id) && !this.#pending.size) this.#pendingChanged?.();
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
      if (this.#pending.size === 1) this.#pendingChanged?.();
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
    const control = params.sessionControl;
    if (control !== undefined && control !== true) {
      throw new CoreProtocolError("frame-malformed", "Invalid session control request");
    }
    const root = params.windowsConfigurationRoot;
    if (root !== undefined && (typeof root !== "string" || !root || root.length > 32767 * 4 || root.length % 4 !== 0 ||
      !/^[0-9a-f]+$/u.test(root))) {
      throw new CoreProtocolError("frame-malformed", "Invalid Windows configuration root");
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
        const configuration = result.capabilities.windowsConfiguration;
        if (configuration !== undefined && typeof configuration !== "boolean" || (configuration === true) !== (root !== undefined)) {
          throw new CoreProtocolError("frame-malformed", "Unexpected Windows configuration capability");
        }
        const offered = result.capabilities.sessionControl;
        if (offered !== undefined && typeof offered !== "boolean" || (offered === true) !== (control === true)) {
          throw new CoreProtocolError("frame-malformed", "Unexpected session control capability");
        }
        const policy = result.capabilities.sessionPolicy;
        if (policy !== undefined && (policy !== true || offered !== true)) {
          throw new CoreProtocolError("frame-malformed", "Unexpected session policy capability");
        }
        this.#sessionControl = offered === true;
        this.#sessionPolicy = policy === true;
        this.#windowsQuery = result.capabilities.windowsQuery === true;
        this.#windowsConfiguration = configuration === true;
        this.#windowsProfile = this.#windowsConfiguration && result.capabilities.windowsProfile === true;
        this.#windowsLocalApi = this.#windowsProfile && result.capabilities.windowsLocalApi === true;
        this.#windowsRemoteTurn = this.#windowsProfile && result.capabilities.windowsRemoteTurn === true;
        this.#windowsTurn = this.#windowsProfile && result.capabilities.windowsTurn === true;
        return result.coreVersion;
      });
      const lifecycleOnly = !this.#windowsQuery && !this.#windowsConfiguration && !this.#sessionControl;
      this.#waitingReady = this.#nextId++;
      await this.#exchange(this.#waitingReady, coreNotification("main", "initialized", { epoch }), deadlineMs, reply => {
        if (reply.kind !== "notification" || reply.frame.method !== "core/ready" || reply.frame.params.services !== "ready" ||
          !record(reply.frame.params.bootStatus) || reply.frame.params.bootStatus.lifecycleOnly !== lifecycleOnly) {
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

  async windowsQuery(operation: WindowsOperation, drive: string | undefined, deadlineMs: number): Promise<string | null> {
    if (this.#state !== "ready") throw new CoreProtocolError("channel-closed", "Core is not ready");
    if (!this.#windowsQuery) throw new CoreProtocolError("method-unknown", "Core does not provide Windows queries");
    const params = windowsParams(operation, drive, deadlineMs);
    const id = this.#nextId++;
    const result = await this.#exchange(id, coreRequest("main", id, "core/windowsQuery", params), deadlineMs, reply => {
      const body = reply.kind === "result" ? reply.frame.result : undefined;
      if (record(body) && Object.keys(body).length === 2) {
        if (body.ok === false && body.value === null) return undefined;
        if (body.ok === true && validWindowsValue(operation, body.value)) return body.value;
      }
      throw new CoreProtocolError("frame-malformed", "Invalid Windows query result");
    });
    // An OS error belongs to this request. Only a malformed reply poisons the channel.
    if (result === undefined) throw new CoreProtocolError("core-internal", "Windows query failed");
    return result;
  }

  async windowsProfile(operation: "reserve" | "resume" | "confirm", deadlineMs: number): Promise<void> {
    if (!this.#windowsProfile || this.#state !== "ready") throw new CoreProtocolError("channel-closed", "Profile owner unavailable");
    const id = this.#nextId++;
    const status = await this.#exchange(id, coreRequest("main", id, "core/windowsProfile", { operation, deadlineMs }), deadlineMs, reply => {
      const result = reply.kind === "result" ? reply.frame.result : undefined;
      if (record(result) && Object.keys(result).length === 1 &&
        (result.status === "refused" || result.status === (operation === "confirm" ? "held" : "reserved"))) return result.status;
      throw new CoreProtocolError("frame-malformed", "Invalid profile lock reply");
    });
    if (status === "refused") throw new CoreProtocolError("core-internal", "Profile lock refused");
  }

  windowsTurn(sessionId: string, ticket: number, deadlineMs: number): Promise<number> {
    return this.#turn("core/windowsTurn", sessionId, ticket, deadlineMs);
  }

  sessionTurn(sessionId: string, ticket: number, deadlineMs: number): Promise<number> {
    return this.#turn("core/sessionTurn", sessionId, ticket, deadlineMs);
  }

  async #turn(method: "core/windowsTurn" | "core/sessionTurn", sessionId: string, ticket: number, deadlineMs: number): Promise<number> {
    const enabled = method === "core/sessionTurn" ? this.#sessionControl : this.#windowsTurn;
    if (!enabled || this.#state !== "ready") throw new CoreProtocolError("channel-closed", "Turn owner unavailable");
    if (typeof sessionId !== "string" || !sessionId || sessionId.length > 249 ||
        !Number.isInteger(ticket) || ticket < 0 || ticket > 0xffff_ffff) {
      throw new CoreProtocolError("frame-malformed", "Invalid turn request");
    }
    const id = this.#nextId++;
    const issued = await this.#exchange(id, coreRequest("main", id, method, { sessionId, ticket, deadlineMs }),
      deadlineMs, reply => turnReceipt(reply, ticket));
    if (issued === null) throw new CoreProtocolError("core-internal", "Turn ownership refused");
    return issued;
  }

  windowsLocalApi(operation: CoreWindowsLocalApiOperation, digest: string, deadlineMs: number): Promise<boolean> {
    return this.#localApi("core/windowsLocalApi", operation, digest, deadlineMs);
  }

  sessionLocalApi(operation: CoreWindowsLocalApiOperation, digest: string, deadlineMs: number): Promise<boolean> {
    return this.#localApi("core/sessionLocalApi", operation, digest, deadlineMs);
  }

  async #localApi(method: "core/windowsLocalApi" | "core/sessionLocalApi", operation: CoreWindowsLocalApiOperation, digest: string, deadlineMs: number): Promise<boolean> {
    const enabled = method === "core/sessionLocalApi" ? this.#sessionControl : this.#windowsLocalApi;
    if (!enabled || this.#state !== "ready") throw new CoreProtocolError("channel-closed", "Local API owner unavailable");
    if ((operation !== "open" && operation !== "check" && operation !== "close") ||
        !validDigest(digest)) {
      throw new CoreProtocolError("frame-malformed", "Invalid local API request");
    }
    const id = this.#nextId++;
    return this.#exchange(id, coreRequest("main", id, method, { operation, digest, deadlineMs }), deadlineMs, reply => {
      const result = reply.kind === "result" ? reply.frame.result : undefined;
      if (record(result) && Object.keys(result).length === 1 && typeof result.accepted === "boolean") return result.accepted;
      throw new CoreProtocolError("frame-malformed", "Invalid local API receipt");
    });
  }

  windowsRemoteTurn(operation: CoreWindowsRemoteTurnOperation, binding: string, ticket: number, deadlineMs: number): Promise<number | null> {
    return this.#remoteTurn("core/windowsRemoteTurn", operation, binding, ticket, deadlineMs);
  }

  sessionRemoteTurn(operation: CoreWindowsRemoteTurnOperation, binding: string, ticket: number, deadlineMs: number): Promise<number | null> {
    return this.#remoteTurn("core/sessionRemoteTurn", operation, binding, ticket, deadlineMs);
  }

  async #remoteTurn(method: "core/windowsRemoteTurn" | "core/sessionRemoteTurn", operation: CoreWindowsRemoteTurnOperation,
    binding: string, ticket: number, deadlineMs: number): Promise<number | null> {
    const enabled = method === "core/sessionRemoteTurn" ? this.#sessionControl : this.#windowsRemoteTurn;
    if (!enabled || this.#state !== "ready") throw new CoreProtocolError("channel-closed", "Remote turn owner unavailable");
    if ((operation !== "register" && operation !== "cancel" && operation !== "finish") ||
        !validDigest(binding) || !Number.isInteger(ticket) || ticket > 0xffff_ffff ||
        (operation === "register" ? ticket !== 0 : ticket <= 0)) {
      throw new CoreProtocolError("frame-malformed", "Invalid remote turn request");
    }
    const id = this.#nextId++;
    return this.#exchange(id, coreRequest("main", id, method, { operation, binding, ticket, deadlineMs }),
      deadlineMs, reply => turnReceipt(reply, ticket));
  }

  windowsSessionSearch(request: string, deadlineMs: number): Promise<string> {
    return this.#indexRequest("core/windowsSessionSearch", request, deadlineMs);
  }

  windowsSessionIndex(request: string, deadlineMs: number): Promise<string> {
    return this.#indexRequest("core/windowsSessionIndex", request, deadlineMs);
  }

  async #indexRequest(method: "core/windowsSessionSearch" | "core/windowsSessionIndex", request: string, deadlineMs: number): Promise<string> {
    const write = method === "core/windowsSessionIndex";
    const maxInput = write ? 3 * 1024 * 1024 : 65536;
    const maxOutput = write ? 64 : 6 * 1024 * 1024;
    if (!this.#windowsProfile || this.#state !== "ready") throw new CoreProtocolError("channel-closed", "Search owner unavailable");
    if (typeof request !== "string" || !request || request.length > maxInput || new TextEncoder().encode(request).length > maxInput) {
      throw new CoreProtocolError("frame-malformed", "Invalid session search");
    }
    const id = this.#nextId++;
    return this.#exchange(id, coreRequest("main", id, method, { request, deadlineMs }), deadlineMs, reply => {
      const body = reply.kind === "result" ? reply.frame.result : undefined;
      if (record(body) && Object.keys(body).length === 1 && typeof body.response === "string" && body.response &&
          body.response.length <= maxOutput && new TextEncoder().encode(body.response).length <= maxOutput) return body.response;
      throw new CoreProtocolError("frame-malformed", "Invalid session search reply");
    });
  }

  windowsPolicy(evidence: string, deadlineMs: number): Promise<string> {
    return this.#policy("core/windowsPolicy", evidence, deadlineMs);
  }

  sessionPolicy(evidence: string, deadlineMs: number): Promise<string> {
    return this.#policy("core/sessionPolicy", evidence, deadlineMs);
  }

  async #policy(method: "core/windowsPolicy" | "core/sessionPolicy", evidence: string, deadlineMs: number): Promise<string> {
    const enabled = method === "core/sessionPolicy" ? this.#sessionControl && this.#sessionPolicy : this.#windowsProfile;
    if (!enabled || this.#state !== "ready") throw new CoreProtocolError("channel-closed", "Policy owner unavailable");
    if (typeof evidence !== "string" || !evidence || evidence.length > 2048 || new TextEncoder().encode(evidence).length > 2048) {
      throw new CoreProtocolError("frame-malformed", "Invalid policy evidence");
    }
    let facts: JsonValue;
    try { facts = JSON.parse(evidence); } catch { throw new CoreProtocolError("frame-malformed", "Invalid policy request"); }
    if (!record(facts) || ("projections" in facts && typeof facts.projections !== "boolean")) {
      throw new CoreProtocolError("frame-malformed", "Invalid policy projections");
    }
    const expected = facts.projections ? 5 : 1;
    const id = this.#nextId++;
    return this.#exchange(id, coreRequest("main", id, method, { evidence, deadlineMs }), deadlineMs, reply => {
      const result = reply.kind === "result" ? reply.frame.result : undefined;
      if (record(result) && Object.keys(result).length === 1 && typeof result.decision === "string" && result.decision.length <= 324) {
        if (result.decision === "invalid-evidence") return result.decision;
        const codes = result.decision.split(",");
        if (codes.length === expected && codes.every(code => /^[a-z][a-z0-9-]{0,63}$/u.test(code))) return result.decision;
      }
      throw new CoreProtocolError("frame-malformed", "Invalid policy result");
    });
  }

  async windowsConfiguration(request: CoreWindowsConfigurationParams): Promise<CoreWindowsConfigurationResult> {
    if (this.#state !== "ready") throw new CoreProtocolError("channel-closed", "Core is not ready");
    if (!this.#windowsConfiguration) throw new CoreProtocolError("method-unknown", "Core does not own Windows configuration");
    const params = configurationParams(request);
    const { operation, transaction, deadlineMs } = params;
    const id = this.#nextId++;
    const frame = coreRequest("main", id, "core/windowsConfiguration", params);
    // The grant must reach the transport before the caller can release its authorization scope.
    return this.#exchange(id, frame, deadlineMs, reply => configurationResult(reply, operation, transaction));
  }

  /** Only the host owns storage in this negotiated mode. An empty request
   * queue alone would not exclude a staged upload or pending cleanup. */
  get sessionControlOnly(): boolean {
    return this.#state === "ready" && this.#sessionControl && !this.#windowsConfiguration && !this.#windowsQuery;
  }

  /** Charge overlapping calls once, including those outstanding at quit.
   * Do not charge host-only work (e.g. saving a checkpoint) between calls.
   * The caller spends the remainder on the final receipt and process exit. */
  limitControlWait(deadlineMs: number): () => number {
    if (!this.sessionControlOnly || this.#pendingChanged) throw new Error("Cannot limit this session");
    let remaining = deadlineMs;
    let started = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pause = () => {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      remaining -= performance.now() - started;
    };
    this.#pendingChanged = () => {
      if (!this.#pending.size) return pause();
      started = performance.now();
      timer = setTimeout(() => this.close({ code: "timeout", message: "Core shutdown timeout" }), remaining);
    };
    this.#pendingChanged();
    return () => {
      this.#pendingChanged = undefined;
      pause();
      return Math.max(1, Math.ceil(remaining));
    };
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
