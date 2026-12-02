// Sums the rig's spawn meter (spawn-meter.cjs) into what SC-003 asks: how long
// BOS's server was blocked starting processes. The server is the Next process
// (its argv[1] is under next/); a spawn that runs Next's own code — its
// workers, its child server — is Next's and is reported apart ("Next.js's own
// workers excepted"). The Supervisor's spawns are its own row.

const isNext = (s) => /[\\/]next[\\/]/.test(s);

/** @param {{argv1: string, file: string, args?: string[], ms: number}[]} rows */
export function spawnReport(rows) {
  const report = {
    server: { spawns: 0, ms: 0 },
    serverNextInternal: { spawns: 0, ms: 0 },
    supervisor: { spawns: 0, ms: 0 },
    other: { spawns: 0, ms: 0 },
  };
  for (const row of rows) {
    const key = isNext(row.argv1)
      ? isNext([row.file, ...(row.args ?? [])].join(" "))
        ? "serverNextInternal"
        : "server"
      : /supervisor\.mjs$/.test(row.argv1)
        ? "supervisor"
        : "other";
    report[key].spawns += 1;
    report[key].ms += row.ms;
  }
  return report;
}
