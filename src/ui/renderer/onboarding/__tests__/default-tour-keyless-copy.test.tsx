// A person who clears a step's binding sees no key badge, so the mounted tour must switch that step to keyless copy, and back
// when the binding returns, without restarting.
import "../../../../../test/renderer/setup.ts";
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SpotlightTour, type SpotlightTourApi } from "../../components/SpotlightTour.js";
import { __resetShortcutsForTest, setShortcutSettings } from "../../hooks/use-shortcuts.js";
import { FIRST_BOOT_SCENARIO_ID } from "../../../../shared/first-boot-tour.js";
import { makeMockAveApi } from "../../../../../test/renderer/mock-ave-api.js";

afterEach(() => { __resetShortcutsForTest(); });

const POINTING = /shown below|아래 표시된 단축키/u;

describe("first-boot tour copy follows live key bindings", () => {
  it("drops the badge sentence when the step's key is cleared mid-tour and restores it when rebound", () => {
    const { api, emitTourStart } = makeMockAveApi();
    render(<SpotlightTour api={{ tour: api.tour as unknown as SpotlightTourApi["tour"] }} scenarios={{}} />);
    act(() => { emitTourStart(FIRST_BOOT_SCENARIO_ID); });
    const tour = () => screen.getByTestId("spotlight-tour").textContent ?? "";
    expect(tour()).toMatch(POINTING);
    expect(screen.queryByTestId("spotlight-tour:key-hints")).not.toBeNull();

    act(() => { setShortcutSettings({ bindings: { "composer.sendNow": "" }, toggleWindow: null, enabled: false }); });
    expect(tour()).not.toMatch(POINTING);
    expect(screen.queryByTestId("spotlight-tour:key-hints")).toBeNull();

    act(() => { setShortcutSettings({ bindings: {}, toggleWindow: null, enabled: false }); });
    expect(tour()).toMatch(POINTING);
    expect(screen.queryByTestId("spotlight-tour:key-hints")).not.toBeNull();
  });
});
