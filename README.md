# installagents

An MCP server that lets an agent **install skills and MCP servers into its own harness** — and a
local console that shows a human what is installed, where it landed, and what has drifted.

Status: P1 in progress. Nothing is published yet.

## Why

Installing skills across harnesses is already solved by other tools. What is not solved is letting
the **agent** do it: today every MCP skill server is read-only or cache-scoped, and every installer
that writes into `.claude/skills`-style targets is a human-run CLI. `installagents` closes that gap
with an honest trust floor: four trust axes (format, provenance, scanned, signed) carried as
evidence, never a single "safe" badge.

## For agents

Add the server to your MCP config, then call `hub_search`, `hub_inspect`, `hub_install`, `hub_verify`.

## For humans

```bash
npx installagents list      # matrix: artifact × harness, with origin and drift
npx installagents serve     # local console on 127.0.0.1
```

## Licence

Apache-2.0.
