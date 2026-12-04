import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { safeStorage } from "electron";

const { AVE_E2E, NODE_ENV, AVE_TAILNET_FIXTURE_ENTRY, AVE_TAILNET_FIXTURE_LOGIN,
  AVE_TAILNET_WEB_ORIGIN, AVE_TAILNET_OBSERVER_PORT } = process.env;
if (AVE_E2E !== "1" || NODE_ENV !== "test" || !AVE_TAILNET_FIXTURE_ENTRY || !AVE_TAILNET_FIXTURE_LOGIN
    || !AVE_TAILNET_WEB_ORIGIN || !AVE_TAILNET_OBSERVER_PORT) {
  throw new Error("Phone fixture requires an isolated test launch");
}

const hostname = new URL(AVE_TAILNET_WEB_ORIGIN).hostname;
const status = {
  BackendState: "Running",
  Self: { UserID: 1, DNSName: `${hostname}.` },
  User: { 1: { LoginName: AVE_TAILNET_FIXTURE_LOGIN } },
};
const serve = {
  TCP: { 443: { HTTPS: true } },
  Web: { [`${hostname}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${AVE_TAILNET_OBSERVER_PORT}` } } } },
};

const execFile = childProcess.execFile;
const execFileAsync = promisify(execFile);
childProcess.execFile = Object.assign(execFile.bind(childProcess), {
  [promisify.custom]: async (program, args, options) => {
    const name = basename(program).toLowerCase();
    if (name !== "tailscale" && name !== "tailscale.exe") return execFileAsync(program, args, options);
    const command = args.join(" ");
    if (command === "status --json") return { stdout: JSON.stringify(status), stderr: "" };
    if (command === "serve status --json") return { stdout: JSON.stringify(serve), stderr: "" };
    throw new Error("Unexpected phone fixture CLI command");
  },
});
syncBuiltinESMExports();

if (process.platform === "linux") safeStorage.setUsePlainTextEncryption(true);
await import(pathToFileURL(AVE_TAILNET_FIXTURE_ENTRY).href);
