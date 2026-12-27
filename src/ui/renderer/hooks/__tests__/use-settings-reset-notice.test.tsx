// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useSettingsResetNotice } from "../use-settings-reset-notice.js";

function mount(answer: unknown) {
  const api = { takeDamagedSettingsNotice: vi.fn(async () => answer), revealDamagedSettings: vi.fn(async () => undefined) };
  const pushToast = vi.fn();
  renderHook(() => useSettingsResetNotice(api as never, pushToast));
  return { api, pushToast };
}

describe("useSettingsResetNotice", () => {
  it("says it once, with a button that shows the kept file", async () => {
    const { api, pushToast } = mount(true);
    await waitFor(() => expect(pushToast).toHaveBeenCalledOnce());
    const notice = pushToast.mock.calls[0]?.[0];
    expect(notice).toMatchObject({ severity: "warning" });
    notice.action.run();
    expect(api.revealDamagedSettings).toHaveBeenCalledOnce();
  });

  it.each([[false], [{ ok: false, error: "unauthorized-frame" }]])("says nothing on %j", async (answer) => {
    const { api, pushToast } = mount(answer);
    await api.takeDamagedSettingsNotice.mock.results[0]?.value;
    expect(pushToast).not.toHaveBeenCalled();
  });
});
