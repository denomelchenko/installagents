# Skill hub

One local hub that gives any agent one surface to find, check,
install, update and remove skills, plugins and MCP servers. It is a dictionary: it fixes
which words we use for things, and holds no decisions or implementation details.

## Language

### Artifacts

**Artifact**:
Anything of the three kinds below that the hub manages; the word is used when the kind does not matter.
_Avoid_: package, resource

**Skill**:
A `SKILL.md` package plus the resources that give an agent a procedure.
_Avoid_: prompt, instruction, rule

**Plugin**:
A distribution unit of one harness, which can hold skills, commands and MCP servers.
_Avoid_: extension, add-on

**MCP server**:
A process or service connected to an agent over MCP; installing one means putting a package in place and adding the client config.
_Avoid_: tool, integration

### Parties

**Harness**:
A client program that runs an agent and consumes artifacts — Claude Code, Codex, Cursor, OpenCode, DSH, Windsurf/Devin, OpenHands.
_Avoid_: agent (an agent is the model in the loop), client, IDE

**Hub**:
This product: the module that combines the source layer, the store, the adapters, the verifier and the state, and serves them through its surfaces.
_Avoid_: server, marketplace, registry

### Places and actions

**Install target**:
The concrete path or harness config an artifact lands at; it can be user level or project level.
_Avoid_: directory, location

**Materialisation**:
Creating the artifact at its install target — as a symlink or a copy. It is one step, not the whole cycle.
_Avoid_: installation, deploy

**Install**:
The full cycle: find the source, put the content in the store, materialise it at the chosen targets, record it in the state.
_Avoid_: materialisation, download

**Activation**:
Loading a skill's body into the agent's context while it works; the harness does it, not the hub.
_Avoid_: installation, invocation

**Discovery**:
Finding artifacts that already exist — through the session skill list, or by scanning disks.
_Avoid_: index, search

### Internal concepts

**Skill list**:
The `name` + `description` list of what an agent has available to load, which it sees before it loads anything.
_Avoid_: catalog, source layer (they are different things), registry

**Catalog**:
The page that lists what this machine's install lock holds. It renders no injected list and resolves no source; its caption says it is read from the install lock.
_Avoid_: skill list, source layer

**Source layer**:
The module that resolves where an artifact could come from — a local directory, git, Smithery, skills.sh, OpenViking.
_Avoid_: catalog, registry

**Store**:
A local immutable content cache by digest, from which artifacts are materialised at their targets.
_Avoid_: cache, repository

**Adapter**:
The module that knows one harness's vendor specifics — paths, collision priority, key conversion, the MCP config format.
_Avoid_: driver, connector, integration

**Manifest**:
The description of one artifact — kind, name, version, source, digest, targets, licence.
_Avoid_: metadata

**State**:
The record of what the hub installed, in the user profile; in a project the same record is called the **lock**.
_Avoid_: database, config

**Journal**:
The trail of committed writes, one line per write beside the state in the same root. It is not the state: deleting it loses history, never ownership. The workspace's `docs/agents/AGENT-JOURNAL.md` is a different thing, the measurement ledger.
_Avoid_: log, history (the state is what the hub believes; the journal is how it got there)

**Drift**:
A disagreement between the state and what actually sits at the targets.
_Avoid_: error, desync

**Trust level**:
One step of checking an artifact — `L0` format, `L1` provenance, `L2` scan, `L3` signature; not a badge and not a certificate.
_Avoid_: rating, score, verified

**Provenance**:
Where an artifact came from — source, ref, commit, licence; it is not proof of safety.
_Avoid_: signature

**Surface**:
The way a client calls the hub — the MCP server or the CLI; both surfaces stand over one core.
_Avoid_: API, interface

**Runtime**:
The environment the hub runs in — today Node/npm, a single-file binary if needed.
_Avoid_: platform, stack
