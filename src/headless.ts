import "./main/bare-program-lookup.js";
import { configureHeadlessRuntimeIdentity } from "./main/headless-runtime-identity.js";
import { projectRoot } from "./main/main-paths.js";
import { shortenOwnChunkLookup } from "./main/own-chunk-lookup.js";

configureHeadlessRuntimeIdentity(projectRoot);
shortenOwnChunkLookup(new URL("./", import.meta.url).href);
const { runHeadlessHost } = await import("./headless-host.js");
runHeadlessHost();
