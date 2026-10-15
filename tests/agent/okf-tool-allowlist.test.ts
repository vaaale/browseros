// The seeded assistant named tools the OKF Knowledge Base item no longer has.
//   npm run test:unit -- tests/agent/okf-tool-allowlist.test.ts
//
// An item's service tools reach an agent ONLY through that agent's allowlist
// (isToolOffered, src/lib/assistant/tools.ts), so the seed has to name them —
// and an id nothing registers is simply never offered. Nothing errors. When the
// item's redesign retired 16 tools (okf_find_concepts, okf_read_index,
// okf_get_as_of, …) and added okf_search and okf_read_toc, the seed kept the
// old names: on a fresh install the default assistant held thirteen dead ids
// and could neither search a knowledge base nor read a document's contents —
// the two calls a lookup starts with.
//
// The surface below is the item's FR-037 (its spec.md, "the 21 okf_* tools").
// When the item changes its tools, this list and the seed change with it.
import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";

const OKF_TOOLS = [
  "okf_search", "okf_read_toc", "okf_read_concept", "okf_list_concepts",
  "okf_upsert_concept", "okf_delete_concept", "okf_merge_concepts",
  "okf_list_bundles", "okf_init_bundle", "okf_import_bundle", "okf_export_bundle", "okf_delete_bundle",
  "okf_ingest", "okf_add_raw_source",
  "okf_list_jobs", "okf_cancel_job", "okf_delete_job",
  "okf_add_link", "okf_backlinks",
  "okf_lint", "okf_stale_report",
].sort();

function seededTools(agent: string): string[] {
  const src = readFileSync(`seed/agents/${agent}/AGENT.md`, "utf8");
  const m = /^tools:\s*\[([^\]]*)\]/m.exec(src);
  if (!m) throw new Error(`seed/agents/${agent}/AGENT.md has no tools list`);
  return m[1].split(",").map((s) => s.trim()).filter(Boolean);
}

test("the seeded assistant holds exactly the OKF item's tool surface — no retired id, none missing", () => {
  const okf = seededTools("assistant").filter((t) => t.startsWith("okf_")).sort();
  expect(okf).toEqual(OKF_TOOLS);
});

test("the assistant's deferred okf_* tools are a subset of that surface — a deferred retired id hides nothing", () => {
  const src = readFileSync("seed/agents/assistant/AGENT.md", "utf8");
  const m = /^deferredTools:\s*\[([^\]]*)\]/m.exec(src);
  const deferred = (m ? m[1].split(",") : []).map((s) => s.trim()).filter((t) => t.startsWith("okf_"));
  expect(deferred.filter((t) => !OKF_TOOLS.includes(t))).toEqual([]);
});
