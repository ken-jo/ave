import { describe, expect, it } from "vitest";
import { MAX_HTML_BYTES } from "../../tools/render-html.js";
import {
  buildRenderHtmlPreviewShell,
  RENDER_HTML_ADDRESS_START,
  RENDER_HTML_PARTITION,
  renderHtmlPageAddress,
  wrapRenderHtmlDocument,
} from "../render-html-preview.js";

describe("render_html preview document wrapper", () => {
  it("exports the strict network-deny partition name", () => {
    expect(RENDER_HTML_PARTITION).toBe("ave-render-html");
  });

  it("always emits the CSP meta as the first head child", () => {
    const wrapped = wrapRenderHtmlDocument(
      "<script>window.beforeCsp = true</script><head><title>Late head</title></head>",
      false,
    );

    expect(wrapped).toMatch(/^<!doctype html><html><head><meta http-equiv="Content-Security-Policy"/);
    expect(wrapped.indexOf("Content-Security-Policy")).toBeLessThan(wrapped.indexOf("window.beforeCsp"));
  });

  it("injects Ave theme tokens before user head content", () => {
    const wrapped = wrapRenderHtmlDocument(
      "<head><style>main{color:hsl(var(--primary));}</style></head><body><main>ok</main></body>",
      false,
      { primary: "340 80% 70%", background: "0 0% 98%" },
    );

    expect(wrapped.indexOf("Content-Security-Policy")).toBeLessThan(wrapped.indexOf("ave-render-html-theme"));
    expect(wrapped.indexOf("ave-render-html-theme")).toBeLessThan(wrapped.indexOf("main{color"));
    expect(wrapped).toContain("--primary:340 80% 70%;");
    expect(wrapped).toContain("--background:0 0% 98%;");
  });

  it("preserves normal body content inside the CSP-first shell", () => {
    const wrapped = wrapRenderHtmlDocument(
      "<!doctype html><html><head><title>Report</title></head><body><main>ok</main></body></html>",
      true,
    );

    expect(wrapped).toContain("<title>Report</title>");
    expect(wrapped).toContain("<body><main>ok</main></body>");
    expect(wrapped).toContain("script-src 'unsafe-inline' 'unsafe-eval'");
  });

  it("puts the whole page behind its policy into the address, whatever text it holds", () => {
    const address = renderHtmlPageAddress("<body><p>100% 보고서 #1 \uD800</p></body>", { primary: "340 80% 70%" });
    expect(address.startsWith(RENDER_HTML_ADDRESS_START)).toBe(true);
    const page = decodeURIComponent(address.slice(address.indexOf(",") + 1));
    expect(page).toMatch(/^<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src/);
    expect(page).toContain("--primary:340 80% 70%;");
    expect(page).toContain("<p>100% 보고서 #1 \uFFFD</p>");
  });

  it("keeps the address of the largest page Chromium has to open below its limit", () => {
    expect(renderHtmlPageAddress("가".repeat(Math.floor(MAX_HTML_BYTES / 3))).length).toBeLessThan(2 * 1024 * 1024);
  });

  it("builds a host-owned preview shell with an in-window JavaScript toggle", () => {
    const shell = buildRenderHtmlPreviewShell({
      html: "<script>window.beforeCsp = true</script><main>ok</main>",
      title: "Scripted report",
      allowScripts: false,
      requiresScripts: true,
      warnings: ["removed <iframe>"],
      themeTokens: { primary: "340 80% 70%" },
    });

    expect(shell).toMatch(/^<!doctype html><html><head><meta http-equiv="Content-Security-Policy"/);
    expect(shell).toContain("data-render-html-frame");
    expect(shell).toContain("data-render-html-script-toggle");
    expect(shell).toContain("JavaScript");
    expect(shell).toContain("removed &lt;iframe&gt;");
    expect(shell).toContain("--primary:340 80% 70%;");
    expect(shell).not.toContain("<script>window.beforeCsp = true</script>");
  });
});
