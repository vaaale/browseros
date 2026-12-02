// An agent told WHERE the artifacts are but not WHICH TOOL reaches them will
// use the tool its own prompt named — and burn the run finding nothing.
//
// Production conversation c-mv0mjvnehmgx, the `architect-reviewer` delegation
// (216 nested events, 447 KB of trace):
//
//   - Build Studio's delegation said "All three files are in the item's spec
//     store (item-okf-knowledge-base/)" — the right PATH, no tool named.
//   - The agent's own prompt said: "A path to the spec directory (e.g.
//     `/Specs/user-specs/<id>/`)" and told it to `file_read` the mockup. The
//     body never mentioned `app_spec_read`; the string `app_spec` appeared ONLY
//     in the frontmatter `tools:` line.
//   - So it tried to make the store-relative path fit the VFS model it was
//     given: 152 `file_list` calls across `/Specs/user-apps`,
//     `/Specs/user-apps/items`, `/user-apps` (all ENOENT), and twice
//     `file_read("item-okf-knowledge-base/spec.md")`.
//   - At events 183 and 185 `find_tools` told it, in plain text, that
//     `app_spec_read` was `alreadyVisible` — "Read a marketplace item's spec
//     artifact by its STORE-PREFIXED path". It called `app_spec_*` ZERO times
//     in all 216 events. The prompt beat the tool description.
//   - Having exhausted the VFS it fell to `web_search`: first as pure filler
//     (`"x"`, `"test"`, `"x y"`, and one query literally reading
//     `"placeholder to break loop"`), then as a last resort for the thing it
//     could not read locally (`"okf knowledge base"` ×4).
//
// Two rules come out of that, and this file asserts both.
//
// WHY GREP-SHAPED: the failure is a model reading instructions, which nothing
// at runtime can assert. What CAN be asserted is that no BOS-owned prompt
// names a spec-store artifact without naming the tool that reaches it, and
// that a verify-against-BOS-source agent has no web tools to fall back to.
// Same reasoning as tests/agent/ui-mockup-location.test.ts.
//
//   npm run test:unit -- tests/agent/reviewer-spec-store-access.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { readFileSync } from "fs";

const REPO_ROOT = join(__dirname, "..", "..");
// BOS's own since 089 (it was the spec-kit pack's); its how-to is the
// `bos-architecture-review` skill it loads first, which must carry the rule too.
const REVIEWER = join(REPO_ROOT, "seed", "agents", "architect-reviewer", "AGENT.md");
const REVIEW_SKILL = join(REPO_ROOT, "seed", "skills", "bos-architecture-review", "SKILL.md");

/** The `tools:` frontmatter list, as ids. */
function declaredTools(agentPath: string): string[] {
  const line = /^tools:\s*\[(.*)\]\s*$/m.exec(readFileSync(agentPath, "utf8"));
  if (!line) return [];
  return line[1]
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Everything after the closing `---` of the frontmatter — what the model
 *  actually reads as instructions. */
function promptBody(agentPath: string): string {
  const text = readFileSync(agentPath, "utf8");
  const end = text.indexOf("\n---", text.indexOf("---") + 3);
  return end === -1 ? text : text.slice(end + 4);
}

test("the reviewer's prompt names the tool that reaches an item spec store", () => {
  const body = promptBody(REVIEWER);
  expect(
    body,
    "the prompt tells the agent to read spec artifacts but never names `app_spec_read` — the production run " +
      "answered that gap with 152 file_list calls against VFS paths that do not exist",
  ).toContain("app_spec_read");
});

test("and so does the review skill it loads", () => {
  const skill = readFileSync(REVIEW_SKILL, "utf8");
  expect(skill).toContain("app_spec_read");
  expect(skill).toMatch(/item-<id>\//);
});

test("the reviewer's prompt does not present a VFS path as the only location", () => {
  const body = promptBody(REVIEWER);
  // A marketplace item's artifacts are store-prefixed (`item-<id>/spec.md`),
  // reachable only via app_spec_*. If the prompt shows `/Specs/...` it must
  // also show the store-prefixed form, or the agent generalises from the one
  // example it was given.
  if (/\/Specs\//.test(body)) {
    expect(
      body,
      "the prompt shows a `/Specs/...` example without the `item-<id>/...` counterpart, so an agent handed a " +
        "store-relative path will hunt for it in the VFS",
    ).toMatch(/item-<id>\/|item-[a-z0-9-]+\/spec\.md/);
  }
});

test("the reviewer can actually call the tool its prompt names", () => {
  const tools = declaredTools(REVIEWER);
  // The inverse of the first test: naming app_spec_read in the body while the
  // frontmatter withholds it would swap one dead end for another.
  for (const id of ["app_spec_read", "app_spec_list"]) {
    expect(tools, `prompt directs the agent to the item spec store, so ${id} must be in its tools`).toContain(id);
  }
});

test("a verify-against-BOS-source agent has no web tools to fall back to", () => {
  const tools = declaredTools(REVIEWER);
  // Its stated job is checking a design's claims "against BOS's real source
  // and docs". The web cannot verify a BOS internal, so a web tool here has no
  // correct use — and in production its ONLY use was loop filler plus a
  // last-resort lookup of a spec it should have read locally.
  for (const id of ["web_search", "web_fetch"]) {
    expect(tools, `${id} has no correct use for this agent and is where a stuck run goes to flail`).not.toContain(id);
  }
});
