import "../assert-electron-node-vitest.mjs";
import "../lib/document-consumer-guard.mjs";
import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
import base from "../../config/vitest.analysis.config.js";
import { windowsPeImageDigest } from "../lib/windows-path-kind-image-digest.mjs";

// The suite's own plugins, global setup and host setup files, with one project that collects only the bench body.
const node = base.test?.projects?.find((project) => typeof project === "object" && project.test?.name === "node");
if (node === undefined) throw new Error("The node test project is missing from the analysis config");

// The main bundle compiles in the built path-facts helper's image digest; the bench pins the locally built helper the
// same way, so helper launches verify it and the warm path-facts session is available, as in a build.
const helper = new URL(`../../resources/windows-path-kind/${process.arch}/ave-path-kind.exe`, import.meta.url);
const pathKindSha256 = windowsPeImageDigest(readFileSync(helper));
const pathFactsSha256 = windowsPeImageDigest(readFileSync(new URL("ave_path_facts.dll", helper)));

export default defineConfig({
  ...base,
  define: { ...base.define, __AVE_WINDOWS_PATH_KIND_SHA256__: JSON.stringify(pathKindSha256), __AVE_WINDOWS_PATH_FACTS_SHA256__: JSON.stringify(pathFactsSha256) },
  test: {
    ...base.test,
    projects: [{
      extends: true,
      test: {
        name: "bench",
        environment: "node",
        setupFiles: node.test.setupFiles,
        include: ["scripts/perf/bench-win-powershell-classify.body.test.ts"],
      },
    }],
  },
});
