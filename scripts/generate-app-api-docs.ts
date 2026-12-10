// Run unconditionally: path spelling differences must not let an entry-module guard skip verification.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_API_DOCS_DIR, APP_API_DOCS_LABEL as LABEL, generateAppApiDocs } from "./lib/app-api-docs.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function committedFiles(): string[] {
  const listed = (dir: string): string[] => {
    try {
      return readdirSync(join(ROOT, dir)).filter((name) => name.endsWith(".md")).map((name) => `${dir}/${name}`);
    } catch {
      return [];
    }
  };
  return [...listed(APP_API_DOCS_DIR), ...listed(`${APP_API_DOCS_DIR}/skills`)];
}

function run(args: readonly string[]): string {
  const check = args.length === 1 && args[0] === "--check";
  if (args.length > 0 && !check) {
    throw new Error(`unexpected arguments '${args.join(" ")}'; the only option is --check`);
  }
  const docs = generateAppApiDocs();
  if (!check) {
    for (const { path, text } of docs) {
      mkdirSync(dirname(join(ROOT, path)), { recursive: true });
      writeFileSync(join(ROOT, path), text, "utf-8");
    }
    return `wrote ${docs.length} files under ${APP_API_DOCS_DIR}`;
  }
  const stale: string[] = [];
  for (const { path, text } of docs) {
    let committed: string | undefined;
    try {
      committed = readFileSync(join(ROOT, path), "utf-8");
    } catch {
      committed = undefined;
    }
    // Accept CRLF working copies; committed blobs remain LF.
    if (committed?.replace(/\r\n/g, "\n") !== text) stale.push(path);
  }
  const expected = new Set(docs.map((doc) => doc.path));
  stale.push(...committedFiles().filter((path) => !expected.has(path)));
  if (stale.length > 0) {
    throw new Error(
      `differs from what the command table generates: ${stale.join(", ")}. Run `
        + "`bun run generate:app-api-docs` and commit the result.",
    );
  }
  return `${docs.length} files match the command table`;
}

try {
  console.log(`${LABEL} ${run(process.argv.slice(2))}`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message.startsWith(LABEL) ? message : `${LABEL} ${message}`);
  process.exitCode = 1;
}
