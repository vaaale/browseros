// The rig's spawn meter (spec 058 design §3.9): preloaded with --require into
// every process the rig's Supervisor starts, when BOS_RIG_SPAWN_METER names a
// file. Node starts a child by forking the process that asks, and the fork is
// synchronous: the time ChildProcess.prototype.spawn takes IS the time the
// calling process's event loop was blocked. One JSON line per spawn:
//   { pid, ppid, argv1, file, args, ms }
// The process helper drops NODE_OPTIONS, so what it starts is (correctly) not
// counted as the server's. Not counted: spawnSync and the *Sync functions,
// which do not go through ChildProcess.prototype.spawn (and which lint keeps
// out of src/). `npm run e2e:rig spawn-report <file>` sums it.
"use strict";
// require(), not import: `node --require` loads this file as CommonJS.
/* eslint-disable @typescript-eslint/no-require-imports */
const { ChildProcess } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const { performance } = require("node:perf_hooks");

const out = process.env.BOS_RIG_SPAWN_METER;
if (out) {
  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function metered(options) {
    const started = performance.now();
    try {
      return spawn.call(this, options);
    } finally {
      const ms = performance.now() - started;
      const args = Array.isArray(options && options.args) ? options.args.slice(1, 4).map((a) => String(a).slice(0, 200)) : [];
      appendFileSync(out, JSON.stringify({ pid: process.pid, ppid: process.ppid, argv1: process.argv[1] ?? "", file: String(options && options.file), args, ms }) + "\n");
    }
  };
}
