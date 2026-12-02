// 046 T017 — every relocated prompt's template path RESOLVES (FR-012, SC-007a).
//
// tasks.md calls for resolution rather than grep, and the distinction is the
// whole point: a grep proves a string was rewritten, not that anything is
// there. 046 moved the engine and rewrote every path that reads it; a typo in
// any one of them is a pipeline step that fails at runtime with an empty read,
// which is exactly the failure mode T013 warns is not a compile error.
//
// Written as a unit test rather than a browser e2e because it needs no browser:
// the question is whether a path names a file that exists on disk.
//   npm run test:unit -- tests/specs/pack-template-paths.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { SPEC_KIT_BOS_ROOT } from "./_speckit-bos";
import { useTestDataDir } from "../services/_test-env";
import { ensureBuiltinMethod } from "../../src/lib/specs/method/resolve";
import { methodTemplateRoots } from "../../src/lib/specs/method/releases";

// BOS's spec-kit pipeline: the flavor since 090. Since 091 its skills are
// upstream's, rendered so that `.specify/` is the flavor's templates mount
// (/Methods/spec-kit-bos/templates): BOS's preset and `extensions.yml` over
// spec-kit's runtime, layered (methodTemplateRoots).
const PACK = SPEC_KIT_BOS_ROOT;
const MOUNT = "/Methods/spec-kit-bos/templates";

function walk(dir: string, visit: (file: string) => void): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, visit);
    else if (name.endsWith(".md")) visit(p);
  }
}

/** Every `/Methods/spec-kit-bos/templates/...` path mentioned in the flavor's content. */
function referencedTemplatePaths(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  walk(PACK, (p) => {
    for (const m of readFileSync(p, "utf8").matchAll(/\/Methods\/spec-kit-bos\/templates\/([A-Za-z0-9._/-]+)/g)) {
      const rel = m[1].replace(/[.,)]+$/, "");
      if (rel.includes("<")) continue; // a placeholder like <artifact>-template.md
      found.set(rel, [...(found.get(rel) ?? []), p.slice(PACK.length + 1)]);
    }
  });
  return found;
}

test("SC-007a — every concrete template path in the flavor's content resolves through its mount", async () => {
  const { cleanup } = useTestDataDir("pack-template-paths");
  try {
    ensureBuiltinMethod();
    const layers = await methodTemplateRoots("spec-kit-bos");
    const refs = referencedTemplatePaths();
    // Guard the guard: if the scan finds nothing, the assertion below is vacuous.
    expect(refs.size, "found no template references at all — the scan is broken").toBeGreaterThanOrEqual(3);
    // `feature.json` is the one path no layer holds: upstream's specify WRITES it
    // there, and in BOS the adapter says to skip that step (the agent passes
    // `feature` instead; the mount is read-only).
    expect(readFileSync(join(PACK, "skills", "speckit-bos-flavor", "SKILL.md"), "utf8")).toMatch(/Skip the `feature\.json` step/);
    const missing = [...refs.entries()]
      .filter(([rel]) => rel !== "feature.json" && !layers.some((l) => existsSync(join(l, rel))))
      .map(([rel, from]) => `  ${MOUNT}/${rel}  ← ${[...new Set(from)].join(", ")}`);
    expect(missing, `template path(s) that do not resolve:\n${missing.join("\n")}`).toEqual([]);
  } finally {
    await cleanup();
  }
});

test("the mount is upstream's .specify/: its templates, BOS's preset over them, and BOS's hooks", async () => {
  const { cleanup } = useTestDataDir("pack-template-shape");
  try {
    ensureBuiltinMethod();
    const layers = await methodTemplateRoots("spec-kit-bos");
    const first = (rel: string) => layers.find((l) => existsSync(join(l, rel)));
    for (const tpl of ["spec-template.md", "plan-template.md", "tasks-template.md", "checklist-template.md", "constitution-template.md"]) {
      expect(first(join("templates", tpl)), tpl).toBeTruthy();
    }
    expect(first(join("templates", "spec-template.md")), "BOS's preset replaces upstream's spec template").toBe(join(PACK, "specify"));
    expect(first("extensions.yml")).toBe(join(PACK, "specify"));
  } finally {
    await cleanup();
  }
});

test("no flavor skill tells the agent to read upstream's .specify/ (only BOS's constitution there)", () => {
  // The skills' frontmatter keeps upstream's `compatibility` statement; a BODY
  // naming `.specify/` would send the agent to a directory BOS's homes lack.
  // The adapter is the exception, by design: it explains that mapping.
  const offenders: string[] = [];
  walk(join(PACK, "skills"), (p) => {
    if (p.includes(join("skills", "speckit-bos-flavor"))) return;
    const text = readFileSync(p, "utf8");
    const body = text.startsWith("---\n") ? text.slice(text.indexOf("\n---\n", 4) + 5) : text;
    for (const line of body.split("\n")) {
      if (/(?<![\w/-])\.specify\//.test(line)) offenders.push(`  ${p.slice(PACK.length + 1)}: ${line.trim().slice(0, 100)}`);
    }
  });
  expect(offenders, `flavor skills naming .specify/:\n${offenders.join("\n")}`).toEqual([]);
});

test("SC-003 — .specify/ is gone from the source tree, and so is its write grant", () => {
  expect(existsSync(".specify"), "the directory must not exist").toBe(false);
  // A grant for a path that no longer exists is not harmless: it would silently
  // re-create the directory the moment anything wrote there. repo-fs now grants
  // no write at all — its unused writeFile/editFile were removed (they wrote
  // non-atomically, under data/ included; tests/assistant/bos-source-jail.test.ts).
  const repoFs = readFileSync("src/lib/dev/repo-fs.ts", "utf8");
  expect(repoFs, "repo-fs must not grant writes").not.toMatch(/WRITE_ALLOW_PREFIXES|export async function (writeFile|editFile)/);
});
