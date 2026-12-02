// Every package BOS's shipped code imports is declared in package.json.
//
//   npm run test:unit -- tests/config/declared-dependencies.test.ts
//
// A package that is only installed as a dependency of something else works —
// until that something else goes. `@ag-ui/a2ui-toolkit` (imported by
// src/lib/a2ui/service.ts and the UI Preview app) arrived only through
// `@copilotkit/runtime`, a dependency nothing in BOS imports any more: removing
// the unused package would have silently broken UI Preview. The same held for
// `@copilotkit/a2ui-renderer` and `@a2ui/web_core` (through
// `@copilotkit/react-core`) and `react-syntax-highlighter` (through
// `@copilotkit/react-ui`).
//
// Scope: src/ and tools/ — what BOS runs. bastion/ has its own package.json;
// tests and e2e fixtures are not shipped.

import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";

const ROOT = process.cwd();
const SHIPPED = ["src", "tools"];
const SKIP_DIRS = new Set(["node_modules", ".next", "graphify-out", "__tests__"]);

const IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s[^'"`;]*?from\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)|\brequire\(\s*["']([^"']+)["']\s*\)/g;

function packageOf(specifier: string): string | null {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("@/")) return null;
  const name = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
  if (name.startsWith("node:") || builtinModules.includes(name)) return null;
  return name;
}

function importedPackages(dir: string, into: Map<string, string>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) importedPackages(p, into);
    } else if (/\.(m?[jt]sx?)$/.test(entry.name) && !/\.test\.[jt]sx?$/.test(entry.name)) {
      for (const m of readFileSync(p, "utf8").matchAll(IMPORT_RE)) {
        const name = packageOf(m[1] ?? m[2] ?? m[3] ?? m[4]);
        if (name && !into.has(name)) into.set(name, path.relative(ROOT, p));
      }
    }
  }
}

test("every package imported by src/ and tools/ is declared in package.json", () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const declared = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
  const imported = new Map<string, string>();
  for (const dir of SHIPPED) importedPackages(path.join(ROOT, dir), imported);

  const undeclared = [...imported].filter(([name]) => !declared.has(name)).map(([name, file]) => `${name} (imported by ${file})`);
  expect(undeclared).toEqual([]);
});
