// `@/lib/process` is the only way to start a process in src/, and lint says
// so (spec 058 FR-008, US2-AS1, design §3.8, §8 row 18).
//
//   npm run test:unit -- tests/process/lint-rule.test.ts
//
// bos-lint/no-direct-child-process reports child_process however it is reached
// (import, re-export, import(), require), and the MCP SDK's
// StdioClientTransport, which spawns from the server inside node_modules. It
// is its own rule, NOT a no-restricted-syntax selector: BASELINE turns that
// rule off for 180-odd files, the files that spawned among them.

import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";

const RULE = "bos-lint/no-direct-child-process";

// ESLint runs in its own Node: eslint-config-next's plugins do not load under
// this worker's module hooks and `react-server` condition. One process lints
// every case below.
const LINT = `
import { ESLint } from "eslint";
const cases = JSON.parse(await new Promise((r) => { let s = ""; process.stdin.on("data", (d) => (s += d)); process.stdin.on("end", () => r(s)); }));
const eslint = new ESLint({ cwd: process.cwd() });
const out = [];
for (const [code, filePath] of cases) {
  const [result] = await eslint.lintText(code, { filePath });
  out.push(result.messages.filter((m) => m.ruleId === ${JSON.stringify(RULE)}).length);
}
process.stdout.write(JSON.stringify(out));
`;

function reportedCounts(cases: [string, string][]): number[] {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", LINT], { input: JSON.stringify(cases), env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(out) as number[];
}

const MCP = "@modelcontextprotocol/sdk/client/stdio.js";

const REPORTED: [string, string][] = [
  ['import { spawn } from "node:child_process";', "src/lib/x.ts"],
  ['import cp from "child_process";', "src/lib/x.ts"],
  ['export async function f() { return import("node:child_process"); }', "src/lib/x.ts"],
  ['const cp = require("child_process");', "src/lib/x.ts"],
  ['export * from "node:child_process";', "src/lib/x.ts"],
  ['export { spawn } from "child_process";', "src/lib/x.ts"],
  [`import { StdioClientTransport } from "${MCP}";`, "src/lib/x.ts"],
  [`import * as s from "${MCP}";`, "src/lib/x.ts"],
  [`import d from "${MCP}";`, "src/lib/x.ts"],
  [`import { getDefaultEnvironment, StdioClientTransport } from "${MCP}";`, "src/lib/x.ts"],
  [`export { StdioClientTransport } from "${MCP}";`, "src/lib/x.ts"],
  [`export * from "${MCP}";`, "src/lib/x.ts"],
  [`export async function f() { return import("${MCP}"); }`, "src/lib/x.ts"],
  // A file on BASELINE is not exempt: BASELINE switches off no-restricted-syntax only.
  ['import { execFile } from "node:child_process";', "src/app/api/a2ui/route.ts"],
  ['import { spawn } from "node:child_process";', "src/app/api/x/route.ts"],
];

const CLEAN: [string, string][] = [
  [`import { getDefaultEnvironment } from "${MCP}";`, "src/lib/x.ts"],
  ['import { spawn } from "node:child_process";', "src/lib/process/a.ts"],
  ['import { execFileSync } from "node:child_process";', "src/lib/foo/__tests__/a.test.ts"],
  ['import { execFile } from "@/lib/process";', "src/lib/x.ts"],
];

test("child_process and the SDK's stdio transport are reported however they are reached", () => {
  const counts = reportedCounts([...REPORTED, ...CLEAN]);
  const got = [...REPORTED, ...CLEAN].map(([code, filePath], i) => `${counts[i] > 0 ? "reported" : "clean"}: ${code} in ${filePath}`);
  const want = [...REPORTED.map(([code, filePath]) => `reported: ${code} in ${filePath}`), ...CLEAN.map(([code, filePath]) => `clean: ${code} in ${filePath}`)];
  expect(got).toEqual(want);
});
