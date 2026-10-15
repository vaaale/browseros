import { test, expect } from "./fixtures";
import type { Page } from "@playwright/test";
import type { LogRecord } from "../src/lib/logging/models/log-models";

// E2E coverage for 039-log-viewer-card — the shared, expandable LogRecordCard
// used as the in-place detail of a log row in BOTH the toolbar's RecentLogPopover
// and Settings → Logs.
//
// The defect this feature fixes: the toolbar rendered a one-line summary and
// nothing else, so a record's err.stack — the main debugging signal — could only
// be reached by right-click → Copy and pasting elsewhere. Settings had an inline
// body, but a second, divergent one.
//
//   npx playwright test e2e/039-log-viewer-card.spec.ts
//
// Records are seeded through the real ingestion path (POST /api/logs) under a
// per-run-unique component, so the assertions never collide with whatever the
// running BOS logs about itself. The toolbar's VersionControls renders nothing
// without a Supervisor (`if (!branches || !state) return null`), so the two
// /__supervisor/* reads it polls are stubbed per-page — that is the only thing
// standing between the test and the real component.

const UNIQ = () => `${test.info().workerIndex}-${Math.random().toString(36).slice(2, 8)}`;

const LONG_STACK = [
  "Error: Command failed: npm run build",
  ...Array.from({ length: 40 }, (_, i) => `    at frame${i} (/worktrees/bos/src/file${i}.ts:${i + 1}:9)`),
  "    at FINAL_STACK_FRAME (/worktrees/bos/src/last.ts:999:1)",
].join("\n");

function errorRecord(component: string, ts: number): LogRecord {
  return {
    ts,
    level: "error",
    stream: "supervisor",
    component,
    conversation: `conv-${component}`,
    sessionId: `sess-${component}`,
    versionLabel: "preview-039",
    branch: "bos/testfixture-log-card",
    buildLog: `logs/builds/${component}-${ts}.log`,
    msg: `preview build failed for ${component} — ${"long message ".repeat(20)}end-of-message`,
    data: { exitCode: 1, stage: "typecheck", durationMs: 14822, touched: ["VersionControls.tsx"] },
    err: { message: `Command failed for ${component}`, stack: LONG_STACK },
  };
}

// A record deliberately carrying NOTHING optional — the omission rule (FR-006).
function bareRecord(component: string, ts: number): LogRecord {
  return { ts, level: "info", stream: "frontend", component, msg: `bare record for ${component}` };
}

// `data` is often already text (a captured build log). It must render as that
// text, not as an escaped, quoted JSON string (design D4).
const RAW_DATA_TEXT = "npm ERR! code ELIFECYCLE\nnpm ERR! errno 1";
function stringDataRecord(component: string, ts: number): LogRecord {
  return { ts, level: "warn", stream: "backend", component, msg: `string data for ${component}`, data: RAW_DATA_TEXT };
}

async function seed(page: Page, records: LogRecord[]) {
  const res = await page.request.post("/api/logs", { data: { records } });
  expect(res.ok()).toBeTruthy();
}

// VersionControls returns null until both Supervisor reads resolve; stub them so
// the topbar Log button (and its popover) exists in a plain dev server.
async function stubSupervisor(page: Page) {
  await page.route("**/__supervisor/branches", (route) =>
    route.fulfill({ json: { branches: ["claude"], base: "claude" } }),
  );
  await page.route("**/__supervisor/state", (route) =>
    route.fulfill({ json: { base: null, previews: [], serving: { role: "base" } } }),
  );
}

async function openToolbarLog(page: Page) {
  // Located by title, not by accessible name: the button's name gains the error
  // count ("Log 3") as soon as the 15-minute error-badge poll lands, so an exact
  // name match is a race against the seeded error records.
  const logButton = page.getByTitle(/recent log/i);
  await expect(logButton).toBeVisible({ timeout: 15_000 });
  await logButton.click();
  await expect(page.getByTestId("recent-log-popover")).toBeVisible();
}

async function openSettingsLogs(page: Page) {
  await page.getByTestId("dock-settings").click();
  const win = page.getByTestId("window-settings");
  await expect(win).toBeVisible();
  await win.getByRole("button", { name: "Logs", exact: true }).click();
  await expect(win.getByTestId("settings-log-row").first()).toBeVisible({ timeout: 15_000 });
  return win;
}

function toolbarRow(page: Page, component: string) {
  return page.getByTestId("recent-log-popover").getByTestId("log-row").filter({ hasText: component });
}

test.describe("039 — shared expandable log record card", () => {
  // An expanded card (a 200px stack + a 160px data pane) pushes the card's
  // footer button below Playwright's default 720p viewport, where a click is
  // unactionable however much the list is scrolled. Give the run a desktop-sized
  // window rather than force-clicking.
  test.use({ viewport: { width: 1600, height: 1000 } });

  test("US1: a toolbar row expands in place into the full record, including the complete err.stack", async ({ page }) => {
    const component = `e2e-039-us1-${UNIQ()}`;
    const rec = errorRecord(component, Date.now());
    await stubSupervisor(page);
    await seed(page, [rec]);
    await page.reload();
    await openToolbarLog(page);

    const row = toolbarRow(page, component);
    await expect(row).toHaveCount(1);

    // The summary line is preserved exactly as it was: time, level, component, msg.
    const summary = row.locator("summary");
    await expect(summary).toContainText(component);
    await expect(summary).toContainText("error");

    // Closed: the card is not shown (a closed <details> keeps its children in
    // the DOM, so this is a visibility assertion, not a count).
    await expect(row.getByTestId("log-record-card")).toBeHidden();

    await summary.click();

    const card = row.getByTestId("log-record-card");
    await expect(card).toBeVisible();

    // FR-002: the full message, not truncated.
    await expect(card.getByTestId("log-card-msg")).toHaveText(rec.msg);

    // FR-003: err.message AND the FULL stack — first and last frame both present
    // — in a scrollable, height-capped monospace <pre>.
    await expect(card.getByTestId("log-card-err-message")).toHaveText(rec.err!.message);
    const stack = card.getByTestId("log-card-err-stack");
    await expect(stack).toContainText("Error: Command failed: npm run build");
    await expect(stack).toContainText("at frame0 (");
    await expect(stack).toContainText("FINAL_STACK_FRAME");
    const stackBox = await stack.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { tag: el.tagName, overflowY: cs.overflowY, maxHeight: cs.maxHeight, scrollable: el.scrollHeight > el.clientHeight + 1 };
    });
    expect(stackBox.tag).toBe("PRE");
    expect(["auto", "scroll"]).toContain(stackBox.overflowY);
    expect(stackBox.maxHeight).not.toBe("none");
    expect(stackBox.scrollable).toBe(true);

    // FR-004/FR-005: pretty-printed data (capped + scrollable) and the identity fields.
    const data = card.getByTestId("log-card-data");
    await expect(data).toContainText(`"exitCode": 1`);
    const dataBox = await data.evaluate((el) => ({ overflowY: getComputedStyle(el).overflowY, maxHeight: getComputedStyle(el).maxHeight }));
    expect(["auto", "scroll"]).toContain(dataBox.overflowY);
    expect(dataBox.maxHeight).not.toBe("none");
    await expect(card).toContainText(rec.branch!);
    await expect(card).toContainText(rec.versionLabel!);
    await expect(card).toContainText(rec.sessionId!);
    await expect(card).toContainText(rec.conversation!);
    await expect(card).toContainText(rec.buildLog!);
    await expect(card).toContainText(rec.stream);

    // FR-015: right-click → Copy still works on the summary.
    await summary.click({ button: "right" });
    await expect(page.getByRole("button", { name: "Copy", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
  });

  test("US1/FR-006: a record with no optional fields renders no Error/Data/Build-log sections", async ({ page }) => {
    const component = `e2e-039-bare-${UNIQ()}`;
    await stubSupervisor(page);
    const stringComponent = `e2e-039-str-${UNIQ()}`;
    await seed(page, [bareRecord(component, Date.now()), stringDataRecord(stringComponent, Date.now() - 1)]);
    await page.reload();
    await openToolbarLog(page);

    const row = toolbarRow(page, component);
    await row.locator("summary").click();
    const card = row.getByTestId("log-record-card");
    await expect(card).toBeVisible();

    await expect(card.getByTestId("log-card-err-message")).toHaveCount(0);
    await expect(card.getByTestId("log-card-err-stack")).toHaveCount(0);
    await expect(card.getByTestId("log-card-data")).toHaveCount(0);
    await expect(card.getByTestId("log-card-buildLog")).toHaveCount(0);
    await expect(card.getByTestId("log-card-branch")).toHaveCount(0);
    await expect(card.getByTestId("log-card-conversation")).toHaveCount(0);
    await expect(card).not.toContainText("null");
    await expect(card).not.toContainText("undefined");

    // …while a record whose `data` IS a string shows that string verbatim.
    const strRow = toolbarRow(page, stringComponent);
    await strRow.locator("summary").click();
    await expect(strRow.getByTestId("log-card-data")).toHaveText(RAW_DATA_TEXT);
  });

  test("US2: several rows are open at once and toggle independently", async ({ page }) => {
    const u = UNIQ();
    const a = `e2e-039-a-${u}`;
    const b = `e2e-039-b-${u}`;
    const now = Date.now();
    await stubSupervisor(page);
    await seed(page, [errorRecord(a, now - 2000), errorRecord(b, now - 1000)]);
    await page.reload();
    await openToolbarLog(page);

    const rowA = toolbarRow(page, a);
    const rowB = toolbarRow(page, b);
    await rowA.locator("summary").click();
    await rowB.locator("summary").click();

    // Both open simultaneously — nothing closed anything else.
    await expect(rowA.getByTestId("log-record-card")).toBeVisible();
    await expect(rowB.getByTestId("log-record-card")).toBeVisible();

    // Toggling A closed leaves B open.
    await rowA.locator("summary").click();
    await expect(rowA.getByTestId("log-record-card")).toBeHidden();
    await expect(rowB.getByTestId("log-record-card")).toBeVisible();
  });

  test("US4: an open card survives the 4 s poll and a re-sort that puts a new record above it", async ({ page }) => {
    const u = UNIQ();
    const component = `e2e-039-keep-${u}`;
    const newer = `e2e-039-newer-${u}`;
    await stubSupervisor(page);
    await seed(page, [errorRecord(component, Date.now() - 5000)]);
    await page.reload();
    await openToolbarLog(page);

    const row = toolbarRow(page, component);
    await row.locator("summary").click();
    await expect(row.getByTestId("log-record-card")).toBeVisible();

    // A newer record lands and the list re-sorts it above the open row.
    await seed(page, [errorRecord(newer, Date.now() + 1000)]);
    await expect(toolbarRow(page, newer)).toHaveCount(1, { timeout: 15_000 });

    // Wait out a further poll cycle, then assert the card is STILL open and
    // still the card for the SAME record.
    await page.waitForTimeout(5000);
    await expect(toolbarRow(page, newer)).toHaveCount(1);
    const stillOpen = toolbarRow(page, component);
    await expect(stillOpen.getByTestId("log-record-card")).toBeVisible();
    await expect(stillOpen.getByTestId("log-card-err-message")).toHaveText(`Command failed for ${component}`);
    // …and the newer row, which the user never touched, is closed.
    await expect(toolbarRow(page, newer).getByTestId("log-record-card")).toBeHidden();
  });

  test("US5: the card's Copy JSON puts the same pretty JSON on the clipboard as right-click → Copy", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const component = `e2e-039-copy-${UNIQ()}`;
    await stubSupervisor(page);
    await seed(page, [errorRecord(component, Date.now())]);
    await page.reload();
    await openToolbarLog(page);

    const row = toolbarRow(page, component);
    await row.locator("summary").click();
    await row.getByTestId("log-record-card").getByRole("button", { name: "Copy JSON" }).click();
    const fromCard = await page.evaluate(() => navigator.clipboard.readText());

    const parsed = JSON.parse(fromCard) as LogRecord;
    expect(parsed.component).toBe(component);
    expect(parsed.err?.stack).toBe(LONG_STACK);
    expect(fromCard).toBe(JSON.stringify(parsed, null, 2)); // pretty-printed, 2-space

    // The context menu's Copy produces byte-identical output (one shared helper).
    await row.locator("summary").click({ button: "right" });
    await page.getByRole("button", { name: "Copy", exact: true }).click();
    const fromMenu = await page.evaluate(() => navigator.clipboard.readText());
    expect(fromMenu).toBe(fromCard);
  });

  test("US6: a row is focusable and toggles with the keyboard alone, exposing its open state", async ({ page }) => {
    const component = `e2e-039-kbd-${UNIQ()}`;
    await stubSupervisor(page);
    await seed(page, [errorRecord(component, Date.now())]);
    await page.reload();
    await openToolbarLog(page);

    const row = toolbarRow(page, component);
    const summary = row.locator("summary");
    await summary.focus();
    await expect(summary).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(row.getByTestId("log-record-card")).toBeVisible();
    expect(await row.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(true);

    await page.keyboard.press("Enter");
    await expect(row.getByTestId("log-record-card")).toBeHidden();
    expect(await row.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);

    // The chevron rotates when open (FR-013). Tailwind v4 emits the individual
    // `rotate` property, not a `transform` matrix — read what it actually sets.
    // Polled, because the rotation is a 150ms transition — reading it the
    // instant after a toggle catches it mid-flight.
    const chevron = summary.getByTestId("log-row-chevron");
    const rotation = () => chevron.evaluate((el) => getComputedStyle(el).rotate);
    await expect.poll(rotation).toBe("none");
    await page.keyboard.press("Space");
    await expect(row.getByTestId("log-record-card")).toBeVisible();
    await expect.poll(rotation).toBe("90deg");
  });

  test("US3: Settings → Logs renders the SAME card, field-for-field, as the toolbar", async ({ page }) => {
    const component = `e2e-039-us3-${UNIQ()}`;
    const rec = errorRecord(component, Date.now());
    await stubSupervisor(page);
    await seed(page, [rec]);
    await page.reload();

    // Toolbar first.
    await openToolbarLog(page);
    const tRow = toolbarRow(page, component);
    await tRow.locator("summary").click();
    const toolbarCard = await tRow.getByTestId("log-record-card").innerHTML();
    await page.getByRole("button", { name: "Close", exact: true }).click();

    // Then Settings → Logs, narrowed to this record by the component filter.
    const win = await openSettingsLogs(page);
    await win.getByPlaceholder("component…").fill(component);
    await win.getByPlaceholder("component…").press("Enter");

    const sRow = win.getByTestId("settings-log-row").filter({ hasText: component });
    await expect(sRow).toHaveCount(1);
    // Settings keeps its own summary (with `truncate`) — only the body is shared.
    await expect(sRow.locator("summary .truncate")).toHaveCount(1);
    await sRow.locator("summary").click();
    const settingsCard = sRow.getByTestId("log-record-card");
    await expect(settingsCard).toBeVisible();

    // SC-004: one component, identical markup in both surfaces.
    expect(await settingsCard.innerHTML()).toBe(toolbarCard);

    // And no second, divergent detail body survives beside it.
    await expect(sRow.locator("summary + *")).toHaveAttribute("data-testid", "log-record-card");
  });

  test("FR-010: the toolbar list scroll area is 440px tall and the popover keeps its width", async ({ page }) => {
    await stubSupervisor(page);
    await seed(page, [errorRecord(`e2e-039-size-${UNIQ()}`, Date.now())]);
    await page.reload();
    await openToolbarLog(page);

    const popover = page.getByTestId("recent-log-popover");
    const list = page.getByTestId("recent-log-list");
    expect(await list.evaluate((el) => getComputedStyle(el).maxHeight)).toBe("440px");
    expect(await popover.evaluate((el) => getComputedStyle(el).width)).toBe("900px");
  });
});
