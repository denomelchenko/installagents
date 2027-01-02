# Skill hub

One local hub that gives any agent one surface to find, check,
install, update and remove skills and MCP servers. It is a dictionary: it fixes
which words we use for things, and holds no decisions or implementation details.

## Language

### Artifacts

**Artifact**:
Anything of the two supported kinds below that the hub manages; the word is used when the kind does not matter. `plugin` is not a supported kind: `parseManifest` refuses it on every install path.
_Avoid_: package, resource

**Skill**:
A `SKILL.md` package plus the resources that give an agent a procedure.
_Avoid_: prompt, instruction, rule

**MCP server**:
A process or service connected to an agent over MCP; installing one means registering its launch command in the harness's client config, not copying its code.
_Avoid_: tool, integration

**Plugin**:
A distribution unit of one harness, which can hold skills, commands and MCP servers. Out of scope: installagents refuses plugin artifacts with `manifest kind plugin is not supported` and has no plugin install path.
_Avoid_: extension, add-on

### Parties

**Harness**:
A client program that runs an agent and consumes artifacts: Claude Code, Codex, Cursor, OpenCode, DSH, Windsurf/Devin, OpenHands. Seven adapters are registered; DSH and OpenHands have no MCP config file this hub writes.
_Avoid_: agent (an agent is the model in the loop), client, IDE

**Hub**:
This product: the module that combines the source layer, the store, the adapters, the verifier and the state, and serves them through its surfaces.
_Avoid_: server, marketplace, registry

### Places and actions

**Install target**:
The concrete path or harness config an artifact lands at; it can be user level or project level. A request names one or more harness ids; repeated targets are normalised and deduplicated in first-seen order, and at most 32 remain.
_Avoid_: directory, location

**Materialisation**:
Creating the artifact at its install target, as a symlink or a copy. It is one step, not the whole cycle.
_Avoid_: installation, deploy

**Install**:
The full cycle: find the source, put the content in the store, materialise it at the chosen targets, record it in the state.
_Avoid_: materialisation, download

**Remove**:
Deleting a recorded artifact from the places the hub wrote it. The MCP tool removes it from every state root that records it; the CLI removes it from exactly one.
_Avoid_: uninstall, delete

**Update**:
Re-installing a recorded artifact from its local source through the same core as install. The MCP tool adds the requested harnesses to the recorded ones (additive union, never narrowing); and it updates every state root that records the artifact; the CLI updates exactly one scope using the recorded targets. Narrowing requires an explicit remove and reinstall.
_Avoid_: upgrade, refresh

**Activation**:
Loading a skill's body into the agent's context while it works; the harness does it, not the hub.
_Avoid_: installation, invocation

**Discovery**:
Finding artifacts that already exist: through the session skill list, or by scanning disks.
_Avoid_: index, search

### Internal concepts

**Skill list**:
The `name` + `description` list of what an agent has available to load, which it sees before it loads anything.
_Avoid_: catalog, source layer (they are different things), registry

**Catalog**:
The page that lists what this machine's install lock holds. It renders no injected list and resolves no source; its caption says it is read from the install lock. `hub_search` likewise searches the installed lock only; there is no remote catalog or source search.
_Avoid_: skill list, source layer

**Source layer**:
The module that resolves where an artifact could come from. Today that is a local directory only; the manifest `source` is `"local"` or a canonical `https://` reference without credentials. git, Smithery, skills.sh and OpenViking are not implemented.
_Avoid_: catalog, registry, remote fetch

**Store**:
A local immutable content cache by digest, from which artifacts are materialised at their targets. A tree digest covers each file's path, bytes, link target and, when some file has it and another does not, owner executable bit. A `__pycache__` directory holding only `.pyc` files is not part of a tree.
_Avoid_: cache, repository

**Adapter**:
The module that knows one harness's vendor specifics: paths, collision priority, key conversion, the MCP config format.
_Avoid_: driver, connector, integration

**Manifest**:
The description of one artifact: kind, name, version, source, digest, targets, licence.
_Avoid_: metadata

**Lock**:
The list of installed artifacts, their digests, sources and targets, kept as `lock.json` in the user or project state root. It records what is installed. It is not by itself proof of ownership: a forged or unsigned project lock is never ownership evidence.
_Avoid_: state, database

**State**:
The signed ownership record beside the lock in the same root, kept as `state.json`. Its whole document (skill records, server claims, config origins, legacy intent fields and any pending transaction) is authenticated with HMAC-SHA256 bound to the scope and project root. A config-only MCP server install leaves a committed signed state with `records: []`.
_Avoid_: database, config

**Server claim**:
`ServerClaim`, a signed per-site ownership record for an MCP server config entry in the project scope or on a shared root: kind `mcp_server`, name, `artifactDigest` matching the lock entry, `adapterId`, canonical `siteFile` and `expectedFragmentDigest` derived from the replay manifest. Pending transactions carry `claimsAfter`. A config entry with no matching claim is unclaimed and foreign, removed by hand and reinstalled. Two servers in one config file are independent.
_Avoid_: ownership tag, marker

**Shared root**:
The user and project state roots are the same directory: the project root is the home directory, or the state roots resolve to one directory through an alias. Both scopes then use the user-scope authentication identity, and private IO is canonicalised to the canonical user state root. Server writes maintain claims atomically, and a differing-digest mutation that would not rewrite every claimed site fails with `SharedRootClaimConflictError`. A project whose `.installagents` is a link to `~/.installagents` keeps no project install of its own, so project-scope writes are refused.
_Avoid_: global state, project override

**Authentication key**:
The user-private HMAC key under `~/.installagents/keys/` (a project key is `project-<hash>.key`). Keys are created there even for project scope, so `$HOME` must be writable for any project write; no hub state or lock is written to the user root for a project operation. Legacy unsigned user state is read as legacy and re-signed on the next user write; an unsigned or wrongly signed project state is untrusted and needs the project `.installagents/state.json` metadata removed by hand before any project write, including `--force`.
_Avoid_: token, credential

**Pending transaction**:
The authenticated in-progress record inside the state document, carrying the intended lock, records, claims (`claimsAfter`), parent directories and per-entry before and after state. Recovery settles it before new work from the same authenticated record.
_Avoid_: journal entry, temp

**Journal**:
The trail of committed writes, one line per write beside the state in the same root. It is not the state: deleting it loses history, never ownership. Reading it through the locked snapshot on a fresh HOME creates nothing. The journal still reads legacy `grant` and `revoke` events if an existing journal carries them, and writes no new ones. Exported sites omit the journal unless `--include-journal` is passed, and then carry the newest 100 sanitised events. The workspace's `docs/agents/AGENT-JOURNAL.md` is a different thing, the measurement ledger.
_Avoid_: log, history (the state is what the hub believes; the journal is how it got there)

**Writer lock**:
One writer at a time per scope and state root, held at `<stateRoot>/lock.json.writer`. A confirmed-dead holder is never evicted automatically; a person runs `unlock`, which takes the break file `<stateRoot>/lock.json.writer.unlock` before clearing it. A live, unreadable or unknown owner is not cleared. Another lock is never removed by hand unless inspection proves its holder is dead.
_Avoid_: mutex, semaphore

**Drift**:
A disagreement between the state and what actually sits at the targets. Repair fixes drift the store can replay; when the store cannot replay an entry the guidance is to reinstall from the original source.
_Avoid_: error, desync

**Trust level**:
The four independent trust axes (format, provenance, scanned, signed), each reported with its own evidence and never collapsed into one badge. They describe declared metadata; none is a proof of safety.
_Avoid_: rating, score, verified

**Provenance**:
Where an artifact came from: source, ref, commit, licence; it is not proof of safety.
_Avoid_: signature

**Export registry**:
The hub-private record at `~/.installagents/exports/registry.json` that maps a canonical export directory to its device, inode, manifest digest and entries digest. An existing non-empty output is replaced only when it matches this record and its per-file manifest; otherwise it is foreign and refused.
_Avoid_: cache, ownership badge

**OS approval**:
The native OS dialog a write asks for at action time. On the CLI, `--confirm` only requests it; on MCP, a write tool asks for it after planning, and with terminal approval on it writes nothing and names the command for the person. Planning is recovery-first: an interrupted transaction already on disk is recovered before the prompt and the preview carries a recovery note. The dialog shows a concise action summary and the full plan digest, and the hub rechecks the digest before writing. Cancelled, timed out, unavailable or failed dialogs fail closed. A denial applies no new changes to installed targets, lock, state or store content (apart from an already-disclosed recovery and MCP's refusal journal entry when the state root exists) and appends no journal success event: on the CLI the command exits `5`; on MCP the tool records only the refusal journal entry (verb `refusal`, artifact name, targets, scope) and returns `needsConfirmation` with the preview, plan and approval reason. If the state root is fresh, the refusal creates nothing. Planning an export may create hub-private lock or state bookkeeping, and a changed plan is refused without writing export files. There are no persistent grants. A person with no graphical session may turn on **terminal approval** (`approvals terminal`): the CLI then accepts the typed word `approve` instead of the dialog. It is not a boundary against a process that can open a pseudo-terminal. The limit of the dialog is explicit: it separates the approve or deny decision from the CLI/MCP protocol and from agent-supplied arguments, not a boundary against code running as the same OS user, which can edit files or call the library directly. Containing adversarial same-user code needs OS account, container or VM isolation, a deployment decision for the owner.
_Avoid_: grant, permission, capability token

**Legacy grant files**:
`~/.installagents/grant.json` and `~/.installagents/projects/*.json` left by earlier versions. They are inert: never read as authority, authorize nothing, and never deleted automatically.
_Avoid_: grant, active permission

**Surface**:
The way a client calls the hub: the MCP server or the CLI; both surfaces stand over one core.
_Avoid_: API, interface

**Runtime**:
The environment the hub runs in: today Node/npm, a single-file binary if needed.
_Avoid_: platform, stack
