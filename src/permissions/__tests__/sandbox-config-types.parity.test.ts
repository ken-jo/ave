import { expectTypeOf, it } from "vitest";
import type {
  FilesystemConfig as LinkedFilesystemConfig,
  FilesystemPathEntry as LinkedFilesystemPathEntry,
  NetworkConfig as LinkedNetworkConfig,
  ParentProxyRouter as LinkedParentProxyRouter,
  SandboxAskCallback as LinkedSandboxAskCallback,
  SandboxAskContext as LinkedSandboxAskContext,
  SandboxRuntimeConfig as LinkedSandboxRuntimeConfig,
  WindowsBinShell as LinkedWindowsBinShell,
  WindowsConfig as LinkedWindowsConfig,
} from "@anthropic-ai/sandbox-runtime";
import type {
  AdmittedWindowsEntry as LinkedAdmittedWindowsEntry,
  WindowsAdmission as LinkedWindowsAdmission,
} from "@anthropic-ai/sandbox-runtime/dist/sandbox/windows-sandbox-utils.js";
import type {
  AdmittedWindowsEntry,
  FilesystemConfig,
  FilesystemPathEntry,
  NetworkConfig,
  ParentProxyRouter,
  SandboxAskCallback,
  SandboxAskContext,
  SandboxRuntimeConfig,
  WindowsAdmission,
  WindowsBinShell,
  WindowsConfig,
} from "../sandbox-config-types.js";

it("matches the linked sandbox contracts", () => {
  expectTypeOf<AdmittedWindowsEntry>().toEqualTypeOf<LinkedAdmittedWindowsEntry>();
  expectTypeOf<FilesystemConfig>().toEqualTypeOf<LinkedFilesystemConfig>();
  expectTypeOf<FilesystemPathEntry>().toEqualTypeOf<LinkedFilesystemPathEntry>();
  expectTypeOf<NetworkConfig>().toEqualTypeOf<LinkedNetworkConfig>();
  expectTypeOf<ParentProxyRouter>().toEqualTypeOf<LinkedParentProxyRouter>();
  expectTypeOf<SandboxAskCallback>().toEqualTypeOf<LinkedSandboxAskCallback>();
  expectTypeOf<SandboxAskContext>().toEqualTypeOf<LinkedSandboxAskContext>();
  // Compare the structure of the credential intersections with the inferred objects.
  expectTypeOf<Omit<SandboxRuntimeConfig, "windows">>().branded.toEqualTypeOf<Omit<LinkedSandboxRuntimeConfig, "windows">>();
  expectTypeOf<WindowsAdmission>().toEqualTypeOf<LinkedWindowsAdmission>();
  expectTypeOf<WindowsBinShell>().toEqualTypeOf<LinkedWindowsBinShell>();
  expectTypeOf<WindowsConfig>().toEqualTypeOf<Omit<LinkedWindowsConfig, "srtWin">>();
});
