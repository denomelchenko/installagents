#!/usr/bin/env node
import { EXIT, NO_HOME } from "../../core/src/exit.js";
import { runStdio } from "./stdio.js";

// D-101: the same refusal the CLI makes, from the same constant. A server with no HOME would answer
// every tool from an empty hub, which reads as "nothing is installed" instead of "this process
// cannot see your state".
const home = process.env["HOME"];
if (!home) {
  process.stderr.write(`${NO_HOME}\n`);
  process.exitCode = EXIT.needsHuman;
} else {
  await runStdio({ home, projectRoot: process.cwd(), env: process.env });
}
