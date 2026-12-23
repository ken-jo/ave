import { describe, expect, it, vi } from "vitest";
import { applyEnvironmentProxy, environmentSessionProxy } from "../desktop-environment-proxy.js";

describe("proxy variables on the app session", () => {
  it("leaves the computer's settings in place when no variable is set", async () => {
    const setProxy = vi.fn(async () => undefined);
    await applyEnvironmentProxy(() => ({ setProxy }), { NO_PROXY: "example.test" });
    expect(setProxy).not.toHaveBeenCalled();
  });

  it("applies each scheme's variable and NO_PROXY with its subdomains", () => {
    expect(environmentSessionProxy({
      https_proxy: "http://secure.test:8443", HTTPS_PROXY: "http://ignored.test:1", HTTP_PROXY: "plain.test:8080",
      NO_PROXY: ".corp.test, 10.0.0.0/8,::1,192.168.1.1",
    })).toEqual({
      config: {
        mode: "fixed_servers",
        proxyRules: "http=http://plain.test:8080;https=http://secure.test:8443",
        proxyBypassRules: "corp.test,*.corp.test,10.0.0.0/8,[::1],192.168.1.1",
      },
      warnings: [],
    });
  });

  it("connects directly only when NO_PROXY says so for everything", () => {
    expect(environmentSessionProxy({ HTTPS_PROXY: "http://secure.test:8443", NO_PROXY: "*" })?.config).toEqual({ mode: "direct" });
  });

  it("keeps the computer's settings when a variable carries a password, which the session cannot send", async () => {
    const setProxy = vi.fn(async () => undefined);
    const env = { HTTP_PROXY: "http://plain.test:8080", HTTPS_PROXY: "http://someone:s3cret@secure.test:8443" };
    await applyEnvironmentProxy(() => ({ setProxy }), env);
    expect(setProxy).not.toHaveBeenCalled();
    expect(environmentSessionProxy(env)?.warnings).toEqual([
      "HTTPS_PROXY carries a password, which only model calls can send; requests other than model calls keep the computer's proxy settings",
    ]);
  });

  it("ignores ALL_PROXY", () => {
    expect(environmentSessionProxy({ ALL_PROXY: "socks5://127.0.0.1:1080", all_proxy: "http://other.test:1" })).toBeUndefined();
  });

  it("keeps the computer's settings when a variable names a SOCKS proxy", () => {
    expect(environmentSessionProxy({ HTTP_PROXY: "http://plain.test:8080", HTTPS_PROXY: "socks5://127.0.0.1:1080" })).toEqual({
      warnings: ["HTTPS_PROXY is a SOCKS proxy, which Ave does not support; requests other than model calls keep the computer's proxy settings"],
    });
  });

  it("points an unusable variable at a name that never resolves instead of going direct", () => {
    const proxy = environmentSessionProxy({ HTTPS_PROXY: "ftp://proxy.test:21" });
    expect(proxy?.config?.proxyRules).toBe("https=http://proxy.invalid:1");
    expect(proxy?.warnings).toEqual(["HTTPS_PROXY is not a usable proxy URL; requests that need it fail"]);
  });
});
