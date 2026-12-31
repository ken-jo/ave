// Local signature and image evidence only. Never start the candidate or print private build details.
import { verifyMacosAveCoreCandidate } from "./lib/macos-ave-core-bundle.mjs";

const [appBundle, imageSha256, team] = process.argv.slice(2);
let result = "invalid-input";
if (process.argv.length === 5 && appBundle && /^[a-f0-9]{64}$/u.test(imageSha256) && /^[A-Z0-9]{10}$/u.test(team)) {
  try {
    verifyMacosAveCoreCandidate(appBundle, imageSha256, team);
    result = "verified";
  } catch {
    result = "rejected";
  }
}
console.log(JSON.stringify({ bundleIntegrity: result, sharedOwner: "unverified", cutover: "hold" }));
process.exitCode = result === "verified" ? 0 : result === "rejected" ? 1 : 2;
