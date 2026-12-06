#!/usr/bin/env node
import { EXIT, runCli } from "./index.js";

const out = (line: string): void => { process.stdout.write(`${line}\n`); };

let code: number;
try {
  code = await runCli(process.argv.slice(2), {
    home: process.env["HOME"] ?? "",
    projectRoot: process.cwd(),
    out,
  });
} catch (error) {
  // The last sentence a verb owes a person: an error that escaped it is still one message and a code
  // they can act on, never a Node stack and exit 1 (S1.9). Every named error's message is that sentence.
  out(error instanceof Error ? error.message : String(error));
  code = EXIT.needsHuman;
}

// Record the code; never force the process out. `process.exit` would cut `serve` the moment
// `runCli` resolves — `serveSite` resolves as soon as the socket is bound, and that open socket is
// the only thing keeping the process alive afterwards. `process.exitCode` lets node exit by itself
// once the loop drains, so a failing command still exits with its code and a running verb survives
// until a signal stops it.
process.exitCode = code;
