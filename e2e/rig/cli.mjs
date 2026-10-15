#!/usr/bin/env node
import { startRig, stopRig } from "./rig.mjs";

// The LOCAL rig: the same instance the Docker service runs, without Docker.
//
//   npm run e2e:rig start [--prod]   provision + start, print the origins
//   npm run e2e:rig stop             stop, remove the root, VERIFY the host
//   npm run e2e:rig run -- <args>    start, run the suite, always stop
//
// `run` is the one to use: it tears down on failure too, which is the half
// people forget.

const [cmd, ...rest] = process.argv.slice(2);
const prod = rest.includes("--prod");
const passthrough = rest.filter((a) => a !== "--prod");

async function runSuite() {
  const { spawn } = await import("node:child_process");
  const { origins } = await startRig({ prod });
  let code = 1;
  try {
    code = await new Promise((resolve) => {
      const p = spawn("npx", ["playwright", "test", ...passthrough], {
        stdio: "inherit",
        env: {
          ...process.env,
          BOS_E2E_BASE_URL: origins.base,
          BOS_E2E_SUPERVISOR_URL: origins.supervisor,
        },
      });
      p.on("exit", (c) => resolve(c ?? 1));
    });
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
  default:
    process.stderr.write("usage: e2e-rig <start|stop|run> [--prod] [-- playwright args]\n");
    process.exit(2);
}
