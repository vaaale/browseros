import "server-only";
import { LocalFS } from "./local-fs";
import type { FSBackend } from "../fs-types";
import type { VfsEntry } from "../types";

// A read-only FSBackend over one directory or a stack of LAYERS: reads pass
// through, every write op refuses. Used for VFS mounts that expose BOS-owned
// reference material (a method's /Methods/<id>/templates) where agents must
// never be able to write.
//
// Layered (091): per path, the first layer that has it answers, and a listing
// merges the layers, the first layer's entry winning a name. The layers are a
// function, resolved on every call — a method's layers follow its active
// release, and a release activated or rolled back (in any module instance) is
// seen by the next read with nothing to remount.
export class ReadonlyFS implements FSBackend {
  private readonly layers: () => Promise<string[]>;

  constructor(root: string | (() => Promise<string[]>)) {
    this.layers = typeof root === "string" ? async () => [root] : root;
  }

  private async backends(): Promise<LocalFS[]> {
    return (await this.layers()).map((r) => new LocalFS(r));
  }

  /** The first layer holding `relPath`, or — when none does — the first layer,
   *  so the caller's read fails with that layer's own ENOENT. */
  private async layerFor(relPath: string): Promise<LocalFS> {
    const all = await this.backends();
    for (const b of all) if (await b.exists(relPath)) return b;
    if (!all.length) throw Object.assign(new Error(`ENOENT: no such file or directory, '${relPath}'`), { code: "ENOENT" });
    return all[0];
  }

  async list(relPath: string): Promise<VfsEntry[]> {
    const holding: LocalFS[] = [];
    for (const b of await this.backends()) if (await b.exists(relPath)) holding.push(b);
    if (holding.length <= 1) return (await this.layerFor(relPath)).list(relPath);
    const merged = new Map<string, VfsEntry>();
    for (const b of holding) for (const e of await b.list(relPath)) if (!merged.has(e.name)) merged.set(e.name, e);
    return [...merged.values()].sort((a, b) =>
      a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1,
    );
  }
  async stat(relPath: string): Promise<VfsEntry> {
    return (await this.layerFor(relPath)).stat(relPath);
  }
  async readText(relPath: string): Promise<string> {
    return (await this.layerFor(relPath)).readText(relPath);
  }
  async readBuffer(relPath: string): Promise<Buffer> {
    return (await this.layerFor(relPath)).readBuffer(relPath);
  }
  async exists(relPath: string): Promise<boolean> {
    for (const b of await this.backends()) if (await b.exists(relPath)) return true;
    return false;
  }

  async writeText(): Promise<void> {
    throw new Error("This filesystem is read-only");
  }
  async writeBuffer(): Promise<void> {
    throw new Error("This filesystem is read-only");
  }
  async mkdir(): Promise<void> {
    throw new Error("This filesystem is read-only");
  }
  async remove(): Promise<void> {
    throw new Error("This filesystem is read-only");
  }
  async rename(): Promise<void> {
    throw new Error("This filesystem is read-only");
  }
}
