// Packaged `ave` entry, run as Node by the installed command shim: no desktop module may enter this graph.
import "../main/bare-program-lookup.js";
import { runCliProcess } from "./run-cli-entry.js";

void runCliProcess(process.argv.slice(2));
