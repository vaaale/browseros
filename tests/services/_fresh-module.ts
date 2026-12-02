// Load a module FRESH — its module-scope state (memoized seeding flags, paths
// resolved at load) initialised again, e.g. to pick up this test's
// BOS_DATA_DIR — WITHOUT leaving the worker bound to a second instance: the
// original require.cache entry is restored before returning (AGENTS.md §3,
// "reset everything you write"). Deleting the entry and leaving it deleted made
// every LATER require in the worker get the fresh instance while modules
// already loaded kept the old one — tests/agent/fresh-module.test.ts.
//
//   const store = freshModule<typeof import("…/store")>(require.resolve("…/store"));

/* eslint-disable @typescript-eslint/no-require-imports */
export function freshModule<T>(resolvedPath: string): T {
  const original = require.cache[resolvedPath];
  delete require.cache[resolvedPath];
  try {
    return require(resolvedPath) as T;
  } finally {
    if (original) require.cache[resolvedPath] = original;
    else delete require.cache[resolvedPath];
  }
}
