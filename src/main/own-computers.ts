/** Both sides of the person's own computers, as the settings page and the listener use them. */
import { createHostSecretStore } from "../lib/host-secret-store.js";
import type { SecretEncryption } from "../data/secret-document-store.js";
import type { RemoteEnvironmentIngress } from "../api/tailnet-remote-environment.js";
import type { OwnComputerOpened, OwnComputersSnapshot } from "../shared/own-computers.js";
import { registeredWorkspaceRoots } from "../permissions/workspace-authorized-roots.js";
import { createOwnComputerJobAgent } from "./own-computer-job-agent.js";
import { createOwnComputerJobClient, type OwnComputerJobClient } from "./own-computer-job-client.js";
import { openOwnComputerJobs, type JobRunner, type OwnComputerJobs } from "./own-computer-jobs.js";
import { createTailscaleWay, type AnswerPaired } from "./own-computer-tailscale-way.js";
import { sendToOwnComputer } from "./own-computer-client.js";
import { createOwnComputerAddress } from "./own-computer-address.js";
import { readOwnComputers } from "./own-computer-list.js";
import { createOwnComputerReceiver, type OwnComputerReceiver } from "./own-computer-receiver.js";
import { openOwnComputerRecords } from "./own-computer-records.js";
import { createOwnComputerSender, type OwnComputerSender } from "./own-computer-sender.js";
import { createRemoteEnvironmentAdmission } from "./remote-environment-admission.js";
import { openWorkPermissions, type WorkPermissions } from "./work-permissions.js";
import type { TailnetPairedSharingRuntime } from "./tailnet-paired-sharing-runtime.js";

const CHECK_AGAIN_MS = 15_000;

interface RemoteEnvironmentViews {
  open(pairingId: string): Promise<OwnComputerOpened>;
  /** Closes the views of computers that are no longer paired. */
  keep(pairingIds: readonly string[]): void;
}

export interface OwnComputers {
  readonly receiver: OwnComputerReceiver;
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
  /** Jobs this computer handed over. */
  readonly sent: OwnComputerJobClient;
  /** Either direction: ids are unique across both lists. */
  cut(id: string): Promise<boolean>;
  subscribe(listener: () => void): () => void;
}

export async function createOwnComputers({ authorizer, encryption, jobRunner, answerEnvironment, createViews }: {
  readonly authorizer: TailnetPairedSharingRuntime["authorizer"];
  readonly encryption: SecretEncryption;
  readonly jobRunner: () => JobRunner | undefined;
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
  const sender = createOwnComputerSender({ records, computers: readOwnComputers, secrets: await createHostSecretStore(encryption), send: sendToOwnComputer });
  authorizer.subscribe(receiver.prune);
  let checkedAt = 0;

  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of [...listeners]) listener(); };
  records.subscribe(changed);
  let jobs: OwnComputerJobs | undefined;
  const work = await openWorkPermissions({
    connectedName: ({ computerId }) => receiver.pairedName(computerId),
    folderPaths: () => registeredWorkspaceRoots().filter(({ isDefault }) => !isDefault).map(({ path }) => path),
    changed() {
      jobs?.refresh();
      changed();
    },
  });
  jobs = await openOwnComputerJobs({ runner: jobRunner, peer: work.peer, changed });
  records.subscribe(work.refresh);
  const ownAddress = createOwnComputerAddress(readOwnComputers);
  void ownAddress.read();
  const way = createTailscaleWay({ access: sender.access, address: ownAddress.known, permitted: work.peer });
  way.receive(createOwnComputerJobAgent(jobs, way.address));
  work.refresh();
  jobs.refresh();
  const admission = createRemoteEnvironmentAdmission({ receiver });
  records.subscribe(admission.refresh);
  const views = createViews?.(sender);
  records.subscribe(() => views?.keep(records.current().outgoing.map(({ id }) => id)));

  return {
    receiver,
    work,
    answerJobs: way.answer,
    ...(views ? { views } : {}),
    ...(answerEnvironment ? { remoteEnvironment: {
        admission, origin: ownAddress.known, answer: answerEnvironment,
        async ticket(id: string) {
          if (!receiver.mayOpenEnvironment(id)) return { ok: false, error: "needs-consent" };
          return await ownAddress.read() === null ? { ok: false, error: "unavailable" } : { ok: true, ticket: admission.ticket(id) };
        },
      } } : {}),
    sent: createOwnComputerJobClient(way),
    async snapshot() {
      await authorizer.probeOwnerIdentity();
      receiver.prune();
      const list = await readOwnComputers();
      if (Date.now() - checkedAt >= CHECK_AGAIN_MS) {
        checkedAt = Date.now();
        void sender.check().catch(() => undefined);
      }
      const { incoming, outgoing } = records.current();
      const asking = sender.pairing();
      const request = receiver.waiting();
      return {
        available: list?.others.map(({ nodeId, name, online }) => ({ nodeId, name, online, paired: outgoing.some((computer) => computer.nodeId === nodeId) })) ?? null,
        outgoing: outgoing.map(({ id, nodeId, name }) => {
          const now = list?.others.find((computer) => computer.nodeId === nodeId);
          return { id, name: now?.name ?? name, state: now?.online || sender.state(id) === "ended" ? sender.state(id) : "offline", origin: now?.online ? now.origin : null };
        }),
        incoming: incoming.map(({ id, name, lastUsedAt }) => ({
          id, name, lastUsedAt,
        })),
        work: work.current().map(({ computerId }) => ({ computerId, folders: work.peer(computerId)?.folders.map(({ name }) => name) ?? [] })),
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
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
