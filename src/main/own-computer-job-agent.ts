/** A2A 1.0 in front of the jobs: one agent per released folder, over whatever way the request came. */
import { A2A_JSONRPC_VERSION, A2A_PROTOCOL_VERSION, A2AHostJsonRpcErrorDefinition, A2AJsonRpcErrorDefinition, A2AJsonRpcMethod, A2A_ERROR_INFO_DOMAIN, A2A_ERROR_INFO_TYPE, A2A_HOST_ERROR_INFO_DOMAIN, StandardJsonRpcErrorDefinition, type A2AAgentCard, type A2AErrorDefinition, type A2AHostErrorDefinition } from "../shared/a2a-wire.js";
import { A2ARole, A2ATaskState, type A2ATask } from "../shared/a2a.js";
import { getAveAppVersion } from "../shared/app-version.js";
import { isSafeStructuralId } from "../shared/dlp-safe-id.js";
import { isRecord } from "../shared/is-record.js";
import type { OwnComputerJob, OwnComputerJobs } from "./own-computer-jobs.js";
import { WORK_NOT_PERMITTED, type AnswerPeer } from "./own-computer-way.js";

const PATH = /^\/a2a\/([a-f0-9]{24})(\/\.well-known\/agent-card\.json)?$/;

function cardOf(folder: { readonly id: string; readonly name: string }, origin: string): A2AAgentCard {
  return {
    name: folder.name, description: "Works in this folder.", version: getAveAppVersion(),
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
    defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
    skills: [{ id: "work", name: "Work", description: "Does the work described in the message.", tags: ["work"] }],
    securitySchemes: { pairing: { httpAuthSecurityScheme: { scheme: "bearer" } } }, securityRequirements: [{ schemes: { pairing: { list: [] } } }],
    supportedInterfaces: [{ url: `${origin}/a2a/${folder.id}`, protocolBinding: "JSONRPC", protocolVersion: A2A_PROTOCOL_VERSION }],
  };
}

function taskOf(job: OwnComputerJob): A2ATask {
  const artifacts = [
    ...(job.result ? [{ artifactId: "result", name: "result", parts: [{ text: job.result }] as [{ text: string }] }] : []),
    ...job.refused.slice(0, 1).map((first) => ({ artifactId: "refused", name: "refused", parts: [{ text: first }, ...job.refused.slice(1).map((text) => ({ text }))] as [{ text: string }, ...{ text: string }[]] })),
  ];
  return {
    id: job.id, contextId: job.id,
    status: {
      state: job.state, timestamp: new Date(job.updatedAt).toISOString(),
      ...(job.note ? { message: { messageId: `${job.id}-status`, taskId: job.id, contextId: job.id, role: A2ARole.AGENT, parts: [{ text: job.note }] } } : {}),
    },
    ...(artifacts.length > 0 ? { artifacts } : {}),
  };
}

/** The job's text, or null when the message is anything but one new message of plain text. */
function newJob(params: Record<string, unknown>): { readonly messageId: string; readonly text: string } | null {
  const { message } = params;
  if (!isRecord(message) || message.role !== A2ARole.USER || message.taskId !== undefined || !Array.isArray(message.parts)) return null;
  const { messageId } = message;
  const texts = message.parts.map((part: unknown) => isRecord(part) && typeof part.text === "string" && Object.keys(part).length === 1 ? part.text : null);
  const text = texts.join("\n");
  return isSafeStructuralId(messageId) && !texts.includes(null) && text.trim() ? { messageId, text } : null;
}

type Failure = A2AErrorDefinition | A2AHostErrorDefinition | (typeof StandardJsonRpcErrorDefinition)[keyof typeof StandardJsonRpcErrorDefinition];

export function createOwnComputerJobAgent(jobs: OwnComputerJobs, address: () => string | null, endPermission: (computerId: string) => Promise<unknown>): AnswerPeer {
  const answer: AnswerPeer = async (peer, { method, path, body }) => {
    // Before there is an agent to talk to: which there are, and that the sender wants none of them any more.
    if (path === "/a2a/") {
      if (method === "GET") return { status: 200, body: { ok: true, folders: peer.folders.map(({ id, name }) => ({ id, name })) } };
      if (!isRecord(body) || body.leave !== true) return { status: 400, body: { ok: false, error: "bad-request" } };
      await endPermission(peer.id);
      return { status: 200, body: { ok: true } };
    }
    const [, folderId, card] = PATH.exec(path) ?? [];
    const folder = peer.folders.find(({ id }) => id === folderId);
    if (!folder) return { status: 404, body: { ok: false, error: "folder-not-released" } };
    if (card) {
      const origin = address();
      if (method !== "GET" || origin === null) return { status: method === "GET" ? 503 : 405, body: { ok: false, error: "unavailable" } };
      return { status: 200, body: cardOf(folder, origin) };
    }
    if (method !== "POST") return { status: 405, body: { ok: false, error: "method-not-allowed" } };

    const id = isRecord(body) && (typeof body.id === "string" || typeof body.id === "number") ? body.id : null;
    const succeed = (result: unknown) => ({ status: 200, body: { jsonrpc: A2A_JSONRPC_VERSION, id, result } });
    const fail = (failure: Failure) => ({ status: 200, body: { jsonrpc: A2A_JSONRPC_VERSION, id, error: {
      code: failure.code, message: failure.message,
      ...("reason" in failure ? { data: [{ "@type": A2A_ERROR_INFO_TYPE, reason: failure.reason, domain: failure === A2AHostJsonRpcErrorDefinition.OPERATION_REJECTED ? A2A_HOST_ERROR_INFO_DOMAIN : A2A_ERROR_INFO_DOMAIN }] } : {}),
    } } });
    if (!isRecord(body) || body.jsonrpc !== A2A_JSONRPC_VERSION || id === null || typeof body.method !== "string") return fail(StandardJsonRpcErrorDefinition.INVALID_REQUEST);
    const params = isRecord(body.params) ? body.params : {};
    const own = () => jobs.list(peer.id, folder.id);
    const named = () => own().find((job) => job.id === params.id);
    switch (body.method) {
      case A2AJsonRpcMethod.SEND_MESSAGE: {
        const asked = newJob(params);
        if (!asked) return fail(StandardJsonRpcErrorDefinition.INVALID_PARAMS);
        const job = await jobs.start(peer, folder.id, asked.messageId, asked.text);
        if (job === "busy") return fail(A2AHostJsonRpcErrorDefinition.OPERATION_REJECTED);
        // The same message for another folder is a mistake of the sender, not a second job.
        return job.folderId === folder.id ? succeed({ task: taskOf(job) }) : fail(StandardJsonRpcErrorDefinition.INVALID_PARAMS);
      }
      case A2AJsonRpcMethod.GET_TASK: {
        const job = named();
        return job ? succeed(taskOf(job)) : fail(A2AJsonRpcErrorDefinition.TASK_NOT_FOUND);
      }
      case A2AJsonRpcMethod.LIST_TASKS: {
        // Without results: one page of them would not fit into one message.
        const tasks = own().map((job) => taskOf({ ...job, result: undefined, refused: [], ...(job.state === A2ATaskState.FAILED ? { note: undefined } : {}) }));
        return succeed({ tasks, nextPageToken: "", pageSize: tasks.length, totalSize: tasks.length });
      }
      case A2AJsonRpcMethod.CANCEL_TASK: {
        const job = named();
        if (!job) return fail(A2AJsonRpcErrorDefinition.TASK_NOT_FOUND);
        if (await jobs.stop(job.id, "there") !== "stopped") return fail(A2AJsonRpcErrorDefinition.TASK_NOT_CANCELABLE);
        return succeed(taskOf(named() ?? job));
      }
      case A2AJsonRpcMethod.SEND_STREAMING_MESSAGE:
      case A2AJsonRpcMethod.SUBSCRIBE_TO_TASK:
      case A2AJsonRpcMethod.GET_EXTENDED_AGENT_CARD: return fail(A2AJsonRpcErrorDefinition.UNSUPPORTED_OPERATION);
      default: return fail(StandardJsonRpcErrorDefinition.METHOD_NOT_FOUND);
    }
  };
  // Asked again before the answer goes back: the permission can end while a job is being saved.
  return async (peer, request) => {
    if (!peer.isCurrent()) return WORK_NOT_PERMITTED;
    const answered = await answer(peer, request);
    return peer.isCurrent() ? answered : WORK_NOT_PERMITTED;
  };
}
