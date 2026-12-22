// Browser tools may use only allow-listed CDP methods; uploads require picker approval and privileged page data stays inaccessible.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = resolve(__dirname, "../../../..");

const MODULES = [
  ...readdirSync(join(REPO, "src/main/browser"))
    .filter((name) => name.endsWith(".ts"))
    .map((name) => `src/main/browser/${name}`),
  "src/tools/browser-tools.ts",
  "src/tools/browser-tools-execute.ts",
];

const ALLOWED_CDP_METHODS = new Set([
  "Accessibility.enable",
  "Accessibility.getFullAXTree",
  "Accessibility.getPartialAXTree",
  "DOM.enable",
  "DOM.getDocument",
  "DOM.performSearch",
  "DOM.discardSearchResults",
  "DOM.describeNode",
  "DOM.focus",
  "DOM.setFileInputFiles",
  "DOM.scrollIntoViewIfNeeded",
  "DOM.getContentQuads",
  "DOM.getBoxModel",
  "DOM.getNodeForLocation",
  "Input.dispatchMouseEvent",
  "Input.dispatchTouchEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  "Input.setInterceptDrags",
  "Input.dragIntercepted",
  "Input.dispatchDragEvent",
  "Input.cancelDragging",
  "Page.enable",
  "Page.captureScreenshot",
  "Emulation.setDeviceMetricsOverride",
  "Emulation.clearDeviceMetricsOverride",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.frameNavigated",
  "Page.frameDetached",
  "Page.frameRequestedNavigation",
  "Page.frameStartedNavigating",
  "DOM.documentUpdated",
]);

// `"Domain.method"` string literals: every CDP method name these modules spell.
const CDP_LITERAL = /["'`]([A-Z][A-Za-z]+\.[a-z][A-Za-z]+)["'`]/g;

describe("browser tool CDP surface", () => {
  it("covers the expected modules", () => {
    expect(MODULES).toEqual(expect.arrayContaining([
      "src/main/browser/browser-actions.ts",
      "src/main/browser/browser-snapshot.ts",
      "src/main/browser/browser-tab-registry.ts",
    ]));
  });

  it.each(MODULES)("%s names only allow-listed DevTools methods", (path) => {
    const source = readFileSync(join(REPO, path), "utf8");
    const layoutProbe = path === "src/main/browser/browser-layout-probe.ts";
    const evalModule = path === "src/main/browser/browser-eval.ts";
    const guardModule = path === "src/main/browser/browser-action-guard.ts";
    const pageFetchModule = path === "src/main/browser/browser-page-fetch.ts";
    if (layoutProbe) {
      expect(source.match(/session\.send\(/g)).toHaveLength(1);
      expect(source).toContain(`expression: "({ width: innerWidth, height: innerHeight, visible: document.visibilityState !== 'hidden' })", returnByValue: true`);
      expect(source.match(/expression:/g)).toHaveLength(1);
      expect(source).toContain('browserLayoutReady(session: CdpSession)');
    }
    if (evalModule) {
      expect(source.match(/(["'])Runtime\.evaluate\1/g)).toHaveLength(1);
      expect(source).toContain("withGuardedAction(");
      expect(source).toContain('tab.targetKind === "popup"');
      expect(source).toContain("tab.openerTabId !== null");
      expect(source).toContain("userGesture: false");
      expect(source).toContain("awaitPromise: true");
      expect(source).toContain("returnByValue: true");
      expect(source).toContain("Runtime.enable");
      expect(source).toContain("Runtime.executionContextCreated");
      expect(source).toContain("uniqueContextId");
      expect(source).toContain("contextId");
      expect(source).toContain("guarded.initialFrameId");
      expect(source).toContain("isDefault");
    }
    if (guardModule) {
      expect(source).not.toMatch(/\.send\(\s*["']Runtime\.(?:evaluate|enable|disable)["']/);
    }
    if (!evalModule && !layoutProbe) {
      expect(source).not.toMatch(/\.send\(\s*["']Runtime\.evaluate["']/);
    }
    if (pageFetchModule) {
      expect(source.match(/\.cookies\b/g)).toHaveLength(1);
      expect(source).toContain("const url = hopValidated.url;");
      expect(source).toContain("await session.cookies.get({ url })");
      expect(source.indexOf("cross-origin-redirect")).toBeGreaterThan(-1);
      expect(source.indexOf("cross-origin-redirect")).toBeLessThan(source.indexOf("await session.cookies.get({ url })"));
      expect(source.indexOf("const url = hopValidated.url;")).toBeLessThan(source.indexOf("await session.cookies.get({ url })"));
    }
    const named = [...source.matchAll(CDP_LITERAL)].flatMap((match) => match[1] === undefined ? [] : [match[1]]);
    const siteNavigation = path === "src/main/browser/browser-site-navigation.ts";
    const siteMethods = new Set(["Fetch.requestPaused", "Fetch.continueRequest", "Fetch.failRequest", "Fetch.enable"]);
    const evalMethods = new Set([
      "Runtime.evaluate",
      "Runtime.enable",
      "Runtime.disable",
      "Runtime.executionContextCreated",
      "Runtime.executionContextDestroyed",
      "Runtime.executionContextsCleared",
    ]);
    const guardRuntimeMethods = new Set(["Runtime.evaluate", "Runtime.enable", "Runtime.disable"]);
    const selection = path === "src/main/browser/browser-actions.ts" || guardModule;
    const domSnapshot = path === "src/main/browser/browser-dom-snapshot.ts";
    if (domSnapshot) {
      expect(source).toContain("export const DOM_SNAPSHOT_SCRIPT = `function(");
      expect(source).not.toMatch(/DOM_SNAPSHOT_SCRIPT\s*=\s*`[^`]*\$\{/);
      expect(source).not.toMatch(/Runtime\.callFunctionOn[^\n]*functionDeclaration:/);
      expect(source).not.toMatch(/Runtime\.callFunctionOn[^\n]*expression:/);
    }
    const captureScroll = new Set([
      "src/main/browser/browser-capture-scroll.ts",
      "src/main/browser/browser-capture.ts",
      "src/main/browser/browser-workspace-capture.ts",
    ]);
    const selectionMethods = new Set(["Page.createIsolatedWorld", "DOM.resolveNode", "Runtime.callFunctionOn", "Runtime.releaseObject"]);
    // An action's navigation watch reads its own document request's response headers to tell a saved response from a shown one. It enables
    // the domain with no body buffers at all and names nothing else in it: no body, cookie, header-override or interception method.
    const navigationWatch = path === "src/main/browser/browser-actions.ts";
    const navigationMethods = new Set(["Network.enable", "Network.disable", "Network.responseReceived", "Network.loadingFailed"]);
    if (navigationWatch) {
      expect(source.match(/["']Network\.enable["']/g)).toHaveLength(1);
      expect(source).toContain('cdp.send("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 })');
    }
    expect(named.filter((method) => !ALLOWED_CDP_METHODS.has(method) && !(siteNavigation && siteMethods.has(method))
      && !(selection && selectionMethods.has(method)) && !(navigationWatch && navigationMethods.has(method)) && !(path === "src/main/browser/browser-actions.ts" && method === "Emulation.setFocusEmulationEnabled")
      && !(layoutProbe && method === "Runtime.evaluate")
      && !(guardModule && guardRuntimeMethods.has(method))
      && !(evalModule && evalMethods.has(method))
      && !(domSnapshot && (method === "Page.createIsolatedWorld" || method === "Runtime.callFunctionOn"))
      && !(captureScroll.has(path) && ["Page.createIsolatedWorld", "Runtime.callFunctionOn"].includes(method)))).toEqual([]);
    for (const forbidden of [
      /\bRuntime\./,
      /\bNetwork\./,
      /\bStorage\./,
      /\bFetch\./,
      /\bsetDownloadBehavior\b/,

      /\bexecuteJavaScript\b/,
      /\.cookies\b/,
      /\.cookies\.(?:set|remove|flushStore|on)\b/,
    ]) {
      if (layoutProbe && forbidden.source === "\\bRuntime\\.") continue;
      if (siteNavigation && forbidden.source === "\\bFetch\\.") continue;
      let checked = selection ? source.replace(/(["'])Runtime\.(?:callFunctionOn|releaseObject)\1/g, '""') : source;
      if (guardModule) {
        checked = checked
          .replace('const runtimeEval = method === "Runtime.evaluate";', "")
          .replace('const runtimeToggle = method === "Runtime.enable" || method === "Runtime.disable";', "");
      }
      if (evalModule) {
        checked = checked.replace(
          /(["'])Runtime\.(?:evaluate|enable|disable|executionContextCreated|executionContextDestroyed|executionContextsCleared)\1/g,
          '""',
        );
      }
      if (pageFetchModule && forbidden.source === "\\.cookies\\b") {
        checked = checked.replace("await session.cookies.get({ url })", "");
      }
      if (domSnapshot) checked = checked.replace(/(["'])Runtime\.callFunctionOn\1/g, '""');
      if (navigationWatch) checked = checked.replace(/(["'])Network\.(?:enable|disable|responseReceived|loadingFailed)\1/g, '""');
      if (captureScroll.has(path)) {
        expect(source).toContain("captureScrollParameters(");
        checked = checked.replace(/(["'])Runtime\.callFunctionOn\1/g, '""');
      }
      expect(checked, `${path} must not use ${forbidden}`).not.toMatch(forbidden);
    }
  });

  it("restricts the file effect to broker-produced paths and a live file input", () => {
    const actions = readFileSync(join(REPO, "src/main/browser/browser-actions.ts"), "utf8");
    const guard = readFileSync(join(REPO, "src/main/browser/browser-action-guard.ts"), "utf8");
    const execute = readFileSync(join(REPO, "src/tools/browser-tools-execute.ts"), "utf8");
    expect(actions.match(/send\("DOM\.setFileInputFiles"/g)).toHaveLength(1);
    expect(actions).toContain("selection.dispatch(options");
    expect(guard).toContain('const upload = method === "DOM.setFileInputFiles"');
    expect(guard).toContain('mainDocumentContainsNode(document.root, inputNode)');
    expect(guard).toContain('described.node?.nodeName?.toUpperCase() !== "INPUT"');
    expect(execute).toContain('[BROWSER_TOOL.upload]: ["tabId", "ref"]');
  });

  it("keeps dynamic dispatch confined to the checked session adapter", () => {
    const source = readFileSync(join(REPO, "src/main/browser/browser-actions.ts"), "utf8");
    const sends = [...source.matchAll(/\.send\(\s*([^,)]+)/g)].flatMap((match) => match[1] === undefined ? [] : [match[1].trim()]);
    expect(sends.length).toBeGreaterThan(10);
    // The one pass-through is the session wrapper that forwards to webContents.debugger.
    expect(sends.filter((argument) => !/^"[A-Z][A-Za-z]+\.[a-z][A-Za-z]+"$/.test(argument))).toEqual(["method", "method"]);
    expect(source).toContain("const sent = session.send(method, params);");
  });

  it("limits direct session calls to focus preparation, main-document proof and sequence teardown", () => {
    const source = readFileSync(join(REPO, "src/main/browser/browser-actions.ts"), "utf8");
    const start = source.indexOf("async function targetFor(");
    const body = source.slice(start, source.indexOf("\n}\n", start));
    // Direct focus setup and cleanup route no OS input; all interactive effects still use the checked wrapper.
    expect([...body.matchAll(/session\.send\("[^"]+"[^)]*\)/g)].map((match) => match[0])).toEqual([
      'session.send("Emulation.setFocusEmulationEnabled", { enabled: true })',
      'session.send("Runtime.callFunctionOn", captureScrollParameters(position)',
      'session.send("Runtime.callFunctionOn", restoreCaptureStickyParameters(executionContextId)',
      'session.send("Runtime.callFunctionOn", clearSomOverlayParameters(executionContextId)',
      'session.send("DOM.getDocument", { depth: -1, pierce: true })',
      'session.send("Runtime.releaseObject", { objectId })',
      'session.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] })',
      'session.send("Input.dispatchDragEvent", { type: "dragCancel", ...destination })',
      'session.send("Input.cancelDragging")',
      'session.send("Input.setInterceptDrags", { enabled: false })',
      'session.send("Emulation.setFocusEmulationEnabled", { enabled: false })',
    ]);
  });

  it("keeps capture scrolling in a fixed isolated-world function", () => {
    const scroll = readFileSync(join(REPO, "src/main/browser/browser-capture-scroll.ts"), "utf8");
    const capture = readFileSync(join(REPO, "src/main/browser/browser-capture.ts"), "utf8");
    const workspace = readFileSync(join(REPO, "src/main/browser/browser-workspace-capture.ts"), "utf8");
    const actions = readFileSync(join(REPO, "src/main/browser/browser-actions.ts"), "utf8");
    expect(scroll).toContain('const CAPTURE_SCROLL = `function(x, y)');
    expect(scroll).toContain('cdp.send("Runtime.callFunctionOn", captureScrollParameters(position))');
    expect(scroll).not.toContain("requestAnimationFrame");
    for (const [source, restore] of [[capture, 'captureScrollParameters(scrollRestore)'], [workspace, 'captureScrollParameters(position)'], [actions, 'captureScrollParameters(position)'], [actions, 'restoreCaptureStickyParameters(executionContextId)'], [actions, 'clearSomOverlayParameters(executionContextId)']] as const) {
      expect(source).toContain(restore);
      expect(source).not.toMatch(/Runtime\.callFunctionOn[^\n]*functionDeclaration:/);
      expect(source).not.toMatch(/Runtime\.callFunctionOn[^\n]*expression:/);
    }
    const scripts = readFileSync(join(REPO, "src/main/browser/browser-action-scripts.ts"), "utf8");
    expect(scripts).not.toMatch(/(?:SYNC_CONTROLLED_INPUT_VALUE|READ_EDITABLE_TEXT|PAGE_HAS_FOCUS|WAIT_FOR_DOM_SETTLE|WAIT_FOR_TEXT_MUTATION|SHADOW_HIT_TEST)\s*=\s*(?:async\s*)?`[^`]*\$\{/);
  });

  it("keeps browser_fetch confined to pinned sockets with same-origin redirects, direct proxy routes, safe headers, and host cookie pinning", () => {
    const fetchSource = readFileSync(join(REPO, "src/main/browser/browser-page-fetch.ts"), "utf8");
    const guardSource = readFileSync(join(REPO, "src/main/browser/browser-action-guard.ts"), "utf8");
    expect(guardSource).toContain('const runtimeEval = method === "Runtime.evaluate"');
    expect(guardSource).toContain("uniqueContextId");
    expect(fetchSource).toContain("fetchAddressCheckedResponse(");
    expect(fetchSource).toContain("createPinnedFetch(");
    expect(fetchSource).toContain("routeFromPac(");
    expect(fetchSource).toContain("session.resolveProxy(");
    expect(fetchSource).toContain('route.kind !== "DIRECT"');
    expect(fetchSource).toContain("isAllowedBrowserFetchRequestHeader(");
    expect(fetchSource).toContain('classifyAddress(address) === "public"');
    expect(fetchSource).toContain("fatal: true");
    expect(fetchSource).toContain("await session.cookies.get({ url })");
    expect(fetchSource).toContain('"set-cookie"');
    expect(fetchSource).toContain('"cookie"');
    expect(fetchSource).toContain('"authorization"');
    expect(fetchSource).toContain('tab.targetKind === "popup"');
    expect(fetchSource).toContain("tab.openerTabId !== null");
    expect(fetchSource).toContain("options.approvedOrigin");
    expect(fetchSource).toContain("screenEgressRequest(");
    expect(fetchSource).not.toContain("session.fetch");
    expect(fetchSource).not.toContain("fetchPublicHttpResponse");
  });

  it("bans host VM modules, dynamic Function constructors, and direct eval across browser modules", () => {
    const codeModules = [...new Set([...MODULES, "src/tools/browser-code-catalog.ts", "src/shared/browser-code-signatures.ts"])];
    const bans = [
      /["']node:vm["']/,
      /\bnew\s+Function\b/,
      /(?<![.\w$])eval\s*\(/,
    ];
    for (const path of codeModules) {
      const source = readFileSync(join(REPO, path), "utf8");
      for (const ban of bans) {
        expect(source, `${path} must not contain ${ban}`).not.toMatch(ban);
      }
    }
  });

  it("ensures no main-process code path imports the browser code AST interpreter module", () => {
    const walkSrcTs = (dirPath: string): string[] => {
      const found: string[] = [];
      for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
        const full = join(dirPath, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "__tests__") continue;
          found.push(...walkSrcTs(full));
        } else if ((entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) && !entry.name.includes(".test.")) {
          found.push(full);
        }
      }
      return found;
    };
    const allSrc = walkSrcTs(join(REPO, "src"));
    const importerFiles: string[] = [];
    for (const file of allSrc) {
      const source = readFileSync(file, "utf8");
      if (/(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)["'][^"']*browser-code-sandbox(?:\.[cm]?[jt]s)?["']/.test(source)) {
        importerFiles.push(file.slice(REPO.length + 1).replaceAll("\\", "/"));
      }
    }
    expect(importerFiles).toEqual(["src/main/browser/browser-code-sandbox-child-main.ts"]);
  });

  it("keeps the code sandbox child isolated from Electron/OS/VM modules and pinned with Node permission flags", () => {
    const forbiddenImports = [
      /["']electron["']/,
      /["']node:(?:fs|child_process|net|http|https|dgram|tls|worker_threads|vm|inspector|module)(?:\/[^"']*)?["']/,
      /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)["'](?:fs|child_process|net|http|https|dgram|tls|worker_threads|vm|inspector|module)(?:\/[^"']*)?["']/,
    ];
    for (const path of ["src/main/browser/browser-code-sandbox.ts", "src/main/browser/browser-code-sandbox-child-main.ts"]) {
      const source = readFileSync(join(REPO, path), "utf8");
      for (const pattern of forbiddenImports) {
        expect(source, `${path} must not import ${pattern}`).not.toMatch(pattern);
      }
    }
    const sandbox = readFileSync(join(REPO, "src/main/browser/browser-code-sandbox.ts"), "utf8");
    const protocol = readFileSync(join(REPO, "src/main/browser/browser-code-sandbox-protocol.ts"), "utf8");
    for (const cap of ["maxCodeChars", "maxSteps", "maxCallDepth", "maxBrowserCalls", "maxCollectionSize", "maxPrints"]) {
      expect(protocol).toContain(cap);
    }
    expect(sandbox).toContain("BrowserCodeHostRefusalAbort");
    // browser_execute's 120 s deadline is the single policy entry, passed as the run's execution budget.
    const execute = readFileSync(join(REPO, "src/tools/browser-tools-execute.ts"), "utf8");
    expect(execute).toContain("executionBudgetMs: TOOL_TIMEOUT_POLICY.browserCodeMaxMs");
    expect(readFileSync(join(REPO, "src/main/browser/browser-code-sandbox-process.ts"), "utf8"))
      .toContain("options.executionBudgetMs ?? TOOL_TIMEOUT_POLICY.browserCodeMaxMs");

    const processLauncher = readFileSync(join(REPO, "src/main/browser/browser-code-sandbox-process.ts"), "utf8");
    expect(processLauncher).toContain("--disallow-code-generation-from-strings");
    expect(processLauncher).toContain("--permission");
    expect(processLauncher).toContain("--allow-fs-read=");
    expect(processLauncher).toContain("--max-old-space-size=");
    expect(processLauncher).not.toContain("--allow-fs-write");
    expect(processLauncher).not.toContain("--allow-child-process");
    expect(processLauncher).not.toContain("--allow-worker");
    expect(processLauncher).not.toContain("--allow-addons");
    expect(processLauncher).not.toContain("--allow-wasi");
    expect(processLauncher).not.toContain("runBrowserCodeInSandbox");
  });
});
