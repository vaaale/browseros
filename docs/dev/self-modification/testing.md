# Self-modification: testing & verification

Spec: `specs/008-self-testing/spec.md`.

BOS ships an **end‑to‑end** suite so a self‑modification can be verified before it's
trusted.

---

## Playwright e2e (`playwright.config.ts`, `e2e/`)

- `testDir: ./e2e`, `globalSetup: ./e2e/global-setup.ts`, `fullyParallel`, HTML +
  list reporters, traces on first retry, screenshots/video on failure.
- **Browser:** the `chromium` project runs with `channel: "chrome"` (system Chrome),
  since the bundled Chromium isn't downloaded in every environment.
- **Server:** `webServer` runs `npm run dev` at `BASE_URL`
  (`BOS_E2E_BASE_URL` or `http://localhost:3000`) with **`reuseExistingServer:
  true`** — a dev server already on :3000 is reused, else Playwright starts one.

Run: `npm run test:e2e`.

### An installed item's e2e runs inside the item

An item's content lives in the item, so its tests must run from the item under
the item's **own** `playwright.config.ts` — running them from BOS's cwd would
execute BOS's suite and report that as the item's result (046 FR-014).

`buildstudio_run_tests` (`POST /api/specs/run-tests`) used to simply refuse for
an item store, which left an agent that genuinely needed to run an item's e2e
with no supported path. What it did instead is why this section exists: it wrote
a Playwright config into **BOS's live checkout**, pointed `testDir` at the item,
and ran it by hand — and that untracked file blocked the next promote.
`playwright.wfitem.config.ts`, tracked at the repo root, is the same
improvisation from an earlier occasion.

It now runs them in place. `src/lib/specs/test-target.ts` resolves where a
unit's tests live:

| Store kind | Spec file | Config | cwd |
|---|---|---|---|
| repo-rooted (`testRoot: "repo"`) | `e2e/<feature-id>.spec.ts` in BOS's checkout | BOS's `playwright.config.ts` | BOS |
| **item** (`owner: "item"`) | `e2e/<item-id>.spec.ts` **inside the item** | the item's own `playwright.config.ts` | the item dir |

An item's unit id is the **item's own id**, not a trailing feature folder: an
app's e2e is the app's own (`items/<id>/e2e/<id>.spec.ts`), whichever of its
features asks — an app of features (`item-<id>/<NNN-slug>`, 092) runs the same
suite as an app that is one spec (`item-<id>`).

If the item has e2e specs but no config beside them, the tool says so and points
at this layout. It does **not** generate one into BOS's checkout: that is the
exact move being retired, and a generated config would run from the wrong
directory anyway. Set the item config's `baseURL` from `BOS_PREVIEW_URL`
pointing at the **Supervisor's** origin — `httpPath`
(`/__supervisor/services/<id>/`) is only routed there, never on a Next port.

### Current specs

| Spec | Guards |
|---|---|
| `desktop.spec.ts` | desktop renders; **no hydration mismatch** (the SSR/CSR baseline) |
| `no-uncommanded-run.spec.ts` | reopening a chat never resumes an in‑flight turn (`trimToSettledTail`) |
| `card-collapse.spec.ts` | event cards auto‑collapse (timers live outside React) |
| _(removed)_ `app-candidate.spec.ts`, `app-candidate-live.spec.ts` | Covered the retired GitFS app candidate; a marketplace's preview/promote/discard is now part of the feature-branch coupling tests |
| `app-project-live.spec.ts` | project‑app build + serve |

Treat these as **regression baselines** — when you change the shell, chat
streaming, or the app‑candidate flow, keep them green and add a spec for new
behavior.

---

## Verification expectations for the developer agent

- After a code change: `npx tsc --noEmit` and `npm run lint`; for behavior changes,
  add/extend an e2e spec and run `npm run test:e2e`.

---

## Spec gap: the Supervisor verify stage

`testing.md` envisions the Supervisor running a **Playwright verify stage** on a
candidate (states `testing` → `verified` | `tests-failed`, with a captured report
surfaced in the Versions UI). Today the Supervisor health‑gates a candidate only
(`building` → `ready` | `failed`); it does **not** run e2e as a gated stage, and the
`tests-failed` state referenced by the UI is never produced. The e2e suite exists
and is run **manually / by the agent**, not auto‑run on promote. See the
Candidate Verification owner spec.
