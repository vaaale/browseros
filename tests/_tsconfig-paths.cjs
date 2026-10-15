// Make tsconfig `paths` (`@/*` → `src/*`) resolvable at RUNTIME, for the unit
// suite only. Preloaded via NODE_OPTIONS by `npm run test:unit`, alongside
// _no-external-network.cjs and _no-live-deployment.cjs.
//
// THE BUG THIS EXISTS FOR, and why it is not the test's fault.
//
// Playwright rewrites `@/…` specifiers when it TRANSFORMS a file, and it
// transforms the statically-reachable import graph. So this works:
//
//     import * as store from "@/lib/integrations/secrets/store";   // fine
//
// and this does not:
//
//     await import("@/lib/integrations/secrets/store");            // throws
//     // Error: Cannot find module '@/os/atomic-write'
//     //   Require stack: …/src/lib/integrations/secrets/store.ts
//
// The specifier in the TEST file is rewritten either way — that part works. What
// differs is the module it loads: reached at runtime, `store.ts` is transpiled
// but its OWN `@/os/atomic-write` is never rewritten, so Node's resolver sees a
// literal `@/…` and fails.
//
// WORSE THAN A PLAIN FAILURE: IT IS LOAD-ORDER DEPENDENT. If any earlier file in
// the same worker pulled that module in through a static graph, it is already in
// the require cache and the dynamic import succeeds. The suite is `fullyParallel`
// with workers reused across files, so which files share a worker — and
// therefore whether the test passes — changes run to run. The three
// `platform.test.ts` cases this fixes failed in 3 of 3 runs together but one of
// them passed in 1 of 3 when run as part of the whole suite.
//
// So the real defect is "a path alias resolves in one import form and not the
// other", which is a property of the HARNESS, not of any test. Fixing it in the
// tests — rewriting every dynamic import to a static one — would be fixing each
// place the harness surprises someone, forever, and would also change what those
// tests exercise: several import dynamically ON PURPOSE, after a `beforeAll` has
// set `BOS_DATA_DIR`, so module-level state initialises against the right root.
//
// Deliberately narrow:
//   - ONLY specifiers matching an alias declared in tsconfig.json are touched.
//   - A mapped target that does not exist falls through to the normal resolver,
//     so a genuinely missing module still fails naming the specifier the author
//     wrote, not a rewritten one.
//   - Everything else reaches Node's resolver untouched.
// require(), not import: this file is loaded by `node --require`, which only
// accepts CommonJS. It also must patch the resolver BEFORE any test code runs,
// which an async ESM import could not guarantee. Same reason, same shape, as
// _no-external-network.cjs beside it.
/* eslint-disable @typescript-eslint/no-require-imports */
const Module = require("node:module");
const fs = require("node:fs");
const path = require("node:path");
/* eslint-enable @typescript-eslint/no-require-imports */

const ROOT = path.resolve(__dirname, "..");

/** `{ prefix, targets[] }` for each `paths` entry, longest prefix first so
 *  `@/lib/x` cannot be claimed by a shorter, more general alias. */
function loadAliases() {
  let raw;
  try {
    raw = fs.readFileSync(path.join(ROOT, "tsconfig.json"), "utf8");
  } catch (err) {
    // No tsconfig is not a state this repo has, and silently installing no
    // aliases would reintroduce exactly the load-order-dependent failure above
    // — with nothing naming the cause.
    throw new Error(`tsconfig-paths preload: cannot read tsconfig.json: ${err.message}`);
  }
  // `paths` is plain JSON here; tsconfig allows comments, so strip the ones
  // that would break JSON.parse rather than pulling in a JSON5 dependency.
  const cfg = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ""));
  const paths = cfg.compilerOptions?.paths ?? {};
  const base = path.resolve(ROOT, cfg.compilerOptions?.baseUrl ?? ".");
  return Object.entries(paths)
    .map(([pattern, targets]) => ({
      prefix: pattern.replace(/\*$/, ""),
      wildcard: pattern.endsWith("*"),
      targets: targets.map((t) => path.resolve(base, t.replace(/\*$/, ""))),
    }))
    .sort((a, b) => b.prefix.length - a.prefix.length);
}

const ALIASES = loadAliases();

/** The candidate absolute paths an aliased specifier maps to, or [] when it
 *  matches no alias. */
function candidates(request) {
  for (const alias of ALIASES) {
    if (alias.wildcard) {
      if (!request.startsWith(alias.prefix)) continue;
      const rest = request.slice(alias.prefix.length);
      return alias.targets.map((t) => path.join(t, rest));
    }
    if (request === alias.prefix) return alias.targets.slice();
  }
  return [];
}

/** Extensions Node will consider, in the order the TS resolver would. `.ts`/
 *  `.tsx` are first because that is what `src/` actually contains; Playwright
 *  registers require handlers for them, so a resolved `.ts` path loads. */
const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json"];

function firstExisting(base) {
  for (const ext of EXTENSIONS) {
    const file = base + ext;
    if (fs.existsSync(file)) return file;
  }
  for (const ext of EXTENSIONS) {
    const file = path.join(base, "index" + ext);
    if (fs.existsSync(file)) return file;
  }
  // A directory or an exact filename that already carries its extension.
  if (fs.existsSync(base) && fs.statSync(base).isFile()) return base;
  return null;
}

const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (typeof request === "string") {
    for (const base of candidates(request)) {
      const hit = firstExisting(base);
      // Hand the resolver a REAL path rather than returning it directly, so
      // every other thing Node does with a resolved request (realpath,
      // policy checks) still happens exactly as it would have.
      if (hit) return resolveFilename.call(this, hit, ...rest);
    }
  }
  return resolveFilename.call(this, request, ...rest);
};
