#!/usr/bin/env node
import { runCli } from "./index.js";

const code = await runCli(process.argv.slice(2), {
  home: process.env["HOME"] ?? "",
  projectRoot: process.cwd(),
  out: (line) => process.stdout.write(`${line}\n`),
});

process.exit(code);
