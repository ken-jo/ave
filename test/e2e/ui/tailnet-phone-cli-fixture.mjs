import childProcess from "node:child_process";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { app, safeStorage } from "electron";

const { AVE_E2E, NODE_ENV, AVE_TAILNET_FIXTURE_ENTRY, AVE_TAILNET_FIXTURE_LOGIN,
  AVE_TAILNET_WEB_ORIGIN, AVE_TAILNET_OBSERVER_PORT } = process.env;
if (AVE_E2E !== "1" || NODE_ENV !== "test" || !AVE_TAILNET_FIXTURE_ENTRY || !AVE_TAILNET_FIXTURE_LOGIN
    || !AVE_TAILNET_WEB_ORIGIN || !AVE_TAILNET_OBSERVER_PORT) {
  throw new Error("Phone fixture requires an isolated test launch");
}

const hostname = new URL(AVE_TAILNET_WEB_ORIGIN).hostname;
/** Other computers of the account: name to the port its listener has on this machine. */
const others = JSON.parse(process.env.AVE_TAILNET_FIXTURE_COMPUTERS ?? "{}");
const node = (host) => ({ ID: `n${host.split(".")[0].replaceAll("-", "")}CNTRL`, UserID: 1, DNSName: `${host}.`, OS: "macOS", Online: true });
const status = {
  BackendState: "Running",
  Self: node(hostname),
  User: { 1: { LoginName: AVE_TAILNET_FIXTURE_LOGIN } },
  Peer: Object.fromEntries(Object.entries(others).map(([host, port]) => [host, { ...node(host), Online: port !== null }])),
};

// What the tailnet and the other computer's Serve do: reach its listener and name the caller's account.
const httpsRequest = https.request;
https.request = (url, options, onResponse) => {
  const target = new URL(url);
  const port = others[target.hostname];
  if (!port) return httpsRequest(url, options, onResponse);
  return http.request(`http://127.0.0.1:${port}${target.pathname}`, {
    ...options, agent: undefined, headers: { ...options.headers, "Tailscale-User-Login": AVE_TAILNET_FIXTURE_LOGIN },
  }, onResponse);
};
// Pages of these computers come from a stand-in for Serve, whose certificate is made for the run.
app.on("session-created", (session) => session.setCertificateVerifyProc(({ hostname }, answer) => answer(hostname in others ? 0 : -3)));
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
