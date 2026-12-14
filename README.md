# installagents

An MCP server that lets an agent **install skills and MCP servers into its own harness** — and a
local console that shows a human what is installed, where it landed, and what has drifted.

Status: P1 in progress. Nothing is published yet.

The product targets a POSIX platform, and Windows is not supported in this version.

## Why

Installing skills across harnesses is already solved by other tools. What is not solved is letting
the **agent** do it: today every MCP skill server is read-only or cache-scoped, and every installer
that writes into `.claude/skills`-style targets is a human-run CLI. `installagents` closes that gap
with an honest trust floor: four trust axes (format, provenance, scanned, signed) carried as
evidence, never a single "safe" badge.

## For agents

Add the server to your MCP config, then call `hub_search`, `hub_inspect`, `hub_install`, `hub_verify`.

## For humans

The package is not on a registry yet, so nothing here is reached through `npx` — it is reached
from a checkout, after a build:

```bash
pnpm install && pnpm build
```

Then, with `<path/to/your-skill>` standing for the directory that holds the skill:

```bash
node dist/cli/src/bin.js install <path/to/your-skill> --target claude-code,codex --confirm
node dist/cli/src/bin.js list                     # matrix: artifact × harness, with state
node dist/cli/src/bin.js verify                   # exit 3 when bytes have drifted
node dist/cli/src/bin.js doctor                   # what needs repair
node dist/cli/src/bin.js remove <name>            # takes back what this tool installed
node dist/cli/src/bin.js prune [--confirm] [--scope user|project|all]  # drops store bytes nothing names; previews unless --confirm
node dist/cli/src/bin.js export --out dist/site   # static site
node dist/cli/src/bin.js serve                    # local host for the same view, 127.0.0.1:7317
node dist/cli/src/bin.js authorize --source <dir> --targets codex  # grant once, in a terminal
```

`--target` takes a comma-separated list of harness ids, or a single one, and names the harnesses the
write lands in; without it the command refuses and lists the ids it knows. The artifact is named
after the directory you point it at, which is the name `list`, `remove` and `verify` then use, and
`--name <name>` says that name outright — which is how an update reinstalls from a source directory
that is called something else. `remove --target <harness>` takes the artifact back from that
harness only; without `--target` it takes back every harness the lock names.

`--show-env` prints the value of each `env` key an `mcp_server` install would register. Without it
the preview names the key and the length of its value in bytes, never the value itself, and a tool
surface has no such flag at all.

By default a run touches two places under your home directory, which is what the rows above show.
The harness roots get the skill itself — `~/.agents/skills/<name>/` for `codex` and `openhands`,
`~/.claude/skills/<name>/` for `claude-code`. The hub's own state sits beside them, in
`~/.installagents/`: `lock.json` records what was installed and with which digest, and `store/`
holds the content-addressed blobs and trees it was built from. `list`, `verify` and `doctor` read
that lock.

Those three harnesses are the whole of version one. A cloud or container harness — one whose "home
directory" is a remote service rather than a directory this process can write — is out of scope until
an adapter names one; the hub's every guarantee is a statement about files it can read back and hash.

A first install of a skill keeps its bytes on disk about twice over: the store holds its own copy and
the harness root gets another. The store keeps superseded versions rather than reclaiming them, so
disk use grows with every reinstall until `prune` runs. An `mcp_server` artifact is stored once and
only wired into a config file. A reinstall holds the new tree and the one it replaces at once. Every
read — `list`, `verify`, `doctor` and the console — re-reads and re-hashes each installed copy rather
than the lock, so it costs more than the artifact's size, and its peak grows with the largest
installed artifact rather than with how many are installed. An artifact larger than 64 MB is refused
before it is read, so a wrong path costs the ceiling rather than the tree.

`install` also takes a `--project` flag, which keeps both the bytes and the hub's own state — the
lock and the store — inside the current project instead of your home directory. It is read in every
position after the install directory:
`install <dir> --target codex --project --confirm`,
`install <dir> --project --target codex --confirm` and
`install <dir> --target codex --scope project --confirm` all exit `0`, put both roots under the
project and leave your home untouched. The one ordering the usage line does not print is refused
rather than guessed at: `install --project <dir>`, with the flag ahead of the directory, exits `5`
and writes nothing.

Two of these are meant to be scripted, and their exit codes are the interface. `verify` exits `0`
when every installed artifact still matches its recorded digest, `3` when one has drifted, and `1`
when one is missing; `doctor` exits `0` when there is nothing to repair and otherwise `3` for drift, `3` for a
temporary a killed install left in a harness root, or `1` for a missing artifact. A pass whose only finding
is a wider mode — a state root, a reusable blob — exits `1` as well: the line is printed, nothing is missing,
and `drift 0` in the counts stays true. A drift-class finding (a row the hub did not install, a held or stale
writer lock, a temp a killed install left) exits `3`. Anything else is a CLI error rather than a health verdict.

### Granting the capability

A write asks for `--confirm` unless a person has granted it first. `authorize` writes that grant, and
it runs in a terminal only: it names the sources (a root, or any path under it), the harness ids, the
operations — `install` and `update` by default, and `remove`, `repair` or `prune` only if you write
them — and an optional expiry, `--expires 2026-11-01T00:00:00Z`. It prints the grant and asks you to
type the source path back; with stdin not a terminal it refuses. That refusal is a barrier against an
automated call, not a guarantee against a shell, which can always write
`~/.installagents/grant.json` by hand. `authorize --revoke` deletes the file, and deleting it by hand
is the same act. `doctor` prints the grant in words, so a permission given three weeks ago is not
forgotten.

A grant on a directory covers whatever is put in it later, and that is the honest limit: a grant to
install a skill is a grant to run its code with the agent's privileges. The source list is the only
boundary that means anything, which is why it is required.

## Connecting the MCP server

The agent-facing half is a stdio MCP server at `dist/mcp/src/bin.js`. Both clients below are
given an absolute path, because a client launches the server from its own working directory — a
relative path only works while you are standing in the checkout. The server calls itself
`installagents`.

Claude Code:

```bash
claude mcp add --scope user installagents -- node /absolute/path/to/installagents/dist/mcp/src/bin.js
```

Codex, either through its CLI:

```bash
codex mcp add installagents -- node /absolute/path/to/installagents/dist/mcp/src/bin.js
```

or in `~/.codex/config.toml`:

```toml
[mcp_servers.installagents]
command = "node"
args = ["/absolute/path/to/installagents/dist/mcp/src/bin.js"]
```

## Installing an MCP server

An MCP server artifact is a directory whose `manifest.json` declares `kind: "mcp_server"` and names
the command a harness will run:

```json
{
  "kind": "mcp_server",
  "name": "filesystem",
  "digest": "<sha256 of the source tree>",
  "source": { "kind": "local", "ref": "/absolute/path/to/the/artifact" },
  "server": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
  }
}
```

`install` registers that launch in the harness's own MCP config file and copies nothing into a skills
root:

```bash
node dist/cli/src/bin.js install <path/to/the/artifact> --target codex,cursor --confirm
```

Five rows have a documented file: `claude-code` (`~/.claude.json`, `.mcp.json`), `codex`
(`~/.codex/config.toml`, `.codex/config.toml`), `cursor` (`~/.cursor/mcp.json`, `.cursor/mcp.json`),
`opencode` (`~/.config/opencode/opencode.json`, `opencode.json`), and `windsurf-devin`
(`~/.config/devin/mcp_config.json`, `.devin/mcp_config.json`). `openhands` and `dsh` have no
documented MCP entry file, so an install for them refuses and writes nothing.

The entry is merged, never rewritten: every other key and comment in the file stays, the previous
file is kept as `<config>.hub-backup`, and the write lands through a temporary sibling and a rename.
That installs a registration, not the server's code: the harness runs the command with its own
privileges, and the source root in the grant is the only boundary that means anything.

## Viewing what is installed

`list` walks every harness target and prints one line per artifact, `name`, `harness`, `state`.
This is the real output of `install <path/to/your-skill> --target claude-code,codex --confirm` followed by
`list`, for a skill directory named `skill`:

```text
• skill	claude-code	copy
• skill	codex	copy
• skill	openhands	copy
```

A leading `•` marks origin — the artifact is in this tool's lock and is its to update or remove;
a leading space means the bytes were put there by somebody else and are left alone. `state` is
`copy` for bytes that still match the recorded digest, `drift` for bytes that changed since
install, `missing` for an artifact the lock expects but that is no longer on disk, and `symlink`
for a target that is linked rather than copied. One artifact can appear several times, which is
why there are three rows above for one install: `codex` and `openhands` share the `.agents/skills`
root, so the same bytes are reported under each harness that reads it, while `claude-code` has its
own `~/.claude/skills`.

`list --json` prints the rows as structured objects for a script or a UI, together with the grant for the selected scope, as `{ "grant": …, "rows": [...] }` with `grant` null when nothing is granted. `export` produces the
static version of the same view, and `serve` is its local host: it binds `127.0.0.1` only, on port
`7317` unless `--port` says otherwise, and stays up until a signal stops it — Ctrl-C or `SIGTERM`,
which a shell reports as `130` and `143`. It installs no signal handler, so it is the signal itself
that ends it, not a shutdown path of its own.

## Licence

Apache-2.0.

## Working in this repository

This repository is the product. The project's working documents — the ordered backlog, the record of
what was measured, the defect register and the decisions waiting on the owner — are kept outside it
and are not published here.

`package.json` carries the checks CI runs, and each one is measured:

- `pnpm typecheck` — `tsc --noEmit` over the TypeScript sources
- `pnpm test` — vitest over the test files under the packages
- `pnpm build` — `tsc -p tsconfig.build.json`
- `pnpm check:package` — packs the tarball and inspects what would ship
- `pnpm test:e2e` — an end-to-end run against the built server
- `pnpm check:tokens` — the token sheet and its two generated copies must stay byte-identical
