import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { safeStorage } from "electron";

const { AVE_E2E, NODE_ENV, AVE_NGROK_FIXTURE_ENTRY, AVE_NGROK_FIXTURE_NAME, AVE_NGROK_FIXTURE_REPORT, AVE_NGROK_FIXTURE_COMPUTER } = process.env;
if (AVE_E2E !== "1" || NODE_ENV !== "test" || !AVE_NGROK_FIXTURE_ENTRY || !AVE_NGROK_FIXTURE_NAME || !AVE_NGROK_FIXTURE_REPORT || !AVE_NGROK_FIXTURE_COMPUTER) {
  throw new Error("The ngrok fixture requires an isolated test launch");
}

// What the tunnel service answers for an address of its own at which no tunnel runs.
const nothingOpen = http.createServer((request, response) => {
  request.resume();
  response.writeHead(404, { "content-type": "text/html", "ngrok-error-code": "ERR_NGROK_3200" }).end("ERR_NGROK_3200");
});
await new Promise((resolve) => { nothingOpen.listen(0, "127.0.0.1", resolve); });
nothingOpen.unref();

const targetOf = ({ origin }) => {
  const { args, pid, publicUrl } = JSON.parse(readFileSync(AVE_NGROK_FIXTURE_REPORT, "utf8"));
  const nowhere = `127.0.0.1:${nothingOpen.address().port}`;
  if (new URL(publicUrl).origin !== origin) return nowhere;
  try {
    process.kill(pid, 0);
    return args[1];
  } catch {
    return nowhere;
  }
};

// What the tunnel does: a request to the made-up address of now reaches the port the stand-in ngrok was started with, and one to an
// earlier address nothing. No other address is changed.
const httpsRequest = https.request;
https.request = (url, options, onResponse) => {
  if (typeof url !== "string" || !new URL(url).hostname.startsWith(`${AVE_NGROK_FIXTURE_NAME}-`)) return httpsRequest(url, options, onResponse);
  return http.request(`http://${targetOf(new URL(url))}${new URL(url).pathname}`, { ...options, agent: undefined }, onResponse);
};
// Two names, and not the one of this machine.
os.hostname = () => AVE_NGROK_FIXTURE_COMPUTER;
syncBuiltinESMExports();

if (process.platform === "linux") safeStorage.setUsePlainTextEncryption(true);
await import(pathToFileURL(AVE_NGROK_FIXTURE_ENTRY).href);
