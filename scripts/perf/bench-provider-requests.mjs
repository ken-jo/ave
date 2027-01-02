/**
 * node scripts/perf/bench-provider-requests.mjs <reference-tree> <candidate-tree>
 * Use trusted local checkouts with dependencies installed, on the same machine.
 * Each child captures 17 synthetic cases per adapter before any network I/O.
 * Only SHA-256 summaries leave the child. Exit 1 means a difference, 2 a failed check.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import dgram from "node:dgram";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Script } from "node:vm";

const hash = (value) => createHash("sha256").update(value).digest("hex");
let stage = "startup";

function runTree(tree) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "ave-provider-requests-"));
  try {
    const env = {};
    for (const key of [
      "PATH",
      "SystemRoot",
      "WINDIR",
      "COMSPEC",
      "PATHEXT",
      "ProgramFiles",
      "ProgramFiles(x86)",
      "ProgramW6432",
      "LANG",
      "LC_ALL",
      "LC_CTYPE",
      "TZ",
      "SHELL",
    ]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    for (const key of [
      "TMP",
      "TEMP",
      "TMPDIR",
      "AVE_TEST_TMP_ROOT",
      "HOME",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
    ]) {
      env[key] = root;
    }
    env.AVE_HOME = path.join(root, ".ave");
    env.TSX_DISABLE_CACHE = "1";
    fs.mkdirSync(env.AVE_HOME);
    const proc = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), "--worker"], {
      cwd: path.resolve(tree),
      env,
      encoding: "utf8",
      timeout: 120000,
      stdio: ["ignore", "ignore", "ignore", "pipe"],
    });
    if (proc.error || !proc.output?.[3]) throw new Error();
    const summary = JSON.parse(proc.output[3]);
    if (proc.status || summary.error) {
      stage = summary.error || "worker";
      throw new Error();
    }
    assert.equal(summary.rows.length, 51);
    return summary;
  } finally {
    // Only the freshly created isolated workspace, never either checkout.
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function compare(left, right) {
  stage = "reference";
  const a = runTree(left);
  stage = "candidate";
  const b = runTree(right);
  const differences = a.rows.flatMap((h, i) => (h === b.rows[i] ? [] : [i + 1]));
  const same = !differences.length && a.digest === b.digest;
  const report = (data) => ({
    requests: data.rows.length,
    sha256: data.digest,
    networkAttempts: data.attempts,
  });
  console.log(
    JSON.stringify(
      {
        reference: report(a),
        candidate: report(b),
        equalRows: 51 - differences.length,
        changedRows: differences,
        same,
      },
      null,
      2,
    ),
  );
  if (!same) process.exitCode = 1;
}

async function worker() {
  stage = "network-guard";
  let attempts = 0;
  const forbid = () => {
    ++attempts;
    throw new Error();
  };
  net.Socket.prototype.connect = forbid;
  net.createConnection = forbid;
  net.connect = forbid;
  tls.connect = forbid;
  dgram.createSocket = forbid;
  for (const api of [http, https]) {
    api.request = forbid;
    api.get = forbid;
  }
  http2.connect = forbid;
  for (const obj of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    for (const name of Object.getOwnPropertyNames(obj)) {
      if (/^(lookup|resolve|reverse)/.test(name)) obj[name] = forbid;
    }
  }
  globalThis.fetch = forbid;
  globalThis.WebSocket = forbid;
  syncBuiltinESMExports();
  stage = "load-tools";
  const source = (file) => path.resolve("src", `${file}.ts`);
  const loadModule = (file) => import(pathToFileURL(source(file)).href);
  await loadModule("__tests__/vitest-model-catalog");
  const { ToolRegistry, CALL_TOOL_NAME, TOOL_SEARCH_TOOL_NAME } = await loadModule("tools/registry");
  const { rebuildToolSchemas, resolveToolScope, shouldDeferToolSchemas } =
    await loadModule("engine/turn/tool-scope");
  const { VercelUnifiedProvider } = await loadModule("engine/llm/vercel/adapter");
  const { noRetirementEvidence } = await loadModule("engine/llm/model-wire-gate");
  const { SystemPromptBuilder } = await loadModule("prompts/system-prompt-builder");
  const { handleToolSearch } = await loadModule("engine/turn/on-demand-tools");

  stage = "synthetic-fixture";
  function make(name, source = "builtin", description = name) {
    return {
      name,
      source,
      description,
      version: "1.0.0",
      toJsonSchema: () => ({ type: "object", properties: {} }),
      ...(source === "plugin" ? { pluginId: "p" } : source === "mcp" ? { mcpServerId: name } : {}),
    };
  }
  const builtins = [
    make(TOOL_SEARCH_TOOL_NAME),
    make(CALL_TOOL_NAME),
    make("read_file"),
    { ...make("multi_edit"), onDemand: { when: "edit" } },
  ];
  function load(mcp = [], active = false, held = false) {
    const reg = new ToolRegistry();
    for (const tool of [...builtins, ...mcp, make("plugin_example", "plugin")]) reg.register(tool);
    const scope = resolveToolScope(
      "continue",
      { toolRegistry: reg },
      {
        lastTurnScope: active ? new Set(["p"]) : null,
        sessionActivatedPluginIds: new Set(),
        extensionToolsHeldBack: held,
      },
      new Set(),
      undefined,
      "ses",
    );
    return { reg, scope, tools: rebuildToolSchemas(reg, scope) };
  }
  function system({ reg, scope }) {
    const builder = new SystemPromptBuilder({ toolRegistry: reg, memoryManager: { getAgentsMd: () => "" } });
    builder.setToolScope(scope);
    return builder.build();
  }
  const user = { role: "user", content: "Make the same change twice." };
  const a = make("mcp_a", "mcp"),
    b = make("mcp_b", "mcp"),
    big = make("mcp_big", "mcp", "big over limit ".repeat(3000));
  const tiny = Array.from({ length: 201 }, (_, i) => make(`t${i}`, "mcp"));
  const normal = load([a, b]);
  const openingPrompt = system(normal);
  const { reg, tools, scope } = normal;
  const lookup = handleToolSearch(
    [{ name: "tool_search", input: { query: "multi_edit" }, id: "id_1" }],
    {
      loaded: tools,
      heldBack: reg.getToolCatalogForScope(scope),
      skills: [],
      definition: (name) => reg.getHeldBackDefinition(name, scope),
    },
    0,
  );
  assert.deepEqual(lookup.lookedUpToolNames, ["multi_edit"]);
  const follow = [
    user,
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "id_1", name: "tool_search", input: { query: "multi_edit" } }],
    },
    { role: "tool_result", toolUseId: "id_1", toolName: "tool_search", content: lookup.results[0].content },
  ];

  stage = "activation";
  // Exercise the actual local closure; if it moves, fail instead of silently testing a copy.
  const src = fs.readFileSync(source("engine/turn/query-loop"), "utf8").replace(/\r\n/g, "\n");
  const block = src.match(/^([ \t]*)const refreshActivatedTools = \(\) => \{([\s\S]*?)\n\1\};/m)?.[2];
  assert.ok(block);
  const refresh = new Script(`"use strict";\n${block}`);
  function activated(state, legacy = false) {
    const scope = state.scope;
    const before = system(state);
    const rebuild = () => rebuildToolSchemas(state.reg, scope);
    const self = {
      shouldDeferToolSchemas: (ids) =>
        shouldDeferToolSchemas({ toolRegistry: state.reg }, ids, undefined, scope.deferral),
      buildSystemPromptForScope: () => system(state),
    };
    scope.activePluginIds.add("p");
    if (legacy) {
      // Negative control: rebuild schemas without refreshing the matching system prompt.
      scope.deferral = self.shouldDeferToolSchemas(scope.activePluginIds);
      return [{ ...state, tools: rebuild() }, before];
    }
    const context = {
      scope,
      toolSchemas: state.tools,
      systemPrompt: before,
      self,
      effectiveSessionId: "ses",
      rebuildTurnToolSchemas: rebuild,
    };
    refresh.runInNewContext(context);
    return [{ ...state, tools: context.toolSchemas }, context.systemPrompt];
  }

  const all = createHash("sha256");
  const rows = [];
  async function send(vendor, model, state, sys = system(state), messages = follow) {
    let wire;
    const stub = async (_, init) => {
      assert.equal(wire, undefined);
      const raw = String(init.body);
      wire = JSON.parse(raw);
      // Hash the exact serialized string, including key order, escapes and line framing.
      const line = `${JSON.stringify(raw)}\n`;
      all.update(line);
      rows.push(hash(line));
      return new Response("refused", { status: 400 });
    };
    const provider = new VercelUnifiedProvider(
      vendor,
      "inert",
      vendor === "openrouter" ? "https://openrouter.ai/api/v1" : undefined,
      stub,
      { getRetiredModelId: noRetirementEvidence },
    );
    for await (const _ of provider.streamTurn({
      model,
      systemPrompt: sys,
      messages,
      tools: state.tools,
      enableThinking: false,
      promptCacheKey: "ses",
    })) {
      /* consume the local refusal */
    }
    assert.ok(wire);
    const systemItem =
      wire.system ??
      wire.instructions ??
      (wire.messages ?? wire.input)?.find((m) => m.role === "system" || m.role === "developer");
    assert.ok(systemItem);
    return {
      prefix: hash(JSON.stringify([wire.tools, systemItem, wire.prompt_cache_key])),
      full: rows.at(-1),
      deferred: state.scope.deferral,
    };
  }

  for (const [vendor, model] of [
    ["claude", "claude-haiku-4-5"],
    ["openai", "gpt-4o"],
    ["openrouter", "anthropic/claude-opus-5.6"],
  ]) {
    const cases = {};
    const added = load([a, b], true);
    const deferred = load([a, b, big]);
    for (const [key, ...params] of [
      ["open", normal, openingPrompt, [user]],
      ["search", normal],
      ["resume", load([a, b])],
      ["reordered", load([b, a])],
      ["activate", ...activated(load([a, b]))],
      ["activateBefore", ...activated(load([a, b]), true)],
      ["next", added],
      ["resumeAfterActivate", load([a, b])],
      ["large", deferred],
      ["largeReordered", load([big, b, a])],
      ["dropServerSaved", load([a, b], false, deferred.scope.deferral)],
      ["dropServerUnsaved", load([a, b])],
      ["count201", load(tiny)],
      ["count201Reordered", load([...tiny].reverse())],
      ["largeActivate", ...activated(load([a, b, big]))],
      ["largeResume", load([a, b, big], false, true)],
      ["differentDescription", load([make("mcp_a", "mcp", "description changed"), b])],
    ]) {
      stage = `capture-${rows.length + 1}`;
      cases[key] = await send(vendor, model, ...params);
    }
    stage = `invariants-${rows.length}`;
    assert.equal(cases.open.prefix, cases.search.prefix);
    assert.equal(cases.search.full, cases.resume.full);
    assert.equal(cases.search.full, cases.reordered.full);
    assert.equal(cases.activate.full, cases.next.full);
    assert.notEqual(cases.activateBefore.prefix, cases.next.prefix);
    assert.equal(cases.count201.full, cases.count201Reordered.full);
    assert.equal(cases.count201.deferred, true);
    assert.equal(cases.large.full, cases.largeActivate.full);
    assert.equal(cases.large.full, cases.largeResume.full);
    assert.equal(cases.large.full, cases.dropServerSaved.full);
  }
  stage = "offline";
  assert.equal(attempts, 0);
  assert.equal(rows.length, 51);
  return { rows, digest: all.digest("hex"), attempts };
}

if (process.argv[2] === "--worker") {
  const sendResult = (summary) => fs.writeFileSync(3, JSON.stringify(summary));
  worker().then(sendResult, () => {
    sendResult({ error: stage });
    process.exitCode = 2;
  });
} else if (process.argv.length === 4) {
  try {
    compare(process.argv[2], process.argv[3]);
  } catch {
    console.error(`Verification failed at ${stage} (check prerequisites and checkout compatibility).`);
    process.exitCode = 2;
  }
} else {
  console.error("Usage: node scripts/perf/bench-provider-requests.mjs <reference-tree> <candidate-tree>");
  process.exitCode = 2;
}
