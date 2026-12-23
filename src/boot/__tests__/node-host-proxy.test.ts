import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { passwordProxy, proxySettingFake, recordingTarget } from "../../__tests__/support/password-proxy.js";
import { createNodeBootHost } from "../node-host-runtime.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("sends the headless host's traffic through the entered proxy and follows a change", async () => {
  const target = await recordingTarget();
  const proxy = await passwordProxy(target.port);
  const directory = mkdtempSync(join(tmpdir(), "node-host-proxy-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }), target.close, proxy.close);
  const host = await createNodeBootHost({ userDataPath: join(directory, "profile"), resourcePath: directory, isPackaged: false });
  cleanups.push(() => host.close?.());
  const setting = proxySettingFake(proxy.port);
  await host.followProxySetting(setting);

  await host.networkFetch("http://service.test/a");
  await host.singleHopNetworkFetch("http://service.test/b", {});
  await host.singleHopNetworkFetch.sendWithHandoff("http://service.test/c", {}, () => undefined);
  expect(proxy.asked.map(({ carried }) => carried)).toEqual(["right", "right", "right"]);
  expect(target).toMatchObject({ direct: [], proxied: ["GET /a", "GET /b", "GET /c"] });

  setting.state.setting.mode = "system";
  setting.changed();
  await host.networkFetch(`http://127.0.0.1:${target.port}/direct`);
  expect(target.direct).toEqual(["GET /direct"]);
  expect(proxy.asked).toHaveLength(3);
});
