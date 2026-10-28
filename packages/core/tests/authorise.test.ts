import { describe, expect, it } from "vitest";
import { Allowed, WRITE_VERBS, askDoor, type WriteRequest } from "../src/authorise.js";

const request: WriteRequest = {
  verb: "install",
  name: "alpha",
  scope: "user",
  destinations: ["/home/u/.agents/skills/alpha", "/home/u/.claude/skills/alpha"],
  source: "/home/u/src/alpha",
  targets: ["openhands"],
};

describe("askDoor", () => {
  it("refuses a write the call did not confirm, and names what would change", () => {
    const answer = askDoor(request, { confirmed: false });
    expect(answer.allowed).toBe(false);
    if (answer.allowed) return;
    expect(answer.reason).toBe("not-confirmed");
    expect(answer.preview.destinations).toEqual(request.destinations);
    expect(answer.preview.name).toBe("alpha");
  });
  it("allows a confirmed write and says what allowed it", () => {
    const answer = askDoor(request, { confirmed: true });
    expect(answer.allowed).toBe(true);
    if (!answer.allowed) return;
    expect(answer.by).toBe("confirmation");
  });
  it("lists every writing verb in the order the usage line names them", () => {
    expect([...WRITE_VERBS]).toEqual(["install", "remove", "repair", "update"]);
  });
  it("mints an answer only through the door", () => {
    const answer = askDoor(request, { confirmed: true });
    expect(answer.allowed).toBe(true);
    // The guard is the compiler: make the constructor public and this directive becomes unused,
    // which fails `pnpm typecheck`. The runtime tail only keeps the case from being empty.
    // @ts-expect-error -- a private constructor cannot be called from outside the module
    const forged = (): Allowed => new Allowed();
    expect(forged).not.toBe(answer);
  });
});
