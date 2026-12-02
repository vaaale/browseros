import { execFile } from "node:child_process";

// The suite's passes, in order (playwright.config.ts's projects).
//
// desktop-global holds the specs whose state reaches every open tab, so it
// runs after chromium rather than beside it. Its `dependencies: ["chromium"]`
// orders a direct `playwright test`, but would also skip it whenever any
// chromium test failed; here it is its own pass, `--no-deps`, so it always
// runs. A pass the filter leaves empty is skipped (Playwright exits 1 on "No
// tests found"); a filter that leaves every pass empty is a failure, not a
// green run.
export const PASSES = [
  { project: "chromium", args: [] },
  { project: "desktop-global", args: ["--no-deps"] },
];

/**
 * Run each pass with `run(args)` (its exit code), counting its tests first
 * with `count(args)` — the same arguments, since `--project=X` without
 * `--no-deps` would count X's dependencies too. The run's code is the first
 * non-zero one.
 */
export async function runPasses(passthrough, run, count) {
  let code = 0;
  let ran = 0;
  for (const pass of PASSES) {
    const args = [`--project=${pass.project}`, ...pass.args, ...passthrough];
    if ((await count(args)) === 0) continue;
    ran++;
    const passCode = await run(args);
    code = code || passCode;
  }
  if (ran === 0) {
    process.stderr.write(`[e2e-rig] no test matches ${JSON.stringify(passthrough)}\n`);
    return 1;
  }
  return code;
}

/** How many tests `playwright test --list <args>` finds. Playwright exits 1 on
 *  "No tests found" — with `Total: 0 tests` printed — and that, only that, is
 *  an empty pass: any other failure of the listing rejects with its cause. */
export function listedCount(args, env) {
  return new Promise((resolve, reject) => {
    execFile("npx", ["playwright", "test", "--list", ...args], { env, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const total = /^Total: (\d+) tests?/m.exec(String(stdout));
      const empty = total !== null && Number(total[1]) === 0 && /No tests found/.test(String(stderr));
      if (err && !empty) return reject(err);
      if (!total) return reject(new Error(`playwright --list printed no total:\n${String(stdout).slice(-500)}`));
      resolve(Number(total[1]));
    });
  });
}
