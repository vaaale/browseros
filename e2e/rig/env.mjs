import path from "node:path";

// The e2e rig's environment, computed in ONE place.
//
// The Docker service and the local script differ in WHERE the instance runs,
// never in WHAT it is — so ports, paths, seeding and teardown are decided here
// and both entry points import them. Divergence between the two rigs is the
// failure mode the rig exists to prevent; a second copy of this logic is how it
// would arrive.
//
// Framework-free and I/O-free on purpose: the contract (`rigEnv`, `rigPaths`,
// `snapshotDiff`) is unit-testable without starting anything. See
// tests/specs/e2e-rig-env.test.ts, which records what each rule is for.

/** Every directory the rig creates. Teardown removes `root`; nothing the
 *  instance writes may fall outside it. */
export function rigPaths(root) {
  return {
    root,
    repo: path.join(root, "repo"),
    data: path.join(root, "data"),
    worktrees: path.join(root, "worktrees"),
    clones: path.join(root, "clones"),
  };
}

/** Where the rig lives unless BOS_E2E_RIG_ROOT says otherwise. */
export const DEFAULT_RIG_ROOT = "/tmp/bos-e2e-rig";

/** The rig's root — the ONE resolution, shared by the rig that creates it and
 *  the suite that writes into it. `env` is a parameter so this stays I/O-free. */
export function rigRoot(env) {
  return env.BOS_E2E_RIG_ROOT || DEFAULT_RIG_ROOT;
}

/** The data dir a spec writes its fixtures into: the instance's own
 *  (rigEnv's BOS_DATA_DIR), never `<cwd>/data` and never the developer's
 *  BOS_DATA_DIR — the instance under test reads neither. */
export function suiteDataDir(env) {
  return rigPaths(rigRoot(env)).data;
}

/** Ports off the conventional 3000/8090 by default: the rig has to be able to
 *  run beside the BOS a developer already has open, and must never be mistaken
 *  for it (SC-003). */
export const DEFAULT_BASE_PORT = 3100;
export const DEFAULT_PUBLIC_PORT = 8190;

/**
 * The environment the Supervisor is started with.
 *
 * `BOS_REPO` is the rig's OWN clone. The Supervisor adopts its repository's
 * current branch as base and reclaims every `bos/*` branch merged into it —
 * which deleted two real feature branches when this was assembled by hand
 * against a developer's checkout. Pointing it at a clone makes that reaping,
 * the worktree churn and `git clean` harmless.
 */
/** The spawn meter's preload (spawn-meter.cjs), by absolute path: the
 *  Supervisor runs from the rig's clone, not from this checkout. Resolved from
 *  the cwd, which is the checkout's root for every `npm run e2e:rig`. */
export const spawnMeterPreload = () => path.join(process.cwd(), "e2e", "rig", "spawn-meter.cjs");

/** `spawnMeter`: a file to record every spawn of every process the Supervisor
 *  starts into (spec 058 §3.9) — off unless given. `nodeOptions`: the
 *  NODE_OPTIONS being inherited, which the preload is appended to. */
export function rigEnv({ root, basePort = DEFAULT_BASE_PORT, publicPort = DEFAULT_PUBLIC_PORT, prod = false, spawnMeter = "", nodeOptions = "" }) {
  const p = rigPaths(root);
  return {
    ...(spawnMeter
      ? { BOS_RIG_SPAWN_METER: spawnMeter, NODE_OPTIONS: [nodeOptions, `--require ${spawnMeterPreload()}`].filter(Boolean).join(" ") }
      : {}),
    BOS_REPO: p.repo,
    BOS_CANONICAL_DATA: p.data,
    // base.mjs passes CANONICAL_DATA down as BOS_DATA_DIR, but the rig sets it
    // too: anything the rig itself runs (seeding, a probe) must resolve the
    // same data dir, and an unset BOS_DATA_DIR falls back to <cwd>/data — the
    // developer's.
    BOS_DATA_DIR: p.data,
    BOS_WORKTREES: p.worktrees,
    BOS_DATA_CLONES: p.clones,
    BOS_PORT_BASE: String(basePort),
    BOS_PUBLIC_PORT: String(publicPort),
    // Dev mode by default: it starts in under a second, where the production
    // build peaks around 15 GiB on the deployment box. The suite asserts
    // behaviour, not bundling. `--prod` exists for a release run.
    BOS_BASE_DEV: prod ? "" : "1",
    // playwright.config.ts could only set this through `webServer.env`, which
    // applies when Playwright starts the server. The rig starts it, so the rig
    // owns it — without it the scripted-turn directives reach a real provider.
    BOS_E2E_SCRIPTED: "1",
  };
}

/** The host the suite addresses the instance by. `localhost`, NOT `127.0.0.1`.
 *
 *  Next's dev server refuses to serve its dev resources to an origin it does
 *  not trust, and says so in its own log:
 *
 *    ⚠ Blocked cross-origin request to Next.js dev resource /_next/webpack-hmr
 *      from "127.0.0.1". Cross-origin access to Next.js dev resources is
 *      blocked by default for safety.
 *
 *  The page still server-renders, so the desktop and dock LOOK right — and
 *  then nothing works, because the client never finishes booting. Addressed as
 *  127.0.0.1 a dock click did nothing at all (no request, no error, no window)
 *  even after 90 seconds of retrying; addressed as localhost the client makes
 *  its twelve boot calls in 700 ms and the first click opens the window in 678.
 *  Half an evening went into "the desktop is broken" before the server's own
 *  log named it. If this ever has to be an IP, `allowedDevOrigins` in
 *  next.config.ts is the knob — changing it here alone will not work. */
export const RIG_HOST = "localhost";

/** The origins the suite may talk to. Two, deliberately: the app is served by
 *  base, and `/__supervisor/*` — a service's own HTTP among them — is routed
 *  on the Supervisor's listener alone. Pointing everything at the proxy was
 *  measured at 152 failures against 32. */
export function rigOrigins({ basePort = DEFAULT_BASE_PORT, publicPort = DEFAULT_PUBLIC_PORT } = {}) {
  return { base: `http://${RIG_HOST}:${basePort}`, supervisor: `http://${RIG_HOST}:${publicPort}` };
}

/** What changed on the host, or null when nothing did.
 *
 *  SC-001 is the rig's job, not a human's with `git branch`: the run that
 *  prompted this spec lost two branches and nothing noticed until a diff hours
 *  later. Compared field by field so the message names the thing that moved. */
export function snapshotDiff(before, after) {
  const lines = [];
  for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    const a = [...(before?.[key] ?? [])].sort();
    const b = [...(after?.[key] ?? [])].sort();
    const gone = a.filter((x) => !b.includes(x));
    const added = b.filter((x) => !a.includes(x));
    if (gone.length) lines.push(`${key}: REMOVED by the run — ${gone.join(", ")}`);
    if (added.length) lines.push(`${key}: LEFT BEHIND by the run — ${added.join(", ")}`);
  }
  return lines.length ? lines.join("\n") : null;
}
