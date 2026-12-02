import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";

// Dev-only: let `next dev` accept HMR + cross-origin dev requests from these
// hosts — needed when BrowserOS is reached through the Supervisor proxy under a
// LAN hostname (e.g. wingman.akhbar.lan) instead of localhost. Comma-separated
// via BOS_DEV_ORIGINS; empty by default (no change). Ignored by `next start`
// (production), so full-mode supervisor serving works on any host without it.
const allowedDevOrigins = (process.env.BOS_DEV_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const nextConfig: NextConfig = {
  // The browser proxy uses path-based URLs (/api/proxy/https/host/path/). A
  // trailing-slash redirect would strip the slash and break relative URL
  // resolution inside proxied pages, so disable that redirect.
  skipTrailingSlashRedirect: true,
  // esbuild (used to build per-app projects at install time) ships a native
  // binary and must not be bundled by the server compiler — keep it external.
  serverExternalPackages: ["esbuild"],
  // Turbopack's workspace root: the furthest directory it may resolve a file
  // in. Default is this checkout, which is right for a deployment (there, the
  // repo is /app and widening would make the root `/`).
  //
  // It has to be WIDENED when an installed item's link points outside the
  // checkout. Installing creates one symlink to the item wherever it actually
  // lives (035-install-by-symlink), so a marketplace kept beside the checkout
  // rather than under `data/` puts `data/system/<id>` and `data/skills/<id>`
  // outside the root. Turbopack then walks `data/` — it references the project
  // root whenever a module calls `fs.readdir()` with an argument it cannot
  // resolve statically, which `git-ops.ts` and `seed.ts` both do — and a
  // symlink leaving the root is a FATAL panic, not a warning:
  //
  //   Symlink data/system/<id> could not be resolved:
  //   the symlink target leaves the configured filesystem roots
  //
  // `ignoreIssue` does not cover it (that is for issues; this is a panic
  // inside the module graph), so the root is the only lever. Set
  // BOS_TURBOPACK_ROOT to a directory containing both the checkout and those
  // marketplace clones.
  //
  // The same walk makes a link that resolves to NOTHING fatal ("could not be
  // resolved because a component does not exist"), and no option here stops
  // it: `outputFileTracingExcludes` below does not reach the walk. So runtime
  // state under the checkout must never hold one — the Supervisor keeps a data
  // clone's links faithful to the data dir's (design-heuristics.md, "Turbopack
  // walks the whole project root").
  turbopack: {
    root: process.env.BOS_TURBOPACK_ROOT?.trim() || __dirname,
    // Suppress symlink-resolution errors from the external `specs/` symlink.
    ignoreIssue: [{ path: "specs/**" }, { path: "**/specs/**" }],
  },
  // Keep the output trace out of RUNTIME STATE. `specs/` is an external
  // symlink; `data/` is per-deployment state the Supervisor swaps per version
  // via BOS_DATA_DIR, so a build that embedded one machine's data dir would
  // have baked in something that is not part of the program.
  outputFileTracingExcludes: {
    "*": ["specs", "specs/**", "./specs", "./specs/**", "data", "data/**", "./data", "./data/**"],
  },
  ...(allowedDevOrigins.length ? { allowedDevOrigins } : {}),
  experimental: {
    // Next's upgrade tooling: this app takes security-driven version updates.
    agentUpgrade: "security",
  },
};

// `next dev` only: jest-worker on worker threads, not child processes. In dev,
// every request to a dynamic route ([id], [...slug] — most of BOS's API and
// every app iframe) revalidates its static paths in the background, and Next
// starts a fresh jest-worker for each one (next-dev-server.js,
// getStaticPathsWorker: "we don't re-use workers"). As a child process that is
// a fork of the multi-GB dev server, ~250-550 ms of its event loop inside the
// request: 333 of them, 100 s, in one e2e run (spec 058's meter). A thread is
// not a fork. Left off for `next build`, whose static-generation workers the
// same switch would move into the build process.
export default function config(phase: string): NextConfig {
  if (phase !== PHASE_DEVELOPMENT_SERVER) return nextConfig;
  return { ...nextConfig, experimental: { ...nextConfig.experimental, workerThreads: true } };
}
