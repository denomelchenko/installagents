import { randomUUID } from "node:crypto";

export type TxnState = "intent" | "applied" | "committed";
export interface Txn { id: string; op: "install" | "update" | "remove"; dest: string; digest: string; state: TxnState; appliedDigest?: string }

/** Only a COMMITTED transaction with a matching digest grants removal authority. */
export class Journal {
  private readonly txns = new Map<string, Txn>();
  recordIntent(op: Txn["op"], dest: string, digest: string): string {
    const id = randomUUID();
    this.txns.set(id, { id, op, dest, digest, state: "intent" });
    return id;
  }
  apply(id: string, appliedDigest: string): void {
    const t = this.must(id);
    if (t.state !== "intent") throw new Error(`txn ${id} is ${t.state}, expected intent`);
    t.state = "applied"; t.appliedDigest = appliedDigest;
  }
  commit(id: string): void {
    const t = this.must(id);
    if (t.state !== "applied") throw new Error(`txn ${id} is ${t.state}, expected applied`);
    if (t.appliedDigest !== t.digest) throw new Error(`txn ${id} digest mismatch: applied ${t.appliedDigest}, expected ${t.digest}`);
    t.state = "committed";
  }
  owns(dest: string, digest: string): boolean {
    return [...this.txns.values()].some((t) => t.state === "committed" && t.dest === dest && t.digest === digest);
  }
  all(): Txn[] { return [...this.txns.values()]; }
  private must(id: string): Txn {
    const t = this.txns.get(id);
    if (!t) throw new Error(`unknown txn ${id}`);
    return t;
  }
}
