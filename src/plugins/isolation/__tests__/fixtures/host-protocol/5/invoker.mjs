/** Call each host method through the real child stub so golden frames record its marshalling. */
const CALLS = {
  "storage.read": (api) => api.storage.read("notes/today.bin"),
  "storage.readText": (api) => api.storage.readText("notes/today.txt", "utf-8"),
  "storage.readJson": (api) => api.storage.readJson("state.json"),
  "storage.list": (api) => api.storage.list("notes"),
  "storage.exists": (api) => api.storage.exists("state.json"),
  "storage.write": (api) => api.storage.write("notes/today.bin", new Uint8Array([0x00, 0x80, 0xff])),
  "storage.writeJson": (api) => api.storage.writeJson("state.json", { cursor: 3 }, 2),
  "storage.rm": (api) => api.storage.rm("notes", { recursive: true }),
  "storage.mkdir": (api) => api.storage.mkdir("notes"),
  "storage.writeEncrypted": (api) => api.storage.writeEncrypted("tokens/cache.bin", "the token cache"),
  "storage.readEncrypted": (api) => api.storage.readEncrypted("tokens/cache.bin"),
  "config.set": (api) => api.config.set("region", "south"),
  "config.onChange": (api) => api.config.onChange("region", () => undefined),
  getSecret: (api) => api.getSecret("service.token"),
  hasRoutineBySource: (api) => api.hasRoutineBySource("golden:daily"),
  probePrivateHost: (api) => api.probePrivateHost("intranet.example.com", { timeoutMs: 1_500 }),
  resolveApiKey: (api) => api.resolveApiKey({ purpose: "llm", vendor: "openai" }),
  callLlm: (api) => api.callLlm("say hello", { maxTokens: 16 }),
  hostFetch: (api) =>
    api.hostFetch("https://api.example.com/ping", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "ping",
    }),
  publishWorkerOutput: (api) => api.publishWorkerOutput("notes/result.bin", "golden", "result.bin"),
  spawnWorker: async (api) => {
    const worker = await api.spawnWorker({ workerId: "golden", command: "true", args: ["--version"], control: "stdio-control-v1" });
    // Control traffic crosses as a subscription send, not as a new host method.
    await worker.notify("golden_ping", { step: 1 });
    return worker;
  },
  openExternalUrl: (api) => api.openExternalUrl("https://example.com/help"),
  openAuthWindow: (api) =>
    api.openAuthWindow({
      url: "https://login.example.com/authorize",
      completionUrlPatterns: ["https://login.example.com/done*"],
      cookieHosts: ["login.example.com"],
      returnFinalUrl: true,
    }),
  openAuthPartitionViewer: (api) =>
    api.openAuthPartitionViewer({ url: "https://mail.example.com/", windowTitle: "Mail" }),
  clearAuthPartition: (api) => api.clearAuthPartition("golden-auth"),
  "authRedirect.open": (api) => api.authRedirect.open(),
  "authRedirect.wait": (api) => api.authRedirect.wait({ handle: "redirect-1", timeoutMs: 1_000 }),
  "authRedirect.close": (api) => api.authRedirect.close({ handle: "redirect-1" }),
  "authDeviceCode.authorize": (api) => api.authDeviceCode.authorize({ issuer: "https://login.example.com/", clientId: "device-client", resource: "https://api.example.com/resource" }),
  "authDeviceCode.fetch": (api) => api.authDeviceCode.fetch({ handle: "device-1", url: "https://api.example.com/resource" }),
  "authDeviceCode.clear": (api) => api.authDeviceCode.clear({ handle: "device-1" }),
  pickFolders: (api) => api.pickFolders(),
  listApprovedDirectoryReads: (api) => api.listApprovedDirectoryReads(),
  resolveMappedDriveRoot: (api) => api.resolveMappedDriveRoot("Z:"),
  listAudioInputDevices: (api) => api.listAudioInputDevices(),
  startAudioCapture: (api) =>
    api.startAudioCapture({ sampleRate: 16_000, frameMs: 200, microphone: true, systemAudio: false }),
  attachFloatingPanel: (api) => api.attachFloatingPanel({ extensionId: "golden-card", height: 240 }),
  getAuthPartitionCookies: (api) =>
    api.getAuthPartitionCookies({ partitionSub: "golden-auth", urls: ["https://portal.example.com/"] }),
  triggerConversation: (api) => api.triggerConversation({ prompt: "hello", source: "golden:trigger" }),
  raiseAlert: (api) =>
    api.raiseAlert({
      kind: "mail-reply",
      key: "mail-1",
      slots: { subject: "Quarterly report" },
      priority: "high",
    }),
};

/** Project live handles to their data members for JSON observations. */
function describe(value) {
  if (value === undefined) return { undefined: true };
  if (typeof value === "function") return { function: true };
  if (value instanceof Uint8Array) return { bytes: Array.from(value) };
  if (value instanceof Response) return { status: value.status };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(
      Object.entries(value).filter(([, member]) => typeof member !== "function"),
    );
  }
  return value;
}

export const createPlugin = async (context) => {
  const api = context.hostApi;
  const disposers = [];
  return {
    handlers: {
      invoke_member: async ({ path }) => {
        const call = CALLS[path];
        if (!call) throw new Error(`the invoker has no call for '${path}'`);
        try {
          const value = await call(api);
          if (typeof value === "function") disposers.push(value);
          return { value: describe(value) };
        } catch (error) {
          return { error: { name: error.name, code: error.code ?? null, message: error.message } };
        }
      },
      invoke_cancelled: async () => {
        const controller = new AbortController();
        const answer = api.callLlm("an answer the plugin stops waiting for", { signal: controller.signal });
        // Cancel only after the request reaches the wire.
        await new Promise((resolve) => setTimeout(resolve, 0));
        controller.abort(new Error("the plugin stopped waiting"));
        try {
          return { value: await answer };
        } catch (error) {
          return { error: { name: error.name, code: error.code ?? null, message: error.message } };
        }
      },
      write_log: async () => {
        process.stderr.write("golden: a log line\n");
        return {};
      },
      dispose_all: async () => {
        for (const dispose of disposers.splice(0)) dispose();
        return {};
      },
    },
    start: async () => undefined,
    onPublished: async () => undefined,
    stop: async () => undefined,
  };
};
