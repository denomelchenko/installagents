import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { MatrixRow } from "../../core/src/matrix.js";
import { mergeEntries, readLock, type LockEntry } from "../../core/src/lock.js";
import { readMeta, readTree, StoreError, TREE_CEILING, treeDigest, type TreeFile } from "../../core/src/store.js";
import { axesFor, ManifestError, readArtifact, type Metadata } from "../../core/src/manifest.js";
import { readScopeGrant, type Surface } from "../../core/src/state.js";
import { askDoor, authorizeCommand, previewLaunch, previewLines, previewTree, refusalLinesFor, writeAllowed, type Allowed, type Refusal, type WriteRequest } from "../../core/src/authorise.js";
import { canonical, type Grant } from "../../core/src/grant.js";
import type { Scope } from "../../core/src/adapter.js";
import { adapters, adapterById } from "../../adapters/src/registry.js";
import { EXIT, exitFor } from "../../core/src/exit.js";
import { appendEvent } from "../../core/src/journal.js";
import { stateRoot } from "../../core/src/state.js";
import { diagnose, installArtifact, installServer, list, readRoots, remove, repair, resolveRemoveTargets, verify } from "../../core/src/usecases.js";

export type ToolName =
  | "hub_search" | "hub_inspect" | "hub_install" | "hub_remove"
  | "hub_update" | "hub_verify" | "hub_list" | "hub_doctor" | "hub_repair";

export interface ToolSpec { name: ToolName; description: string }
export interface ToolResult { ok: boolean; exit: number; data: unknown; lines: string[] }
export interface HubDeps { home: string; projectRoot: string }

/** Four independent axes; never collapsed into one badge (spec §3, design/r-trust.md). */
export interface TrustAxes {
  format: { ok: boolean; evidence: string };
  provenance: { ok: boolean; evidence: string };
  scanned: { ok: boolean; evidence: string };
  signed: { ok: boolean; evidence: string };
}

export const TOOLS: ToolSpec[] = [
  { name: "hub_search", description: "Call this when the user asks for a capability you do not have yet: it searches the local hub catalog for a skill or MCP server that covers the ask." },
  { name: "hub_inspect", description: "Call this before installing anything: it returns the hub's record of an installed artifact — its lock entry, its four trust axes with evidence, and a row per harness it reached — so you can decide whether it is safe to use." },
  { name: "hub_install", description: "Call this when you have decided an artifact is needed for the task: it installs it into the harness's own skill directory and records a lock entry. It writes the user root unless `project` is true, which writes the project root." },
  { name: "hub_remove", description: "Call this to undo an install you made; it refuses to touch artifacts the hub did not record. `targets` names the harnesses to take the artifact back from; without it, every harness the lock names loses its copy." },
  { name: "hub_update", description: "Call this when the source of an installed artifact has changed and the user wants the newer bytes." },
  { name: "hub_verify", description: "Call this to check that installed bytes still match the lock: it reports drift and missing files." },
  { name: "hub_list", description: "Call this to see what is installed, in which harness, and whether it is a copy, a symlink, missing or drifted." },
  { name: "hub_doctor", description: "Call this when verify reported drift or missing files: it lists repairs to apply." },
  { name: "hub_repair", description: "Call this when verify or doctor reported drift or missing files you want put back: it rebuilds the installed copy from the hub's record. It refuses a destination holding files the hub never wrote; that replacement needs the CLI --force, which a tool call cannot give." },
];

export function createHubTools(deps: HubDeps) {
  // A3.3 §1: the surface every use case below answers from, filled once. A tool call has nothing else
  // to say who wrote the line, so `by` is set here and the journal records `mcp` for every verb.
  const surface: Surface = { ...deps, by: "mcp" };
  const stateDir = (scope: Scope): string => stateRoot(surface, scope);
  const scopes = (scope: Scope | "all"): readonly Scope[] => (scope === "all" ? ["user", "project"] : [scope]);
  // Both roots are read, default and explicit scope alike: a project install is installed, and a
  // matrix built from the home lock alone hid it from every tool (finding 6).
  const entries = (scope: Scope | "all" = "all"): LockEntry[] =>
    mergeEntries({ user: readLock(join(stateDir("user"), "lock.json")), project: readLock(join(stateDir("project"), "lock.json")) }, scope);
  /**
   * The entries a name has, one per physical root: with `home === projectRoot` both scopes read one
   * lock file, and a second copy of the entry would ask a second door — and drive a second write —
   * for a tree the first one already covered.
   */
  /**
   * D-49: only the manifest decides where an entry lands and what shape it is, so it is read alone —
   * the rest of the tree costs memory and a refused call must not spend it. Both write handlers ask
   * here, so an `mcp_server` is recognised from the source the ref points at now, not from the lock
   * field an earlier install wrote (D-108).
   */
  function manifestOf(dir: string): { artifact: ReturnType<typeof readArtifact> } | { message: string } {
    const manifest = join(dir, "manifest.json");
    let only: TreeFile[] = [];
    if (existsSync(manifest)) {
      try {
        if (lstatSync(manifest).isSymbolicLink()) {
          return { message: `cannot read manifest.json in the tree at ${dir}: it is a link, and a link is never followed` };
        }
        only = [{ path: "manifest.json", mode: "file", content: new Uint8Array(readFileSync(manifest)) }];
      } catch (error) {
        const cause = (error as NodeJS.ErrnoException).code ?? "unknown";
        return { message: `cannot read manifest.json in the tree at ${dir}: ${cause}` };
      }
    }
    try {
      return { artifact: readArtifact(only) };
    } catch (error) {
      if (error instanceof ManifestError) return { message: error.message };
      throw error;
    }
  }

  const foundFor = (name: string): { scope: Scope; entry: LockEntry }[] => {
    const seen = new Set<string>();
    return scopes("all").flatMap((s) => {
      const dir = stateDir(s);
      if (seen.has(dir)) return [];
      seen.add(dir);
      return entries(s).filter((e) => e.name === name).map((entry) => ({ scope: s, entry }));
    });
  };
  // Keyed by the content digest, so either root answers: an entry no longer carries its store.
  const metaFor = (digest: string): Metadata | null => {
    for (const which of scopes("all")) {
      const meta = readMeta(join(stateDir(which), "store"), digest);
      if (meta) return meta;
    }
    return null;
  };
  const trustFor = (entry: LockEntry): TrustAxes => axesFor(metaFor(entry.digest), entry, `${entry.ref}${entry.commit ? ` (${entry.commit.slice(0, 12)})` : ""}`);
  /** The grant that authorises a write in the scope the write lands in; a damaged one throws. */
  const grantAt = (scope: Scope = "user") => readScopeGrant(surface, scope);
  /**
   * The destinations a write would touch in one root, which is what the refusal names.
   * The scope defaults to the user root so a caller that does not pass one keeps its old meaning,
   * but a project write must pass it: a preview that named home for a project install would certify
   * a change in a different tree from the one the write lands in.
   */
  const destinationsFor = (name: string, ids: readonly string[], kind?: LockEntry["kind"], scope: Scope = "user"): string[] =>
    [...new Set(ids)].flatMap((id) => {
      const adapter = adapterById(id);
      if (!adapter) return [];
      if (kind === "mcp_server") {
        const site = adapter.config?.(scope, { home: deps.home, projectRoot: deps.projectRoot });
        return site ? [site.file] : [];
      }
      return adapter.targets(scope, { home: deps.home, projectRoot: deps.projectRoot }).map((t) => join(t.base, name));
    });

  /**
   * A3.6/A3.6a: the use case's own `Decision`, or — when it throws before its inner `try` — the
   * sentence in the same shape a refusal takes. The CLI's `main` catch printed that text through
   * `deps.out`, which the tool collected into `lines`; calling the use case directly has to keep both
   * fields. Both write use cases come through here — the directory copy and the registration — so no
   * surface builds argv for either.
   */
  async function installInside(
    answer: Allowed,
    decide: () => Promise<{ code: number; lines: string[] }>,
  ): Promise<{ code: number; lines: string[] } | { refusal: number; message: string }> {
    try {
      return await writeAllowed(answer, decide);
    } catch (error) {
      // Only the six the hub phrases become a refusal; anything else is a defect and belongs to the
      // caller, which is what the CLI's main catch does with it (S1.14).
      const code = exitFor(error);
      if (code === null) throw error;
      return { refusal: code, message: (error as Error).message };
    }
  }

  // D-130 (F6): a no-grant preview refusal speaks in lines like the CLI does - the preview
  // head naming the destinations, then the authorize tail - instead of an empty channel
  // with the payload only in data. The dialect stays in core (previewLines); the sentence
  // after the head is the refusalLinesFor tail a tool surface keeps, minus rerun-with-confirm.
  // D-133 (C-4): when the door refused on a grant axis, the CLI prints its grant-refused reason
  // line between the head and the authorize tail; the tool surface keeps that line too, built by
  // refusalLinesFor itself so the sentence cannot drift (the nothing-written middle line is the
  // CLI rerun-with-confirm sentence, which a tool surface does not print).
  const previewRefusalLines = (refusal: Refusal, grant: Grant | null, fill: { source?: string } = {}): string[] => [
    previewLines(refusal.preview)[0]!,
    ...refusalLinesFor(refusal, grant, "", deps.projectRoot, fill).filter((line) => line.length > 0),
  ];

  async function run(name: ToolName, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const lines: string[] = [];
    // D-33: refusal is the floor and a grant is the only authority. The caller is the agent, so an
    // argument it sends cannot be the confirmation; a person confirms at the CLI, or grants here.
    switch (name) {
      case "hub_search": {
        const q = String(args["query"] ?? "").toLowerCase();
        const found = entries().filter((e) => e.name.toLowerCase().includes(q)).map((e) => ({ name: e.name, kind: e.kind, digest: e.digest, installedFor: e.targets }));
        return { ok: true, exit: EXIT.clean, data: found, lines };
      }
      case "hub_inspect": {
        const entry = entries().find((e) => e.name === args["name"]);
        return entry
          ? { ok: true, exit: EXIT.clean, data: { entry, trust: trustFor(entry), rows: list(adapters, surface, readRoots(surface), "all").data.filter((r) => r.name === entry.name) }, lines }
          : { ok: false, exit: EXIT.missing, data: { error: `no such artifact: ${String(args["name"])}` }, lines: [`no such artifact: ${String(args["name"])}`] };
      }
      case "hub_install": {
        const dir = String(args["path"] ?? "");
        // D-136: a file (or a missing path) answers the CLI's sentence, not an ENOTDIR from the tree read.
        if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) return { ok: false, exit: EXIT.needsHuman, data: { error: "install requires an existing directory" }, lines: ["install requires an existing directory"] };
        const targets = String(args["target"] ?? "");
        const ids = [...new Set(targets.split(",").map((s) => s.trim()).filter(Boolean))];  // D-146: one harness once, in preview, journal and success alike
        // S1.12: the caller names the harness; a default would write into one nobody named.
        if (!ids.length) {
          const error = `hub_install requires target: the harnesses this hub knows are ${adapters.map((a) => a.id).join(", ")}`;
          return { ok: false, exit: EXIT.needsHuman, data: { error }, lines: [error] };
        }
        const unknown = ids.filter((id) => !adapterById(id));
        if (unknown.length) {
          // D-137: name only the first unknown harness, as the CLI does; joining every one answered a
          // different sentence for the same call.
          const error = `unknown harness: ${unknown[0]}`;
          return { ok: false, exit: EXIT.needsHuman, data: { error }, lines: [error] };
        }
        const name = basename(dir);
        // The same rule the CLI applies: a writing verb touches one root, and the caller says which.
        const scope: Scope = args["project"] === true ? "project" : "user";
        // D-20: one name lives in one root. A second entry with the same name is deleted by the same
        // `hub_remove` call as the first, so an install into the other root is refused and named.
        // A directory that is both roots shares one lock, so there the reinstall is the same root.
        const elsewhere = scopes("all").find(
          (s) => s !== scope && stateDir(s) !== stateDir(scope) && entries(s).some((e) => e.name === name),
        );
        if (elsewhere) {
          return {
            ok: false,
            exit: EXIT.needsHuman,
            data: { error: `already installed in the ${elsewhere} root: install it under a different name, or hub_remove it first`, name, installedIn: elsewhere },
            lines: [`already installed in the ${elsewhere} root: install it under a different name, or hub_remove it first`],
          };
        }
        const read = manifestOf(dir);
        if ("message" in read) return { ok: false, exit: EXIT.needsHuman, data: { error: read.message }, lines: [read.message] };
        const artifact = read.artifact;
        if (artifact.server) {
          for (const id of ids) {
            const adapter = adapterById(id);
            if (!adapter?.config?.(scope, { home: deps.home, projectRoot: deps.projectRoot })) {
              const error = `${id} has no MCP config file this hub can write`;
              return { ok: false, exit: EXIT.needsHuman, data: { error }, lines: [error] };
            }
          }
        }
        // S1.5: the preview says what the call puts down. A skill is its tree, read here with the one
        // ceiling; an mcp_server is its launch, which is the manifest's payload and not the tree's.
        const tree = artifact.server ? [] : readTree(dir, TREE_CEILING);
        const content = artifact.server ? previewLaunch(artifact.server) : { tree: previewTree(tree, treeDigest(tree)) };
        const answer = askDoor({ verb: "install", name, scope, destinations: destinationsFor(name, ids, artifact.kind, scope), source: canonical(dir), targets: ids, ...content }, { confirmed: false, grant: grantAt(scope) });
        if (!answer.allowed) {
          // A tool surface has no terminal, so the line the CLI would print comes back as a field, on
          // every axis a grant can refuse on, not only the missing one (S1.14). The project root
          // travels with the command, because a project grant is filed under the directory it runs in.
          const authorize = authorizeCommand(answer.preview, { projectRoot: deps.projectRoot });
          // The CLI writes this line inside the use case's own door; a tool that stops at its outer
          // door writes it here, or the trail would say the hub is never refused over MCP.
          appendEvent(surface, scope, { verb: "refusal", name, targets: ids });
          return { ok: false, exit: EXIT.needsHuman, data: { needsConfirmation: true, reason: answer.reason, preview: { path: dir, target: ids.join(","), ...answer.preview }, ...(authorize ? { authorize } : {}) }, lines: previewRefusalLines(answer, grantAt(scope)) };
        }
        // A3.6/A3.6a: both write use cases are called here, so no surface builds argv. The writer lock
        // and the undo of a failed write live inside them, and each one's own door re-asks with the
        // grant this one just answered — `confirmed: false`, because the agent's call is not the
        // person's confirmation (D-33): the grant is the authority, and the "authorised by grant" line
        // is only printed when the use case asks, as `hub_remove` does. A registration is a
        // transaction of its own (`installServer`) — a config entry, not a copied tree.
        // The agent's boolean is not a person's confirmation (D-33), so `force` is never taken from
        // the call: a wire argument would make an overwrite of the person's files an agent decision.
        const server = artifact.server;
        const decision = await installInside(answer, () => server
          ? installServer(adapters, surface, scope, { name, dir, server, targets: ids, confirmed: false })
          : installArtifact(adapters, surface, scope, { dir, name, targets: ids, confirmed: false, force: false }));
        if ("refusal" in decision) return { ok: false, exit: decision.refusal, data: { error: decision.message }, lines: [...lines, decision.message] };
        lines.push(...decision.lines);
        return decision.code === EXIT.clean
          ? { ok: true, exit: decision.code, data: { installed: dir, targets: ids.join(","), scope }, lines }
          // D-134: data.error carries the worded refusal lines, as hub_verify/hub_doctor join theirs,
          // never a bare `install exited N` beside the sentence that explains it.
          : { ok: false, exit: decision.code, data: { error: lines.join("; ") || `install exited ${decision.code}` }, lines };
      }
      case "hub_remove": {
        const name = String(args["name"] ?? "");
        // A name can live in either lock — `hub_update` already searches both — so a remove that
        // read only the user root answered "not ours" about an entry `hub_list` had just shown.
        const found = foundFor(name);
        // D-124 (F7): the CLI remove answers exit 5 with this sentence for a name the lock does not know.
        if (!found.length) return { ok: false, exit: EXIT.needsHuman, data: { error: "not ours: " + name, name }, lines: ["not ours: " + name] };
        // S1.8: one answer per root that holds the artifact, in the order the roots are read, and no
        // removal until every one of them is `Allowed` — a grant for the user root is not a grant to
        // delete the project copy, and a refusal in the second root leaves the first intact.
        const answers = new Map<Scope, Allowed>();
        for (const { scope, entry } of found) {
          // D-135: a named target outside the lock entry refuses here with the core sentence, before
          // the door previews a removal of harnesses the entry never named. Core `remove` checks the
          // same intersection after its door; a no-grant call stops at this door first.
          // D-141: blank targets normalise away like the CLI, so [""] is no narrowing, not a refusal.
          const askedRaw = args["targets"] as string[] | undefined;
          const asked = Array.isArray(askedRaw) ? [...new Set(askedRaw.map((s) => String(s).trim()).filter(Boolean))] : [];
          const plan = resolveRemoveTargets(adapters, surface, scope, name, entry, asked.length ? asked : undefined);
          if (!plan.ok) {
            const sentence = plan.lines.join("; ");
            return { ok: false, exit: EXIT.needsHuman, data: { error: sentence, name, scope }, lines: plan.lines };
          }
          const { effective, destinations } = plan;
          const door = askDoor({ verb: "remove", name, scope, destinations, targets: effective }, { confirmed: false, grant: grantAt(scope) });
          if (!door.allowed) {
            // remove names no source, so the command names the one the entry came from.
            const authorize = authorizeCommand(door.preview, { source: canonical(entry.ref), projectRoot: deps.projectRoot });
            appendEvent(surface, scope, { verb: "refusal", name, targets: effective });
            return { ok: false, exit: EXIT.needsHuman, data: { needsConfirmation: true, reason: door.reason, preview: { ...door.preview, scope }, ...(authorize ? { authorize } : {}) }, lines: [...plan.lines, ...previewRefusalLines(door, grantAt(scope), { source: canonical(entry.ref) })] };
          }
          answers.set(scope, door);
        }
        for (const { scope } of found) {
          // A3.1/A3.6: the verb is a core use case, so the tool calls it instead of building argv
          // (D-9). Its own door re-asks with the same grant, which is what prints the authorising line.
          const answer = await writeAllowed(answers.get(scope)!, () => remove(adapters, surface, scope, { name, confirmed: false, force: false, ...((() => { const a = args["targets"] as string[] | undefined; const n = Array.isArray(a) ? [...new Set(a.map((s) => String(s).trim()).filter(Boolean))] : []; return n.length ? { targets: n } : {}; })()) }));
          lines.push(...answer.lines);
          if (answer.code !== EXIT.clean) return { ok: false, exit: answer.code, data: { error: lines.join("; ") || `remove exited ${answer.code}`, name, scope }, lines };
        }
        return { ok: true, exit: EXIT.clean, data: { name, scopes: found.map((f) => f.scope) }, lines };
      }
      case "hub_repair": {
        const name = String(args["name"] ?? "");
        const explicit = args["project"] === true;
        const scope: Scope = explicit ? "project" : "user";
        const found = foundFor(name);
        // D-124 (F7): as in hub_remove, an unknown name mirrors the CLI exit 5 and sentence.
        if (!found.length) return { ok: false, exit: EXIT.needsHuman, data: { error: "not ours: " + name, name }, lines: ["not ours: " + name] };
        const named = found.find((f) => f.scope === scope);
        // An explicit scope with no entry refuses here: falling back to found[0] would repair the
        // other root the caller did not name. The default call keeps the fallback.
        if (!named && explicit) {
          const error = `hub_repair was asked for the ${scope} root, but ${name} is installed only in: ${found.map((f) => f.scope).join(", ")}`;
          return { ok: false, exit: EXIT.needsHuman, data: { error, name, scope, foundScopes: found.map((f) => f.scope) }, lines: [error] };
        }
        const target = named ?? found[0]!;
        // D-33: confirmed and force are never taken from the call — a wire argument is not the
        // person's confirmation. A foreign destination refuses here, and the refusal names the
        // CLI --force the person alone can give.
        const decision = await repair(adapters, surface, target.scope, { name, confirmed: false, force: false });
        lines.push(...decision.lines);
        return decision.code === EXIT.clean
          ? { ok: true, exit: decision.code, data: { repaired: name, scope: target.scope }, lines }
          // D-134: the joined error is the refusal lines themselves, without the `repair exited N:` prefix.
          : { ok: false, exit: decision.code, data: { error: decision.lines.join("; ") || `repair exited ${decision.code}`, needsConfirmation: decision.needsConfirmation === true, name, scope: target.scope }, lines };
      }
      case "hub_update": {
        const name = String(args["name"] ?? "");
        // A name can live in both locks now; reinstall into each root that holds it, so an update
        // never writes a project artifact into the caller's home.
        const found = foundFor(name);
        // D-124 (F7): as in hub_remove, an unknown name mirrors the CLI exit 5 and sentence.
        if (!found.length) return { ok: false, exit: EXIT.needsHuman, data: { error: "not ours: " + name, name }, lines: ["not ours: " + name] };
        // S1.7's protection is the `--name` handed to the install below, not a comparison here: the
        // entry's own ref IS the artifact it names, whatever its directory is called. D-102: the
        // basename guard refused every artifact installed with `install --name`, so it could never be
        // updated at all.
        // Decision 16: the new digest is read from the source the entry's ref points at, before
        // anything is written, so an unchanged tree is answered rather than reinstalled.
        // D-124 (F4): a deleted or unreadable ref refuses here, naming the entry
        // itself, never the raw StoreError the top-level catch answers with lines=[].
        const plan: { scope: Scope; entry: LockEntry; from: string; to: string }[] = [];
        for (const { scope, entry } of found) {
          try {
            plan.push({ scope, entry, from: entry.digest, to: treeDigest(readTree(entry.ref, TREE_CEILING)) });
          } catch (error) {
            if (!(error instanceof StoreError)) throw error;
            const cause = error.message.match(/: ([A-Z][A-Z0-9_]*)$/)?.[1] ?? error.message;
            const sentence = "cannot update " + entry.name + ": the source at " + entry.ref + " cannot be read (" + cause + ")";
            return { ok: false, exit: EXIT.needsHuman, data: { error: sentence, name: entry.name, scope }, lines: [sentence] };
          }
        }
        const from = plan.map((p) => p.from);
        const to = plan.map((p) => p.to);
        const unchanged = plan.every((p) => p.to === p.from);
        if (unchanged) return { ok: true, exit: EXIT.clean, data: { name, from, to, unchanged }, lines };
        // S1.12: an entry that names no harness has nothing to update into, and a guess would be a
        // write into a harness nobody named.
        const untargeted = plan.find((p) => p.entry.targets.length === 0);
        if (untargeted) {
          const error = `hub_update needs the harnesses ${untargeted.entry.name} was installed for, and the lock names none; the harnesses this hub knows are ${adapters.map((a) => a.id).join(", ")}`;
          return { ok: false, exit: EXIT.needsHuman, data: { error }, lines: [error] };
        }
        // D-33: the grant is read from the root each write lands in, so a project entry is not
        // judged against the user root's grant — and one root's refusal does not stop the other.
        const moving = plan.filter((p) => p.to !== p.from);
        const doors: Allowed[] = [];
        for (const p of moving) {
          // The source axis is the entry's own ref, canonical: an update reads that tree, so it is
          // the path a grant has to cover.
          const door = askDoor({ verb: "update", name, scope: p.scope, destinations: destinationsFor(name, p.entry.targets, p.entry.kind, p.scope), source: canonical(p.entry.ref), targets: p.entry.targets }, { confirmed: false, grant: grantAt(p.scope) });
          if (!door.allowed) {
            // The same refusal `hub_install` gives: the door's own preview, which names the
            // destinations, plus the digests this move takes the entry from and to.
            const authorize = authorizeCommand(door.preview, { projectRoot: deps.projectRoot });
            appendEvent(surface, p.scope, { verb: "refusal", name, targets: p.entry.targets });
            return { ok: false, exit: EXIT.needsHuman, data: { needsConfirmation: true, reason: door.reason, preview: { ...door.preview, from, to }, ...(authorize ? { authorize } : {}) }, lines: previewRefusalLines(door, grantAt(p.scope)) };
          }
          doors.push(door);
        }
        for (const [i, p] of moving.entries()) {
          // S1.7: the entry's own name, never the ref's basename — `install` would otherwise create a
          // second entry called `secret` and leave `notes` where it was. A name the lock already holds
          // as another kind is `install`'s own conflict answer (exit 2).
          // A3.6/A3.6a: both write use cases are called here, so the tool builds no argv. D-108: the
          // lock field says what the last install was; the ref says what it is now. A ref that became
          // an `mcp_server` is a registration, and one whose manifest no longer parses is a refusal
          // rather than a silent reinstall as a skill.
          const read = manifestOf(p.entry.ref);
          if ("message" in read) return { ok: false, exit: EXIT.needsHuman, data: { error: [...lines, read.message].join("; "), name: p.entry.name, scope: p.scope }, lines: [...lines, read.message] };
          const server = read.artifact.server;
          const decision = await installInside(doors[i]!, () => server
            ? installServer(adapters, surface, p.scope, { name: p.entry.name, dir: p.entry.ref, server, targets: p.entry.targets, confirmed: false, verb: "update" })
            : installArtifact(adapters, surface, p.scope, { dir: p.entry.ref, name: p.entry.name, targets: p.entry.targets, confirmed: false, force: false, verb: "update" }));
          if ("refusal" in decision) return { ok: false, exit: decision.refusal, data: { error: decision.message }, lines: [...lines, decision.message] };
          lines.push(...decision.lines);
          if (decision.code !== EXIT.clean) return { ok: false, exit: decision.code, data: { error: lines.join("; ") || `update exited ${decision.code}` }, lines };
        }
        return { ok: true, exit: EXIT.clean, data: { name, from, to, unchanged }, lines };
      }
      case "hub_verify": {
        // A3.1: the same use case the CLI answers from, so the tool and the verb cannot disagree.
        let answer: { code: number; lines: string[] };
        try {
          answer = verify(adapters, surface, readRoots(surface), "all");
        } catch (error) {
          const why = error instanceof Error ? error.message : String(error);
          return { ok: false, exit: EXIT.needsHuman, data: { error: why }, lines: [why] };
        }
        const out = answer.lines;
        return { ok: answer.code === EXIT.clean, exit: answer.code, data: answer.code === EXIT.clean ? {} : { error: out.join("; ") || `verify exited ${answer.code}` }, lines: out };
      }
      case "hub_list": {
        // A3.1: one use case for both surfaces, so the two cannot disagree about what is installed.
        // `data` is the row array; the `{ grant, rows }` envelope is `list --json`'s own, and the
        // grant stays out of a tool that cannot ask for a scope (`inputSchema` is empty).
        const which = (args.scope as Scope | "all" | undefined) ?? "all";
        // D-124 (F5): the CLI refuses a scope it does not know rather than reading it as "all"; mirror it.
        if (which !== "user" && which !== "project" && which !== "all") {
          const error = "unknown scope: " + String(args.scope) + "; the scopes are user, project and all";
          return { ok: false, exit: EXIT.needsHuman, data: { error }, lines: [error] };
        }
        let answer: { code: number; lines: string[]; data: MatrixRow[] };
        try {
          answer = list(adapters, surface, readRoots(surface), which);
        } catch (error) {
          const why = error instanceof Error ? error.message : String(error);
          return { ok: false, exit: EXIT.needsHuman, data: { error: why }, lines: [why] };
        }
        return { ok: true, exit: answer.code, data: answer.data, lines: answer.lines };
      }
      case "hub_doctor": {
        // A3.1: the findings come from the same use case `doctor` answers from, so the tool and the
        // verb cannot disagree — and a damaged record is a sentence here, not a CLI exit code.
        let answer: { code: number; lines: string[] };
        try {
          answer = diagnose(adapters, surface, readRoots(surface), "all");
        } catch (error) {
          const why = error instanceof Error ? error.message : String(error);
          return { ok: false, exit: EXIT.needsHuman, data: { error: why }, lines: [why] };
        }
        // D-125 (F1): ok mirrors hub_verify - true only on a clean diagnosis, so the two health
        // tools cannot disagree and an agent keying on ok/isError does not skip repair on
        // missing (1) or drift (3). The finding lines still travel in lines and data.error.
        return { ok: answer.code === EXIT.clean, exit: answer.code, data: answer.code === EXIT.clean ? {} : { error: answer.lines.join("; ") || `doctor exited ${answer.code}` }, lines: answer.lines };
      }
      default: return { ok: false, exit: EXIT.needsHuman, data: { error: `unknown tool ${name}` }, lines: [`unknown tool ${name}`] };
    }
  }

  /**
   * One place where a thrown filesystem error becomes a tool result. Before this, a missing source
   * or a blocked directory reached the client as a protocol error it could not read as data
   * (finding 11).
   */
  async function call(name: ToolName, args: Record<string, unknown> = {}): Promise<ToolResult> {
    try {
      return await run(name, args);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const errorText = code ? `${code}: ${(error as Error).message}` : error instanceof Error ? error.message : String(error);
      return { ok: false, exit: EXIT.needsHuman, data: { error: errorText }, lines: [errorText] };
    }
  }
  return { tools: TOOLS, call };
}
