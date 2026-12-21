const { join } = require("node:path");
const { sign } = require("app-builder-lib/out/codeSign/macCodeSign.js");

exports.sign = async function signApplication(options) {
  const daemon = join(options.app, "Contents", "Resources", "ave-core", "arm64", "ave-core");
  return sign({
    ...options,
    optionsForFile(file) {
      // No inherited JIT or library validation exceptions for the native daemon.
      if (file === daemon) return { entitlements: [], hardenedRuntime: true, additionalArguments: ["--identifier", "ave-core"] };
      return options.optionsForFile(file);
    },
  });
};
