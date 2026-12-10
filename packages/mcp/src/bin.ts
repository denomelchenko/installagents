#!/usr/bin/env node
import { runStdio } from "./stdio.js";

// D-101: the same refusal the CLI makes. A server with no HOME would answer every tool from an
// empty hub, which reads as "nothing is installed" instead of "this process cannot see your state".
const home = process.env["HOME"];
if (!home) {
  process.stderr.write("refused: HOME is not set, and the hub keeps its state under it; set HOME and run again\n");
  process.exitCode = 5;
} else {
  await runStdio({ home, projectRoot: process.cwd() });
}
