import "../../../__tests__/support/mutation-admission-mocks.js";
import { describe } from "vitest";
import { registerWindowsRecoveryCells } from "../../../__tests__/support/mutation-admission-recovery.js";

// The full recovery matrix runs on Linux and macOS; Windows runs one representative cell per source and step.
describe.runIf(process.platform === "win32")("installed content mutation admission on Windows", () => {
  registerWindowsRecoveryCells();
});
