import { extractFile, listPackage, uncache } from "@electron/asar";
import path from "node:path";

export function assertOrdinaryMxcReleaseArchive(resources) {
  const archive = path.join(resources, "app.asar");
  uncache(archive);
  const entries = listPackage(archive).map((name) => name.replaceAll("\\", "/"));
  const manifest = JSON.parse(extractFile(archive, ["dist", "src", "main", "bundle-manifest.json"].join(path.sep)).toString("utf8"));
  if (manifest.mxcVerificationBuild !== false || entries.includes("/dist/src/main/mxc-packaged-probe.js")) {
    throw new Error("Diagnostic archive cannot be used for native release evidence");
  }
}

export function readPackagedWindowsPathKindPin(resources) {
  const main = extractFile(path.join(resources, "app.asar"), ["dist", "src", "main", "main.js"].join(path.sep)).toString("utf8");
  const match = /^(?:#![^\n]*\n)?const __aveWindowsPathKindPin = "([0-9a-f]{64})";/u.exec(main);
  if (!match) throw new Error("Missing packaged Windows path helper pin");
  return match[1];
}
