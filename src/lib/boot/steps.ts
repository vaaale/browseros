// The server's boot steps, in order — run once per server process by
// src/instrumentation.ts (dev + prod, and once per user container under the
// bastion). A module of their own so a test can run the REAL list, in its real
// order, through runBootSteps (057 design §8 row 8).
//
// Every step is contained by runBootSteps: a failure is logged with its cause
// (visible in the Logs app), independent later steps still run, and a step
// that needs a failed one (`after`) is skipped with the reason. Startup used to
// be ONE try around everything, so a throw from any step without its own catch
// silently skipped all the steps after it.
//
// Steps import what they run dynamically: Next.js statically flags any Node
// module reached directly from instrumentation.ts as Edge-incompatible, even
// behind its NEXT_RUNTIME guard.

import type { BootStep } from "./run-steps";
import { logger } from "@/lib/logging";

export function bootSteps(): BootStep[] {
  return [
    {
      // 071: the user's own marketplaces live under `user-marketplaces/<id>/`.
      // Data still in the old single `user-apps/` was not migrated — the
      // Supervisor migrates at its own startup, so this is BOS run without one.
      // Nothing special-cases the old path any more, so loading items from it
      // would read every app of the user's as third-party, with no word why.
      // Refused here, naming the command; every step that loads item code
      // depends on this one and is skipped with it as the reason.
      name: "user-marketplaces-layout",
      run: async () => {
        const { dataDir } = await import("@/os/data-dir");
        const { pathExists } = await import("@/os/path-exists");
        // String join, not path.join(): Next.js statically flags any Node
        // builtin imported right in instrumentation.ts as Edge-incompatible.
        const legacy = `${dataDir()}/user-apps`;
        if (await pathExists(legacy)) {
          throw new Error(
            `${legacy} is the data layout before 071, and nothing migrated it (the Supervisor does at its startup). ` +
              `Stop BOS, run \`node tools/migrate/071-user-marketplaces.mjs\` from the BOS checkout, and start it again.`,
          );
        }
      },
    },
    {
      // 086: what the user chose — which app opens a file type, which opens an
      // event — is `config/app-associations.json` now. The Supervisor migrates the
      // old files at its startup; this is BOS run without one, and an unmigrated
      // choice would otherwise just be gone, with no word why.
      name: "associations-layout",
      run: async () => {
        const { dataDir } = await import("@/os/data-dir");
        const { pathExists } = await import("@/os/path-exists");
        // String join, not path.join(): see user-marketplaces-layout above.
        const legacy = [`${dataDir()}/system/file-handlers.json`, `${dataDir()}/events/preferences.json`];
        const found: string[] = [];
        for (const f of legacy) if (await pathExists(f)) found.push(f);
        if (found.length) {
          throw new Error(
            `${found.join(" and ")} hold${found.length === 1 ? "s" : ""} choices from before 086, and nothing migrated ${found.length === 1 ? "it" : "them"} ` +
              `(the Supervisor does at its startup). Stop BOS, run \`node tools/migrate/086-app-associations.mjs\` from the BOS checkout, and start it again.`,
          );
        }
      },
    },
    {
      // 090: `spec-kit` reads upstream's layout now (store at a repository's
      // root, `specs/` its section). A repository registered under spec-kit's
      // EARLIER layout (store at `<repo>/specs/`) is bound to the flavor that is
      // that layout by the Supervisor's migration at its startup; this is BOS
      // run without one, and the repository would otherwise list as empty.
      // Detection is the migration's own function — one rule, not two.
      name: "speckit-repositories-layout",
      run: async () => {
        const path = await import("path");
        const { pathToFileURL } = await import("url");
        const { dataDir } = await import("@/os/data-dir");
        const { specsRoot } = await import("@/os/specs-dir");
        const file = pathToFileURL(path.join(process.cwd(), "tools", "migrate", "090-speckit-repositories.mjs")).href;
        const { findUnmigratedSpeckitRepository } = (await import(/* turbopackIgnore: true */ /* webpackIgnore: true */ file)) as {
          findUnmigratedSpeckitRepository: (specs: string, data: string) => Promise<string | undefined>;
        };
        const store = await findUnmigratedSpeckitRepository(specsRoot(), dataDir());
        if (store) {
          throw new Error(
            `${store} is a repository registered under spec-kit's earlier layout, and nothing migrated it (the Supervisor does at its startup). ` +
              `Stop BOS, run \`node tools/migrate/090-speckit-repositories.mjs\` from the BOS checkout, and start it again.`,
          );
        }
      },
    },
    {
      // 092: an app of spec-kit · BOS is a project of numbered features
      // (`items/<id>/specs/NNN-…/`). An app still on the one-spec layout
      // (`items/<id>/spec/spec.md`) is moved by the Supervisor's migration at
      // its startup; this is BOS run without one, and the app would read as one
      // spec that never gets a second feature. The migration's own detection.
      name: "speckit-apps-layout",
      run: async () => {
        const path = await import("path");
        const { pathToFileURL } = await import("url");
        const { dataDir } = await import("@/os/data-dir");
        const file = pathToFileURL(path.join(process.cwd(), "tools", "migrate", "092-speckit-apps.mjs")).href;
        const { findUnmigratedSpeckitApp } = (await import(/* turbopackIgnore: true */ /* webpackIgnore: true */ file)) as {
          findUnmigratedSpeckitApp: (data: string) => Promise<string | undefined>;
        };
        const item = await findUnmigratedSpeckitApp(dataDir());
        if (item) {
          throw new Error(
            `${item} is an app on spec-kit's one-spec layout (spec/spec.md), and nothing migrated it (the Supervisor does at its startup). ` +
              `Stop BOS, run \`node tools/migrate/092-speckit-apps.mjs\` from the BOS checkout, and start it again.`,
          );
        }
      },
    },
    {
      // 086: the one MIME resolver reads the host's shared-mime-info database
      // (what `.py` is, which types are kinds of text, what a file with no name
      // is). BOS keeps no table of its own, so a host without it is refused here,
      // naming the package — not typed differently from every other host.
      name: "mime-database",
      run: async () => {
        const { getMimeDatabase } = await import("@/lib/mime/database");
        await getMimeDatabase();
      },
    },
    {
      // Method packs (045): register the built-in spec-kit descriptor BEFORE
      // the first spec-store read. Every Build Studio surface resolves a
      // descriptor, and an unresolved one is refused rather than defaulted
      // (FR-016) — so ordering is load-bearing, not cosmetic.
      // ensureSystemMounts/ensureStoresOnce run lazily on first access
      // (os/vfs.ts), which makes "whoever touches a store first" the real
      // trigger; registering up here means no route can win that race.
      //
      // Asserted rather than left to import side-effects: a descriptor that
      // silently failed to register surfaces as an EMPTY store, which reads
      // as data loss rather than as a boot-order bug.
      // 046 T004: the built-in spec-kit PACK, registered through the same
      // sequence a marketplace pack's install uses — descriptor, agent root,
      // template mount. Extends 045 T006a rather than adding a second hook.
      name: "builtin-method-pack",
      run: async () => {
        const { registerBuiltinPack } = await import("@/lib/specs/method/builtin-pack");
        const { getMethod } = await import("@/lib/specs/method/registry");
        await registerBuiltinPack();
        if (!getMethod("spec-kit")) throw new Error("built-in spec-kit method failed to register");
      },
    },
    {
      // Installed method packs. Without this a pack registers at INSTALL and
      // never again — it works until the first restart, then silently
      // vanishes while its symlink, overlay and marketplace entry all still
      // say installed. Runs after the built-in so spec-kit is always present
      // even if a pack fails, and before the first spec-store read for the
      // same reason the built-in does.
      name: "installed-method-packs",
      after: ["user-marketplaces-layout"],
      run: async () => {
        const { registerInstalledMethodPacks } = await import("@/lib/specs/method/install");
        await registerInstalledMethodPacks();
      },
    },
    {
      // Fold the pre-plugins.json config files into plugins.json (once). It
      // only marks itself done on success, so a failure retries next boot.
      name: "legacy-plugin-config",
      run: async () => {
        const { migrateLegacyPluginConfigs } = await import("@/lib/plugins/legacy-config");
        await migrateLegacyPluginConfigs();
      },
    },
    {
      // Built-in plugins register via their init modules, which call
      // registerPlugin() but NOT initialize() — the next step handles that.
      // Imports are idempotent; the routes import them too.
      // 031-self-healing: the trigger-capture plugin (hard-error +
      // repeated-failure). Its declared scope is BOS-owned chat runs, never a
      // headless one (057 FR-009) — which is what keeps the mechanism from
      // diagnosing its own runs (design ADR-4).
      name: "builtin-plugins",
      run: async () => {
        await import("@/plugins/builtins");
      },
    },
    {
      // Assistant plugins (compaction, memory, …), initialized before the
      // scheduler so their lifecycle hooks (e.g. the memory plugin seeding
      // system jobs) run before the daemon starts ticking. One plugin failing
      // to start does not stop the others; each failure is logged. The same
      // ensurePluginInitialized the Settings toggle uses, so both stay in sync.
      name: "plugin-initialize",
      after: ["builtin-plugins"],
      run: async () => {
        const { initializeActivePlugins } = await import("@/lib/plugins/registry");
        await initializeActivePlugins();
      },
    },
    {
      // Consent for items installed before 057 (Q-1). Nothing could record one
      // then, so without this every marketplace plugin or service the user had
      // (voice engines, BMAD, Terminal) would stop after the upgrade. Before
      // anything loads item code.
      name: "plugin-consent-grandfather",
      after: ["user-marketplaces-layout"],
      run: async () => {
        const { grandfatherInstalledOptIns } = await import("@/system/items/origin-opt-in");
        const recorded = await grandfatherInstalledOptIns();
        if (!recorded.length) return;
        logger().info("boot", "consent recorded for the items installed before item consent existed", { items: recorded.map((r) => r.id) });
        // installed-method-packs ran before this and refused those packs for
        // lack of consent: register them now, through the same entry point.
        if (recorded.some((r) => r.method)) {
          const { registerInstalledMethodPacks } = await import("@/lib/specs/method/install");
          await registerInstalledMethodPacks();
        }
      },
    },
    {
      // BOS plugins are ordinary item facets now (035), discovered through
      // dataDir()/system/<id>/plugin — so they MUST load AFTER the migrations
      // above have put the item symlinks in place. Loading them first (as an
      // earlier revision did) silently loaded nothing on the boot that
      // migrated. One plugin failing does not stop the others (the loader
      // logs each failure).
      name: "item-plugins",
      after: ["user-marketplaces-layout"],
      run: async () => {
        const { loadAllPlugins } = await import("@/lib/bos-plugins/loader");
        await loadAllPlugins();
      },
    },
    {
      // Discover installed services and start them in dependency order.
      // Awaited so the chat pipeline never starts before services are ready
      // (NFR-003) — a single service's failure is logged and does NOT block
      // the others or boot itself (CH-007).
      name: "service-registry",
      after: ["user-marketplaces-layout"],
      run: async () => {
        const { serviceRegistry } = await import("@/core/service/ServiceRegistry");
        await serviceRegistry().initialize();
      },
    },
    {
      name: "services",
      after: ["service-registry"],
      run: async () => {
        const { serviceManager } = await import("@/core/service/ServiceManager");
        await serviceManager().startAll();
      },
    },
    {
      // Integrations poll daemon (003-poll-daemon-boot). This used to be
      // started ONLY by `GET /api/integrations` — "lazy-start on first UI
      // load" — so after a restart a connected Gmail account delivered NO
      // events until somebody opened Settings → Integrations (GitLab #56).
      //
      // Election-gated for the same reason startDaemon() above is: every
      // server process runs this hook, and the poll daemon's per-process
      // eligibility map plus its non-atomic `lastSync` read-then-write mean
      // two booting processes would poll the same window and emit the same
      // email event twice. It competes for its OWN container-wide lock
      // (integrations-poll.lock, not the job engine's daemon.lock) and only
      // the winner ticks.
      name: "integrations-poll",
      run: async () => {
        const { ensureSchedulerStarted } = await import("@/lib/integrations/scheduler/daemon");
        ensureSchedulerStarted();
      },
    },
    {
      // Event & notification kernel (034-event-notification-system): migrate
      // the legacy notifications inbox BEFORE the kernel starts serving, so
      // the first dispatch cycle already sees migrated events (R6), then start
      // the kernel (loads the store, rebuilds/repairs the index, re-dispatches
      // any un-acked events — FR-005a).
      name: "legacy-notifications-migration",
      run: async () => {
        const { migrateIntegrationsToEvents } = await import("@/lib/events/migrate-integrations");
        await migrateIntegrationsToEvents();
      },
    },
    {
      name: "event-kernel",
      run: async () => {
        const { startEventKernel } = await import("@/lib/events/kernel");
        await startEventKernel();
      },
    },
    {
      // GitLab issue triage (002-gitlab-integration). A core headless
      // handler, so it must come after the kernel is up. Registration is what
      // makes the handler appear in the Event Viewer's Configuration list at
      // all, so it happens on every boot regardless of whether the webhook is
      // enabled — a user who has disabled the handler keeps that state (the
      // registration deliberately omits `enabled`).
      name: "gitlab-triage-handler",
      after: ["event-kernel"],
      run: async () => {
        const { registerGitLabTriageHandler } = await import("@/lib/integrations/services/gitlab/triage/handler");
        await registerGitLabTriageHandler();
      },
    },
    {
      // Git conflict-resolution sessions (035, FR-024). Must run AFTER the
      // event kernel: the sweep re-emits com.bos.gitops.conflict.escalated for every
      // session that survived the restart, which is what re-opens the Build Studio
      // conflict pane. (It also needed the UI handlers registered; 086 derives those
      // from the installed apps per request, so there is nothing to wait for.) A
      // `working` session's agent run died with the previous process and is
      // re-launched here; an `awaiting-user` one is restored and left parked.
      name: "conflict-session-recovery",
      after: ["event-kernel"],
      run: async () => {
        const { recoverSessions } = await import("@/lib/gitops/sessions/recover");
        await recoverSessions();
      },
    },
    {
      // Self-healing mechanism (031-self-healing). Ordered AFTER the event
      // kernel (the spine is a 034 core headless handler) and BEFORE the
      // scheduler step: the scheduled Diagnostician is a system job whose
      // handler must be registered before the daemon's first tick.
      name: "self-heal-spine",
      after: ["event-kernel"],
      run: async () => {
        const { registerSelfHealSpine } = await import("@/lib/self-heal/spine-handler");
        await registerSelfHealSpine();
      },
    },
    {
      name: "self-heal-diagnostician-job",
      after: ["self-heal-spine"],
      run: async () => {
        const { ensureScheduledDiagnosticianJob } = await import("@/lib/self-heal/diagnostician");
        await ensureScheduledDiagnosticianJob();
      },
    },
    {
      // The reconcile MUST be single-owner: every server process runs this
      // hook, and the Supervisor keeps a BASE plus (while previewing) a
      // PREVIEW alive — two processes both re-deriving "this preview is
      // ready" would emit `fix_ready` twice for the same case (design R9). The
      // scheduler's container-wide lock mechanism (scheduler/lock.ts) is the
      // existing election, so the reconcile takes a lock of its own name
      // through it rather than inventing a second one. It needs no running
      // daemon.
      name: "self-heal-reconcile",
      after: ["self-heal-spine"],
      run: async () => {
        const { acquireLock, releaseLock } = await import("@/lib/scheduler/lock");
        const handle = await acquireLock("self-heal-reconcile", { label: process.env.BOS_VERSION_LABEL });
        if (!handle) return;
        try {
          const { reconcileInFlightCases } = await import("@/lib/self-heal/intake");
          const summary = await reconcileInFlightCases();
          if (summary.fixReadyEmitted.length || summary.failed.length || summary.abandoned.length || summary.requeued.length) {
            logger().info("boot", "self-heal reconcile", { summary });
          }
        } finally {
          await releaseLock(handle);
        }
      },
    },
    {
      // Scheduler daemon (042-scheduler-daemon-lock). EVERY server process
      // runs this hook — the Supervisor keeps a BASE and (while previewing a
      // feature branch) a PREVIEW alive, and `next dev` adds more — so before
      // the fix each one started its own ticking daemon over the same jobs and
      // a single due job fired N times (N concurrent "Daily Review" runs).
      // startDaemon() is now election-gated: it competes for the
      // container-wide daemon lock under <canonical data>/scheduler/daemon.lock
      // and only the winner ticks; losers keep polling so a crashed owner is
      // taken over. Deliberately kept inside startDaemon() rather than
      // open-coded here, so every entry point into the engine (routes, tests)
      // gets the same guarantee.
      //
      // LAST, after every step that registers a job handler: the daemon ticks
      // the moment it wins the election, and a job that is already overdue
      // (any job, on the first boot after a redeploy) is dispatched on that
      // tick. Started earlier, the Diagnostician's ref — registered by
      // self-heal-diagnostician-job — was not there yet: "No internal handler
      // registered for ref "self-heal.diagnostician"", or, before anything
      // installed the `internal` dispatcher, an auto-paused job
      // (tests/boot/scheduler-ticks-after-registration.test.ts). A step that
      // registers a handler goes ABOVE this one.
      name: "scheduler",
      run: async () => {
        const { startDaemon } = await import("@/lib/scheduler/daemon");
        startDaemon();
      },
    },
];
}
