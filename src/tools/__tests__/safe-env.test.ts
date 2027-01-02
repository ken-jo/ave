import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { vi } from "vitest";

import { buildHostShellChildEnv, buildSafeChildEnv, isolatedShellNpmEnv, pythonCacheEnv, buildSandboxedChildEnv, buildUserTerminalEnv } from "../safe-env.js";

const SAFE_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "USERNAME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
  "SHELL",
  "COMSPEC",
  "PATHEXT",
  "NoDefaultCurrentDirectoryInExePath",
  "SystemDrive",
  "SystemRoot",
  "WINDIR",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PYTHONDONTWRITEBYTECODE",
  "PYTHONUNBUFFERED",
  "PYTHONUTF8",
  "TMPDIR",
  "TMP",
  "TEMP",
  "PWD",
] as const;

const SECRET_KEYS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GOOGLE_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "GITHUB_TOKEN",
  "AVE_INTERNAL_SECRET",
  "AVE_API_KEY",
];

beforeEach(() => {
  vi.stubEnv("PATH", "/usr/bin:/bin");
  vi.stubEnv("HOME", "/home/testuser");
  vi.stubEnv("ANTHROPIC_API_KEY", "sk-secret-anthropic-key");
  vi.stubEnv("OPENAI_API_KEY", "sk-secret-openai-key");
  vi.stubEnv("GOOGLE_API_KEY", "google-secret");
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIAIOSFODNN7EXAMPLE");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "wJalrXUtnFEMI/K7MDENG");
  vi.stubEnv("GITHUB_TOKEN", "ghp_xxxxxxxxxxxx");
  vi.stubEnv("AVE_INTERNAL_SECRET", "ave-secret-value");
  vi.stubEnv("AVE_API_KEY", "ave-api-key-value");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("buildSafeChildEnv — secret stripping", () => {
  it("does not include ANTHROPIC_API_KEY", () => {
    const env = buildSafeChildEnv();
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  it("does not include OPENAI_API_KEY", () => {
    const env = buildSafeChildEnv();
    expect(env).not.toHaveProperty("OPENAI_API_KEY");
  });

  it("does not include GOOGLE_API_KEY", () => {
    const env = buildSafeChildEnv();
    expect(env).not.toHaveProperty("GOOGLE_API_KEY");
  });

  it("does not include AWS_ACCESS_KEY_ID", () => {
    const env = buildSafeChildEnv();
    expect(env).not.toHaveProperty("AWS_ACCESS_KEY_ID");
  });

  it("does not include AWS_SECRET_ACCESS_KEY", () => {
    const env = buildSafeChildEnv();
    expect(env).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
  });

  it("does not include GITHUB_TOKEN", () => {
    const env = buildSafeChildEnv();
    expect(env).not.toHaveProperty("GITHUB_TOKEN");
  });

  it("does not include Ave-prefixed internal secrets", () => {
    const env = buildSafeChildEnv();
    expect(env).not.toHaveProperty("AVE_INTERNAL_SECRET");
    expect(env).not.toHaveProperty("AVE_API_KEY");
  });

  it("strips all secret keys simultaneously", () => {
    const env = buildSafeChildEnv();
    for (const key of SECRET_KEYS) {
      expect(Object.prototype.hasOwnProperty.call(env, key)).toBe(false);
    }
  });
});

describe("buildSafeChildEnv — allowlist forwarding", () => {
  it("forwards PATH when present", () => {
    const env = buildSafeChildEnv();
    expect(env.PATH).toBe("/usr/bin:/bin");
  });

  it("forwards HOME when present", () => {
    const env = buildSafeChildEnv();
    expect(env.HOME).toBe("/home/testuser");
  });

  it("forwards non-secret Windows runtime variables when present", () => {
    vi.stubEnv("LOCALAPPDATA", "C:\\Users\\test\\AppData\\Local");
    vi.stubEnv("APPDATA", "C:\\Users\\test\\AppData\\Roaming");
    vi.stubEnv("SystemRoot", "C:\\Windows");
    vi.stubEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD");
    vi.stubEnv("NoDefaultCurrentDirectoryInExePath", "1");
    vi.stubEnv("PYTHONDONTWRITEBYTECODE", "1");

    const env = buildSafeChildEnv();

    expect(env.LOCALAPPDATA).toBe("C:\\Users\\test\\AppData\\Local");
    expect(env.APPDATA).toBe("C:\\Users\\test\\AppData\\Roaming");
    expect(env.SystemRoot).toBe("C:\\Windows");
    expect(env.PATHEXT).toBe(".COM;.EXE;.BAT;.CMD");
    expect(env.NoDefaultCurrentDirectoryInExePath).toBe("1");
    expect(env.PYTHONDONTWRITEBYTECODE).toBe("1");
  });

  it("only includes keys from FORWARD_ENV_KEYS (plus extras)", () => {
    const env = buildSafeChildEnv();
    for (const key of Object.keys(env)) {
      const isSafeKey = (SAFE_KEYS as readonly string[]).includes(key);
      expect(isSafeKey).toBe(true);
    }
  });

  it("omits undefined safe keys (does not inject empty strings)", () => {
    // USERNAME may be absent on macOS.
    const env = buildSafeChildEnv();
    for (const [, val] of Object.entries(env)) {
      expect(val).not.toBeUndefined();
    }
  });
});

describe("buildSafeChildEnv — extra merging", () => {
  it("includes extra keys passed in", () => {
    const env = buildSafeChildEnv({ AVE_HOOK_EVENT: "pre-turn", AVE_HOOK_SESSION_ID: "sess-1" });
    expect(env.AVE_HOOK_EVENT).toBe("pre-turn");
    expect(env.AVE_HOOK_SESSION_ID).toBe("sess-1");
  });

  it("extra keys override safe baseline when colliding", () => {
    const env = buildSafeChildEnv({ PATH: "/custom/bin" });
    expect(env.PATH).toBe("/custom/bin");
  });

  it("extras do NOT include secret keys that were not in FORWARD_ENV_KEYS", () => {
    // Extras must not cause host secrets to be forwarded.
    const env = buildSafeChildEnv({ CUSTOM_KEY: "safe-value" });
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env.CUSTOM_KEY).toBe("safe-value");
  });

  it("returns a fresh object each call (no shared state)", () => {
    const env1 = buildSafeChildEnv({ X: "1" });
    const env2 = buildSafeChildEnv({ X: "2" });
    expect(env1.X).toBe("1");
    expect(env2.X).toBe("2");
    expect(env1).not.toBe(env2);
  });

  it("empty extras results in only safe keys", () => {
    const envWithEmpty = buildSafeChildEnv({});
    const envWithNoArg = buildSafeChildEnv();
    expect(Object.keys(envWithEmpty)).toEqual(Object.keys(envWithNoArg));
  });
});

describe("plain host shell proxy inheritance", () => {
  const proxySettings = {
    HTTP_PROXY: "http://proxy.example:8080",
    HTTPS_PROXY: "http://proxy.example:8443",
    ALL_PROXY: "socks5h://proxy.example:1080",
    NO_PROXY: "localhost,127.0.0.1,.internal.example",
    http_proxy: "http://proxy.example:8080",
    https_proxy: "http://proxy.example:8443",
    all_proxy: "socks5h://proxy.example:1080",
    no_proxy: "localhost,127.0.0.1,.internal.example",
  };

  beforeEach(() => {
    for (const [key, value] of Object.entries(proxySettings)) vi.stubEnv(key, value);
  });

  it("forwards configured proxy settings only to an explicit plain host shell", () => {
    expect(buildHostShellChildEnv()).toMatchObject(proxySettings);
    for (const key of Object.keys(proxySettings)) {
      expect(buildSafeChildEnv()).not.toHaveProperty(key);
      expect(buildSandboxedChildEnv({ ...process.env })).not.toHaveProperty(key);
    }
  });

  it("keeps provider secrets and runtime injection variables out of the child", () => {
    const forbidden = ["BASH_ENV", "ENV", "NODE_OPTIONS", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "FUTURE_PROXY_TOKEN", "RIPGREP_CONFIG_PATH", "GREP_OPTIONS", "CURL_HOME", "WGETRC", "SSLKEYLOGFILE", "QLOGDIR"];
    for (const key of forbidden) vi.stubEnv(key, "must-not-inherit");
    for (const env of [buildHostShellChildEnv(), buildSafeChildEnv(), buildSandboxedChildEnv({ ...process.env })]) {
      for (const key of [...SECRET_KEYS, ...forbidden]) expect(env).not.toHaveProperty(key);
    }
  });

  it.skipIf(process.platform === "win32")("preserves different casing values without resolving client precedence", () => {
    vi.stubEnv("https_proxy", "http://lowercase.example:3128");
    const env = buildHostShellChildEnv();
    expect(env.HTTPS_PROXY).toBe(proxySettings.HTTPS_PROXY);
    expect(env.https_proxy).toBe("http://lowercase.example:3128");
  });

  it("keeps explicit empty values and omits absent values", () => {
    vi.stubEnv("HTTPS_PROXY", ""); vi.stubEnv("https_proxy", "");
    vi.stubEnv("ALL_PROXY", undefined); vi.stubEnv("all_proxy", undefined);
    const env = buildHostShellChildEnv();
    expect(env.HTTPS_PROXY).toBe(""); expect(env.https_proxy).toBe("");
    expect(env).not.toHaveProperty("ALL_PROXY"); expect(env).not.toHaveProperty("all_proxy");
  });

  it("retains explicit extra precedence and returns independent snapshots", () => {
    const env = buildHostShellChildEnv({ HTTPS_PROXY: "", PATH: "/custom/bin" });
    expect(env.HTTPS_PROXY).toBe(""); expect(env.PATH).toBe("/custom/bin");
    env.NO_PROXY = "changed";
    expect(buildHostShellChildEnv().NO_PROXY).toBe(proxySettings.NO_PROXY);
  });
});

describe("plain host shell CA trust inheritance", () => {
  const caTrustSettings = {
    NODE_EXTRA_CA_CERTS: "/run/ave-ca/operator.pem",
    SSL_CERT_FILE: "/run/ave-ca/operator.pem",
    CURL_CA_BUNDLE: "/run/ave-ca/operator.pem",
    REQUESTS_CA_BUNDLE: "/run/ave-ca/operator.pem",
    PIP_CERT: "/run/ave-ca/operator.pem",
    GIT_SSL_CAINFO: "/run/ave-ca/operator.pem",
    AWS_CA_BUNDLE: "/run/ave-ca/operator.pem",
    CARGO_HTTP_CAINFO: "/run/ave-ca/operator.pem",
    DENO_CERT: "/run/ave-ca/operator.pem",
    CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE: "/run/ave-ca/operator.pem",
    NIX_SSL_CERT_FILE: "/run/ave-ca/operator.pem",
  };

  beforeEach(() => {
    for (const [key, value] of Object.entries(caTrustSettings)) vi.stubEnv(key, value);
  });

  it("forwards configured CA trust paths only to an explicit plain host shell", () => {
    expect(buildHostShellChildEnv()).toMatchObject(caTrustSettings);
    for (const key of Object.keys(caTrustSettings)) {
      expect(buildSafeChildEnv()).not.toHaveProperty(key);
      expect(buildSandboxedChildEnv({ ...process.env })).not.toHaveProperty(key);
    }
  });

  it("preserves empty overrides and explicit extra precedence", () => {
    vi.stubEnv("SSL_CERT_FILE", "");
    const env = buildHostShellChildEnv({ REQUESTS_CA_BUNDLE: "/run/override-ca.pem" });
    expect(env.SSL_CERT_FILE).toBe("");
    expect(env.REQUESTS_CA_BUNDLE).toBe("/run/override-ca.pem");
  });

  it("does not broaden the generic child environment", () => {
    const env = buildSafeChildEnv();
    for (const key of Object.keys(caTrustSettings)) expect(env).not.toHaveProperty(key);
    for (const key of SECRET_KEYS) expect(env).not.toHaveProperty(key);
  });
});

describe("buildSandboxedChildEnv — the sandbox runtime env composition (PR #1356 allow-list)", () => {
  it("strips host secrets on the sandbox path (wrapped env carrying them does not re-leak)", () => {
    // Wrapped environments may copy host secrets verbatim; composition must strip them.
    const wrapped: NodeJS.ProcessEnv = {
      ...process.env,
      HTTP_PROXY: "http://localhost:9999",
    };
    const env = buildSandboxedChildEnv(wrapped);
    for (const key of SECRET_KEYS) {
      expect(Object.prototype.hasOwnProperty.call(env, key)).toBe(false);
    }
  });

  it("preserves sandbox proxy keys it added", () => {
    const wrapped: NodeJS.ProcessEnv = {
      ...process.env,
      HTTP_PROXY: "http://srt:tok@localhost:8080",
      HTTPS_PROXY: "http://srt:tok@localhost:8080",
      ALL_PROXY: "socks5h://srt:tok@localhost:1080",
      NO_PROXY: "localhost,127.0.0.1",
    };
    const env = buildSandboxedChildEnv(wrapped);
    expect(env.HTTP_PROXY).toBe("http://srt:tok@localhost:8080");
    expect(env.HTTPS_PROXY).toBe("http://srt:tok@localhost:8080");
    expect(env.ALL_PROXY).toBe("socks5h://srt:tok@localhost:1080");
    expect(env.NO_PROXY).toBe("localhost,127.0.0.1");
  });

  it("preserves the sandbox runtime CA-cert keys it added (NODE_EXTRA_CA_CERTS et al.)", () => {
    const wrapped: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_EXTRA_CA_CERTS: "/tmp/srt-ca.pem",
      SSL_CERT_FILE: "/tmp/srt-ca.pem",
      REQUESTS_CA_BUNDLE: "/tmp/srt-ca.pem",
      PIP_CERT: "/tmp/srt-ca.pem",
      CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE: "/tmp/srt-ca.pem",
      NIX_SSL_CERT_FILE: "/tmp/srt-ca.pem",
    };
    const env = buildSandboxedChildEnv(wrapped);
    expect(env.NODE_EXTRA_CA_CERTS).toBe("/tmp/srt-ca.pem");
    expect(env.SSL_CERT_FILE).toBe("/tmp/srt-ca.pem");
    expect(env.REQUESTS_CA_BUNDLE).toBe("/tmp/srt-ca.pem");
    expect(env.PIP_CERT).toBe("/tmp/srt-ca.pem");
    expect(env.CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE).toBe("/tmp/srt-ca.pem");
    expect(env.NIX_SSL_CERT_FILE).toBe("/tmp/srt-ca.pem");
  });

  it("does NOT propagate a non-allow-listed key even when it differs from process.env", () => {
    // Reject non-allowlisted wrapper keys even when their values differ from the host environment.
    const wrapped: NodeJS.ProcessEnv = {
      ...process.env,
      ANTHROPIC_API_KEY: "sk-MUTATED-leaked-value",
      SOME_FUTURE_SANDBOX_VAR: "unexpected",
      HTTP_PROXY: "http://localhost:8080",
    };
    const env = buildSandboxedChildEnv(wrapped);
    expect(Object.prototype.hasOwnProperty.call(env, "ANTHROPIC_API_KEY")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(env, "SOME_FUTURE_SANDBOX_VAR")).toBe(false);
    expect(env.HTTP_PROXY).toBe("http://localhost:8080");
  });

  it("includes the safe baseline (PATH/HOME) alongside the sandbox runtime additions", () => {
    const env = buildSandboxedChildEnv({ ...process.env, HTTP_PROXY: "http://localhost:8080" });
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.HOME).toBe("/home/testuser");
  });

  it("lets a host-created isolated profile override inherited HOME without leaking secrets", () => {
    const env = buildSandboxedChildEnv(
      { ...process.env, HTTP_PROXY: "http://localhost:8080" },
      {
        HOME: "/tmp/ave-sandbox-home-test",
        XDG_CONFIG_HOME: "/tmp/ave-sandbox-home-test/config",
      },
    );

    expect(env.HOME).toBe("/tmp/ave-sandbox-home-test");
    expect(env.XDG_CONFIG_HOME).toBe("/tmp/ave-sandbox-home-test/config");
    expect(env.HTTP_PROXY).toBe("http://localhost:8080");
    for (const key of SECRET_KEYS) {
      expect(Object.prototype.hasOwnProperty.call(env, key)).toBe(false);
    }
  });
});

describe("the user's own terminal inherits the application environment", () => {
  const source = {
    PATH: "/usr/bin", HOME: "/home/testuser", SSH_AUTH_SOCK: "/run/agent.sock", EDITOR: "vim", ZDOTDIR: "/home/testuser/.zsh", EMPTY_VALUE: "",
    AVE_HOME: "/data/ave", AVE_API_KEY: "ave-secret", ELECTRON_RUN_AS_NODE: "1", NODE_ENV: "production",
    CLAUDE_CODE_TMPDIR: "/tmp/sandbox", CLAUDE_TMPDIR: "/tmp/sandbox", SNAP: "/snap/ave", GDK_PIXBUF_MODULE_FILE: "/snap/loaders", ABSENT: undefined,
  };

  it("keeps user variables the allowlist dropped and names the terminal program", () => {
    const env = buildUserTerminalEnv({}, source, "darwin");
    expect(env).toMatchObject({ PATH: "/usr/bin", HOME: "/home/testuser", SSH_AUTH_SOCK: "/run/agent.sock", EDITOR: "vim", ZDOTDIR: "/home/testuser/.zsh", EMPTY_VALUE: "", TERM_PROGRAM: "Ave" });
    expect("ABSENT" in env).toBe(false);
  });

  it("removes Ave's own configuration, secrets and runtime variables", () => {
    const env = buildUserTerminalEnv({}, source, "darwin");
    for (const name of ["AVE_HOME", "AVE_API_KEY", "ELECTRON_RUN_AS_NODE", "NODE_ENV", "CLAUDE_CODE_TMPDIR", "CLAUDE_TMPDIR", "SNAP", "GDK_PIXBUF_MODULE_FILE"]) {
      expect(env[name], name).toBeUndefined();
    }
  });

  it("matches Windows variable names without regard to case, and only there", () => {
    const mixed = { Path: "C:\\Windows", Ave_Home: "C:\\ave", node_env: "production", ProgramFiles: "C:\\Program Files" };
    expect(buildUserTerminalEnv({}, mixed, "win32")).toEqual({ Path: "C:\\Windows", ProgramFiles: "C:\\Program Files", TERM_PROGRAM: "Ave" });
    expect(buildUserTerminalEnv({}, mixed, "linux")).toMatchObject({ Ave_Home: "C:\\ave", node_env: "production" });
  });

  it("lets host-created extras win and leaves the agent allowlist unchanged", () => {
    vi.stubEnv("SSH_AUTH_SOCK", "/run/agent.sock");
    expect(buildUserTerminalEnv({ TERM: "xterm-256color" }, source, "darwin").TERM).toBe("xterm-256color");
    expect(buildUserTerminalEnv().SSH_AUTH_SOCK).toBe("/run/agent.sock");
    expect(buildUserTerminalEnv().AVE_API_KEY).toBeUndefined();
    for (const env of [buildHostShellChildEnv(), buildSafeChildEnv(), buildSandboxedChildEnv({ ...process.env })]) {
      expect(env.SSH_AUTH_SOCK).toBeUndefined();
      expect(env.TERM_PROGRAM).toBeUndefined();
    }
  });
});

it("turns npm's update check off, or hands on the value the person set", () => {
  // The shell's environment starts from an allowlist, so a value that is not handed on is lost.
  expect(isolatedShellNpmEnv({ npm_config_registry: "https://example.test" })).toEqual({ npm_config_update_notifier: "false" });
  for (const name of ["npm_config_update_notifier", "NPM_CONFIG_UPDATE_NOTIFIER", "Npm_Config_Update_Notifier", "npm_config_update-notifier"]) {
    for (const value of ["true", "false"]) expect(isolatedShellNpmEnv({ [name]: value }), name).toEqual({ npm_config_update_notifier: value });
    // npm reads an empty value as not set.
    expect(isolatedShellNpmEnv({ [name]: "" }), name).toEqual({ npm_config_update_notifier: "false" });
  }
});

it("keeps Python's module cache out of a hook's folder unless the person set the variable", () => {
  expect(pythonCacheEnv({})).toEqual({ PYTHONDONTWRITEBYTECODE: "1" });
  for (const value of ["", "x"]) expect(pythonCacheEnv({ PYTHONDONTWRITEBYTECODE: value })).toEqual({ PYTHONDONTWRITEBYTECODE: value });
});
