#!/usr/bin/env node
import { runStdio } from "./stdio.js";

await runStdio({ home: process.env["HOME"] ?? "", projectRoot: process.cwd() });
