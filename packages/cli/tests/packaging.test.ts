import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  bin?: Record<string, string>;
};
const build = JSON.parse(readFileSync(join(root, "tsconfig.build.json"), "utf8")) as {
  compilerOptions: { rootDir: string; outDir: string };
  exclude?: string[];
};

/** dist/cli/src/bin.js -> packages/cli/src/bin.ts, using the declared build layout. */
function sourceOf(binPath: string): string {
  const { rootDir, outDir } = build.compilerOptions;
  expect(binPath.startsWith(`${outDir}/`)).toBe(true);
  const rest = binPath.slice(outDir.length + 1).replace(/\.js$/, ".ts");
  return join(root, rootDir, rest);
}

describe("published package", () => {
  it("declares at least one bin entry", () => {
    expect(Object.keys(pkg.bin ?? {}).length).toBeGreaterThan(0);
  });

  it("points every bin entry at a file the build actually emits", () => {
    for (const [name, binPath] of Object.entries(pkg.bin ?? {})) {
      const source = sourceOf(binPath);
      expect(existsSync(source), `bin "${name}" -> ${binPath} has no source at ${source}`).toBe(true);
    }
  });

  it("gives every bin source a shebang, without which node refuses to run it", () => {
    for (const binPath of Object.values(pkg.bin ?? {})) {
      const firstLine = readFileSync(sourceOf(binPath), "utf8").split("\n")[0] ?? "";
      expect(firstLine, `${binPath} does not start with #!`).toMatch(/^#!/);
    }
  });

  it("keeps test files out of the build output", () => {
    expect(build.exclude ?? []).toContain("packages/**/tests/**");
  });
});
