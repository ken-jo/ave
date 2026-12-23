/** Both sides of pairing the person's own computers, as the settings page and the listener use them. */
import { createHostSecretStore } from "../lib/host-secret-store.js";
import type { SecretEncryption } from "../data/secret-document-store.js";
import type { OwnComputersSnapshot } from "../shared/own-computers.js";
import { registeredWorkspaceRoots } from "../permissions/workspace-authorized-roots.js";
import { sendToOwnComputer } from "./own-computer-client.js";
import { readOwnComputers } from "./own-computer-list.js";
import { createOwnComputerReceiver, type OwnComputerReceiver } from "./own-computer-receiver.js";
import { openOwnComputerRecords } from "./own-computer-records.js";
import { createOwnComputerSender } from "./own-computer-sender.js";
import type { TailnetPairedSharingRuntime } from "./tailnet-paired-sharing-runtime.js";

const CHECK_AGAIN_MS = 15_000;

export interface OwnComputers {
  readonly receiver: OwnComputerReceiver;
  snapshot(): Promise<OwnComputersSnapshot>;
  ask(nodeId: string): void;
  cancel(): void;
  /** Either direction: ids are unique across both lists. */
  cut(id: string): Promise<boolean>;
  subscribe(listener: () => void): () => void;
}

export async function createOwnComputers({ authorizer, encryption }: {
  readonly authorizer: TailnetPairedSharingRuntime["authorizer"];
  readonly encryption: SecretEncryption;
}): Promise<OwnComputers> {
  const records = await openOwnComputerRecords();
  const receiver = createOwnComputerReceiver({
    records,
    computers: readOwnComputers,
    folderPaths: () => registeredWorkspaceRoots().filter(({ isDefault }) => !isDefault).map(({ path }) => path),
    ownerActorId: () => {
      const login = authorizer.currentOwnerLogin();
      return login === null ? null : authorizer.actorIdFor(login);
    },
  });
  const sender = createOwnComputerSender({ records, computers: readOwnComputers, secrets: await createHostSecretStore(encryption), send: sendToOwnComputer });
  authorizer.subscribe(receiver.prune);
  let checkedAt = 0;

  return {
    receiver,
    async snapshot() {
      await authorizer.probeOwnerIdentity();
      receiver.prune();
      const list = await readOwnComputers();
      if (Date.now() - checkedAt >= CHECK_AGAIN_MS) {
        checkedAt = Date.now();
        void sender.check().catch(() => undefined);
      }
      const { incoming, outgoing } = records.current();
      const projects = receiver.releasableFolders();
      const asking = sender.pairing();
      const request = receiver.waiting();
      return {
        available: list?.others.map(({ nodeId, name, online }) => ({ nodeId, name, online, paired: outgoing.some((computer) => computer.nodeId === nodeId) })) ?? null,
        outgoing: outgoing.map(({ id, nodeId, name }) => {
          const now = list?.others.find((computer) => computer.nodeId === nodeId);
          return { id, name: now?.name ?? name, state: now?.online || sender.state(id) === "ended" ? sender.state(id) : "offline", origin: now?.online ? now.origin : null };
        }),
        incoming: incoming.map(({ id, name, folders, lastUsedAt }) => ({
          id, name, lastUsedAt, folders: projects.filter(({ path }) => folders.includes(path)).map((folder) => folder.name),
        })),
        asking: asking && { name: asking.name, digits: asking.digits, failure: asking.failure },
        request: request && { ...request, folders: projects },
      };
    },
    ask: (nodeId) => { void sender.start(nodeId); },
    cancel: sender.cancel,
    cut: async (id) => await receiver.cut(id, "here") || await sender.cut(id),
    subscribe: records.subscribe,
  };
}
