import { createHash } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import { parse } from "yaml";
import { orAbsent } from "@/os/path-exists";
import { renderCommandSkill, resolveCommandRefs, resolveScriptCommandRefs } from "./render";
import { mergeExtensionsYml, readExtensionManifest, renderExtensionSkills } from "./extensions";

// Laying out a spec-kit release (090 FR-001): an unpacked git tag in, the
// content BOS stages, reviews and activates (074) out. Plain Node — no
// `server-only` — so `tools/speckit/vendor.ts` runs the very same function to
// write the pack's own copy. A staged
// release, as laid out in `outDir` (the same shape as the pack's own upstream
// part, which `tools/speckit/vendor.ts` writes with this very function):
//
//   skills/speckit-<cmd>/       the core commands, rendered as upstream renders them
//   skills/speckit-<ext>-<cmd>/ the bundled extensions' commands, likewise
//   runtime/                    `.specify/` as `specify init --integration claude`
//                               writes it (command names as the skills are
//                               named), minus the integration's own files
//   extensions/<id>/            each bundled extension, whole (installed by modules)
//   LICENSE                     spec-kit's (MIT)
//   upstream.json               version; which skills each module brings

export const SPECKIT_REPO = "https://github.com/github/spec-kit";

/** spec-kit's BOS flavor (091), inside the pack and inside a release. */
export const BOS_FLAVOR_DIR = path.join("flavors", "bos");

/** Upstream's bundled extensions BOS offers as modules (Q6). Not `selftest` and
 *  `template`, which are for developing spec-kit itself. */
export const SPECKIT_MODULES = ["git", "github", "bug", "assess", "agent-context"];

/** shared_infra.py's `.specify/.gitignore`, as `specify init` writes it. */
const GITIGNORE = `# Machine-local Spec Kit state — not meant to be shared.
# Managed by the Specify CLI; safe to edit (your changes are preserved on refresh).

# Local pointer to the current feature directory. Rewritten every time you
# switch features, so it is per-checkout state rather than something to share.
feature.json

# Per-machine extension config overrides.
extensions/*/local-config.yml

# Executable adapter packages and their per-checkout provenance registry.
# Execution consent is stored separately in the user's local trust registry.
integrations/packages/
integrations/packages.json
`;

export async function copyTree(from: string, to: string): Promise<void> {
  await fs.mkdir(to, { recursive: true });
  for (const e of await fs.readdir(from, { withFileTypes: true })) {
    if (e.name === "__pycache__") continue;
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (e.isDirectory()) await copyTree(a, b);
    else if (e.isFile()) await fs.copyFile(a, b);
  }
}

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

/** Lay out spec-kit `version` from an unpacked tag `repo` into `outDir`. */
export async function stageSpeckit(repo: string, version: string, outDir: string): Promise<{ notes: string[] }> {
  const commandsDir = path.join(repo, "templates", "commands");
  const commands = ((await orAbsent(fs.readdir(commandsDir))) ?? []).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort();
  if (!commands.length) throw new Error(`spec-kit v${version} has no templates/commands/ — not a layout this pack can import.`);

  const modules: Record<string, { skills: string[] }> = { core: { skills: [] } };
  for (const name of commands) {
    const template = await fs.readFile(path.join(commandsDir, `${name}.md`), "utf8");
    const skill = renderCommandSkill({ name, template, version });
    await write(path.join(outDir, "skills", skill.id, "SKILL.md"), skill.content);
    modules.core.skills.push(skill.id);
    // The BOS flavor (091) runs the same commands in BOS's homes: rendered with
    // the `bos` script variant, under its own folder, so it follows releases too.
    const forBos = renderCommandSkill({ name, template, version }, { script: "bos" });
    await write(path.join(outDir, BOS_FLAVOR_DIR, "skills", forBos.id, "SKILL.md"), forBos.content);
  }

  for (const id of SPECKIT_MODULES) {
    const dir = path.join(repo, "extensions", id);
    const text = await orAbsent(fs.readFile(path.join(dir, "extension.yml"), "utf8"));
    if (text === undefined) throw new Error(`spec-kit v${version} has no bundled extension "${id}".`);
    const manifest = readExtensionManifest(text, `extensions/${id}/extension.yml`);
    const files = new Map<string, string>();
    for (const c of manifest.commands) files.set(c.file, await fs.readFile(path.join(dir, c.file), "utf8"));
    const skills = renderExtensionSkills(manifest, (rel) => files.get(rel)!);
    for (const s of skills) await write(path.join(outDir, "skills", s.id, "SKILL.md"), s.content);
    modules[id] = { skills: skills.map((s) => s.id) };
    await copyTree(dir, path.join(outDir, "extensions", id));
  }

  // The runtime: `.specify/` as `specify init --integration generic --script sh` writes it.
  const runtime = path.join(outDir, "runtime");
  // Command names in the runtime are resolved as the skills are named
  // (`/speckit-<cmd>`), as upstream's init does for the Claude integration.
  const constitutionTemplate = resolveCommandRefs(await fs.readFile(path.join(repo, "templates", "constitution-template.md"), "utf8"));
  await write(path.join(runtime, "memory", "constitution.md"), constitutionTemplate);
  await write(
    path.join(runtime, "memory", ".constitution-template.json"),
    JSON.stringify({ sha256: createHash("sha256").update(constitutionTemplate).digest("hex"), source: "core" }, null, 2) + "\n",
  );
  for (const f of await fs.readdir(path.join(repo, "scripts", "bash"))) {
    const text = await fs.readFile(path.join(repo, "scripts", "bash", f), "utf8");
    await write(path.join(runtime, "scripts", "bash", f), resolveScriptCommandRefs(text));
    await fs.chmod(path.join(runtime, "scripts", "bash", f), (await fs.stat(path.join(repo, "scripts", "bash", f))).mode & 0o777);
  }
  await fs.copyFile(path.join(repo, "src", "specify_cli", "markdown_sections.py"), path.join(runtime, "scripts", "bash", "markdown_sections.py"));
  for (const f of await fs.readdir(path.join(repo, "templates"))) {
    if (f.endsWith("-template.md")) await write(path.join(runtime, "templates", f), resolveCommandRefs(await fs.readFile(path.join(repo, "templates", f), "utf8")));
  }
  const workflow = await fs.readFile(path.join(repo, "workflows", "speckit", "workflow.yml"), "utf8");
  await write(path.join(runtime, "workflows", "speckit", "workflow.yml"), workflow);
  const wf = ((parse(workflow) as { workflow?: Record<string, unknown> } | null)?.workflow ?? {}) as Record<string, unknown>;
  // Without upstream's install timestamps: they are a project's state, not the
  // release's, and stamping them at staging made every release report a changed
  // runtime file. Upstream reads them tolerantly and stamps them on its next write.
  await write(
    path.join(runtime, "workflows", "workflow-registry.json"),
    JSON.stringify({ schema_version: "1.0", workflows: { speckit: { name: wf.name, version: wf.version, description: wf.description, source: "bundled" } } }, null, 2),
  );
  await write(path.join(runtime, ".gitignore"), GITIGNORE);
  // No integration (Q-D): BOS's agent reads the skills from the pack; outside
  // BOS a user adds their own agent with upstream's CLI.
  await write(
    path.join(runtime, "init-options.json"),
    JSON.stringify({ allow_symlinks: false, feature_numbering: "sequential", here: true, script: "sh", speckit_version: version }, null, 2) + "\n",
  );

  await fs.copyFile(path.join(repo, "LICENSE"), path.join(outDir, "LICENSE"));
  await write(
    path.join(outDir, "upstream.json"),
    JSON.stringify({ repository: SPECKIT_REPO, version, modules, importedBy: "src/lib/specs/method/speckit/source.ts" }, null, 2) + "\n",
  );
  const skillCount = Object.values(modules).reduce((n, m) => n + m.skills.length, 0);
  return { notes: [`spec-kit ${version}: ${commands.length} commands, ${SPECKIT_MODULES.length} extensions, ${skillCount} skills`] };
}


/**
 * The BOS flavor's own parts, built from its sources in `flavorRoot` (091): BOS's
 * extension rendered as skills (`speckit-bos-*`), and the flavor's `.specify`
 * tree as upstream would install it — the preset's templates (which replace
 * core's, as presets do) and `extensions.yml` registering BOS's extension.
 * BOS-owned, so only the pack carries them; a release carries upstream's parts.
 * Run by `tools/speckit/vendor.ts`; a test keeps the committed copy in step.
 */
export async function buildBosFlavorParts(flavorRoot: string): Promise<string[]> {
  const written: string[] = [];
  const extDir = path.join(flavorRoot, "extensions", "bos");
  const manifest = readExtensionManifest(await fs.readFile(path.join(extDir, "extension.yml"), "utf8"), "extensions/bos/extension.yml");
  const files = new Map<string, string>();
  for (const c of manifest.commands) files.set(c.file, await fs.readFile(path.join(extDir, c.file), "utf8"));
  for (const skill of renderExtensionSkills(manifest, (rel) => files.get(rel)!, { script: "bos" })) {
    const file = path.join(flavorRoot, "skills", skill.id, "SKILL.md");
    await write(file, skill.content);
    written.push(file);
  }
  const presetTemplates = path.join(flavorRoot, "presets", "bos", "templates");
  for (const f of (await orAbsent(fs.readdir(presetTemplates))) ?? []) {
    const file = path.join(flavorRoot, "specify", "templates", f);
    await write(file, resolveCommandRefs(await fs.readFile(path.join(presetTemplates, f), "utf8")));
    written.push(file);
  }
  const ymlFile = path.join(flavorRoot, "specify", "extensions.yml");
  await write(ymlFile, mergeExtensionsYml(undefined, [manifest], []));
  written.push(ymlFile);
  return written;
}
