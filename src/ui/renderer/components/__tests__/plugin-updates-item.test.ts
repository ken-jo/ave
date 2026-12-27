import { describe, expect, it, vi } from "vitest";
import { translate } from "../../../../i18n/translate.js";
import { UPDATE_PACKAGE_STATES, type PackageKind, type PackageUpdateView } from "../../../../shared/git-marketplace.js";
import { pluginUpdatesItem, type PluginUpdatesProps } from "../plugin-updates-item.js";

const t = (key: string, params?: Record<string, string | number>) => translate("ko", key, params);

describe("pluginUpdatesItem", () => {
  it("reports nothing when no update is pending, or when every one is applying, waiting or applied", () => {
    expect(item({ updates: [] })).toBeNull();
    expect(item({
      updates: (["automatic", "waiting", "applied"] as const).map((state) => ({ ...update("plugin", state, state, "2.0.0"), state })),
    })).toBeNull();
  });

  it("labels the count and lists every update in the explanation", () => {
    const status = item({
      updates: [
        update("plugin", "meeting", "Meeting", "2.0.0"),
        update("skill", "calendar", "Calendar", "1.4.0"),
        update("font", "dusk", "Dusk", "3.1.0"),
      ],
    });
    expect(status?.label).toBe("업데이트 3개");
    expect(status?.message).toBe("3개 업데이트 가능: Meeting → 2.0.0, Calendar → 1.4.0, Dusk → 3.1.0");
  });

  it("counts only the updates that need the user (design §18.7.5) and opens their review", () => {
    const onReview = vi.fn();
    const status = item({ updates: UPDATE_PACKAGE_STATES.map((state) => ({ ...update("plugin", `p-${state}`, `P ${state}`, "2.0.0"), state })), onReview });
    expect(status?.label).toBe("업데이트 5개");
    status?.actions?.[0]?.onClick();
    expect(onReview.mock.calls[0]?.[0].map((view: PackageUpdateView) => view.state)).toEqual([
      "needs-review",
      "manual",
      "failed",
      "applied-not-running",
      "approval-pending",
    ]);
  });

  it("counts an update that has waited 30 minutes for the conversation to pause, for Apply now (design §18.7.4)", () => {
    const status = item({
      updates: [
        { ...update("plugin", "meeting", "Meeting", "2.0.0"), state: "waiting", escalated: true },
        { ...update("plugin", "notes", "Notes", "2.0.0"), state: "waiting" },
      ],
    });
    expect(status?.label).toBe("업데이트 1개");
    expect(status?.message).toContain("Meeting");
    expect(status?.message).not.toContain("Notes");
  });

  it("skips until the next version, under a name that says so", () => {
    const onSkip = vi.fn();
    const status = item({ updates: [update("plugin", "meeting", "Meeting", "0.5.24")], onSkip });
    expect(status?.dismiss).toMatchObject({ label: "건너뛰기", ariaLabel: "이 업데이트를 다음 버전까지 건너뛰기", title: "다음 업데이트까지 건너뛰기" });
    status?.dismiss?.onClick();
    expect(onSkip).toHaveBeenCalledOnce();
  });

  it("offers no skip when every update it counts is required, since a required update ignores skips", () => {
    const status = item({ updates: [{ ...update("plugin", "meeting", "Meeting", "2.0.0"), state: "waiting", escalated: true, required: true }] });
    expect(status?.actions).toHaveLength(1);
    expect(status?.dismiss).toBeUndefined();
  });
});

function item(overrides: Partial<PluginUpdatesProps> & { updates: PackageUpdateView[] }) {
  return pluginUpdatesItem(t, { onSkip: vi.fn(), onReview: vi.fn(), ...overrides });
}

function update(kind: PackageKind, name: string, displayName: string, to: string): PackageUpdateView {
  return { key: { sourceId: "ave", kind, name }, displayName, from: "1.0.0", to, state: "manual" };
}
