// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderHtmlPageAddress, renderHtmlThemeRule } from "../../../../shared/render-html-preview.js";
import { openShareDialog } from "../../artifact-share/share-store.js";
import type { ChatPreviewTarget } from "../../preview/preview-targets.js";
import { t } from "../../../../i18n/index.js";
import { HtmlPageView } from "../HtmlPageView.js";

vi.mock("../../artifact-share/share-store.js", () => ({ artifactShareApi: () => ({}), openShareDialog: vi.fn() }));

const page = (html: string): Extract<ChatPreviewTarget, { kind: "html" }> => ({
  id: "html:one", kind: "html", title: "render_html", sourceLabel: "builtin", createdOrder: 0,
  payload: { kind: "ave.render_html", title: "매출 보고서", html, warnings: [] },
});

afterEach(() => {
  document.documentElement.removeAttribute("style");
  delete document.documentElement.dataset.shell;
  window.history.replaceState(null, "", "/");
  vi.clearAllMocks();
});

it("says in the window of an opened computer that the page is seen only there", () => {
  window.history.replaceState(null, "", "/environment/?aveWindow=remote");
  render(<HtmlPageView target={page("<p>x</p>")} />);
  expect(screen.getByTestId("html-page-view").textContent).toContain("매출 보고서");
  expect(screen.getByRole("status").textContent).toBe(t("formatIpcError.onlyAtThisComputer"));
  expect(screen.queryByTestId("html-page-webview")).toBeNull();
});

it("runs the page in its own guest, in the colours of the app, and asks for no host access", () => {
  document.documentElement.style.setProperty("--primary", "340 80% 70%");
  const { rerender } = render(<HtmlPageView target={page("<script>1</script>")} />);
  const guest = screen.getByTestId("html-page-webview");
  expect(guest.getAttribute("partition")).toBe("ave-render-html");
  expect(guest.getAttribute("src")).toBe(renderHtmlPageAddress("<script>1</script>", { primary: "340 80% 70%", colorScheme: "light" }));
  expect(guest.getAttribute("webpreferences")).toBe("contextIsolation=yes, sandbox=yes, nodeIntegration=no, javascript=yes");
  for (const name of ["preload", "allowpopups", "nodeintegration"]) expect(guest.hasAttribute(name)).toBe(false);

  // Drawing the panel again must not start the page over; another page gets another guest.
  document.documentElement.style.setProperty("--primary", "0 0% 0%");
  rerender(<HtmlPageView target={page("<script>1</script>")} />);
  expect(screen.getByTestId("html-page-webview")).toBe(guest);
  expect(guest.getAttribute("src")).toContain(encodeURIComponent("--primary:340 80% 70%;"));
  rerender(<HtmlPageView target={page("<p>next</p>")} />);
  expect(screen.getByTestId("html-page-webview")).not.toBe(guest);
});

it("gives an open page the theme the app changes to, and shares it with that theme", async () => {
  const look = (shell: "light" | "dark", background: string) => {
    document.documentElement.dataset.shell = shell;
    document.documentElement.style.setProperty("--background", background);
  };
  look("light", "0 0% 100%");
  const { rerender } = render(<HtmlPageView target={page("<p>x</p>")} />);
  const guest = screen.getByTestId("html-page-webview");
  const address = guest.getAttribute("src");
  const calls: string[] = [];
  Object.assign(guest, {
    insertCSS: vi.fn(async (css: string) => { calls.push(css); return `key-${calls.length}`; }),
    removeInsertedCSS: vi.fn(async (key: string) => { calls.push(`without ${key}`); }),
  });
  const draw = async (shell: "light" | "dark", background: string) => {
    look(shell, background);
    await act(async () => { rerender(<HtmlPageView target={page("<p>x</p>")} />); });
  };
  const dark = renderHtmlThemeRule({ background: "210 20% 8%", colorScheme: "dark" });
  const darker = renderHtmlThemeRule({ background: "0 0% 0%", colorScheme: "dark" });

  // Changed while the page still loads: it takes the theme once it is there.
  await draw("dark", "210 20% 8%");
  expect(calls).toEqual([]);
  await act(async () => { fireEvent(guest, new Event("dom-ready")); });
  expect(calls).toEqual([dark]);
  await draw("dark", "0 0% 0%");
  expect(calls).toEqual([dark, darker, "without key-1"]);
  fireEvent.click(screen.getByTestId("share-artifact-private"));
  expect(openShareDialog).toHaveBeenCalledWith(expect.objectContaining({
    content: expect.objectContaining({ themeTokens: { background: "0 0% 0%", colorScheme: "dark" } }),
  }));
  // Back at the theme it was opened with, nothing inserted is left.
  await draw("light", "0 0% 100%");
  expect(calls.slice(3)).toEqual(["without key-2"]);
  expect(screen.getByTestId("html-page-webview")).toBe(guest);
  expect(guest.getAttribute("src")).toBe(address);
});

it.each(["private", "public"] as const)("offers to share the page it shows: %s", (mode) => {
  document.documentElement.style.setProperty("--primary", "340 80% 70%");
  render(<HtmlPageView target={page("<p>x</p>")} />);
  expect(screen.getByText("매출 보고서")).toBeVisible();
  fireEvent.click(screen.getByTestId(`share-artifact-${mode}`));
  expect(openShareDialog).toHaveBeenCalledExactlyOnceWith({
    mode, title: "매출 보고서", content: expect.objectContaining({ kind: "html", html: "<p>x</p>", themeTokens: { primary: "340 80% 70%", colorScheme: "light" } }),
  });
});
