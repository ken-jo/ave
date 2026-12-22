import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { build } from "esbuild";
import { createBenchmarkRoot, runChild, withBenchmarkCleanup } from "./cleanup.js";

export async function runWindowBench(repo: string, args: string[]) {
  const git = (...flags: string[]) => execFileSync("git", ["-C", repo, ...flags], { encoding: "utf8" }).trim();
  if (!args.includes("--compare")) throw new Error("Expected --compare <revision>");
  const base = git("rev-parse", "--verify", "--end-of-options", `${args[args.indexOf("--compare") + 1]}^{commit}`);
  const changed = new Set(git("diff", "--no-renames", "--name-only", base, "--", "src").split("\n"));
  const root = createBenchmarkRoot(tmpdir());
  await withBenchmarkCleanup(root, () => {}, async signal => {
    for (const side of ["base", "head"]) {
      await build({
        absWorkingDir: repo, logOverride: { "empty-import-meta": "silent" }, platform: "node", bundle: true, format: "cjs", jsx: "automatic",
        external: ["react", "react-dom"], outfile: join(root, `${side}.cjs`),
        stdin: { resolveDir: repo, contents: [
          'export { TranscriptRenderer } from "./src/ui/renderer/components/TranscriptRenderer.tsx";',
          'export { TranscriptView } from "./src/ui/renderer/state/transcript-view.ts";',
          'export { TooltipProvider } from "./src/components/ui/tooltip.tsx";',
          'export { historyToEntries } from "./src/ui/renderer/utils/history.ts";',
          'export { serializeHistoryMessage } from "./src/shared/chat-history.ts";',
          'export { applyReasoningDelta, upsertStreamingAssistant } from "./src/lib/chat-stream-state.ts";',
        ].join("\n") },
        plugins: side === "head" ? [] : [{ name: "baseline", setup(context) {
          context.onLoad({ filter: /\.tsx?$/ }, ({ path }) => {
            const file = relative(repo, path).replaceAll("\\", "/");
            if (changed.has(file)) return { loader: file.endsWith(".tsx") ? "tsx" : "ts", contents: git("show", `${base}:${file}`) };
          });
        } }],
      });
    }
    await runChild(signal, repo, "node", ["--expose-gc", "--import", "tsx", join(import.meta.dirname, "window-worker.ts"),
      root, base, git("rev-parse", "HEAD"), ...args], { ...process.env, NODE_ENV: "production", NODE_PATH: join(repo, "node_modules") }, "inherit");
  });
}
