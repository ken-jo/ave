// A stand-in for the `ngrok` program: the same command line, log stream and local API, and no network. Its first argument is a
// JSON file that says how it behaves; the rest is what the app passes to ngrok.
import { writeFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

const [optionsPath, ...args] = process.argv.slice(2);
const { reportPath, publicUrl, apiPort, addressFrom, failure, exitAfterMs } = JSON.parse(readFileSync(optionsPath, "utf8"));
writeFileSync(reportPath, JSON.stringify({ pid: process.pid, args, environmentNames: Object.keys(process.env) }));

const log = (record) => process.stdout.write(`${JSON.stringify({ lvl: "info", t: new Date().toISOString(), ...record })}\n`);
const fail = (code) => {
  const err = `authentication failed: made-up reason.\r\n\r\nERR_NGROK_${code}\r\n`;
  log({ lvl: "eror", msg: "failed to reconnect session", obj: "tunnels.session", err });
  log({ lvl: "eror", msg: "session closing", obj: "tunnels.session", err });
  log({ lvl: "crit", msg: "command failed", err });
  process.stderr.write(`ERROR:  authentication failed: made-up reason.\nERROR:  \nERROR:  ERR_NGROK_${code}\nERROR:  https://ngrok.com/docs/errors/err_ngrok_${code}\n`);
  process.exitCode = 1;
};

const upstream = `http://${args[1]}`;
if (failure) fail(failure);
else {
  log({ msg: "starting web service", obj: "web", addr: `127.0.0.1:${apiPort}`, allow_hosts: null });
  if (addressFrom === "log") {
    // Unconfirmed: the shape of the real program's address record is assumed, not observed.
    log({ msg: "started tunnel", obj: "tunnels", name: "command_line", addr: upstream, url: publicUrl });
  }
  createServer((request, response) => {
    const known = addressFrom === "api" && request.url === "/api/endpoints";
    response.writeHead(known ? 200 : 404, { "Content-Type": "application/json" });
    response.end(JSON.stringify(known ? { endpoints: [
      { url: "https://another.example", upstream: { url: "http://127.0.0.1:1" } },
      { url: publicUrl, upstream: { url: upstream } },
    ] } : {}));
  }).listen(apiPort, "127.0.0.1");
  if (exitAfterMs !== undefined) setTimeout(() => process.exit(0), exitAfterMs);
}
