// A stand-in for the `ngrok` program: the same command line and log stream, and no network. Its first argument is a
// JSON file that says how it behaves; the rest is what the app passes to ngrok.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const [optionsPath, ...args] = process.argv.slice(2);
const { reportPath, isAddressFixed, publicUrl: address, opens, failure, exitAfterMs } = JSON.parse(readFileSync(optionsPath, "utf8"));
// Another address at each opening, as an account without a fixed one gets it.
const openings = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, "utf8")).openings + 1 : 1;
const publicUrl = isAddressFixed ? address : address.replace(/^(https:\/\/[^.]+)/, `$1-${openings}`);
writeFileSync(reportPath, JSON.stringify({ pid: process.pid, args, openings, publicUrl, environmentNames: Object.keys(process.env) }));

const log = (record) => process.stdout.write(`${JSON.stringify({ lvl: "info", t: new Date().toISOString(), ...record })}\n`);
const fail = (code) => {
  const err = `authentication failed: made-up reason.\r\n\r\nERR_NGROK_${code}\r\n`;
  log({ lvl: "eror", msg: "failed to reconnect session", obj: "tunnels.session", err });
  log({ lvl: "eror", msg: "session closing", obj: "tunnels.session", err });
  log({ lvl: "crit", msg: "command failed", err });
  process.stderr.write(`ERROR:  authentication failed: made-up reason.\nERROR:  \nERROR:  ERR_NGROK_${code}\nERROR:  https://ngrok.com/docs/errors/err_ngrok_${code}\n`);
  process.exitCode = 1;
};

if (failure) fail(failure);
else {
  log({ msg: "starting web service", obj: "web", addr: "127.0.0.1:4040", allow_hosts: null });
  if (opens) log({ msg: "started tunnel", obj: "tunnels", name: "command_line", addr: { Scheme: "http", Host: args[1], Path: "" }, url: publicUrl });
  if (exitAfterMs === undefined) setInterval(() => undefined, 60_000);
  else setTimeout(() => process.exit(0), exitAfterMs);
}
