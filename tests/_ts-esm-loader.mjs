// Make `node --test` able to load this repo's TypeScript, for the suites that
// use node:test rather than Playwright (tests/compaction).
//
// WHY THIS EXISTS. Those files document their own command:
//
//   node --test --experimental-strip-types --conditions=react-server tests/compaction/blocks.test.ts
//
// and it has never worked. Node's type stripping does not resolve like a
// bundler: `import { turnStarts } from "../../src/lib/agent/compaction/turns"`
// is extensionless, and ESM resolution requires the extension — so the import
// graph fails at the first hop, before a single assertion runs. Turning
// detection off instead loads the file as CommonJS, where `import` is a syntax
// error. There is no flag combination that runs them; the suite was documented
// in AGENTS.md and dead in both places.
//
// So: esbuild (already a dependency) transforms the TypeScript, and a resolve
// hook does the two things `moduleResolution: "bundler"` does in tsconfig and
// Node does not — the `@/*` -> `src/*` path alias, and extensionless
// specifiers. Deliberately NOT a general-purpose loader: it exists for the
// node:test suites, and the Playwright unit suite keeps its own mechanism
// (tests/_tsconfig-paths.cjs) because its failure mode is a different one.
import { readFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { register } from "node:module";
import { transformSync } from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXTS = [".ts", ".tsx", ".mts", ".js", ".mjs"];

/** The file a bundler-style specifier means: as written, then each extension,
 *  then its index. Returns null when nothing exists — the caller defers to
 *  Node, so a bare package specifier still resolves normally. */
function resolveFile(abs) {
  if (existsSync(abs) && statSync(abs).isFile()) return abs;
  for (const ext of EXTS) if (existsSync(abs + ext)) return abs + ext;
  for (const ext of EXTS) {
    const idx = path.join(abs, `index${ext}`);
    if (existsSync(idx)) return idx;
  }
  return null;
}

export function resolve(specifier, context, next) {
  let abs = null;
  if (specifier.startsWith("@/")) {
    abs = path.join(ROOT, "src", specifier.slice(2));
  } else if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
    abs = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
  }
  if (!abs) return next(specifier, context);
  const file = resolveFile(abs);
  // Not found is NOT silently passed off as "some package" — a mistyped
  // relative import would then fail with a confusing package-resolution error
  // instead of naming the file that does not exist.
  if (!file) throw new Error(`[_ts-esm-loader] cannot resolve "${specifier}" from ${context.parentURL} (looked at ${abs})`);
  return { url: pathToFileURL(file).href, format: "module", shortCircuit: true };
}

export function load(url, context, next) {
  if (!/\.(ts|tsx|mts)$/.test(url)) return next(url, context);
  const file = fileURLToPath(url);
  const { code } = transformSync(readFileSync(file, "utf8"), {
    loader: url.endsWith(".tsx") ? "tsx" : "ts",
    format: "esm",
    target: "node22",
    sourcefile: file,
    sourcemap: "inline",
  });
  return { format: "module", source: code, shortCircuit: true };
}

register(import.meta.url);
