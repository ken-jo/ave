/** Preloaded into the main process of every e2e launch (seeded-electron.ts): a Node connection to anything but this machine fails
 * with a text that names the host. Chromium's own requests are stopped by the resolver rule the launcher adds. */
const dns = require("node:dns");
const { syncBuiltinESMExports } = require("node:module");
const net = require("node:net");

const LOCAL = /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|::1|::ffff:127\..+|0\.0\.0\.0|::)$/i;
const isLocal = (host) => !host || LOCAL.test(String(host));

function refusal(host) {
  const message = `External network is blocked in e2e: ${host}. Serve it from 127.0.0.1, or launch with externalNetwork.`;
  process.stderr.write(`[e2e-network] ${message}\n`);
  return Object.assign(new Error(message), { code: "ENOTFOUND", syscall: "getaddrinfo", hostname: String(host) });
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  // net.connect passes its already normalized arguments as one array.
  const [target, host] = Array.isArray(args[0]) ? args[0] : args;
  const requested = target !== null && typeof target === "object" ? (target.path ? undefined : target.host) : typeof host === "string" ? host : undefined;
  if (isLocal(requested)) return connect.apply(this, args);
  const error = refusal(requested);
  process.nextTick(() => this.destroy(error));
  return this;
};

const lookup = dns.lookup;
dns.lookup = function (host, ...rest) {
  if (isLocal(host) || net.isIP(host)) return lookup.call(this, host, ...rest);
  process.nextTick(rest.at(-1), refusal(host));
};
const lookupPromise = dns.promises.lookup;
dns.promises.lookup = async function (host, ...rest) {
  if (isLocal(host) || net.isIP(host)) return lookupPromise.call(this, host, ...rest);
  throw refusal(host);
};
syncBuiltinESMExports();
