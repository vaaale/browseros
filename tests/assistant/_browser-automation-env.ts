// Shared sandbox for tests that assert what getBrowserAutomationStatus() builds.
//
// Extracted rather than copy-pasted: the value here is the `finally` block. The
// unit suite is fullyParallel and Playwright reuses worker processes across
// files, so a test that leaves BOS_DATA_DIR or PLAYWRIGHT_BROWSERS_PATH set
// corrupts whichever innocent file runs next in that worker — and the failure
// surfaces over there, not here. One restore path, used by every caller.
import { join } from "path";
import { tmpdir } from "os";
import { mkdirSync, writeFileSync } from "fs";
import { pinDataDir } from "../_pin-data-dir";
import { removeAfterLogs } from "../services/_test-env";

/** A fake Chromium so detectPlaywright() reports a browser without one installed. */
export function layBrowser(root: string): void {
  const dir = join(root, "chromium-1228", process.platform === "darwin" ? "chrome-mac-x64" : "chrome-linux64");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, process.platform === "darwin" ? "Chromium" : "chrome"), "#!/bin/sh\n");
}

export interface Sandbox {
  data: string;
  browsers: string;
}

/** Sandbox every ambient path the call resolves — the data dir the config is
 *  read from AND the browsers dir the probe scans — then restore both. */
export async function withSandbox(
  config: Record<string, unknown>,
  fn: (sb: Sandbox) => Promise<void>,
): Promise<void> {
  const root = join(tmpdir(), `bos-browser-automation-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const data = join(root, "data");
  const browsers = join(root, "browsers");
  mkdirSync(join(data, "config"), { recursive: true });
  writeFileSync(join(data, "config", "browser-automation.json"), JSON.stringify(config));
  layBrowser(browsers);

  const prev = { browsers: process.env.PLAYWRIGHT_BROWSERS_PATH };
  const unpin = pinDataDir(data);
  process.env.PLAYWRIGHT_BROWSERS_PATH = browsers;
  try {
    await fn({ data, browsers });
  } finally {
    unpin();
    if (prev.browsers === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH = prev.browsers;
    await removeAfterLogs([root]);
  }
}

/** The value Playwright MCP receives for `flag`, or undefined when absent. */
export function argValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
}
