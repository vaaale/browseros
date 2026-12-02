import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { orAbsent } from "@/os/path-exists";
import { writeFileAtomic } from "@/os/atomic-write";
import type { MethodSource } from "../sources";
import { copyTree, SPECKIT_MODULES, SPECKIT_REPO, stageSpeckit } from "./stage";
import { mergeExtensionsYml, readExtensionManifest, type ExtensionManifest } from "./extensions";

export { SPECKIT_MODULES, SPECKIT_REPO } from "./stage";

// spec-kit's upstream source (090 FR-001), registered by BOS core for the
// built-in pack (`ensureBuiltinMethod`) — the pack is not an item, so no plugin
// can register it. A release is a git tag (spec-kit publishes no assets); the
// layout is `stageSpeckit`'s, which also vendors the pack's own copy.

export const speckitSource: MethodSource = {
  async check({ fetch }) {
    const tag = await fetch.githubLatestRelease(SPECKIT_REPO);
    return { latest: tag.replace(/^v/, "") };
  },
  async stage({ fetch, version, outDir }) {
    const repo = await fetch.githubTag(SPECKIT_REPO, `v${version}`);
    return stageSpeckit(repo, version, outDir);
  },
  // Modules are upstream's bundled extensions (FR-005): for the selected ones,
  // what `specify extension add` does — the extension's folder into
  // `.specify/extensions/<id>/`, its hooks into `.specify/extensions.yml`. A
  // module no longer selected is taken out; every other extension, and every
  // entry the user changed, is left alone.
  async renderConfig({ roots, runtimeDir, selected }) {
    const written: string[] = [];
    const ours: ExtensionManifest[] = [];
    for (const id of SPECKIT_MODULES) {
      const target = path.join(runtimeDir, "extensions", id);
      if (!selected.includes(id)) {
        if (await orAbsent(fs.stat(target))) {
          await fs.rm(target, { recursive: true });
          written.push(target);
        }
        continue;
      }
      const from = await firstExisting(roots.map((r) => path.join(r, "extensions", id)));
      if (!from) throw new Error(`spec-kit module "${id}" is selected, but no content root ships extensions/${id}.`);
      await fs.rm(target, { recursive: true, force: true });
      await copyTree(from, target);
      written.push(target);
      ours.push(readExtensionManifest(await fs.readFile(path.join(from, "extension.yml"), "utf8"), path.join(from, "extension.yml")));
    }
    const file = path.join(runtimeDir, "extensions.yml");
    const existing = await orAbsent(fs.readFile(file, "utf8"));
    if (existing !== undefined || ours.length) {
      await writeFileAtomic(file, mergeExtensionsYml(existing, ours, SPECKIT_MODULES));
      written.push(file);
    }
    return { written };
  },
};

async function firstExisting(dirs: string[]): Promise<string | undefined> {
  for (const d of dirs) if (await orAbsent(fs.stat(d))) return d;
  return undefined;
}
