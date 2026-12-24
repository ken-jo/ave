/** Both sides of the person's own computers, as the settings page and the listener use them. */
import { createHostSecretStore } from "../lib/host-secret-store.js";
import { createLogger } from "../lib/logger.js";
import { A2ATaskState, isA2ATerminalTaskState } from "../shared/a2a.js";
import type { SecretEncryption } from "../data/secret-document-store.js";
import type { RemoteEnvironmentIngress } from "../api/tailnet-remote-environment.js";
import type { OwnComputerOpened, OwnComputersSnapshot } from "../shared/own-computers.js";
import { onWorkspaceRootRemoved } from "../permissions/permission-settings-store.js";
import { registeredWorkspaceRoots } from "../permissions/workspace-authorized-roots.js";
import { createOwnComputerJobAgent } from "./own-computer-job-agent.js";
import { openGivenWork, type GivenWork } from "./own-computer-given-work.js";
import { createOwnComputerJobClient } from "./own-computer-job-client.js";
import { openOwnComputerJobs, type JobRunner, type OwnComputerJobs } from "./own-computer-jobs.js";
import { createTailscaleWay, type AnswerPaired } from "./own-computer-tailscale-way.js";
import { sendToOwnComputer } from "./own-computer-client.js";
import { createOwnComputerAddress } from "./own-computer-address.js";
import { readOwnComputers } from "./own-computer-list.js";
import { createOwnComputerReceiver, type OwnComputerReceiver } from "./own-computer-receiver.js";
import { openOwnComputerRecords } from "./own-computer-records.js";
import { createOwnComputerSender, type OwnComputerSender } from "./own-computer-sender.js";
import { createOwnComputerTunnel, type OwnComputerTunnel, type OwnComputerTunnelHost } from "./own-computer-tunnel.js";
import { createRemoteEnvironmentAdmission } from "./remote-environment-admission.js";
import { openWorkPermissions, type WorkPermissions } from "./work-permissions.js";
import type { TailnetPairedSharingRuntime } from "./tailnet-paired-sharing-runtime.js";

const log = createLogger("own-computers");
const CHECK_AGAIN_MS = 15_000;

interface RemoteEnvironmentViews {
  open(pairingId: string): Promise<OwnComputerOpened>;
  /** Closes the views of computers that are no longer paired. */
  keep(pairingIds: readonly string[]): void;
}

export interface OwnComputers {
  readonly receiver: OwnComputerReceiver;
  /** Null where no tunnel can be started. */
  readonly tunnel: OwnComputerTunnel | null;
  snapshot(): Promise<OwnComputersSnapshot>;
  ask(nodeId: string): void;
  cancel(): void;
  /** Who may hand work to this computer; a decision apart from the pairing. */
  readonly work: WorkPermissions;
  /** Answers what a paired computer asks about jobs. */
  readonly answerJobs: AnswerPaired;
  /** Shows other computers here. */
  readonly views?: RemoteEnvironmentViews;
  /** Lets paired computers open this one as a work environment; absent while nothing answers them. */
  readonly remoteEnvironment?: RemoteEnvironmentIngress;
  /** Jobs this computer handed over, and to whom it can. */
  readonly given: GivenWork;
  /** Stop a job another computer handed over. */
  stopJob(id: string): Promise<boolean>;
  /** Put back the files such a job changed. */
  undoJob: OwnComputerJobs["undo"];
  /** Either direction: ids are unique across both lists. */
  cut(id: string): Promise<boolean>;
  /** Ave is quitting: no further job starts, and none is asked about. */
  close(): void;
  subscribe(listener: () => void): () => void;
}

export async function createOwnComputers({ authorizer, encryption, jobRunner, keepConversation, tunnelHost, answerEnvironment, createViews }: {
  readonly authorizer: TailnetPairedSharingRuntime["authorizer"];
  readonly encryption: SecretEncryption;
  readonly jobRunner: () => JobRunner | undefined;
  readonly keepConversation: (id: string, title: string) => Promise<void>;
  readonly tunnelHost?: OwnComputerTunnelHost;
  /** Both absent: no computer opens another one. */
  readonly answerEnvironment?: RemoteEnvironmentIngress["answer"];
  readonly createViews?: (sender: Pick<OwnComputerSender, "open">) => RemoteEnvironmentViews;
}): Promise<OwnComputers> {
  const records = await openOwnComputerRecords();
  const receiver = createOwnComputerReceiver({
    records,
    computers: readOwnComputers,
    offersEnvironment: answerEnvironment !== undefined,
    ownerActorId: () => {
      const login = authorizer.currentOwnerLogin();
      return login === null ? null : authorizer.actorIdFor(login);
    },
  });
  const secrets = await createHostSecretStore(encryption);
  const sender = createOwnComputerSender({ records, computers: readOwnComputers, secrets, send: sendToOwnComputer });
  authorizer.subscribe(receiver.prune);
  let checkedAt = 0;

  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of [...listeners]) listener(); };
  records.subscribe(changed);
  const work = await openWorkPermissions({
    connectedName: ({ computerId }) => receiver.pairedName(computerId),
    folderPaths: () => registeredWorkspaceRoots().filter(({ isDefault }) => !isDefault).map(({ path }) => path),
  });
  const tunnelListeners = new Set<() => void>();
  /** Work must end with its permission, so one listener that fails does not keep the next from hearing it. */
  const tunnelChanged = () => {
    for (const listener of tunnelListeners) {
      try { listener(); }
      catch (err) { log.error({ err }, "a listener failed after a computer's permission changed"); }
    }
  };
  const tunnel = tunnelHost === undefined ? null : createOwnComputerTunnel({ host: tunnelHost, secrets, folders: work.projects, changed: tunnelChanged });
  if (tunnel !== null) onWorkspaceRootRemoved(tunnelChanged);
  const tunnelSource = tunnel && { peer: tunnel.peer, subscribe(listener: () => void) { tunnelListeners.add(listener); } };
  const jobs = await openOwnComputerJobs({ runner: jobRunner, ways: tunnelSource ? [work, tunnelSource] : [work], changed });
  tunnelSource?.subscribe(changed);
  // Over the tunnel the pairing is the permission, so giving one up ends both.
  tunnel?.way.receive(createOwnComputerJobAgent(jobs, tunnel.way.address, async (id) => tunnel.cut(id)));
  work.subscribe(changed);
  records.subscribe(work.refresh);
  const ownAddress = createOwnComputerAddress(readOwnComputers);
  void ownAddress.read();
  const way = createTailscaleWay({ access: sender.access, address: ownAddress.known, permitted: work.peer });
  way.receive(createOwnComputerJobAgent(jobs, way.address, work.end));
  const given = await openGivenWork({ client: createOwnComputerJobClient(way), computers: () => records.current().outgoing, keepConversation, changed });
  records.subscribe(given.refresh);
  given.refresh();
  work.refresh();
  jobs.refresh();
  const admission = createRemoteEnvironmentAdmission({ receiver });
  records.subscribe(admission.refresh);
  const views = createViews?.(sender);
  records.subscribe(() => views?.keep(records.current().outgoing.map(({ id }) => id)));

  return {
    receiver,
    tunnel,
    work,
    answerJobs: way.answer,
    given,
    stopJob: async (id) => await jobs.stop(id, "here") !== "unknown",
    undoJob: jobs.undo,
    ...(views ? { views } : {}),
    ...(answerEnvironment ? { remoteEnvironment: {
        admission, origin: ownAddress.known, answer: answerEnvironment,
        async ticket(id: string) {
          if (!receiver.mayOpenEnvironment(id)) return { ok: false, error: "needs-consent" };
          return await ownAddress.read() === null ? { ok: false, error: "unavailable" } : { ok: true, ticket: admission.ticket(id) };
        },
      } } : {}),
    async snapshot() {
      await authorizer.probeOwnerIdentity();
      receiver.prune();
      const list = await readOwnComputers();
      if (Date.now() - checkedAt >= CHECK_AGAIN_MS) {
        checkedAt = Date.now();
        void sender.check().then(given.check).catch((err: unknown) => log.warn({ err }, "own computers could not be asked"));
      }
      const { incoming, outgoing } = records.current();
      const online = (nodeId?: string) => list?.others.find((computer) => computer.nodeId === nodeId);
      const stateOf = (id: string) => online(outgoing.find((computer) => computer.id === id)?.nodeId)?.online || sender.state(id) === "ended" ? sender.state(id) : "offline";
      const asking = sender.pairing();
      const request = receiver.waiting();
      return {
        available: list?.others.map(({ nodeId, name, online }) => ({ nodeId, name, online, paired: outgoing.some((computer) => computer.nodeId === nodeId) })) ?? null,
        outgoing: outgoing.map(({ id, nodeId, name }) => {
          const now = online(nodeId);
          return { id, name: now?.name ?? name, state: stateOf(id), origin: now?.online ? now.origin : null };
        }),
        incoming: incoming.map(({ id, name, lastUsedAt }) => ({
          id, name, lastUsedAt,
        })),
        work: work.current().map(({ computerId }) => ({ computerId, folders: work.peer(computerId)?.folders.map(({ name }) => name) ?? [] })),
        jobs: jobs.all().filter(({ state, undoable }) => !isA2ATerminalTaskState(state) || undoable).map(({ id, computerId, computer, folder, title, state, undoable }) => ({
          id, computerId, computer, folder, title, undoable: undoable ?? 0,
          state: isA2ATerminalTaskState(state) ? "over" : state === A2ATaskState.WORKING ? "running" : "waiting",
        })),
        workers: given.workers().map(({ computerId, name, folders }) => ({ computerId, name, folders, state: stateOf(computerId) })),
        projects: work.projects(),
        canOpen: views !== undefined,
        environmentRequest: receiver.environmentRequest(),
        asking: asking && { name: asking.name, digits: asking.digits, failure: asking.failure },
        request,
      };
    },
    ask: (nodeId) => { void sender.start(nodeId); },
    cancel: sender.cancel,
    cut: async (id) => await receiver.cut(id, "here") || await sender.cut(id),
    close() {
      jobs.close();
      given.dispose();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
