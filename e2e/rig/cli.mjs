#!/usr/bin/env node
import { startRig, stopRig } from "./rig.mjs";

// The LOCAL rig: the same instance the Docker service runs, without Docker.
//
//   npm run e2e:rig start            provision + start, print the origins
//   npm run e2e:rig -- start --prod  …with base built for production (the
//                                    `--` first: npm takes a bare `--prod`
//                                    as `--production`, NODE_ENV=production)
//   npm run e2e:rig stop             stop, remove the root, VERIFY the host
//   npm run e2e:rig run -- <args>    start, run the suite, always stop —
//                                    in passes (e2e/rig/passes.mjs), each
//                                    with its report in playwright-report/<project>
//   npm run e2e:rig heap-report [url] [n]
//                                    heap a request leaves on base, post-GC
//   npm run e2e:rig spawn-report <file>
//                                    sum a spawn meter file (BOS_RIG_SPAWN_METER)
//
// `run` is the one to use: it tears down on failure too, which is the half
// people forget.

const [cmd, ...rest] = process.argv.slice(2);
const prod = rest.includes("--prod");
const passthrough = rest.filter((a) => a !== "--prod");

async function runSuite() {
  const { spawn } = await import("node:child_process");
  const { runPasses, listedCount } = await import("./passes.mjs");
  const { origins } = await startRig({ prod });
  const env = {
    ...process.env,
    BOS_E2E_BASE_URL: origins.base,
    BOS_E2E_SUPERVISOR_URL: origins.supervisor,
    // This command owns the rig: Playwright attaches to it rather than
    // "reusing" it as its own, and the ONE stop below verifies the host.
    // Without this its teardown stopped the rig first and this stop found
    // nothing to verify ("no pre-run snapshot was recorded").
    BOS_E2E_REUSE: "1",
  };
  const project = (args) => args.find((a) => a.startsWith("--project=")).slice("--project=".length);
  const count = (args) => listedCount(args, env);
  const run = (args) =>
    new Promise((resolve) => {
      // One HTML report per pass: the second would otherwise replace the first.
      const p = spawn("npx", ["playwright", "test", ...args], {
        stdio: "inherit",
        env: { ...env, PLAYWRIGHT_HTML_OUTPUT_DIR: `playwright-report/${project(args)}` },
      });
      p.on("exit", (c) => resolve(c ?? 1));
    });
  let code = 1;
  try {
    code = await runPasses(passthrough, run, count);
  } finally {
    // Always. A rig left running is the next run's "reuseExistingServer"
    // surprise, and the branches it reaps are real.
    const result = await stopRig();
    if (result.clean === false) code = code || 1;
  }
  process.exit(code);
}

switch (cmd) {
  case "start": {
    const { origins } = await startRig({ prod });
    process.stdout.write(`base:       ${origins.base}\nsupervisor: ${origins.supervisor}\n`);
    break;
  }
  case "stop": {
    const result = await stopRig();
    process.exit(result.clean === false ? 1 : 0);
  }
  case "run":
    await runSuite();
    break;
  case "heap-report": {
    const { heapReport } = await import("./heap-report.mjs");
    const { rigOrigins } = await import("./env.mjs");
    const [url = `${rigOrigins().base}/`, n = "40"] = passthrough;
    const r = await heapReport(url, Number(n));
    process.stdout.write(
      `${r.url}: ${r.n} requests, ${r.msPerRequest.toFixed(1)} ms each; heap ${r.heapBeforeMB.toFixed(1)} -> ${r.heapAfterMB.toFixed(1)} MB after GC = ${r.retainedKBPerRequest.toFixed(1)} KB retained per request\n`,
    );
    break;
  }
  case "spawn-report": {
    const { readFileSync } = await import("node:fs");
    const { spawnReport } = await import("./spawn-report.mjs");
    const [file] = passthrough;
    if (!file) {
      process.stderr.write("usage: e2e-rig spawn-report <meter file>\n");
      process.exit(2);
    }
    const rows = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const report = spawnReport(rows);
    for (const [kind, { spawns, ms }] of Object.entries(report)) {
      process.stdout.write(`${kind.padEnd(20)} ${String(spawns).padStart(6)} spawns  ${(ms / 1000).toFixed(1).padStart(8)} s blocked\n`);
    }
    break;
  }
  default:
    process.stderr.write("usage: e2e-rig <start|stop|run|heap-report|spawn-report> [--prod] [-- playwright args]\n");
    process.exit(2);
}
