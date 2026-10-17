#!/usr/bin/env node
import { runCli } from "./index.js";

const code = await runCli(process.argv.slice(2), {
  home: process.env["HOME"] ?? "",
  projectRoot: process.cwd(),
  out: (line) => process.stdout.write(`${line}\n`),
});

// Record the code; never force the process out. `process.exit` would cut `serve` the moment
// `runCli` resolves — `serveSite` resolves as soon as the socket is bound, and that open socket is
// the only thing keeping the process alive afterwards. `process.exitCode` lets node exit by itself
// once the loop drains, so a failing command still exits with its code and a running verb survives
// until a signal stops it.
process.exitCode = code;
