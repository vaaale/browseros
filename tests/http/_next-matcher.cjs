// Run in a CHILD process by tests/http/_through-next.ts: does Next's own
// matcher (`unstable_doesMiddlewareMatch`) run the proxy for each request?
//
// Why a child: `next/experimental/testing/server` reaches
// next/dist/server/node-environment, which patches the process's globals for
// good — console.* is wrapped to exit Next's work-unit AsyncLocalStorage
// (node-environment-extensions/console-exit), Date, error inspection and
// setImmediate too. In a Playwright worker those patches outlive the test
// file: if `next/server` was loaded first (as any route test does), that
// storage is Next's FakeAsyncLocalStorage, and every console.error in a LATER
// file in the worker throws "Invariant: AsyncLocalStorage accessed in runtime
// where it is not available". The patches cannot be undone, so the module is
// never loaded into a worker.
//
// stdin:  { "matcher": <config.matcher>, "queries": [{ "url", "headers" }] }
// stdout: [true, false, …] — one answer per query, in order.

// require(), not import: a plain CommonJS script node runs as a child process.
// Initialize Next's real AsyncLocalStorage before its testing entry point loads
// the work-unit stores. Otherwise Next's console wrappers capture fake stores.
// eslint-disable-next-line @typescript-eslint/no-require-imports
require("next/dist/server/node-environment");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { unstable_doesMiddlewareMatch } = require("next/experimental/testing/server");

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
});
process.stdin.on("end", () => {
  const { matcher, queries } = JSON.parse(input);
  const answers = queries.map(({ url, headers }) => unstable_doesMiddlewareMatch({ config: { matcher }, url, headers }));
  process.stdout.write(JSON.stringify(answers));
});
