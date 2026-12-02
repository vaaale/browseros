import path from "path";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { test, expect } from "./fixtures";
import { suiteDataDir } from "./rig/env.mjs";

// Spec 058 SC-001: with every git command started by the process helper, a
// git command no longer costs the fork of BOS's server (~290 ms, measured
// 2026-10-19).
//
//   npm run test:e2e -- e2e/058-spawn-helper.spec.ts
//
// Measured through the product's own requests — no probe route: one `git show`
// (`GET /api/specs?path=…&branch=<draft>`, readFileAtBranch) against a plain
// file read (`GET /api/specs?path=…`), interleaved, so both see the same load:
// the difference is what one git command costs the server.
//
// SC-002 (the tree with a draft branch, 3.5 s before) is not timed here. An
// absolute budget in a shared, parallel suite measures the neighbours — 400-
// 700 ms median under the full run against ~36 ms on a quiet rig, failing two
// runs out of three. Its budget is tests/benchmarks/spec-tree.test.ts, and its
// mechanism (the tree forks nothing) tests/process/no-direct-spawn.test.ts.

test.describe.configure({ mode: "serial" });

const BRANCH = "bos/testfixture-e2e-spawn";
const DRAFT = "user-specs/e2e-058-project/001-draft/spec.md";
const SYSTEM_PROJECT = path.join(suiteDataDir(process.env), "specs", "bos-system-specs", "e2e-058-system");
const PLAIN = "bos-system-specs/e2e-058-system/001-plain/spec.md";

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

test.beforeAll(() => {
  mkdirSync(path.join(SYSTEM_PROJECT, "001-plain"), { recursive: true });
  writeFileSync(path.join(SYSTEM_PROJECT, "project.json"), JSON.stringify({ label: "E2E 058" }) + "\n");
  writeFileSync(path.join(SYSTEM_PROJECT, "001-plain", "spec.md"), "# Plain\n");
});
test.afterAll(() => rmSync(SYSTEM_PROJECT, { recursive: true, force: true }));

test("a draft branch's file is written, is in its tree, and its read costs no fork", async ({ page }) => {
  test.setTimeout(120_000);
  const write = await page.request.put("/api/specs", { data: { path: DRAFT, content: "# Draft\n\nOn a branch.\n", branch: BRANCH } });
  expect(write.ok(), await write.text()).toBe(true);

  const time = async (url: string) => {
    const t0 = Date.now();
    const res = await page.request.get(url);
    expect(res.ok(), `${url}: ${await res.text()}`).toBe(true);
    return Date.now() - t0;
  };

  // The tree shows the draft, on its branch.
  type Node = { path: string; branch?: string; children?: Node[] };
  const treeRes = await page.request.get(`/api/specs?branch=${encodeURIComponent(BRANCH)}`);
  expect(treeRes.ok(), await treeRes.text()).toBe(true);
  const flat = (ns: Node[]): Node[] => ns.flatMap((n) => [n, ...flat(n.children ?? [])]);
  const nodes = flat(((await treeRes.json()) as { tree: Node[] }).tree);
  expect(nodes.find((n) => n.path === DRAFT), "the draft is in the tree").toMatchObject({ branch: BRANCH });

  // SC-001: one git command, warm, against a read with none.
  const gitUrl = `/api/specs?path=${encodeURIComponent(DRAFT)}&branch=${encodeURIComponent(BRANCH)}`;
  const plainUrl = `/api/specs?path=${encodeURIComponent(PLAIN)}`;
  await time(gitUrl);
  await time(plainUrl);
  const withGit: number[] = [];
  const plain: number[] = [];
  for (let i = 0; i < 20; i++) {
    withGit.push(await time(gitUrl));
    plain.push(await time(plainUrl));
  }
  // Medians on both sides. This spec shares the rig with the whole suite, so a
  // p95 of 20 samples is one neighbour's burst (a full run saw a 253 ms spike in
  // the PLAIN reads). The defect guarded against moves every git read by
  // ~250 ms, and the median shows that.
  expect(median(withGit) - median(plain), `git read ${withGit.join(", ")} ms; plain ${plain.join(", ")} ms`).toBeLessThan(20);
});

// Next's own forks. In dev, every request to a dynamic route ([id], [...slug] —
// 39 of BOS's routes, every app iframe among them) revalidates its static paths
// in the background, and Next forks a fresh jest-worker for each revalidation
// (next-dev-server.js getStaticPathsWorker: "we don't re-use workers"): a fork
// of the multi-GB server, ~250 ms of its event loop, inside the request. A full
// e2e run measured 333 of them, 100 s. With jest-worker on worker threads
// (next.config.ts, dev only) there is no fork. Requests are spaced past the
// previous revalidation, which would otherwise coalesce them into one.
test("a request to a dynamic route does not stall on a fork", async ({ page }) => {
  test.setTimeout(120_000);
  const time = async (url: string) => {
    const t0 = Date.now();
    await (await page.request.get(url)).text();
    return Date.now() - t0;
  };
  const dynamicUrl = "/api/services/e2e-058-no-such-service";
  const staticUrl = "/api/health";
  await time(dynamicUrl);
  await time(staticUrl);
  const dynamic: number[] = [];
  const plain: number[] = [];
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 2_000));
    dynamic.push(await time(dynamicUrl));
    plain.push(await time(staticUrl));
  }
  expect(median(dynamic) - median(plain), `dynamic ${dynamic.join(", ")} ms; static ${plain.join(", ")} ms`).toBeLessThan(60);
});
