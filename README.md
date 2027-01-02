# installagents

An MCP server that lets an agent **install skills and MCP servers into its own harness**, and a
local console that shows a human what is installed, where it landed, and what has drifted.

Status: P1 in progress.

The product targets a POSIX platform, and Windows is not supported in this version.

## Why

Installing skills across harnesses is already solved by other tools. What is not solved is letting
the **agent** do it: today every MCP skill server is read-only or cache-scoped, and every installer
that writes into `.claude/skills`-style targets is a human-run CLI. `installagents` closes that gap
with an honest trust floor: four trust axes (format, provenance, scanned, signed) carried as
declared metadata with evidence, never a single "safe" badge.

## For agents

Add the server to your MCP config. It advertises nine tools: `hub_search`, `hub_inspect`,
`hub_install`, `hub_remove`, `hub_update`, `hub_verify`, `hub_list`, `hub_doctor` and
`hub_repair`.

- `hub_search` searches the **installed lock only**: there is no source catalog or search yet.
  Its `data` is an array of lock entries; its `lines` carry the note that the installed lock is the
  only source and that `hub_install` needs an existing local directory and explicit targets.
- `hub_inspect` returns the lock entry, the four trust axes and one row per harness, with the same
  note. A missing name returns `data.error`.
- `hub_install` requires `target`, a comma-separated list of harness ids. Repeated tokens are
  normalised and deduplicated in first-seen order; blank or unknown ids are refused, and at most 32
  remain after dedupe. The source must be an existing local directory. Without `project: true` it
  installs at user scope.
- `hub_update` takes a name and optional `targets`. Targets are **additive only**: the update
  covers the union of the requested targets and the recorded ones, in every root holding the name.
  Requesting a subset still updates the recorded harnesses; a new target is installed too.
  Narrowing means removing the harness first. The tool never passes `--force`.
- `hub_remove`, `hub_repair`, `hub_install` and `hub_update` never take `confirmed` or
  `force` from wire arguments. Each plans first (recovering a previously interrupted transaction
  if one is already on disk and disclosing that in the preview and in the answer; `hub_remove`,
  `hub_repair` and `hub_update` try both roots and name any root they could not check, and a
  project root whose state is a link is left out), asks the native OS approval dialog at
  call time with a concise action summary and the full plan digest, rechecks the digest, and only
  then executes. Where approval in the terminal is on, no dialog is asked: nothing is written and
  the answer carries the command for the person to run. A refused dialog or changed plan applies no new changes to installed targets or
  lock, state or store content: MCP records only a refusal journal entry when the state root
  already exists, and a fresh state root gets none.
  `hub_remove` asks once with an aggregate digest bound to every planned affected root.
  `hub_update` asks once only when at least one root is moving, with an aggregate digest over the
  moving roots; unchanged roots need no dialog. After approval it re-plans every physical root,
  including roots shown unchanged, and refuses if any digest changed or a previously unchanged
  root no longer matches. An all-unchanged update asks no dialog and applies no new changes.
  `hub_repair` replaces nothing that cannot be proven ours and always runs with
  force off.
- A writing tool never takes scope `all`. `hub_install` writes one root (`project: true` for
  project, user otherwise), and so does `hub_repair` (without `project`, the root that records the
  name). `hub_remove` and `hub_update` write every root that records the name. On the CLI every write
  except `prune` takes one root. `hub_verify`, `hub_doctor` and `hub_list` read both roots.

## For humans

Install the package globally. Node 22 or later is required.

```bash
npm i -g installagents
```

Then, with `<path/to/your-skill>` standing for the directory that holds the skill:

```bash
installagents install <path/to/your-skill> --target claude-code,codex --confirm
# one scope, user by default
installagents update <name> [--project] [--confirm] [--force]
# matrix: artifact × harness, with state
installagents list
# exit 3 when bytes have drifted
installagents verify
# what needs repair, and whether the store can replay it
installagents doctor
# takes back what this tool installed
installagents remove <name> --confirm
# drops store bytes nothing names, previews unless --confirm
installagents prune [--confirm] [--scope user|project|all]
# static site, add --include-journal to publish the journal
installagents export --out /tmp/site --confirm
# local host for the same view, 127.0.0.1:7317
installagents serve
# clear a writer lock only when its holder is confirmed dead
installagents unlock [--project]
# approve writes in the terminal, on a machine with no graphical session
installagents approvals terminal
```

`--confirm` never authorizes a write by itself: it asks for approval at action time, in the native
OS dialog or, once you turn that on, in the terminal. Without it, a write prints its preview and
exits `5`. Every CLI write run with `--confirm`, and every MCP write tool, shows a concise action
summary and the full plan digest in that request and rechecks the digest before touching any
target (see "OS approval" below).

`--target` takes a comma-separated list of harness ids, or a single one, and names the harnesses the
write lands in; without it the command refuses and lists the ids it knows. Repeated ids are
normalised and deduplicated in first-seen order, not rejected; the same applies when a hand-edited
lock repeats a target. The artifact is named after the directory you point it at, which is the name
`list`, `remove` and `verify` then use, and `--name <name>` says that name outright. `remove
--target <harness>` takes the artifact back from that harness only; without `--target` it takes
back every harness the lock names.

`update <name>` updates exactly one scope: user by default, project with `--project` or
`--scope project`; `--scope all` is refused. It uses the harness targets recorded in the lock (the
CLI has no targets flag) and the same shared core as the MCP tool. Re-running `install` under an
existing name may add a target only while the content digest stays the same; when the content
changed, every recorded target must be named, and a partial list is refused with a pointer to
`update`. `--force` is accepted by the
CLI and forwarded to that core; the MCP tool always passes false. Sources are local directories
only: install and update record a lock entry with `source: "local"` and the absolute path of the
source directory as `ref` (so a project `lock.json` holds a path from your machine). `update`
refuses a relative `ref` written by an earlier build: install from the directory again. A local
artifact's manifest declares `source` as `{ "kind": "local", "ref": … }`; the lock reader also
accepts a canonical `https://` URL without credentials as an entry `source`.
There is no git, registry or remote catalog fetch. A manifest whose source.kind is git or registry is refused.

`install` and `update` leave `.git` (any depth, any case, directory or file) out of what they take
from the source, and refuse a source holding a name that may hold a secret: `.env*` except
`.env.example` and `.env.sample`, `.npmrc`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, and `id_rsa`,
`id_dsa`, `id_ecdsa`, `id_ed25519`, each also with `_sk`. The match ignores case and applies to
directories too. The refusal names the path. `repair` replays the stored record, so an install made
before this rule gets its `.git` and secret files back; `update` from a clean source replaces them.

A Python cache, a directory named `__pycache__` holding only `.pyc` files, is not part of an artifact.
This holds for every source and installed tree, an MCP server's source too: the cache is not copied,
and the hub does not count it. `verify` does not report a new or changed `.pyc`, so an `update` whose
source differs only by a `.pyc` answers `unchanged`. For a skill, `remove`, `repair` and an `update` that
writes delete the cache with the skill without asking for `--force`; an unchanged `update` leaves it.
Python runs a `.pyc` whose header matches its source file, so a changed or planted one can run while
`verify` stays clean. A `__pycache__` that holds anything else is copied and checked like any other
directory.
An install made by an earlier build from a source with a cache reads as `drift`: `update` or a
reinstall clears it, `repair` refuses it and `doctor` advises `update`, and `remove` works on it.

A file its owner may execute is installed executable, and the dialog and preview name such files. The
bit is part of the tree digest when some file has it and another does not, so `verify` reports a lost
bit and `repair` restores it (for a project install, only the CLI with
`--force`). When every file is executable the digest does not record it, because
exFAT and FAT report every file that way; `verify` then cannot tell all from none. An artifact with
only some executable files is refused on a file system that does not keep the bit. An install made by
an earlier build carries no bit: `update` adds it (if every file is executable, run `install` again),
`install` for only some of the targets of a skill with a mix of executable and other files is refused, and a server claimed from the user and project
roots in two config files must be removed and installed again. `remove` works on it as before.

`--show-env` prints the value of each `env` key an `mcp_server` install would register. Without it
the preview names the key and the length of its value in bytes, never the value itself, and a tool
surface has no such flag at all.

## Harnesses

Seven harnesses are supported today:

| Id | User skill root | Project skill root | MCP config (user, project) |
|---|---|---|---|
| `claude-code` | `~/.claude/skills` | `.claude/skills` | `~/.claude.json`, `.mcp.json` |
| `codex` | `~/.agents/skills` | `.agents/skills` | `~/.codex/config.toml`, `.codex/config.toml` |
| `cursor` | `~/.cursor/skills` | `.cursor/skills` | `~/.cursor/mcp.json`, `.cursor/mcp.json` |
| `opencode` | `~/.config/opencode/skills` | `.opencode/skills` | `~/.config/opencode/opencode.json`, `opencode.json` |
| `dsh` | `~/.dsh/skills` | `.dsh/skills` | none |
| `windsurf-devin` | `~/.config/devin/skills` | `.devin/skills` | `~/.config/devin/mcp_config.json`, `.devin/mcp_config.json` |
| `openhands` | `~/.agents/skills` | `.agents/skills` | none |

OpenCode reads `opencode.jsonc` too: the hub writes it when no `opencode.json` is beside it, and
with both present keeps to the one its servers are recorded in. It also
documents an `mcp.servers` shape; `list` reads the servers there, and no verb edits such a file.

A config that is a symlink, as a dotfile manager makes it, is read by `list`, `verify` and `doctor`.
A write to it is refused. A project path that links outside the project is reported as refused and
nothing behind it is listed.

`dsh` and `openhands` have no documented MCP entry file, so an MCP server install for them refuses
and writes nothing. A cloud or container harness (one whose "home directory" is a remote service
rather than a directory this process can write) is out of scope until an adapter names one; the
hub's every guarantee is a statement about files it can read back and hash.

The hub writes only the paths in the table. At user scope, `install`, `update` and `repair` are
refused for a harness whose directory variable makes it read somewhere else: `CLAUDE_CONFIG_DIR`
(`claude-code`), `CODEX_HOME` (`codex` MCP entries; its skills stay in `~/.agents/skills`) and
`XDG_CONFIG_HOME` (`opencode`, `windsurf-devin`). An empty value counts as unset, and a value that
resolves to the path above passes. `CLAUDE_CONFIG_DIR=~/.claude` passes for skills and refuses MCP
entries, because Claude Code then reads `~/.claude/.claude.json`. Project scope and `remove` are
never refused by this check. `hub_update` takes no scope and stops at the first refused root: for a name installed
in both, update the project copy with the CLI, `update <name> --project`. The check sees only the
variables of the hub process.

Plugin artifacts are not supported: `parseManifest` refuses `kind: "plugin"` on every install
path with `manifest kind plugin is not supported`, and state records accept only skill records or
the legacy `kind: "skill"` spelling.

## State, scopes and ownership

By default a run touches the harness roots above and the hub's own state in
`~/.installagents/`: `lock.json` records what was installed and with which digest, `state.json` is
the HMAC-signed ownership record, `store/` holds the content-addressed blobs and trees, `journal`
is the write trail, `keys/` holds the authentication keys, and `exports/` holds the export
registry and recovery markers. `list`, `verify` and `doctor` read that state back and re-hash
the installed copies.

`install` also takes a `--project` flag, which puts the bytes and the hub's project state (lock,
state, store, journal) under `<project>/.installagents`, instead of your home directory. It is
read in every position after the install directory:
`install <dir> --target codex --project --confirm`,
`install <dir> --project --target codex --confirm` and
`install <dir> --target codex --scope project --confirm` all exit `0`. The flag ahead of the
directory is refused rather than guessed at: `install --project <dir>` exits `5` and writes
nothing. A project whose `.installagents` is a link to `~/.installagents` keeps no project
install of its own, so `install`, `update`, `repair` and `remove` with `--project` are refused
(exit `5`).

Project scope is not fully home-free. Authentication keys always live in the user-private
`~/.installagents/keys/` (a project key is `project-<hash>.key`), and `$HOME` must therefore be
writable even for a project write. The hub refuses before mutating project state when it cannot
create or read the key. The only artifact written outside the project is that user-private key;
no hub state, store or lock is written to the user root for a project operation. Files left by
earlier versions under `~/.installagents/projects/` are inert legacy grants: never read as
authority and never deleted automatically.

The state document is authenticated as a whole with HMAC-SHA256: records, server claims, legacy
intent fields and any pending transaction are signed together, bound to the scope and project
root. When the project root is the home directory, or the project and user state roots resolve to
the same directory (directly or through aliases), the hub uses the user-scope authentication
identity and canonicalises both scopes to the canonical user state root for private IO.

An unsigned or wrongly signed **project** state is untrusted. The hub refuses every project write,
including an explicit `--force`, until the metadata is reset by hand: remove the project's
`.installagents/state.json` (inspect `installagents doctor` first). `verify` and `hub_verify` then
print `not verified:` with that file's path and exit `5` (`3` when rows have drifted, `1` when rows
are missing or unreadable), never `ok`. A project lock that lists
entries with no `state.json` beside it, as in a fresh clone, gets the same answer. A forged or
unsigned project lock is never ownership evidence. Legacy unsigned user state is read as legacy and re-signed on the
next user write.

A user-scope skill write also checks where its destination leads. The signed user state records the
real directory of each skill it wrote. When a link on the way (`~/.claude/skills`, say) has since been
pointed elsewhere and something is there, `remove`, `update`, `repair` and `install` refuse and name
both directories. Point the link back, or, if you moved the directory yourself, rerun the command with
`--force`, which replaces or deletes what is there now; a tool call has no `--force`. With nothing at
the destination there, the write goes on and prints the old directory. `repair --project` run from
the home directory is the exception: it refuses there; run it without `--project`. The one case that goes
through is `repair --project --force` for a directory moved inside home. An install made by an earlier
build carries no such record and is not checked.

A scope that an earlier build locked with `the pending transaction is untrusted (duplicate entry target)`
(two harness skill directories linked to one) stays locked: every write in that scope exits `5`,
unrelated ones too. This version no longer creates that state and has no command that clears it.
Deleting that scope's `state.json` by hand lets `install --force` take the skill back, but a server
installed there before (project or shared root) can then no longer be removed by the hub: delete its
config entry by hand. `.installagents-tx-*` directories stay in the skills directory.

Ownership is per artifact kind:

- A **skill** is owned through signed state records naming its digest and targets.
- An **MCP server** at project scope is owned through a signed per-site `ServerClaim` in the whole
  project state: kind `mcp_server`, name, `artifactDigest` equal to the lock entry digest,
  `adapterId`, canonical `siteFile`, `expectedFragmentDigest` of the config fragment derived from
  the replay manifest, state `committed`. Pending transactions carry `claimsAfter`, so claims are
  committed atomically with the rest of the state.
- A forged, unsigned or legacy config entry with no matching claim is unclaimed and foreign. The
  hub never adopts, overwrites, repairs or removes it, even with `--force`. Remove the entry from
  the harness config by hand and reinstall the server.
- Two servers in one config file are independent: each has its own claim and digest, and removing
  or repairing one leaves the other's entry untouched.
- A user-scope server write records claims from whatever directory it runs in; they are required
  only on a shared root (project root equal to home, or aliased state roots). A server that an earlier
  build installed from another directory has none: run `repair <name> --confirm` once from a directory
  other than home, and it can then be removed from anywhere.
- On a shared root, every user or project
  MCP server write maintains `ServerClaim` records atomically. A mutation with a different digest
  that would not rewrite every claimed site is refused with `SharedRootClaimConflictError` before
  any mutation. Removal and repair advance per covered physical claimed site, preserving uncovered
  claims, config bytes, the replay manifest and the lock entry until the last claim is removed. A
  shared-root entry with no claim is refused as unclaimed even with force, and its lock is kept.
  An absent covered config file drops only that site's claim; a missing named entry in an existing
  covered file is strict drift and refuses.

## OS approval

Every CLI write (`install`, `remove`, `repair`, `update`, `prune`, `export`) and every MCP
write tool (`hub_install`, `hub_remove`, `hub_update`, `hub_repair`) requests one approval at
action time: the native OS dialog, or on the CLI the terminal when that is turned on (an MCP tool
then writes nothing and names the command). The dialog shows a concise action summary and the full plan digest, plus
bounded detail lines for targets, destinations, source, `from`/`to`, `force`, the number of
files and executable files a skill write puts down, replacements (one line per distinct change) and,
last, the first names of both. The dialog is cut at 1800 characters. When it overflows, a long name
is shortened in the detail lines, a long source path is clipped in the middle, and the source,
destinations, executable files and `force: true` lines are kept first. A write whose lines still do
not fit is refused. A `remove` is never refused for this, so very long paths can cut its
destinations off. For an
`mcp_server` it also names the launch the harness will run: the command and arguments, escaped, and
the names of its env keys. Env values are never shown. A launch too long for the dialog is refused,
and the refusal says why.
For a harness config file the digest binds the file path and this server's entry before and after,
not the whole file: a harness may rewrite the rest while the dialog is open. The write goes into a
fresh read of the file; a change to this entry refuses it.
Planning is recovery-first: if a previously interrupted transaction is already on disk, it is
recovered before the prompt and the preview carries a recovery note. Apart from that recovery and
hub-private lock or state bookkeeping needed to plan, no target, lock, state or store content
changes before the person approves that dialog, and the plan digest is rechecked immediately
before execution. A changed plan applies no new changes to installed targets or lock, state or
store content: the CLI exits `5` with its plan-changed sentence; MCP records only a refusal
journal entry when the state root already exists and returns `needsConfirmation` with the new
preview, plan digest and plan-changed error.

On the CLI, `--confirm` only requests the approval. It never authorizes a write by itself, and
there is a terminal prompt only after you turn it on (see "Approval in the terminal"). Without `--confirm` the command prints its preview and
exits `5`, as before. On MCP, wire arguments never carry `confirmed` or `force`: a write tool
plans without writing, asks the OS, rechecks the digest, and executes with the approved plan
digest. `hub_install` asks once. `hub_remove` plans every affected physical root and asks once
with an aggregate digest bound to each planned affected root's digest; after approval it
re-plans each of them and refuses if any digest changed. `hub_update` plans every physical root
but asks once only when at least one root is moving, with an aggregate digest bound to the
moving roots; roots that are already unchanged need no dialog. After approval it re-plans
every physical root, including previously unchanged roots, and refuses if any digest
changed or a previously unchanged root no longer matches. `hub_repair` never forces, and an all-unchanged
`hub_update` asks no dialog and applies no new changes.

| Platform | Native dialog |
|---|---|
| macOS | `/usr/bin/osascript` argv dialog with fixed title `installagents approval`, buttons `Cancel` and `Approve`, default and cancel button `Cancel`, icon caution, giving up after the timeout |
| Linux | `/usr/bin/zenity`, then `/usr/bin/kdialog` if zenity is unavailable, cannot launch or fails to start its toolkit, with fixed title `installagents approval` and `Cancel` as the default |
| anything else | no dialog, fails closed |

Neither Linux dialog, zenity or kdialog, has been clicked by hand.

The providers use absolute binary paths, pass every value as one argv item, use no shell, and have
no environment variable bypass. The CLI waits 120 seconds; the MCP server waits 50 seconds
(`MCP_APPROVAL_TIMEOUT_MS`), under the 60-second tool timeout Codex documents by default. An MCP
call the client cancels, or whose input closes, is cancelled: an approval that arrives after that
applies nothing, and an open dialog is closed. Cancelled, timed out, unavailable (no graphical dialog or unsupported platform) and failed
dialogs all fail closed: the CLI prints the reason and exits `5`, MCP records a refusal
journal entry and returns `needsConfirmation` with the preview, plan and approval reason. A
denial applies no new changes to installed targets, lock, state or store content and appends no
journal success event; apart from the disclosed recovery of an interrupted transaction already on
disk and the MCP refusal journal entry described below, no earlier work is added. MCP records
only the refusal journal entry (verb `refusal`, with the artifact name, targets and scope); if
the state root is fresh, the refusal creates nothing. A plan whose digest changed after approval
is refused the same way, without applying new changes.

Persistent grants are removed. There is no `authorize` command and no grant authority anywhere;
`list --json` prints `{ "rows": [...] }` only. A `grant.json` or `projects/*.json` left by an
earlier version is inert: it authorizes nothing, is never read as authority, and is never deleted
automatically. The journal still reads legacy `grant` and `revoke` events if an existing journal
holds them, and writes no new ones.

### Approval in the terminal

A machine with no graphical session, such as a server reached over SSH or a container, has no
dialog to open. Turn on approval in the terminal there:

```bash
installagents approvals terminal
```

Over MCP the server never reads an answer: where no dialog opens, or this is on, the refusal
carries the command for the person to run in their own terminal. It does not turn this channel on:
where their terminal can open the dialog it does, and where it cannot the CLI says how to switch. With it on, a CLI write run with `--confirm` prints the request and waits up to 120 seconds for the
word `approve`. Enter, any other answer, Ctrl-C, Ctrl-D and the timeout all cancel. Standard input
and output must both be a terminal, so a pipe or a redirect is refused.
`installagents approvals dialog` turns it off, `installagents approvals` prints the current choice,
and `doctor` names it while it is on. The choice is stored in `~/.installagents/settings.json`; a
project cannot set it, and a file that cannot be read means `dialog`.

Turning it on asks the dialog first and asks in the terminal only where no dialog opens. On a Mac
reached over SSH the dialog may open on the remote screen and time out. On Linux a stale `DISPLAY`
reads as a cancel: unset it and run the command again.

This is a way in, not a protection. Anything that can open a pseudo-terminal can type `approve`
itself, and anything with a shell can write the settings file or hide the display. Leave it off on
a machine where an agent must not be able to install on its own.

The threat boundary is explicit. OS approval separates the approve or deny decision from the
CLI/MCP protocol and from agent-supplied arguments, so an agent cannot confirm a write by passing
a flag or a tool argument. Approval in the terminal does not give that separation: it is read from
the terminal the command runs in. Neither is a boundary against arbitrary code already running as the
same OS user: that code can edit config and state files, invoke the CLI, or call the library
directly. OS account, container or VM isolation is required to contain adversarial same-user
code; choosing that isolation remains a deployment decision for the owner.

## Repair and update

`doctor` and `verify` distinguish drift from what the store cannot replay. When a skill copy has
drifted and the store holds its bytes, `doctor` prints a scope-aware repair command
(`repair <name> --confirm`, adding `--force` when ownership cannot be proven and `--project` for a
project-scope finding). `repair <name> --force --confirm` replaces a proven-drift skill with the
stored copy. When the store cannot replay the entry, repair is not the fix: the message says so,
and you reinstall from the original source with `install --force --confirm` after removing any
unowned manual entry, or remove `<name>` by hand from the listed config files. For an MCP server
entry that is unclaimed or whose signed claim does not match, the hub likewise refuses to touch it
and tells you to remove the manual config entry and reinstall. Every printed `--confirm` command
asks for approval when run (see "OS approval"); a refusal exits `5` and applies no new changes.

`update` repairs and advances artifacts through the same core as install, from the local source
recorded in the lock. It takes one scope, updates all materialised targets recorded for the entry
(after dedupe), and reports `from`, `to` and `unchanged` lists.

## Exit codes

Two commands are meant to be scripted: `verify` exits `0` when every installed artifact still
matches its recorded digest, `3` when one has drifted, and `1` when one is missing; `doctor`
exits `0` when there is nothing to repair and otherwise `3` for drift or a temporary file a killed
install left in a harness root, or `1` for a missing artifact. A pass whose only finding is a wider
mode (a state root, a reusable blob) exits `1` as well: the line is printed, nothing is missing,
and `drift 0` in the counts stays true. A drift-class finding (a row the hub did not install, a
stale writer lock, a temp a killed install left) exits `3`. On the CLI, a refused plan, a refused or failed
OS approval (cancelled, timed out, unavailable or error) and a refusal that needs a human decision
exit `5` and apply no new changes. `verify` also exits `5` when it cannot vouch for something: a
project state that was skipped or is not trusted, a project lock entry that has no matching record
on this machine (none, or one for another version), a project server whose stored manifest cannot
be read, something this machine installed in the project that the lock no longer lists, or a user
state it cannot authenticate. Project write
commands also exit `5` when the project's `.installagents`, or its lock, state, journal or store,
is a link other than the documented link to `~/.installagents`. Anything else is a CLI error rather
than a health verdict.

## Recovering from a killed writer

One writer at a time holds `<stateRoot>/lock.json.writer` per scope and state root. The owner file
is published atomically and complete; a crash before publication leaves only a non-authoritative
temp. A confirmed-dead owner is never taken over automatically: the next writer fails fast, names
the holder pid and start time, and prints the command that clears it, with the full path of this
build and, for a project lock, a `cd` into the project. By hand it is `installagents unlock` (user
default) or, from the project directory, `installagents unlock --project`; you can also pass
`--scope project`. The message the hub prints names the full path of the build's entry point, so
its project form reads `node /absolute/path/to/installagents/dist/cli/src/bin.js unlock --project`.
A live holder is waited on; an empty, malformed, unreadable or unknown owner is treated as busy,
inspected only by hand, and never evicted automatically.

`unlock` refuses a live holder, refuses an unreadable or unknown owner (inspect those by hand),
and clears only a confirmed-dead owner, quarantining and re-verifying it so it cannot remove a
successor. Before clearing it takes the break file `<stateRoot>/lock.json.writer.unlock`
(`unlockBreakPath(lockFile)` in core); `WRITER(lockFile)` is `<stateRoot>/lock.json.writer`. If
unlock reports another unlock in progress when none is running, or a stale break file remains,
inspect and remove `<stateRoot>/lock.json.writer.unlock` by hand, then retry `unlock`. For a
partially written or unknown owner the only manual path is to inspect the lock file by hand; do
not delete a lock whose holder may still be running.

The next explicit export recovers unfinished export work in the same way: unlock a dead writer
first, then retry the export. After a crash the original owner, break file or export marker is the
evidence; the hub keeps it when recovery conflicts.

## Connecting the MCP server

The agent-facing half is a stdio MCP server installed as `installagents-mcp`. Both clients below
launch it by that name. The server calls itself `installagents`.

Claude Code:

```bash
claude mcp add --scope user installagents -- installagents-mcp
```

Codex, either through its CLI:

```bash
codex mcp add installagents -- installagents-mcp
```

or in `~/.codex/config.toml`:

```toml
[mcp_servers.installagents]
command = "installagents-mcp"
env_vars = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME",
  "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]
```

Codex hands an MCP server only a few environment variables. Without `env_vars` the hub cannot see
`CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `XDG_CONFIG_HOME` and cannot refuse on them, and on Linux the
approval dialog has no display to open on, so a dialog write is refused. Add the line by hand after
`codex mcp add`.

Both clients find `installagents-mcp` through their own `PATH`. If a client cannot find it (started
from a desktop launcher, or after switching Node versions), use the full path of `node` as the command
and `<npm root -g>/installagents/dist/mcp/src/bin.js` as its argument, both written out; `command -v node`
and `npm root -g` print them.

## Installing an MCP server

An MCP server artifact is a directory whose `manifest.json` declares `kind: "mcp_server"` and names
the command a harness will run:

```json
{
  "kind": "mcp_server",
  "name": "filesystem",
  "source": { "kind": "local", "ref": "/absolute/path/to/the/artifact" },
  "server": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
  }
}
```

`kind`, `name`, `source` and `server` are required. A `digest` is optional and ignored: the hub
computes the digest of the directory itself. `name` does not set the installed name, which is the
directory name or `--name`, and `targets` is ignored: the harnesses are the ones `--target` names.

`install` registers that launch in the harness's own MCP config file and copies nothing into a
skills root:

```bash
installagents install <path/to/the/artifact> --target codex,cursor --confirm
```

The five MCP config rows are in the harness table above: `openhands` and `dsh` have no documented
MCP entry file, so an MCP install for them refuses and writes nothing.

When the project directory is your home directory, a server cannot be installed or updated with `--project` for Claude Code, OpenCode or Devin, whose user and project files differ there; drop `--project`. The harnesses the lock already records count, not only the ones the command names. A skill is refused the same way for a harness whose user and project skill directories differ there.

The hub adds, replaces or removes only this server's entry: every other byte of the file, its
formatting and comments included, stays. When a Codex entry is replaced, full-line comments above any
setting of its table, `env` sub-table included, move directly under the table header; a comment on the same
line as a value or a sub-table header goes with that line, and `remove` takes the table's comments
with it. `install` followed by `remove` returns the file byte for
byte, and removes a file the hub created; directories created for it stay. No permanent backup file
is kept; the write lands through a private sibling slot and an atomic rename, and on failure the
original bytes are restored. That installs a registration, not the server's code: the
harness runs the command with its own privileges. The OS approval dialog names that command, its
arguments and its env key names, with the source root; that approval is not a boundary against other
code running as the same OS user (see "OS approval").

`install` and `update` refuse an artifact whose `server.env` sets `PATH`, `BASH_ENV`, `ZDOTDIR`,
`NODE_OPTIONS`, `NODE_PATH`, `PYTHONPATH`, `PYTHONSTARTUP`, `PYTHONHOME`, `RUBYOPT`, `RUBYLIB`,
`PERL5OPT`, `PERL5LIB`, `JAVA_TOOL_OPTIONS`, `_JAVA_OPTIONS`, `JDK_JAVA_OPTIONS`,
`DOTNET_STARTUP_HOOKS`, `GCONV_PATH`, `npm_config_node_options`, `LD_*` or `DYLD_*`:
those load code that a dialog showing env names cannot reveal.
`verify`, `remove` and `repair` still work on an entry installed before this rule, and `repair` writes
it back as recorded. An `update` whose source is unchanged still answers `unchanged`.

A config-only MCP server install still leaves a committed, signed `state.json` (and nothing
pending) even though `records` is empty: there is no skill record, and at project scope the file
carries the `ServerClaim` ownership metadata.

## Viewing what is installed

`list` walks every harness target and prints one line per artifact, `name`, `harness`, `state`.
For a skill directory named `skill` installed for `claude-code,codex` and listed with
`list --scope all`:

```text
• skill	claude-code	copy
• skill	codex	copy
• skill	openhands	copy
```

A leading `•` marks origin: the artifact is in this tool's lock and is its to update or remove;
a leading space means the bytes were put there by somebody else and are left alone. `state` is
`copy` for bytes that still match the recorded digest, `drift` for bytes that changed since
install, `missing` for an artifact the lock expects but that is no longer on disk, and `symlink`
for a target that is linked rather than copied. One artifact can appear several times because
`codex` and `openhands` share the `.agents/skills` root, so the same bytes are reported under
each harness that reads it, while `claude-code` has its own `~/.claude/skills`.

`list --json` prints the rows as structured objects for a script or a UI, as `{ "rows": [...] }`;
there is no grant field.

## Export and serve

`export --out <dir>` writes a static site; there is no default destination and no inferred
`./dist`. Without `--confirm` it previews the plan and exits `5`. With `--confirm` it requests
approval for the previewed plan, rechecks the plan digest under the writer lock, and
exports only after approval; a changed plan or a refusal exits `5` and applies no new
changes (planning may create hub-private lock or state bookkeeping; no export file is written).
By default it renders
`index.html`, `installed.html`, `catalog.html`, `404.html` and one page per artifact under `a/`,
plus `llms.txt`, per-artifact JSON, `catalog.json`, `sitemap.xml`, `robots.txt` and the manifest
`.export-manifest.json`. The doctor page is never exported because it names this
machine's drift.

The **journal is opt-in**: without `--include-journal` it is not in the site and no journal nav
link is rendered. With it, the exported `journal.html` and `journal.jsonl` carry the newest 100
validated events, newest first, one JSON object per line, with name, targets, source, ref and
transaction id sanitised for a public site. The same sanitizer is used across exported pages:
paths under home show as `~/…`, paths under the project root as `./…`, other absolute or
home-relative paths as `(external path)`, a bare empty or trailing-slash reference as `(path)`,
and non-http(s) links as `(external link)`. `serve` renders the live local view and keeps
absolute paths; it binds `127.0.0.1` only, on port `7317` unless `--port` says otherwise, and
stays up until a signal stops it (Ctrl-C or `SIGTERM`, which a shell reports as `130` and `143`).
It installs no signal handler, so it is the signal itself that ends it, not a shutdown path of its
own.

### Ownership and crash recovery

An export is owned only through the hub's export registry at
`~/.installagents/exports/registry.json`, keyed by canonical output directory and holding the
directory's device and inode plus the manifest and entries digests. The manifest lists each
regular file in `files`, including `.export-manifest.json`; its `entries` list one `{path, size,
sha256}` per rendered file and exclude the manifest itself. The entries digest is taken over that
sorted entries list. A new or empty real directory is accepted. An existing non-empty output is
replaced only when it verifies as an earlier export: it must be registered, on the same device and
inode, with a no-follow manifest whose digest matches, an exact tree of regular files matching the
manifest paths and sizes, and only then are its per-file contents hashed and compared. An output
that fails any check (foreign, tampered, unregistered or produced by an older version without a
registry entry) is refused; a foreign candidate is refused before its content is read or hashed.
The error tells you to move it aside or choose another `--out`. An owned output previews that it
was verified and will be replaced.

The output directory is refused when it overlaps a hub-private root
(the user state root, keys, exports directory, project state root, store roots) or their parents
or children, or when it equals or is a parent of the home directory or project root. It must not
be a symbolic link or a non-directory.

A nested output whose parents do not exist is allowed. The export creates each missing parent
privately, records it in a marker under `~/.installagents/exports/` with `created:false` before
the mkdir and `created:true` after. A kill between those steps conservatively leaves
`created:false`, so recovery never removes a directory it cannot prove it created. Recovery of
unfinished exports runs under the writer lock before planning; pending transactions are recovered
before the project snapshot. After a crash, `unlock` a dead writer first and then retry the export.
Replacement moves the old tree to a private backup beside the output, places the verified stage,
records the registry entry and only then removes the backup. Backup cleanup is recursive without
following symlinks (foreign symlinks, FIFOs and sockets are unlinked as entries, never traversed)
and verifies the backup's device and inode before removing it. A failure or recovery conflict
retains the marker and its evidence.

## Licence

Apache-2.0.

## Working in this repository

This repository is the product. The project's working documents (the ordered backlog, the record
of what was measured, the defect register and the decisions waiting on the owner) are kept outside
it and are not published here.

To build from a checkout: `pnpm install && pnpm build`. The built bins are
`dist/cli/src/bin.js` and `dist/mcp/src/bin.js`; run `node dist/cli/src/bin.js <command>` to try a
change before publishing.

`package.json` carries the checks CI runs, and each one is measured:

- `pnpm typecheck`: `tsc --noEmit` over the TypeScript sources
- `pnpm test`: vitest over the test files under the packages
- `pnpm build`: `tsc -p tsconfig.build.json`
- `pnpm check:package`: packs the tarball and inspects what would ship
- `pnpm test:e2e`: an end-to-end run against the built server
- `pnpm check:tokens`: the token sheet and its two generated copies must stay byte-identical
