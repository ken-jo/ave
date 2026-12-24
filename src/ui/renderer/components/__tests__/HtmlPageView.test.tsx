// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderHtmlPageAddress } from "../../../../shared/render-html-preview.js";
import { openShareDialog } from "../../artifact-share/share-store.js";
import type { ChatPreviewTarget } from "../../preview/preview-targets.js";
import { HtmlPageView } from "../HtmlPageView.js";

vi.mock("../../artifact-share/share-store.js", () => ({ artifactShareApi: () => ({}), openShareDialog: vi.fn() }));

const page = (html: string): Extract<ChatPreviewTarget, { kind: "html" }> => ({
  id: "html:one", kind: "html", title: "render_html", sourceLabel: "builtin", createdOrder: 0,
  payload: { kind: "ave.render_html", title: "매출 보고서", html, height: 400, warnings: [] },
});

afterEach(() => {
  document.documentElement.removeAttribute("style");
  vi.clearAllMocks();
});

it("runs the page in its own guest, in the colours of the app, and asks for no host access", () => {
  document.documentElement.style.setProperty("--primary", "340 80% 70%");
  const { rerender } = render(<HtmlPageView target={page("<script>1</script>")} />);
  const guest = screen.getByTestId("html-page-webview");
  expect(guest.getAttribute("partition")).toBe("ave-render-html");
  expect(guest.getAttribute("src")).toBe(renderHtmlPageAddress("<script>1</script>", { primary: "340 80% 70%" }));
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

it.each(["private", "public"] as const)("offers to share the page it shows: %s", (mode) => {
  document.documentElement.style.setProperty("--primary", "340 80% 70%");
  render(<HtmlPageView target={page("<p>x</p>")} />);
  expect(screen.getByText("매출 보고서")).toBeVisible();
  fireEvent.click(screen.getByTestId(`share-artifact-${mode}`));
  expect(openShareDialog).toHaveBeenCalledExactlyOnceWith({
    mode, title: "매출 보고서", content: expect.objectContaining({ kind: "html", html: "<p>x</p>", themeTokens: { primary: "340 80% 70%" } }),
  });
});
