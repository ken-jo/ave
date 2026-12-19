import { open, readFile, readdir, rm, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { bootReadinessTimestamp } from "./packaged-smoke-readiness.mjs";

const [operation, path] = process.argv.slice(2);

switch (operation) {
  case "discover": {
    const { findPackagedExecutable } = await import("./packaged-executable-selection.mjs");
    process.stdout.write(JSON.stringify(findPackagedExecutable(await text(process.stdin), path)));
    break;
  }
  case "receipt":
    process.stdout.write(await readFile(path, "utf8"));
    break;
  case "remove":
    await rm(path, { recursive: true, force: true });
    break;
  case "save": {
    let diagnostic = "";
    for await (const chunk of process.stdin) diagnostic += chunk;
    const directory = await mkdtemp(join(path, "ave-escape-diagnostic-"));
    const file = join(directory, "failure.log");
    await writeFile(file, diagnostic, { mode: 0o600 });
    process.stdout.write(file);
    break;
  }
  case "boot": {
    const entries = await readdir(path, { withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile() && /^ave-\d{4}-\d{2}-\d{2}(?:\.\d+)?\.log$/.test(entry.name))
      .map((entry) => entry.name).sort().slice(-4);
    let readyAt = null;
    const bytes = Buffer.alloc(1024 * 1024);
    for (const name of files) {
      const file = await open(join(path, name), "r");
      try {
        const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
        readyAt = bootReadinessTimestamp(bytes.toString("utf8", 0, bytesRead));
        if (readyAt !== null) break;
      } finally {
        await file.close();
      }
    }
    process.stdout.write(JSON.stringify(readyAt));
    break;
  }
  default:
    throw new Error("Unknown gate filesystem operation");
}
