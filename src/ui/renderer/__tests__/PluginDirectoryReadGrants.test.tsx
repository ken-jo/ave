import "../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../../../__tests__/support/deferred.js";
import { t } from "../../../i18n/index.js";
import type { PluginDirectoryReadSettingsRequest, PluginDirectoryReadSettingsResult } from "../../../shared/plugin-directory-read-settings.js";
import { PluginDirectoryReadGrants } from "../components/PluginDirectoryReadGrants.js";

describe("extension folder read settings", () => {
  it("asks the host to choose and confirm without sending a path", async () => {
    const request = vi.fn(async (): Promise<PluginDirectoryReadSettingsResult> => ({ ok: true, workerId: "worker", rows: [] }));
    render(<PluginDirectoryReadGrants pluginId="indexer" request={request} />);
    fireEvent.click(await screen.findByRole("button", { name: t("pluginDirectoryRead.choose") }));
    await waitFor(() => expect(request).toHaveBeenLastCalledWith({ pluginId: "indexer", action: "approve" }));
    expect(screen.queryByRole("button", { name: t("pluginDirectoryRead.revoke") })).toBeNull();
  });

  it("shows the named refusal when a previous holder has not released", async () => {
    const rows = [{ grantId: "grant", workerId: "worker", canonicalPath: String.raw`D:\approved`, revocationPending: true, active: false }];
    const request = vi.fn(async ({ action }: PluginDirectoryReadSettingsRequest): Promise<PluginDirectoryReadSettingsResult> =>
      action === "revoke" ? { ok: false, error: "plugin-read-root-revocation-pending" } : { ok: true, workerId: null, rows });
    render(<PluginDirectoryReadGrants pluginId="indexer" request={request} />);
    expect(await screen.findByText(rows[0].canonicalPath)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: t("pluginDirectoryRead.retryRevoke") }));
    expect(await screen.findByRole("alert")).toHaveTextContent(t("pluginDirectoryRead.plugin-read-root-revocation-pending"));
    expect(request).toHaveBeenCalledWith({ pluginId: "indexer", action: "revoke", grantId: "grant" });
  });

  it("shows the reason when reapproval is unavailable and distinguishes saved and active access", async () => {
    const request = vi.fn(async (): Promise<PluginDirectoryReadSettingsResult> => ({
      ok: true, workerId: null, approvalUnavailable: "plugin-read-root-changed",
      rows: [
        { grantId: "saved", workerId: "worker", canonicalPath: "D:\\saved", revocationPending: false, active: false },
        { grantId: "active", workerId: "worker", canonicalPath: "D:\\active", revocationPending: false, active: true },
      ],
    }));
    render(<PluginDirectoryReadGrants pluginId="indexer" request={request} />);
    expect(await screen.findByText(t("pluginDirectoryRead.plugin-read-root-changed"))).toBeVisible();
    expect(screen.queryByRole("button", { name: t("pluginDirectoryRead.choose") })).toBeNull();
    expect(screen.getByText(t("pluginDirectoryRead.saved"))).toBeVisible();
    expect(screen.getByText(t("pluginDirectoryRead.active"))).toBeVisible();
  });

  it.each([
    { confinement: "off", approvalUnavailable: undefined },
    { confinement: "on", approvalUnavailable: "plugin-read-root-holder-unavailable" as const },
  ])("shows the section without a running holder only with confinement $confinement", async ({ approvalUnavailable }) => {
    const request = vi.fn(async (): Promise<PluginDirectoryReadSettingsResult> => ({
      ok: true, workerId: null, rows: [], ...(approvalUnavailable ? { approvalUnavailable } : {}),
    }));
    render(<PluginDirectoryReadGrants pluginId="indexer" request={request} />);
    await waitFor(() => expect(request).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryAllByText(t("pluginDirectoryRead.title"))).toHaveLength(approvalUnavailable ? 1 : 0);
    expect(screen.queryAllByText(t("pluginDirectoryRead.plugin-read-root-holder-unavailable"))).toHaveLength(approvalUnavailable ? 1 : 0);
  });

  it("shows the failed restart when the runtime refresh arrives before the action response", async () => {
    let notify: ((payload: { pluginId: string }) => void) | undefined;
    const approval = deferred<PluginDirectoryReadSettingsResult>();
    const initial = { ok: true, workerId: "worker", rows: [] } as const;
    const saved = { ...initial, rows: [{
      grantId: "grant", workerId: "worker", canonicalPath: String.raw`D:\approved`, revocationPending: false, active: false,
    }] };
    const request = vi.fn(async ({ action }: PluginDirectoryReadSettingsRequest) =>
      action === "approve" ? approval.promise : initial);
    request.mockResolvedValueOnce(initial);
    render(<PluginDirectoryReadGrants pluginId="indexer" request={request}
      onPluginRuntimeUpdated={handler => { notify = handler; return () => {}; }} />);
    fireEvent.click(await screen.findByRole("button", { name: t("pluginDirectoryRead.choose") }));
    request.mockResolvedValueOnce(saved);
    act(() => { notify?.({ pluginId: "indexer" }); });
    expect(await screen.findByText(t("pluginDirectoryRead.saved"))).toBeVisible();
    approval.resolve({ ...initial, restart: "failed" });
    expect(await screen.findByRole("status")).toHaveTextContent(t("pluginDirectoryRead.restart-failed"));
    expect(screen.getByText(t("pluginDirectoryRead.saved"))).toBeVisible();
    request.mockResolvedValueOnce(saved);
    await act(async () => { notify?.({ pluginId: "indexer" }); });
    expect(screen.getByRole("status")).toHaveTextContent(t("pluginDirectoryRead.restart-failed"));
  });

  it("refreshes the open panel when a deferred restart activates the saved grant", async () => {
    let approved = false;
    let active = false;
    let notify: ((payload: { pluginId: string }) => void) | undefined;
    const unsubscribe = vi.fn();
    const request = vi.fn(async ({ action }: PluginDirectoryReadSettingsRequest): Promise<PluginDirectoryReadSettingsResult> => {
      if (action === "approve") approved = true;
      return {
        ok: true, workerId: "worker",
        rows: approved ? [{
          grantId: "grant", workerId: "worker", canonicalPath: String.raw`D:\approved`, revocationPending: false, active,
        }] : [],
        ...(action === "approve" ? { restart: "deferred" } : {}),
      };
    });
    const panel = render(<PluginDirectoryReadGrants pluginId="indexer" request={request}
      onPluginRuntimeUpdated={handler => { notify = handler; return unsubscribe; }} />);
    fireEvent.click(await screen.findByRole("button", { name: t("pluginDirectoryRead.choose") }));
    expect(await screen.findByText(t("pluginDirectoryRead.saved"))).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(t("pluginDirectoryRead.restart-deferred"));
    act(() => { notify?.({ pluginId: "another-plugin" }); });
    expect(request).toHaveBeenCalledTimes(2);
    active = true;
    act(() => { notify?.({ pluginId: "indexer" }); });
    expect(await screen.findByText(t("pluginDirectoryRead.active"))).toBeVisible();
    expect(screen.queryByText(t("pluginDirectoryRead.saved"))).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    panel.unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});
