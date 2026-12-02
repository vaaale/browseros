import "server-only";
import { existsSync } from "node:fs";
import path from "node:path";
import type { McpServerConfig } from "@/lib/mcp/types";
import { getRegistration } from "@/lib/config/registry";
import { detectPlaywright } from "@/lib/playwright/probe";
import { dataDir } from "@/os/data-dir";
import { hostPath } from "@/os/vfs";

// Builds a *managed* Playwright MCP server from the `browser-automation` config
// (specs/004-browser-automation/spec.md). It is not persisted to
// data/mcp-servers.json — it is derived per call, so policy changes apply with
// no restart. Consumed by the stateful session layer (browser-session.ts),
// which the browser_* registry tools drive.

export interface BrowserAutomationConfig {
  enabled: boolean;
  command: string;
  headless: boolean;
  isolated: boolean;
  storageState: string;
  userAgent: string;
  downloads: boolean;
  allowedOrigins: string;
  blockedOrigins: string;
  consentPolicy: string;
}

/** VFS folder where the browser writes screenshots and other output files —
 *  chosen so everything the browser produces is visible in the Files app and
 *  addressable by the file_* tools, instead of dying in a temp dir. */
export const SCREENSHOTS_VFS_DIR = "/Screenshots";

export interface BrowserAutomationStatus {
  /** Master switch (Settings → Browser Automation). */
  enabled: boolean;
  /** A Chromium build is installed (probe). */
  browser: boolean;
  /** Human-readable explanation when `server` is null despite `enabled`. */
  reason?: string;
  /** Ready-to-connect server config, or null when disabled/unavailable. */
  server: McpServerConfig | null;
  /** Host path of SCREENSHOTS_VFS_DIR (passed as --output-dir). */
  outputHostDir: string;
  outputVfsDir: string;
}

function toOriginList(raw: string): string {
  // Playwright MCP expects a semicolon-separated origin list (no spaces).
  return (raw || "")
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(";");
}

/** Whether this environment has declared that Chromium's sandbox cannot run
 *  here — `BOS_CHROMIUM_NO_SANDBOX=1`, set by the BOS image. Read per call. */
function chromiumSandboxUnavailable(): boolean {
  return process.env.BOS_CHROMIUM_NO_SANDBOX === "1";
}

/**
 * Resolve the configured storage state path, or null when unset.
 *
 * A RELATIVE path resolves against the DATA DIR rather than process.cwd(), so a
 * single config value survives the three places BOS reads it from: the
 * checkout (`<repo>/data`), a per-user container (`/app/data`), and a DataFS
 * clone of the data dir a previewed version runs against. Resolving against the
 * cwd would make the setting work in dev and silently miss everywhere else.
 */
function resolveStorageState(raw: string | undefined): string | null {
  const value = (raw || "").trim();
  if (!value) return null;
  return path.isAbsolute(value) ? value : path.join(dataDir(), value);
}

/**
 * Resolve the browser-automation state: the master switch, the browser probe,
 * and (when both pass) the ready-to-connect Playwright MCP server config.
 * Callers that only need go/no-go read `server`; the session layer also uses
 * the output dirs and the reason for actionable error messages.
 */
export async function getBrowserAutomationStatus(): Promise<BrowserAutomationStatus> {
  const outputVfsDir = SCREENSHOTS_VFS_DIR;
  const outputHostDir = await hostPath(outputVfsDir);
  const base = { outputHostDir, outputVfsDir };

  const reg = getRegistration("browser-automation");
  if (!reg) {
    return { ...base, enabled: false, browser: false, server: null, reason: "browser-automation config namespace is not registered" };
  }
  const cfg = (await reg.load()) as unknown as BrowserAutomationConfig;
  const caps = detectPlaywright();
  if (!cfg.enabled) return { ...base, enabled: false, browser: caps.browser, server: null };
  // Probe-and-degrade: no browser → no automation tools, with the probe's
  // install hint carried through so the agent can tell the user what to do.
  if (!caps.browser) return { ...base, enabled: true, browser: false, server: null, reason: caps.reason };

  // The user-configured launcher is a command LINE (whitespace-split, as
  // documented in Settings); everything BOS appends goes into args as discrete
  // values, so paths with spaces (--output-dir, --executable-path) are safe.
  const [command, ...args] = (cfg.command || "npx @playwright/mcp").trim().split(/\s+/);
  if (cfg.headless) args.push("--headless");
  if (cfg.isolated) args.push("--isolated");

  // A saved Playwright storage state (cookies + localStorage) loaded into every
  // session, so the browser starts signed in to accounts the user holds. The
  // two ways the setting is INEFFECTIVE both REFUSE rather than launch: the
  // server silently ignores --storage-state for a persistent profile, and a
  // path that isn't there yields a context with no cookies. Either way the
  // agent would browse signed out and report the logged-out page — a paywall
  // preview read as the article — which is precisely the plausible-looking
  // wrong answer a swallowed failure produces (AGENTS.md §1.2). Refusing names
  // the fix; degrading quietly hides it behind a believable result.
  const storageState = resolveStorageState(cfg.storageState);
  if (storageState) {
    if (!cfg.isolated) {
      return {
        ...base,
        enabled: true,
        browser: true,
        server: null,
        reason:
          `A storage state file is configured (${storageState}) but the isolated profile is off. ` +
          "Playwright MCP only loads it into an isolated session; a persistent profile keeps its own " +
          "cookies on disk. Turn on Settings → Browser Automation → Isolated profile, or clear the " +
          "storage state field.",
      };
    }
    if (!existsSync(storageState)) {
      return {
        ...base,
        enabled: true,
        browser: true,
        server: null,
        reason:
          `The configured storage state file does not exist: ${storageState}. ` +
          "Capture one with `npx playwright open --save-storage=<file> <url>`, or clear the field in " +
          "Settings → Browser Automation.",
      };
    }
    args.push("--storage-state", storageState);
  }

  // The user-agent the browser presents. Headless Chromium announces itself
  // ("…HeadlessChrome/<v>…"), which some WAFs answer with a flat 403 before the
  // origin sees the request — so a user whose own session is loaded and valid
  // still gets a block page. Pushed as a DISCRETE argv value, never through the
  // command-line splitter: every real UA is full of spaces, and splitting one
  // leaves the browser claiming to be "Mozilla/5.0" with the remaining
  // fragments read as separate flags.
  const userAgent = (cfg.userAgent || "").trim();
  if (userAgent) args.push("--user-agent", userAgent);
  // Chromium's sandbox is what stands between a page the agent was sent to and
  // the host BOS runs on, so it is switched off only where it cannot start:
  // the BOS user container has no CAP_SYS_ADMIN and no seccomp override for
  // it, and there the browser crashed/wedged at launch (never a clean error),
  // piling up zombies and hanging browser-tool calls for minutes. The image
  // says so with BOS_CHROMIUM_NO_SANDBOX=1 (Dockerfile); everywhere else the
  // sandbox stays on (tests/assistant/browser-automation-sandbox.test.ts).
  if (chromiumSandboxUnavailable()) args.push("--no-sandbox");
  // Reuse the installed Playwright Chromium (the MCP server otherwise wants a
  // separate chrome-for-testing build). The probe resolves the bundled binary.
  if (caps.chromiumExecutable) args.push("--executable-path", caps.chromiumExecutable);
  // Screenshots/output land in the VFS, not a temp dir (see SCREENSHOTS_VFS_DIR).
  // Setting --output-dir alone flips the server into file-output mode, where
  // even page SNAPSHOTS are written to .yml files instead of returned inline —
  // useless to the model. Pin stdout mode: snapshots stay in the tool result,
  // screenshots are still saved to the output dir.
  args.push("--output-dir", outputHostDir, "--output-mode", "stdout");

  const allowed = toOriginList(cfg.allowedOrigins);
  if (allowed) args.push("--allowed-origins", allowed);
  const blocked = toOriginList(cfg.blockedOrigins);
  if (blocked) args.push("--blocked-origins", blocked);

  return {
    ...base,
    enabled: true,
    browser: true,
    server: { name: "browser-automation", transport: "stdio", command, args },
  };
}
