import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

export interface LocatedPath {
  path: string;
  directory: boolean;
}

/**
 * Finds what a path in a reply names. Models often write a bare name or the
 * tail of a path (`view.tsx`), so one that is not where it says is looked up
 * among the files Git lists under `cwd`; the shallowest match wins.
 */
export async function locatePath(cwd: string, path: string): Promise<LocatedPath | null> {
  const target = isAbsolute(path) ? path : resolve(cwd, path);
  const entry = await stat(target).catch(() => null);
  if (entry) return { path: target, directory: entry.isDirectory() };

  const tail = relative(cwd, target);
  if (!cwd || !tail || isAbsolute(tail) || tail.split(sep)[0] === "..") return null;
  for (const match of await listMatches(cwd, tail.split(sep).join("/"))) {
    const candidate = resolve(cwd, match);
    // The index still lists files deleted from disk.
    if ((await stat(candidate).catch(() => null))?.isFile()) return { path: candidate, directory: false };
  }
  return null;
}

function listMatches(cwd: string, tail: string): Promise<string[]> {
  const literal = tail.replace(/[\\*?[\]]/g, "\\$&");
  return new Promise((done) => {
    execFile(
      "git",
      ["-C", cwd, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", `:(glob)**/${literal}`],
      { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        // Not a repository, or no Git: there is nothing to search.
        if (error) return done([]);
        const depth = (file: string) => file.split("/").length;
        done(stdout.split("\0").filter(Boolean).sort((a, b) => depth(a) - depth(b) || a.localeCompare(b)));
      },
    );
  });
}

/** The lines a selector names: `:12`, `:12:3` (line and column), `:12-20`, `#L12`, `#L12-L20`. */
export function selectedLines(selector: string): { lineStart?: number; lineEnd?: number } {
  const match = /^(?::|#L)(\d+)(?:-L?(\d+))?/i.exec(selector);
  const lineStart = Number(match?.[1] ?? 0);
  if (!lineStart) return {};
  const lineEnd = Number(match?.[2] ?? 0);
  return lineEnd >= lineStart ? { lineStart, lineEnd } : { lineStart };
}
