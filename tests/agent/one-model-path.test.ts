// Provider code for text generation exists in ONE module (spec 056 FR-002,
// SC-004; design §3.9).
//
//   npm run test:unit -- tests/agent/one-model-path.test.ts
//
// BOS used to reach models through four modules, each with its own provider
// code — model-turn.ts, llm.ts, a2ui/service.ts and web-search.ts — which is
// how nine request sites were left asking for a single JSON body. Every
// generation request now goes through src/lib/agent/model-call/ (callModel).
// This scans src/ for the provider SDK's generation calls and client
// construction anywhere else. (The streaming check itself is the unit suite's
// guard, tests/_streamed-model-calls.cjs; this measures where the code lives.)

import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const CORE = path.join("src", "lib", "agent", "model-call") + path.sep;
// Embeddings are not generation and keep their own OpenAI client — in the ONE
// embeddings module (065 FR-003, design D-2).
const EMBEDDING_CLIENT = path.join("src", "lib", "agent", "embeddings", "index.ts");
const EMBEDDINGS_CALL = /\.embeddings\.create\(/;

const GENERATION = /new Anthropic\(|\.messages\.create\(|\.messages\.stream\(|\.chat\.completions\.create\(|\.responses\.create\(/;
const OPENAI_CLIENT = /new OpenAI\(/;

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) sources(p, out);
    else if (/\.(m?[jt]sx?)$/.test(entry.name)) out.push(path.relative(ROOT, p));
  }
  return out;
}

test("no module outside src/lib/agent/model-call/ calls a provider to generate text", () => {
  const offenders: string[] = [];
  for (const file of sources(path.join(ROOT, "src"))) {
    if (file.startsWith(CORE)) continue;
    readFileSync(path.join(ROOT, file), "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (/^\s*(\/\/|\*)/.test(line)) return; // a comment naming the call
        if (GENERATION.test(line) || (OPENAI_CLIENT.test(line) && file !== EMBEDDING_CLIENT)) offenders.push(`${file}:${i + 1}: ${line.trim()}`);
      });
  }
  expect(offenders).toEqual([]);
});

// 065 SC-003: one function in src/ calls an embeddings endpoint. Before 065 it
// was `embed()` in llm.ts; an item that wanted vectors had no way but to build
// a second client, to a provider it had to be told about separately.
test("exactly one module in src/ calls an embeddings endpoint: src/lib/agent/embeddings/index.ts", () => {
  const callers = new Set<string>();
  for (const file of sources(path.join(ROOT, "src"))) {
    readFileSync(path.join(ROOT, file), "utf8")
      .split("\n")
      .forEach((line) => {
        if (/^\s*(\/\/|\*)/.test(line)) return;
        if (EMBEDDINGS_CALL.test(line)) callers.add(file);
      });
  }
  expect([...callers]).toEqual([EMBEDDING_CLIENT]);
});
