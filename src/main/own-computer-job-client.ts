/** Hands a job to a paired computer and asks how it is going, in A2A 1.0. */
import { randomUUID } from "node:crypto";
import { A2A_JSONRPC_VERSION, A2AJsonRpcErrorDefinition, A2AJsonRpcMethod } from "../shared/a2a-wire.js";
import { A2ARole, A2ATaskState, isA2ATaskState } from "../shared/a2a.js";
import { isRecord } from "../shared/is-record.js";
import type { SentJob, SentJobAnswer, WorkFolder } from "../shared/own-computers.js";
import type { ComputerWay } from "./own-computer-way.js";

const MAX_TEXT_BYTES = 48 * 1024;
const PHASES: Partial<Record<A2ATaskState, SentJob["phase"]>> = {
  [A2ATaskState.SUBMITTED]: "waiting", [A2ATaskState.WORKING]: "running", [A2ATaskState.COMPLETED]: "done",
  [A2ATaskState.FAILED]: "failed", [A2ATaskState.CANCELED]: "stopped",
};

const textsOf = (parts: unknown): string[] =>
  Array.isArray(parts) ? parts.flatMap((part: unknown) => isRecord(part) && typeof part.text === "string" ? part.text : []) : [];

function jobFrom(task: unknown): SentJob | null {
  if (!isRecord(task) || typeof task.id !== "string" || !isRecord(task.status) || !isA2ATaskState(task.status.state)) return null;
  const phase = PHASES[task.status.state];
  if (!phase) return null;
  const artifact = (id: string) => textsOf((Array.isArray(task.artifacts) ? task.artifacts : []).filter(isRecord).find(({ artifactId }) => artifactId === id)?.parts);
  const [note = null] = textsOf(isRecord(task.status.message) ? task.status.message.parts : undefined);
  return { id: task.id, phase, note, refused: artifact("refused"), result: artifact("result").join("\n") || null };
}

export interface OwnComputerJobClient {
  /** The folders this computer may hand work to there. Null: no answer. */
  folders(computerId: string): Promise<readonly WorkFolder[] | "not-permitted" | null>;
  /** Give the permission up. False: not reached. */
  leave(computerId: string): Promise<boolean>;
  /** Safe to repeat with the same `messageId`: the other computer starts it once. */
  send(computerId: string, folderId: string, messageId: string, text: string): Promise<SentJobAnswer>;
  read(computerId: string, folderId: string, jobId: string): Promise<SentJobAnswer>;
  stop(computerId: string, folderId: string, jobId: string): Promise<SentJobAnswer>;
}

export function createOwnComputerJobClient(way: Pick<ComputerWay, "send">): OwnComputerJobClient {
  const call = async (computerId: string, folderId: string, method: A2AJsonRpcMethod, params: object): Promise<SentJobAnswer> => {
    const answer = await way.send(computerId, { method: "POST", path: `/a2a/${folderId}`, body: { jsonrpc: A2A_JSONRPC_VERSION, id: randomUUID(), method, params } });
    if (answer === null) return { ok: false, error: "no-answer" };
    if (answer.status === 403) return { ok: false, error: "not-permitted" };
    if (answer.status === 401 || answer.status === 404) return { ok: false, error: answer.status === 401 ? "not-paired" : "folder-gone" };
    if (answer.status !== 200 || !isRecord(answer.body)) return { ok: false, error: "refused" };
    const { result, error } = answer.body;
    if (isRecord(error)) {
      if (error.code === A2AJsonRpcErrorDefinition.TASK_NOT_FOUND.code) return { ok: false, error: "job-gone" };
      // Over already: what it came to is the answer.
      if (error.code === A2AJsonRpcErrorDefinition.TASK_NOT_CANCELABLE.code) return call(computerId, folderId, A2AJsonRpcMethod.GET_TASK, params);
      return { ok: false, error: "refused" };
    }
    const job = jobFrom(isRecord(result) && "task" in result ? result.task : result);
    return job ? { ok: true, job } : { ok: false, error: "refused" };
  };
  const isFolder = (value: unknown): value is WorkFolder => isRecord(value) && typeof value.id === "string" && typeof value.name === "string";
  return {
    async folders(computerId) {
      const answer = await way.send(computerId, { method: "GET", path: "/a2a/" });
      if (answer?.status === 401 || answer?.status === 403) return "not-permitted";
      const folders = answer?.status === 200 && isRecord(answer.body) && Array.isArray(answer.body.folders) ? answer.body.folders : null;
      return folders?.every(isFolder) ? folders.map(({ id, name }) => ({ id, name })) : null;
    },
    async leave(computerId) {
      const answer = await way.send(computerId, { method: "POST", path: "/a2a/", body: { leave: true } });
      return answer !== null && [200, 401, 403].includes(answer.status);
    },
    send: async (computerId, folderId, messageId, text) => Buffer.byteLength(JSON.stringify(text)) > MAX_TEXT_BYTES ? { ok: false, error: "too-long" }
      : call(computerId, folderId, A2AJsonRpcMethod.SEND_MESSAGE, {
        message: { messageId, role: A2ARole.USER, parts: [{ text }] }, configuration: { returnImmediately: true },
      }),
    read: (computerId, folderId, id) => call(computerId, folderId, A2AJsonRpcMethod.GET_TASK, { id }),
    stop: (computerId, folderId, id) => call(computerId, folderId, A2AJsonRpcMethod.CANCEL_TASK, { id }),
  };
}
