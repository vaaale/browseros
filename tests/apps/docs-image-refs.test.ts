// Every image reference in every shipped docs page must resolve to a file that
// exists — checked against the SAME resolver the Docs app renders with.
//
// Two separate failures made this necessary. The screenshots for the setup
// guide were written as `](assets/x.png)` instead of `](../../assets/x.png)`,
// which points at `usage/getting-started/assets/` — a directory that has never
// existed. And nothing served docs assets at all, so neither form rendered and
// the wrong one was indistinguishable from the right one by looking at the app.
// A reviewer cannot eyeball 200 references; this can.
//   npm run test:unit -- tests/apps/docs-image-refs.test.ts
import { test, expect } from "@playwright/test";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { docAssetPath } from "../../src/lib/docs/asset-url";

const DOCS_ROOT = join(process.cwd(), "docs");
const SECTIONS = ["usage", "dev"] as const;

function markdownPagesUnder(section: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), next);
      else if (entry.name.toLowerCase().endsWith(".md")) out.push(next);
    }
  };
  walk(join(DOCS_ROOT, section), "");
  return out;
}

/** Every image src a page embeds: markdown `![alt](src "title")` plus raw
 *  `<img src>`, since rehypeRaw renders the latter too. */
function imageRefs(markdown: string): string[] {
  const refs: string[] = [];
  for (const m of markdown.matchAll(/!\[[^\]]*\]\(\s*([^)\s]+)/g)) refs.push(m[1]);
  for (const m of markdown.matchAll(/<img\b[^>]*?\ssrc=["']([^"']+)["']/gi)) refs.push(m[1]);
  return refs;
}

const isExternal = (src: string) => /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(src) || src.startsWith("/");

test("every embedded image in the shipped docs resolves to a real file", () => {
  const broken: string[] = [];
  let checked = 0;

  for (const section of SECTIONS) {
    for (const page of markdownPagesUnder(section)) {
      const markdown = readFileSync(join(DOCS_ROOT, section, page), "utf8");
      for (const src of imageRefs(markdown)) {
        if (isExternal(src)) continue; // hosted elsewhere; not ours to resolve
        checked++;
        const relPath = docAssetPath(section, page, src);
        if (relPath === null) {
          broken.push(`${section}/${page} -> ${src} (unresolvable: climbs out of docs/, or not an embeddable type)`);
          continue;
        }
        const abs = join(DOCS_ROOT, relPath);
        if (!existsSync(abs) || !statSync(abs).isFile()) {
          broken.push(`${section}/${page} -> ${src} (resolves to docs/${relPath}, which does not exist)`);
        }
      }
    }
  }

  expect(checked, "docs ship screenshots; finding none means this test stopped looking").toBeGreaterThan(10);
  expect(broken, `broken image references:\n${broken.join("\n")}`).toEqual([]);
});
