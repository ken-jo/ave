/**
 * The app API guide and skill docs as `ave guide` and `ave skills` read them: local files shipped with Ave, generated from
 * the command table. A name is looked up in the fixed topic list, never joined into a path as given.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_API_DOC_TOPICS } from "../contract/app-commands.js";

/** The folder holding `guide.md` and `skills/`: the checkout's `resources/app-api`, else the packaged app's resources. */
export function appApiDocsRoot(): string {
  const checkout = fileURLToPath(new URL("../../resources/app-api", import.meta.url));
  const resources = (process as { resourcesPath?: string }).resourcesPath;
  if (existsSync(join(checkout, "guide.md")) || !resources) return checkout;
  return join(resources, "app-api");
}

export const APP_API_DOC_NAMES: readonly string[] = APP_API_DOC_TOPICS.map((topic) => topic.name);

export type AppApiDocRead = { ok: true; text: string } | { ok: false; error: "unknown-name" | "not-installed" };

function readDoc(root: string, relative: string): AppApiDocRead {
  try {
    return { ok: true, text: readFileSync(join(root, relative), "utf8") };
  } catch {
    return { ok: false, error: "not-installed" };
  }
}

/** The guide, or one topic's doc. */
export function readAppApiDoc(root: string, name?: string): AppApiDocRead {
  if (name === undefined) return readDoc(root, "guide.md");
  if (!APP_API_DOC_NAMES.includes(name)) return { ok: false, error: "unknown-name" };
  return readDoc(root, join("skills", `${name}.md`));
}

/** Name and description of every skill doc, from each file's frontmatter. */
export function listAppApiDocs(root: string): { ok: true; docs: { name: string; description: string }[] } | { ok: false; error: "not-installed" } {
  const docs: { name: string; description: string }[] = [];
  for (const name of APP_API_DOC_NAMES) {
    const doc = readAppApiDoc(root, name);
    if (!doc.ok) return { ok: false, error: "not-installed" };
    const front = /^---\r?\nname: (.*)\r?\ndescription: (.*)\r?\n---/.exec(doc.text);
    docs.push({ name: front?.[1] ?? name, description: front?.[2] ?? "" });
  }
  return { ok: true, docs };
}
