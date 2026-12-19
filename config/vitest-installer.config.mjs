export default ({ mode }) => ({
  test: {
    environment: "node",
    // Emulated x86 PowerShell exceeds the test budget on the ARM64 runner.
    ...(mode === "windows-arm64" && {
      testNamePattern: /^(?!.* > selects the native layout from a 32-bit shell without architecture variables$)/u,
    }),
  },
});
