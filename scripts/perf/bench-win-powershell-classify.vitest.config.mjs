import "../assert-electron-node-vitest.mjs";
import "../lib/document-consumer-guard.mjs";
import { defineConfig } from "vitest/config";
import base from "../../config/vitest.analysis.config.js";

// The suite's own plugins, global setup and host setup files, with one project that collects only the bench body.
const node = base.test?.projects?.find((project) => typeof project === "object" && project.test?.name === "node");
if (node === undefined) throw new Error("The node test project is missing from the analysis config");

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    projects: [{
      extends: true,
      test: {
        name: "bench",
        environment: "node",
        setupFiles: node.test.setupFiles,
        include: ["scripts/perf/bench-win-powershell-classify.body.ts"],
      },
    }],
  },
});
