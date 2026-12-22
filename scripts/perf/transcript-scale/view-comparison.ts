import { execFileSync } from "node:child_process";
import { join, relative } from "node:path";
import { build } from "esbuild";
import { runChild } from "./cleanup.js";

// Bundle both trees with the same dependencies. Read changed modules from the base
// object database so a dirty working tree can be measured without switching it.
export async function compareViews(signal: AbortSignal, repo: string, root: string, base: string, head: string,
  sizes: number[], trials: number, json: boolean) {
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  const changed = new Set(git("diff", "--name-only", "--no-renames", base, "--", "src").split("\n"));
  for (const side of ["base", "head"]) {
    const view = "./src/ui/renderer/state/transcript-view.ts";
    const hasView = side === "head" || git("ls-tree", "--name-only", base, "--", view).trim();
    await build({
      absWorkingDir: repo, bundle: true, platform: "node", format: "cjs", external: ["react", "react-dom"], jsx: "automatic",
      outfile: join(root, `${side}.cjs`),
      stdin: { resolveDir: repo, contents: [
        'export { TranscriptRenderer } from "./src/ui/renderer/components/TranscriptRenderer.tsx";',
        'export { TooltipProvider } from "./src/components/ui/tooltip.tsx";',
        'export { historyToEntries } from "./src/ui/renderer/utils/history.ts";',
        'export { serializeHistoryMessage } from "./src/shared/chat-history.ts";',
        'export { applyReasoningDelta, upsertStreamingAssistant } from "./src/lib/chat-stream-state.ts";',
        hasView ? `export { TranscriptView, rowIdentity, childControl } from "${view}";` : "",
        hasView ? 'export { useTranscriptInteractions } from "./src/ui/renderer/hooks/use-transcript-interactions.ts";' : "",
      ].join("\n") },
      plugins: side === "head" ? [] : [{
        name: "base-sources",
        setup(context) {
          context.onLoad({ filter: /\.tsx?$/ }, ({ path }) => {
            const file = relative(repo, path).replaceAll("\\", "/");
            if (changed.has(file)) return { contents: git("show", `${base}:${file}`), loader: file.endsWith(".tsx") ? "tsx" : "ts" };
          });
        },
      }],
    });
  }
  await runChild(signal, repo, "node", ["--expose-gc", "--import", "tsx", join(import.meta.dirname, "view-worker.ts"),
    root, JSON.stringify({ base, head, sizes, trials, json, workingTree: !!git("status", "--porcelain") })],
  { ...process.env, NODE_ENV: "production", NODE_PATH: join(repo, "node_modules") }, "inherit");
}
