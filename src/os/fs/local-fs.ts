import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { writeFileAtomic } from "../atomic-write";
import { jailResolveReal } from "../path-jail";
import type { FSBackend } from "../fs-types";
import type { VfsEntry } from "../types";
import { statDirEntries } from "./dir-entries";
import { pathExists } from "../path-exists";

// A generic filesystem backend rooted at an absolute host directory, with a
// path-escape jail. This is the default mount backend and the reusable base for
// any directory-rooted store (SpecFS composes the same jail against a git repo).
//
// Callers pass paths RELATIVE to `root`. `resolve()` is load-bearing for
// security: it refuses any path that would climb out of the root, by `..` or
// through a symbolic link (the one jail, src/os/path-jail.ts).
export class LocalFS implements FSBackend {
  constructor(private readonly root: string) {}

  /** The real location of `relPath`. `entry`: the op acts on the entry itself
   *  (remove, a rename) and never follows it. */
  private resolve(relPath: string, entry = false): Promise<string> {
    return jailResolveReal(this.root, relPath, { entry });
  }

  /** Whether `relPath` names the root itself. */
  private isRoot(relPath: string): boolean {
    return path.posix.normalize("/" + (relPath || "/")) === "/";
  }

  async list(relPath: string): Promise<VfsEntry[]> {
    const real = await this.resolve(relPath);
    const names = await fs.readdir(real);
    const entries = await statDirEntries(real, names, path.posix.join("/", relPath), this.root);
    return entries.sort((a, b) =>
      a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1,
    );
  }

  async stat(relPath: string): Promise<VfsEntry> {
    const real = await this.resolve(relPath);
    const st = await fs.stat(real);
    const norm = path.posix.normalize("/" + (relPath || "/"));
    return {
      name: path.posix.basename(norm) || "/",
      path: norm,
      type: st.isDirectory() ? "dir" : "file",
      size: st.size,
      modified: st.mtimeMs,
    };
  }

  async readText(relPath: string): Promise<string> {
    return fs.readFile(await this.resolve(relPath), "utf8");
  }

  async readBuffer(relPath: string): Promise<Buffer> {
    return fs.readFile(await this.resolve(relPath));
  }

  async writeText(relPath: string, content: string): Promise<void> {
    await writeFileAtomic(await this.resolve(relPath), content);
  }

  async writeBuffer(relPath: string, data: Buffer): Promise<void> {
    await writeFileAtomic(await this.resolve(relPath), data);
  }

  async mkdir(relPath: string): Promise<void> {
    await fs.mkdir(await this.resolve(relPath), { recursive: true });
  }

  async remove(relPath: string): Promise<void> {
    if (this.isRoot(relPath)) throw new Error("Refusing to remove the filesystem root");
    // `fs.rm` removes a link, never its target: the entry is checked, not followed.
    await fs.rm(await this.resolve(relPath, true), { recursive: true, force: true });
  }

  async rename(fromRel: string, toRel: string): Promise<void> {
    const from = await this.resolve(fromRel, true);
    const to = await this.resolve(toRel, true);
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.rename(from, to);
  }

  async exists(relPath: string): Promise<boolean> {
    return pathExists(await this.resolve(relPath));
  }
}
