import { readFileSync } from "node:fs";
import { join, win32 } from "node:path";
import {
  WINDOWS_PATH_KIND_PROFILE, WINDOWS_PATH_KIND_PROFILE_SETTINGS, windowsPathKindRustflags, windowsPathKindTarget,
  windowsPathKindToolPaths,
} from "../../../scripts/lib/windows-path-kind-build.mjs";

/** A structurally valid pinned-toolchain identity for `root`'s rust-toolchain.toml, without a Rust install. */
export function windowsRustTestIdentity(root, arch = "x64") {
  const toolchain = /^channel = "(.*)"/mu.exec(readFileSync(join(root, "rust-toolchain.toml"), "utf8"))?.[1];
  if (!toolchain) throw new Error("Missing fixture toolchain");
  const rustupRoot = "C:\\example\\.rustup";
  const host = "x86_64-pc-windows-msvc";
  const tools = windowsPathKindToolPaths(rustupRoot, toolchain, host);
  const sysroot = win32.dirname(win32.dirname(tools.rustc));
  const programFiles = "C:\\Program Files (x86)";
  const sdk = win32.join(programFiles, "Windows Kits", "10", "Lib", "10.0.12345.0");
  const sdkImports = win32.join(sdk, "um", arch);
  const msvc = `C:\\example\\VC\\Tools\\MSVC\\14.0.12345\\lib\\${arch}`;
  const staticCrt = [win32.join(msvc, "libcmt.lib"), win32.join(msvc, "libvcruntime.lib"), win32.join(sdk, "ucrt", arch, "libucrt.lib")];
  const rustlib = win32.join(sysroot, "lib", "rustlib");
  const targetLib = win32.join(rustlib, windowsPathKindTarget(arch), "lib");
  const suffix = "0123456789abcdef";
  const files = paths => paths.map(path => ({ path, sha256: "0".repeat(64) }));
  const inputs = {
    systemRoot: "C:\\Windows", sysroot, sdkImports, staticCrt,
    tools: files([
      win32.join(programFiles, "Microsoft Visual Studio", "Installer", "vswhere.exe"), ...Object.values(tools),
      win32.join(sysroot, "bin", `rustc_driver-${suffix}.dll`), win32.join(sysroot, "bin", `std-${suffix}.dll`),
    ]),
    rustLibraries: files([
      ...["alloc", "cfg_if", "compiler_builtins", "core", "getopts", "hashbrown", "panic_abort", "panic_unwind", "proc_macro",
        "profiler_builtins", "rustc_demangle", "rustc_literal_escaper", "rustc_std_workspace_alloc", "rustc_std_workspace_core",
        "rustc_std_workspace_std", "std", "std_detect", "sysroot", "test", "unwind", "windows_targets"]
        .map(name => win32.join(targetLib, `lib${name}-${suffix}.rlib`)),
      win32.join(targetLib, `std-${suffix}.dll`), win32.join(targetLib, `std-${suffix}.dll.lib`),
      ...["intrinsic", "liballoc", "libcore", "libstd"].map(name => win32.join(rustlib, "etc", `${name}.natvis`)),
    ]),
    libraries: files([
      ...["advapi32.lib", "bcrypt.lib", "crypt32.lib", "dbghelp.lib", "iphlpapi.lib", "kernel32.lib", "ntdll.lib", "ole32.lib", "oleaut32.lib",
        "shell32.lib", "user32.lib", "userenv.lib", "ws2_32.lib"].map(name => win32.join(sdkImports, name)),
      ...staticCrt,
    ]),
  };
  return {
    toolchain, compiler: `release: ${toolchain}\nhost: ${host}`, host, target: windowsPathKindTarget(arch), rustupRoot, ...tools, inputs,
    profile: WINDOWS_PATH_KIND_PROFILE, profileSettings: WINDOWS_PATH_KIND_PROFILE_SETTINGS,
    rustflags: windowsPathKindRustflags(tools.linker, inputs),
  };
}
