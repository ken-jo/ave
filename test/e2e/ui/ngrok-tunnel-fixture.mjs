import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { safeStorage } from "electron";

const { AVE_E2E, NODE_ENV, AVE_NGROK_FIXTURE_ENTRY, AVE_NGROK_FIXTURE_HOST, AVE_NGROK_FIXTURE_REPORT, AVE_NGROK_FIXTURE_COMPUTER } = process.env;
if (AVE_E2E !== "1" || NODE_ENV !== "test" || !AVE_NGROK_FIXTURE_ENTRY || !AVE_NGROK_FIXTURE_HOST || !AVE_NGROK_FIXTURE_REPORT || !AVE_NGROK_FIXTURE_COMPUTER) {
  throw new Error("The ngrok fixture requires an isolated test launch");
}

// What the tunnel does: a request to its made-up address reaches the port the stand-in ngrok was started with. No other address is changed.
const httpsRequest = https.request;
https.request = (url, options, onResponse) => {
  if (typeof url !== "string" || new URL(url).hostname !== AVE_NGROK_FIXTURE_HOST) return httpsRequest(url, options, onResponse);
  const { args } = JSON.parse(readFileSync(AVE_NGROK_FIXTURE_REPORT, "utf8"));
  return http.request(`http://${args[1]}${new URL(url).pathname}`, { ...options, agent: undefined }, onResponse);
};
// Two names, and not the one of this machine.
os.hostname = () => AVE_NGROK_FIXTURE_COMPUTER;
syncBuiltinESMExports();

if (process.platform === "linux") safeStorage.setUsePlainTextEncryption(true);
await import(pathToFileURL(AVE_NGROK_FIXTURE_ENTRY).href);
