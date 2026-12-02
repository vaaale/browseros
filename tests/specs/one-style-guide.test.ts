// There is ONE style guide.
//
//   npm run test:unit -- tests/specs/one-style-guide.test.ts
//
// There were two: `docs/dev/guides/style-guide.md` and
// `docs/dev/style-guide/README.md`, the same document under two names, linked
// from AGENTS.md as "style guide" and "design system". They drifted, and the
// drift was not cosmetic — the stale copy was missing three rules, two of them
// the hard-won kind:
//
//   - the whole `Switch / toggle` recipe, whose own text says "Do not hand-roll
//     a knob on a track" and records three call sites that painted the knob past
//     the end of its track;
//   - the modal `createPortal` rule, which exists because an un-portalled modal
//     renders offset by however far the window has been dragged;
//   - the `src/components/ui/` exception for controls whose GEOMETRY, not just
//     their classes, must be identical everywhere.
//
// A reader sent to the stale copy would have been told none of that. This is
// AGENTS.md §1.3's "copying a policy is never acceptable, at any count",
// applied to a document rather than to code — and a style guide is exactly a
// policy.
import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "fs";
import { dirname, join, relative, resolve } from "path";

const ROOT = join(__dirname, "../..");
const CANONICAL = "docs/dev/guides/style-guide.md";

function markdownUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return markdownUnder(full);
    return name.toLowerCase().endsWith(".md") ? [relative(ROOT, full)] : [];
  });
}

test("exactly one document is the BOS UI Style Guide", () => {
  // Its own H1 is the marker: a second file claiming the title is a second
  // style guide, whatever it is named or wherever it sits.
  const claimants = markdownUnder(join(ROOT, "docs")).filter((rel) =>
    /^#\s+BOS UI Style Guide\s*$/m.test(readFileSync(join(ROOT, rel), "utf8")),
  );
  expect(claimants).toEqual([CANONICAL]);
});

test("nothing links to a style guide other than the canonical one", () => {
  // Links are RESOLVED against the file they appear in: `./style-guide.md`
  // from docs/dev/guides/ is the canonical file, and a substring check would
  // call it an offender. What matters is where a link lands, not how it reads.
  const offenders: string[] = [];
  const check = (rel: string, text: string) => {
    for (const m of text.matchAll(/\]\(([^)\s]*style-guide[^)\s]*)\)/g)) {
      const target = m[1].split("#")[0];
      if (!target) continue;
      const resolved = relative(ROOT, resolve(dirname(join(ROOT, rel)), target));
      if (resolved !== CANONICAL) offenders.push(`${rel} -> ${m[1]} (resolves to ${resolved})`);
    }
  };
  for (const root of ["docs", "seed", "src"]) {
    for (const rel of markdownUnder(join(ROOT, root))) check(rel, readFileSync(join(ROOT, rel), "utf8"));
  }
  check("AGENTS.md", readFileSync(join(ROOT, "AGENTS.md"), "utf8"));
  expect(offenders, `these resolve to a style guide that is not ${CANONICAL}`).toEqual([]);
});
