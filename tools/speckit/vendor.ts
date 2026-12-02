// Vendor a spec-kit release into the built-in pack (090).
//
//   NODE_OPTIONS=--conditions=react-server npx tsx tools/speckit/vendor.ts <spec-kit checkout at the tag> <version>
//
// (react-server: BOS's file helpers are server-only, as in the unit suite.)
//
// Writes the pack's UPSTREAM part — skills/speckit-*, runtime/, extensions/,
// LICENSE, upstream.json, and the BOS flavor's upstream-derived skills — with `stageSpeckit`, the very function Updates
// stages a release with, so the shipped pack and an activated release cannot
// differ in shape. The pack's own parts (method.json, skills/speckit-bos,
// flavors/) are not touched. Replaces the upstream part whole: a skill or file
// a newer release dropped must not linger.
import { promises as fs } from "fs";
import path from "path";
import { orAbsent } from "../../src/os/path-exists";
import { BOS_FLAVOR_DIR, buildBosFlavorParts, stageSpeckit } from "../../src/lib/specs/method/speckit/stage";

const OWN_SKILLS = new Set(["speckit-bos"]);
/** The BOS flavor's own skills (091): its adapter; its extension's are rebuilt from source below. */
const OWN_FLAVOR_SKILLS = new Set(["speckit-bos-flavor"]);

async function main(): Promise<void> {
  const [repo, version] = process.argv.slice(2);
  if (!repo || !version) throw new Error("usage: vendor.ts <spec-kit checkout at the tag> <version>");
  const pack = path.join(process.cwd(), "seed", "method-packs", "spec-kit");
  for (const dir of ["runtime", "extensions"]) await fs.rm(path.join(pack, dir), { recursive: true, force: true });
  for (const name of (await orAbsent(fs.readdir(path.join(pack, "skills")))) ?? []) {
    if (!OWN_SKILLS.has(name)) await fs.rm(path.join(pack, "skills", name), { recursive: true, force: true });
  }
  const flavor = path.join(pack, BOS_FLAVOR_DIR);
  for (const name of (await orAbsent(fs.readdir(path.join(flavor, "skills")))) ?? []) {
    if (!OWN_FLAVOR_SKILLS.has(name)) await fs.rm(path.join(flavor, "skills", name), { recursive: true, force: true });
  }
  await fs.rm(path.join(flavor, "specify"), { recursive: true, force: true });
  const { notes } = await stageSpeckit(path.resolve(repo), version, pack);
  await buildBosFlavorParts(flavor);
  // The vendored copy records where it came from; a staged release does too.
  const up = JSON.parse(await fs.readFile(path.join(pack, "upstream.json"), "utf8"));
  await fs.writeFile(path.join(pack, "upstream.json"), JSON.stringify({ ...up, importedBy: `tools/speckit/vendor.ts, from ${repo}` }, null, 2) + "\n");
  console.log(notes.join("\n"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
