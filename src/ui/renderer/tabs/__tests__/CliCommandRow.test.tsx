import "../../../../../test/renderer/setup.js";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLocale, setLocale, t } from "../../../../i18n/runtime.js";
import type { CliCommandResult, CliCommandStatus } from "../../../../shared/cli-command.js";
import { CliCommandRow } from "../CliCommandRow.js";

const status = vi.fn<() => Promise<CliCommandStatus>>();
const install = vi.fn<() => Promise<CliCommandResult>>();
const remove = vi.fn<() => Promise<CliCommandResult>>();

vi.mock("../../api-client.js", () => ({ getApi: () => ({ cliCommand: { status, install, remove } }) }));

const location = "C:\\Users\\alice\\AppData\\Local\\Ave\\bin\\ave.cmd";
let localeBeforeTest = getLocale();

beforeEach(() => {
  localeBeforeTest = getLocale();
  setLocale("en");
});

afterEach(() => {
  setLocale(localeBeforeTest);
  vi.clearAllMocks();
});

describe("CliCommandRow", () => {
  it("reads the state when it opens and installs on a click", async () => {
    status.mockResolvedValue({ state: "not-installed", location });
    install.mockResolvedValue({ ok: true, broadcast: true, status: { state: "installed", location } });
    render(<CliCommandRow />);
    expect(await screen.findByTestId("cli-command-state")).toHaveTextContent(t("localApiSurfaces.cliStateNotInstalled"));
    expect(status).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("cli-command-install"));
    await waitFor(() => expect(screen.getByTestId("cli-command-state")).toHaveTextContent(location));
    expect(install).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("cli-command-new-terminal")).toBeTruthy();
    expect(screen.getByTestId("cli-command-remove")).toBeTruthy();
    expect(screen.getByTestId("cli-command-uninstall-note")).toBeTruthy();
  });

  it("re-reads the state each time it is opened", async () => {
    status.mockResolvedValue({ state: "installed", location });
    const first = render(<CliCommandRow />);
    await screen.findByTestId("cli-command-remove");
    first.unmount();
    status.mockResolvedValue({ state: "stale", location });
    render(<CliCommandRow />);
    expect(await screen.findByTestId("cli-command-state")).toHaveTextContent(t("localApiSurfaces.cliStateStale", { location }));
    expect(status).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("cli-command-install")).toBeTruthy();
    expect(screen.getByTestId("cli-command-remove")).toBeTruthy();
  });

  it("offers the PATH line as a fallback once installed on macOS", async () => {
    const pathLine = "export PATH=\"$HOME/.local/bin:$PATH\"";
    const macLocation = "/Users/alice/.local/bin/ave";
    status.mockResolvedValue({ state: "installed", location: macLocation, pathLine });
    render(<CliCommandRow />);
    expect(await screen.findByTestId("cli-command-state")).toHaveTextContent(t("localApiSurfaces.cliStateInstalled", { location: macLocation }));
    expect(screen.getByTestId("cli-command-path-hint")).toHaveTextContent(t("localApiSurfaces.cliPathLineHint"));
    expect(screen.getByTestId("cli-command-path-line")).toHaveTextContent(pathLine);
    expect(screen.queryByTestId("cli-command-install")).toBeNull();
  });

  it("offers to finish the install when the PATH entry is missing on Windows", async () => {
    status.mockResolvedValue({ state: "not-on-path", location });
    install.mockResolvedValue({ ok: true, broadcast: true, status: { state: "installed", location } });
    render(<CliCommandRow />);
    expect(await screen.findByTestId("cli-command-state")).toHaveTextContent(t("localApiSurfaces.cliStatePathMissing", { location }));
    expect(screen.queryByTestId("cli-command-path-line")).toBeNull();
    fireEvent.click(screen.getByTestId("cli-command-install"));
    await waitFor(() => expect(screen.getByTestId("cli-command-state")).toHaveTextContent(t("localApiSurfaces.cliStateInstalled", { location })));
    expect(install).toHaveBeenCalledTimes(1);
  });

  it("never offers to overwrite a file it does not own", async () => {
    status.mockResolvedValue({ state: "occupied", location });
    render(<CliCommandRow />);
    expect(await screen.findByTestId("cli-command-state")).toHaveTextContent(t("localApiSurfaces.cliStateOccupied", { location }));
    expect(screen.queryByTestId("cli-command-install")).toBeNull();
    expect(screen.queryByTestId("cli-command-remove")).toBeNull();
  });

  it("explains a refused click and keeps the reported state", async () => {
    status.mockResolvedValue({ state: "installed", location });
    remove.mockResolvedValue({ ok: false, error: "user-keyboard-required", status: { state: "unsupported", location: "" } });
    render(<CliCommandRow />);
    fireEvent.click(await screen.findByTestId("cli-command-remove"));
    expect(await screen.findByTestId("cli-command-error")).toHaveTextContent(t("localApiSurfaces.cliErrorGesture"));
    expect(screen.getByTestId("cli-command-state")).toHaveTextContent(location);
  });

  it("explains an app path the command cannot use instead of hiding the row", async () => {
    status.mockResolvedValue({ state: "unusable-path", location, leftover: true });
    render(<CliCommandRow />);
    expect(await screen.findByTestId("cli-command-state")).toHaveTextContent(t("localApiSurfaces.cliStateUnusablePath"));
    expect(screen.queryByTestId("cli-command-install")).toBeNull();
    // A command installed before the path changed can still be taken out.
    remove.mockResolvedValue({ ok: true, broadcast: true, status: { state: "unusable-path", location, leftover: false } });
    fireEvent.click(screen.getByTestId("cli-command-remove"));
    await waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("cli-command-error")).toBeNull();
    expect(screen.queryByTestId("cli-command-remove")).toBeNull();
  });

  it("names each refusal in words rather than its code", async () => {
    const keys = {
      "too-long": "cliErrorTooLong", "read-failed": "cliErrorReadFailed", "write-failed": "cliErrorWriteFailed",
      "shim-failed": "cliErrorShimFailed", occupied: "cliErrorOccupied", "cli-command-unsupported": "cliErrorUnsupported",
      "unusable-path": "cliStateUnusablePath", "path-record-failed": "cliErrorPathRecord",
    } as const;
    for (const [error, key] of Object.entries(keys)) {
      status.mockResolvedValue({ state: "not-installed", location });
      install.mockResolvedValue({ ok: false, error: error as never, status: { state: "not-installed", location } });
      const view = render(<CliCommandRow />);
      fireEvent.click(await screen.findByTestId("cli-command-install"));
      const shown = await screen.findByTestId("cli-command-error");
      expect(shown).toHaveTextContent(t(`localApiSurfaces.${key}`));
      expect(shown.textContent).not.toContain(error);
      view.unmount();
    }
  });

  it("stays hidden where the command is not offered", async () => {
    status.mockResolvedValue({ state: "unsupported", location: "" });
    const { container } = render(<CliCommandRow />);
    await waitFor(() => expect(status).toHaveBeenCalled());
    expect(container.textContent).toBe("");
  });
});
