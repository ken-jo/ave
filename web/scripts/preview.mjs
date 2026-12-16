// Serve only files from the static export, including the two localized 404 pages.
import { join } from "node:path";

const out = join(import.meta.dir, "../out");
const files = new Map();
for (const name of new Bun.Glob("**/*").scanSync({ cwd: out, dot: true, onlyFiles: true })) {
  const path = "/" + name.split(/[\\/]/u).map(encodeURIComponent).join("/");
  const file = Bun.file(join(out, name));
  files.set(path, file);
  if (path.endsWith("/index.html")) files.set(path.slice(0, path.lastIndexOf("/") + 1), file);
}
if (!files.has("/")) throw new Error("Run bun run build before previewing the site.");

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 3000),
  fetch(request) {
    if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405 });
    const path = new URL(request.url).pathname;
    const file = files.get(path);
    if (file) return new Response(file);
    if (files.has(path + "/")) return new Response(null, { status: 308, headers: { Location: path + "/" } });
    return new Response(files.get(path.startsWith("/en/") ? "/en/404.html" : "/404.html"), { status: 404 });
  },
});
console.log(server.url.href);
