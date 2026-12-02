import { execFileSync } from "child_process";
import { readFileSync } from "fs";

/** Server tool names as the registry declares them — `serverTool("name", …)`.
 *  Read from source rather than by building the live registry, which needs a
 *  request context and would drag in every service tool the deployment happens
 *  to have installed. */
export function declaredServerTools(): string[] {
  const files = execFileSync("git", ["ls-files", "src/lib/assistant/tools/server"], { encoding: "utf8" })
    .split("\n")
    .filter((f) => f.endsWith(".ts"));
  const names = new Set<string>();
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/serverTool\(\s*\n?\s*"([a-z0-9_]+)"/g)) names.add(m[1]);
  }
  return [...names].sort();
}
