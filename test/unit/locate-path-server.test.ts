import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import contribute from "../../index.server";

type Located = { path: string | null; directory: boolean; lineStart?: number; lineEnd?: number; error: string | null };

let root = "";
let locate: (path: string, cwd?: string) => Promise<Located>;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "file-locate-")));
  await mkdir(join(root, "src/deep/er"), { recursive: true });
  await mkdir(join(root, "docs"));
  await writeFile(join(root, ".gitignore"), "ignored.ts\n");
  for (const file of ["docs/day1_report.md", "docs/My Notes.md", "src/deep/view.tsx", "src/deep/er/view.tsx", "src/deep/[id].tsx", "src/gone.ts", "src/deep/er/gone.ts", "src/ignored.ts"]) {
    await writeFile(join(root, file), "x\n");
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  await rm(join(root, "src/gone.ts"));

  const handlers = new Map<string, (input: unknown) => Promise<Located>>();
  contribute(new Proxy({}, {
    get: (_, key) => key === "registerSettings" ? () => ({ read: async () => ({ status: "invalid", revision: "test", error: "test" }), subscribe: () => () => {} }) : key === "handle"
      ? (contract: { name: string }, handler: (input: unknown) => Promise<Located>) => handlers.set(contract.name, handler)
      : () => () => {},
  }) as PluginServerContext);
  locate = (path, cwd = root) => handlers.get("file.locate")!({ cwd, path });
});

afterAll(() => rm(root, { recursive: true, force: true }));

describe("file.locate", () => {
  it.each([
    ["docs/day1_report.md", "docs/day1_report.md", {}],
    ["docs/My Notes.md", "docs/My Notes.md", {}],
    ["docs/day1_report.md:12", "docs/day1_report.md", { lineStart: 12 }],
    ["docs/day1_report.md:12:3", "docs/day1_report.md", { lineStart: 12 }],
    ["docs/day1_report.md:12-20", "docs/day1_report.md", { lineStart: 12, lineEnd: 20 }],
    ["docs/day1_report.md#L12-L20", "docs/day1_report.md", { lineStart: 12, lineEnd: 20 }],
    ["view.tsx", "src/deep/view.tsx", {}],
    ["er/view.tsx:4", "src/deep/er/view.tsx", { lineStart: 4 }],
    ["[id].tsx", "src/deep/[id].tsx", {}],
    ["gone.ts", "src/deep/er/gone.ts", {}],
  ])("resolves %s", async (written, file, lines) => {
    const expected = { path: join(root, file), directory: false, ...lines, error: null };
    expect(await locate(written)).toEqual(expected);
    expect(await locate(join(root, written))).toEqual(expected);
  });

  it("tells a folder from a file", async () => {
    expect(await locate("docs")).toEqual({ path: join(root, "docs"), directory: true, error: null });
  });

  it("reports what it cannot find", async () => {
    for (const path of ["missing.ts", "ignored.ts", "../missing.ts"]) {
      expect(await locate(path)).toMatchObject({ path: null, error: `File not found: ${path}` });
    }
    expect(await locate("//host/share/a.ts")).toMatchObject({ path: null, error: "Not a local path" });
  });
});
