import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// Paths are LITERAL, so `grep` finds them; the escape turns Next.js's dynamic
// segments (`[id]`, `[...slug]`) back into literal brackets, since a flat-config
// `files` entry is a GLOB and `[id]` there is a character class matching "i" or
// "d" — 16 route files silently failed to match before this was added.
const escape = (f) => f.replace(/[[\]]/g, "\\$&");

const BASELINE = [
  "src/app/api/a2ui/route.ts",
  "src/app/api/assistant/feature-branches/route.ts",
  "src/app/api/assistant/reflect/route.ts",
  "src/app/api/assistant/runs/[runId]/events/route.ts",
  "src/app/api/assistant/runs/[runId]/surface-agents/route.ts",
  "src/app/api/assistant/runs/[runId]/surface-tools/route.ts",
  "src/app/api/assistant/runs/[runId]/tool-results/route.ts",
  "src/app/api/assistant/self-improve/route.ts",
  "src/app/api/events/[id]/ack/route.ts",
  "src/app/api/events/handlers/route.ts",
  "src/app/api/events/preference/route.ts",
  "src/app/api/events/register/route.ts",
  "src/app/api/events/route.ts",
  "src/app/api/events/stream/route.ts",
  "src/app/api/events/unregister/route.ts",
  "src/app/api/gitfs/reconcile/route.ts",
  "src/app/api/integrations/[id]/credentials/route.ts",
  "src/app/api/integrations/[id]/services/[serviceId]/poll/route.ts",
  "src/app/api/integrations/telegram/user/disconnect/route.ts",
  "src/app/api/integrations/telegram/user/status/route.ts",
  "src/app/api/memory/consolidate/route.ts",
  "src/app/api/methods/route.ts",
  "src/app/api/secrets/[service]/route.ts",
  "src/app/api/secrets/[service]/verify/route.ts",
  "src/app/api/self-heal/route.ts",
  "src/app/api/services/events/route.ts",
  "src/app/api/voice/test/route.ts",
  "src/apps/build-studio/conflict/ConflictStatusHeader.tsx",
  "src/apps/chat/index.tsx",
  "src/apps/docs/index.tsx",
  "src/apps/memory/components/EpisodesTab.tsx",
  "src/apps/memory/components/LoopsTab.tsx",
  "src/apps/memory/components/ProfileTab.tsx",
  "src/apps/memory/components/SearchTab.tsx",
  "src/apps/memory/components/TopicsTab.tsx",
  "src/apps/memory/index.tsx",
  "src/apps/presence/index.tsx",
  "src/apps/scheduler/index.tsx",
  "src/components/agent/MermaidDiagram.tsx",
  "src/components/agent/SelfImproveIndicator.tsx",
  "src/components/agent/v2/ElicitationCards.tsx",
  "src/components/apps/assistant/AgentSelector.tsx",
  "src/components/apps/settings/DefaultAgentTab.tsx",
  "src/components/apps/settings/McpServersTab.tsx",
  "src/components/apps/settings/ServiceLogViewer.tsx",
  "src/components/apps/settings/assistant/DangerZone.tsx",
  "src/components/apps/settings/assistant/NewAgentDialog.tsx",
  "src/components/apps/settings/integrations/ClientSecretUpload.tsx",
  "src/components/apps/settings/integrations/OAuthCredentialsPanel.tsx",
  "src/components/apps/settings/integrations/PollingSection.tsx",
  "src/components/apps/settings/integrations/TelegramBotAuthSection.tsx",
  "src/components/apps/settings/integrations/WebhookSection.tsx",
  "src/components/desktop/ConflictLaunch.tsx",
  "src/components/desktop/EventBell.tsx",
  "src/components/desktop/SetupWizard.tsx",
  "src/components/desktop/setup-wizard/Step6SettingUp.tsx",
  "src/components/desktop/subscribeEventStream.ts",
  "src/components/gitops/ConflictSessionBadge.tsx",
  "src/components/logging/useLogContextMenu.tsx",
  "src/components/voice/VoiceWaveform.tsx",
  "src/core/service/ServiceRegistry.ts",
  "src/lib/agent/compaction/v2.ts",
  "src/lib/agent/memory/agent-memory.ts",
  "src/lib/agent/memory/consolidate.ts",
  "src/lib/agent/memory/episodes.ts",
  "src/lib/agent/memory/topics.ts",
  "src/lib/agent/memory/watermarks.ts",
  "src/lib/agent/seed-sync.ts",
  "src/lib/agent/skills/store.ts",
  "src/lib/agent/subagents/run-registry.ts",
  "src/lib/agent/subagents/transcript.ts",
  "src/lib/assistant/client/surface-agents.ts",
  "src/lib/assistant/tools/server/conflict-resolve.ts",
  "src/lib/assistant/tools/server/file-to-markdown.ts",
  "src/lib/assistant/tools/server/files.ts",
  "src/lib/assistant/tools/server/memory.ts",
  "src/lib/assistant/tools/server/skills.ts",
  "src/lib/assistant/tools/server/video-tools.ts",
  "src/lib/docs/roots.ts",
  "src/lib/docs/store.ts",
  "src/lib/events/loopback.ts",
  "src/lib/events/migrate-integrations.ts",
  "src/lib/events/store.ts",
  "src/lib/events/stream.ts",
  "src/lib/gitops/conflict-agent.ts",
  "src/lib/gitops/git-credential-helper.ts",
  "src/lib/gitops/lock.ts",
  "src/lib/gitops/sessions/store.ts",
  "src/lib/integrations/__tests__/oauth-delta-scope.test.ts",
  "src/lib/integrations/actions/dispatcher.ts",
  "src/lib/integrations/adapters/base.ts",
  "src/lib/integrations/oauth/manager.ts",
  "src/lib/integrations/scheduler/jobs.ts",
  "src/lib/integrations/secrets/keyfile.ts",
  "src/lib/integrations/services/gsuite/adapters/gmail.ts",
  "src/lib/integrations/services/gsuite/client.ts",
  "src/lib/integrations/services/telegram/auth.ts",
  "src/lib/integrations/services/telegram/mtproto-client.ts",
  "src/lib/integrations/services/telegram/search-index.ts",
  "src/lib/integrations/services/telegram/user-cache.ts",
  "src/lib/logging/client/browser-logger.ts",
  "src/lib/marketplace/migrate-installed-state.ts",
  "src/lib/marketplace/migrate-user-apps.ts",
  "src/lib/scheduler/migrate.ts",
  "src/lib/self-heal/intake.ts",
  "src/lib/self-heal/report.ts",
  "src/lib/self-heal/runs.ts",
  "src/lib/self-heal/store.ts",
  "src/lib/specs/method/builtin-pack.ts",
  "src/lib/specs/method/modules.ts",
  "src/lib/voice/tts/openai.ts",
  "src/os/fs/docs-fs.ts",
  "tests/agent/delegation-targets.test.ts",
  "tests/bastion/image-autobuild.test.ts",
  "tests/e2e/mounts-sync.test.ts",
  "tests/events/_test-env.ts",
  "tests/gitops/conflict-session-store.test.ts",
  "tests/gitops/git-credential-helper.test.ts",
  "tests/self-heal/_test-env.ts",
  "tests/services/_stub-server-only.ts",
  "tests/services/bundled-assets.test.ts",
  "tests/specs/branch-mount-split-brain.test.ts",
  "tools/copy-vad-assets.mjs",
  "tools/supervisor/lib/build.mjs",
  "tools/supervisor/lib/conversations.mjs",
  "tools/supervisor/lib/coupled-repos.mjs",
  "tools/supervisor/lib/git-auth.mjs",
  "tools/supervisor/lib/preview.mjs",
  "tools/supervisor/lib/proc.mjs",
  "tools/supervisor/lib/push.mjs",
  "tools/supervisor/lib/secrets.mjs",
  "tools/supervisor/lib/worktree.mjs",
].map(escape);

// ── Data paths are resolved per call, never at module load ──────────────────
//
// `dataDir()` and the roots derived from it are NOT constants for the life of a
// process: a Supervisor preview, a DataFS clone and every unit test point them
// somewhere else after the module was imported. `const FILE =
// path.join(dataDir(), "x.json")` at module level binds whichever directory was
// current at first import — design-heuristics.md documented it as "found twice";
// seven more were then found, one of which made a unit test write into the
// developer's real data/voice-config.json. A rule rather than a convention.
const DATA_ROOT_FNS = new Set(["dataDir", "canonicalDataDir", "specsRoot", "dataClonesDir", "cloneSource"]);
const FUNCTION_NODES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
// spec 058: BOS's server is a multi-GB process, and Node starts a child by
// forking the process that calls it — ~250 ms during which the server serves
// nothing. `@/lib/process` runs every child in a small helper process instead,
// and this rule keeps it the only way. Its own rule, not a no-restricted-syntax
// selector, because BASELINE turns that one off for the very files that
// spawned; and not no-restricted-imports, which cannot see import() or require.
const CHILD_PROCESS = new Set(["child_process", "node:child_process"]);
const MCP_STDIO = "@modelcontextprotocol/sdk/client/stdio.js";
const MCP_STDIO_ALLOWED = new Set(["getDefaultEnvironment"]);
const literalSource = (node) => (node && node.type === "Literal" && typeof node.value === "string" ? node.value : null);
const bosPlugin = {
  rules: {
    "no-direct-child-process": {
      meta: {
        type: "problem",
        messages: {
          direct:
            "Start processes through `@/lib/process` (execFile / start), not `{{source}}`. A spawn from BOS's server forks a multi-GB process and blocks its event loop for ~250 ms (spec 058, docs/dev/design-heuristics.md).",
          mcp: "Use BosStdioClientTransport (src/lib/mcp/stdio-transport.ts): the SDK's StdioClientTransport spawns from the server (spec 058). Only `getDefaultEnvironment` may be imported from {{source}}.",
        },
        schema: [],
      },
      create(context) {
        const check = (node, source, names) => {
          if (source === null) return;
          if (CHILD_PROCESS.has(source)) context.report({ node, messageId: "direct", data: { source } });
          // `names` null: what is used cannot be seen (import *, a default import, import(), require).
          else if (source === MCP_STDIO && (names === null || names.some((n) => !MCP_STDIO_ALLOWED.has(n))))
            context.report({ node, messageId: "mcp", data: { source } });
        };
        const namedImports = (specifiers) =>
          specifiers.every((sp) => sp.type === "ImportSpecifier") ? specifiers.map((sp) => (sp.imported.type === "Identifier" ? sp.imported.name : sp.imported.value)) : null;
        return {
          ImportDeclaration(node) {
            check(node, literalSource(node.source), namedImports(node.specifiers));
          },
          ExportNamedDeclaration(node) {
            if (!node.source) return;
            check(node, literalSource(node.source), node.specifiers.map((sp) => (sp.local.type === "Identifier" ? sp.local.name : sp.local.value)));
          },
          ExportAllDeclaration(node) {
            check(node, literalSource(node.source), null);
          },
          ImportExpression(node) {
            check(node, literalSource(node.source), null);
          },
          CallExpression(node) {
            if (node.callee.type === "Identifier" && node.callee.name === "require") check(node, literalSource(node.arguments[0]), null);
          },
        };
      },
    },
    "no-module-scope-data-path": {
      meta: {
        type: "problem",
        messages: {
          capture:
            "`{{name}}()` evaluated at module load binds whichever data directory was current when this module was first imported — previews, DataFS clones and tests change it later. Resolve it per call: `const file = () => path.join({{name}}(), …)`. See docs/dev/design-heuristics.md.",
        },
        schema: [],
      },
      create(context) {
        return {
          CallExpression(node) {
            const name = node.callee.type === "Identifier" ? node.callee.name : null;
            if (!name || !DATA_ROOT_FNS.has(name)) return;
            if (context.sourceCode.getAncestors(node).some((a) => FUNCTION_NODES.has(a.type))) return;
            context.report({ node, messageId: "capture", data: { name } });
          },
        };
      },
    },
  },
};

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // External spec stores (018-external-spec-store) are independent git repos
    // mounted under specs/ at runtime — not BrowserOS source, and absent (and
    // gitignored) in a plain checkout, so the app's eslint must not lint them.
    "specs/**",
    // Supervisor-created runtime state for feature-branch previews, both
    // gitignored (.gitignore:59-60) and neither BOS source:
    //   bos-worktrees/<branch>/   — a FULL second checkout of BOS, so linting
    //                               it lints the whole codebase twice, at some
    //                               other branch, including its own bastion/
    //                               (which the entry below only excludes at the
    //                               top level).
    //   bos-data-clones/<branch>/ — a data clone holding whatever an installed
    //                               marketplace item vendors, i.e. third-party JS.
    // Both appear the moment anyone previews a branch locally, and together
    // they reported 600+ errors from code nobody here owns — which makes
    // `npm run lint` useless as a gate. Same rationale as specs/** above.
    "bos-worktrees/**",
    "bos-data-clones/**",
    // Everything under data/ is RUNTIME STATE, gitignored, and belongs to the
    // USER — installed items, cloned marketplaces, and (050) any repository the
    // user registers. Linting it reports a user's own application, in whatever
    // style and language they chose, as errors against BOS's rules. Adding a
    // repository must not be able to fail BOS's build.
    "data/**",
    // Test fixtures a suite WRITES at run time — generated artifacts, gitignored
    // (.gitignore's `tests/**/.tmp*/`), and deliberately not in BOS's style:
    // manifestValidator's fixtures are CommonJS worker entrypoints, because
    // that is what a real marketplace item ships. A lint gate that fails on
    // files a test created is a gate that punishes writing tests.
    "tests/**/.tmp*/**",
    // bastion/ is a standalone Node.js/Express + react-router sub-project with
    // its own package.json/tsconfig — not part of the Next.js app, so the
    // app's Next/React lint rules do not apply to it.
    "bastion/**",
  ]),

  // ── Swallowed errors are illegal in BOS ─────────────────────────────────────
  //
  // A catch must distinguish an EXPECTED ABSENCE (test `err.code === "ENOENT"`)
  // from a FAILURE (report or rethrow it). The banned shape is a handler that
  // takes NO PARAMETER and yields a constant — `.catch(() => [])`,
  // `.catch(() => null)`, `.catch(() => {})`. Having never bound the error, it
  // cannot have inspected it, so "there is nothing here" and "I could not tell"
  // come back as the same answer.
  //
  // Not a style preference — this exact shape has produced real defects:
  //   - `hashDirectory`'s walk skipped an unreadable directory and returned the
  //     digest of FEWER FILES, so UNEQUAL assets compared EQUAL and an update was
  //     silently skipped (surfaced only as an intermittent test failure);
  //   - `seedOneKind` reported "this item bundles nothing" for a source it could
  //     not read;
  //   - `copyOverlay` dropped a user's customisations when forking a workflow.
  // Each was invisible at the call site and expensive to find.
  //
  // Empty `catch {}` blocks are the same thing in statement form.
  {
    files: ["src/**/*.{ts,tsx,mjs}", "tools/**/*.{ts,mjs}", "tests/**/*.{ts,tsx}", "e2e/rig/**/*.mjs"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          // `.catch(() => value)` — concise arrow body, no parameter.
          selector:
            "CallExpression[callee.property.name='catch'] > ArrowFunctionExpression[params.length=0][body.type!='BlockStatement']",
          message:
            "Swallowed error: this `.catch` takes no parameter, so it cannot have inspected the failure — an expected absence and a real error return the same value. Bind it and test it: `.catch((err) => { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []; throw err; })`.",
        },
        {
          // `.catch(() => {})` and any parameterless block body — including
          // `.catch(() => { /* ignore */ })`, which is the same thing with an
          // excuse attached.
          selector:
            "CallExpression[callee.property.name='catch'] > ArrowFunctionExpression[params.length=0] > BlockStatement",
          message:
            "Swallowed error: this `.catch` takes no parameter, so nothing about the failure was examined. Bind the error and either report it (`logger().error(...)`) or rethrow.",
        },
        {
          // `try { ... } catch { return {}; }` — the statement form of the
          // parameterless `.catch` above. Never having bound the error, it
          // cannot have inspected it. This shape was most of the data-loss
          // defects fixed with it (settings store, voice config, conversation
          // store, provider config): "nothing saved" and "could not read" came
          // back as the same answer, and the next save wrote defaults over the
          // user's data.
          selector: "CatchClause[param=null]",
          message:
            "Parameterless catch: the error is never bound, so it cannot have been inspected — an expected absence and a real failure take the same path. Bind it and test for the case you expect (`if ((err as NodeJS.ErrnoException).code === 'ENOENT') ...`), and rethrow or report everything else. For JSON state files use src/os/json-file.ts.",
        },
        {
          // `try { ... } catch { }` / `catch (err) { }`.
          selector: "CatchClause > BlockStatement[body.length=0]",
          message:
            "Empty catch block: the error is discarded. Name the case you expect (`if (err.code === 'ENOENT') return ...`) and rethrow everything else.",
        },
      ],
    },
  },

  {
    files: ["src/**/*.{ts,tsx,mjs}"],
    plugins: { "bos-lint": bosPlugin },
    rules: { "bos-lint/no-module-scope-data-path": "error" },
  },

  // One way to start a process (spec 058). Test code under src/ and the
  // process module itself are the only exemptions.
  {
    files: ["src/**/*.{ts,tsx,mjs,js}"],
    ignores: ["src/lib/process/**", "src/**/__tests__/**"],
    plugins: { "bos-lint": bosPlugin },
    rules: { "bos-lint/no-direct-child-process": "error" },
  },

  // BASELINE — every file that already had one when the rule went in.
  //
  // A SHRINKING LIST. Its only job is to stop NEW swallows while leaving the
  // existing ones visible and countable; each entry is a place where "nothing
  // here" and "could not tell" are currently indistinguishable. Delete an entry
  // when you fix its file. DO NOT ADD TO IT — a new file that needs to be here
  // is a change that should not be made.
  //
  // Suppressing per-file rather than per-line is deliberate: 637 inline
  // `eslint-disable` comments would read as 637 considered decisions, when they
  // are one decision not to stop the world for a cleanup.
  //
  // THE HOLE THIS LEAVES, stated rather than discovered: a file on this list is
  // unprotected, so a NEW swallow added to one of these 180 files goes unflagged.
  // 1197 of the 1377 linted files are covered, and every new file is (counted
  // with ESLint's own calculateConfigForFile, 058). If you are
  // editing a file that is on this list, fix its swallows and remove the entry —
  // that is the intended way for the list to empty.
  // Spread, because flat config rejects an empty `files` array — so when the
  // last entry goes, this block disappears rather than breaking the build.
  ...(BASELINE.length ? [{ files: BASELINE, rules: { "no-restricted-syntax": "off" } }] : []),
]);

export default eslintConfig;
