// No JSX text in BOS loses the space before it when Next compiles it (found by
// 057 T050, whose Settings → Agents banner read "Its item Story Boxwas
// uninstalled").
//
//   npm run test:unit -- tests/config/jsx-text-spaces.test.ts
//
// Next 16.2.9's SWC dropped the LEADING space of a JSX text child when that text
// held an HTML entity (`&apos;`, `&mdash;`, …) and its element spanned several
// lines — esbuild and Babel kept it, and so did SWC on one line or without the
// entity:
//
//   <p>
//     Never edit <span>{rel}</span> itself, … today&apos;s defaults …
//   </p>                                  ⇒  "…rel.mditself, …"
//
// An upstream compiler bug, fixed by Next 16.4.2 — but a text it hits renders
// with two words run together, and nothing in review shows it, so this stays
// as the guard against its return. It compiles every .tsx under src/ with
// Next's own SWC and with esbuild and fails on a text child the two disagree
// about. Write `{" "}` before such a text (the repo's idiom).

import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync } from "fs";
import path from "path";
import { transform as esbuildTransform } from "esbuild";

const ROOT = path.join(__dirname, "..", "..");

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" || e.name.startsWith(".") ? [] : tsxFiles(p);
    return p.endsWith(".tsx") ? [p] : [];
  });
}

const literals = (code: string) => [...code.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);

test("every JSX text keeps the space before it under Next's compiler", async () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const swc = require(path.join(ROOT, "node_modules", "next", "dist", "build", "swc")) as {
    loadBindings: () => Promise<unknown>;
    transform: (src: string, opts: object) => Promise<{ code: string }>;
  };
  await swc.loadBindings();
  const lost: string[] = [];
  for (const file of tsxFiles(path.join(ROOT, "src"))) {
    const src = readFileSync(file, "utf8");
    const next = await swc.transform(src, {
      filename: file,
      jsc: { parser: { syntax: "typescript", tsx: true }, transform: { react: { runtime: "automatic", development: true } } },
    });
    // charset utf8: esbuild otherwise writes `—` as `\u2014` where SWC writes
    // it as is, and every text with a non-ASCII character in it went unchecked
    // (Settings → Dev Harness's "runs development tasks …").
    const reference = await esbuildTransform(src, { loader: "tsx", jsx: "automatic", jsxDev: true, charset: "utf8" });
    const compiled = new Set(literals(next.code));
    for (const text of literals(reference.code)) {
      if (text.startsWith(" ") && !compiled.has(text) && compiled.has(text.replace(/^ +/, ""))) {
        lost.push(`${path.relative(ROOT, file)}: ${JSON.stringify(text.slice(0, 80))}`);
      }
    }
  }
  expect(lost).toEqual([]);
});
