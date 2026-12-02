import { test, expect } from "./fixtures";
import type { Page } from "@playwright/test";

// E2E coverage for 034-event-notification-system (FR-030). Runs against the
// real dev server's real event store (same convention as e2e/global-setup.ts
// — "until BOS supports a separate data dir, e2e runs against the app's real
// data dir; the suite is written to be non-destructive").
//
// Self-cleaning (FR-030): every test unregisters any handler and clears any
// association it created. Events themselves have NO delete/purge API by
// design (FR-002/the spec's "indefinite retention, never auto-pruned") — the
// achievable, spec-compliant cleanup for an event is marking it READ so it
// never lingers as unread noise in the bell/inbox; tests do this either as
// part of their own flow (clicking marks read) or explicitly in `finally`.
// All test event types are namespaced under a per-run-unique
// `com.bos.e2e-test.*` / `com.bos.e2e-<n>.*` root so runs never collide.

function uniqueSuffix(): string {
  return `${test.info().workerIndex}-${test.info().repeatEachIndex}-${Math.random().toString(36).slice(2, 8)}`;
}

async function emitTestEvent(page: Page, type: string, summary: string) {
  const res = await page.request.post("/api/events", {
    data: { type, payload: { summary }, source: { appId: "e2e-test", name: "E2E Test" } },
  });
  expect(res.ok()).toBeTruthy();
  return res.json() as Promise<{ id: string; sequence: number }>;
}

async function markRead(page: Page, eventId: string) {
  await page.request.post(`/api/events/${encodeURIComponent(eventId)}/read`).catch(() => {});
}

async function unregisterHandler(page: Page, handlerId: string, ownerId: string) {
  await page.request.post("/api/events/unregister", { data: { handlerId, ownerId } }).catch(() => {});
}

/** Clear the user's event associations (086) — a test that sets one must not leave it behind. */
async function clearEventAssociations(page: Page) {
  await page.request.patch("/api/config", { data: { namespace: "app-associations", values: { events: {} } } });
}

async function openEventViewer(page: Page) {
  await page.getByTitle(/event/i).first().click();
  await expect(page.getByTestId("event-viewer")).toBeVisible();
}

test.describe("Event & Notification System (034)", () => {
  // One at a time: the bell test's "Mark all as read" is GLOBAL, and run beside
  // the others it marked their events read mid-test — a row they were about to
  // click left the unread list under them.
  test.describe.configure({ mode: "serial" });

  test("US1: emitting an event shows it unread with correct metadata; clicking marks it read and moves it to historical", async ({ page }) => {
    const type = `com.bos.e2e-test.viewed-${uniqueSuffix()}`;
    const emitted = await emitTestEvent(page, type, `E2E viewer test ${uniqueSuffix()}`);
    try {
      await openEventViewer(page);

      const row = page.getByTestId(`event-row-${emitted.id}`);
      await expect(row).toBeVisible();
      await expect(row).toContainText(type);
      await expect(row).toContainText(`seq ${emitted.sequence}`);
      await expect(row).toContainText("processed"); // no headless handlers registered for this type → immediate

      await row.click();
      // Nothing is set for this type (086) → the detail view opens inside the
      // viewer and says why, and the row leaves the unread list.
      await expect(page.getByTestId("event-detail")).toBeVisible();
      await expect(page.getByTestId("event-detail")).toContainText(type);
      await expect(page.getByTestId("event-detail")).toContainText("Opened here because nothing is set for");

      await page.getByRole("button", { name: "Back to events" }).click();
      await expect(page.getByTestId(`event-row-${emitted.id}`)).toBeHidden();

      await page.getByText("Show historical").click();
      await expect(page.getByTestId(`event-row-${emitted.id}`)).toBeVisible();
    } finally {
      await markRead(page, emitted.id);
    }
  });

  test("US1: bell count reflects unread state and 'Mark all as read' clears it", async ({ page }) => {
    // The count is GLOBAL and other specs emit events while this one runs, so
    // nothing here assumes this test's event is the only one: it is counted
    // while unread, and "Mark all as read" answers with what is left unread at
    // that instant — none, whatever else had piled up (40, in a full run).
    const type = `com.bos.e2e-test.bell-${uniqueSuffix()}`;
    const emitted = await emitTestEvent(page, type, "E2E bell test");
    try {
      const own = async () => ((await page.request.get(`/api/events/${emitted.id}`).then((r) => r.json())) as { read?: string }).read;
      expect(await own()).toBe("unread");
      expect((await page.request.get("/api/events/count").then((r) => r.json())).unreadTotal).toBeGreaterThanOrEqual(1);

      await openEventViewer(page);
      const answered = page.waitForResponse((r) => r.url().includes("/api/events/read?all=1") && r.request().method() === "POST");
      await page.getByTestId("mark-all-read").click();
      const result = (await (await answered).json()) as { marked: number; unreadTotal: number };
      expect(result.marked).toBeGreaterThanOrEqual(1);
      expect(result.unreadTotal).toBe(0);
      expect(await own()).toBe("read");
    } finally {
      await markRead(page, emitted.id);
    }
  });

  // A request the viewer could not make says so, with the server's reason —
  // it used to read a refused list as an empty one ("no events") and ignore a
  // refused "Mark all as read" outright (found triaging the suite for 058).
  const refuse = (message: string) => ({ status: 500, contentType: "application/json", body: JSON.stringify({ error: message }) });

  test("a list the viewer cannot load is an error with its cause, not an empty list", async ({ page }) => {
    await page.route("**/api/events?read=unread*", (route) => route.fulfill(refuse("the event store is unreadable")));
    await openEventViewer(page);
    await expect(page.getByTestId("event-viewer-error")).toContainText("the event store is unreadable");
    await expect(page.getByTestId("events-empty")).toHaveCount(0);
  });

  test("a refused 'Mark all as read' says so", async ({ page }) => {
    await openEventViewer(page);
    await page.route("**/api/events/read?all=1", (route) => route.fulfill(refuse("read state is locked")));
    await page.getByTestId("mark-all-read").click();
    await expect(page.getByTestId("event-viewer-error")).toContainText("read state is locked");
  });

  test("US3: a headless handler acknowledging transitions the event to processed", async ({ page }) => {
    const ownerId = `e2e-core-${uniqueSuffix()}`;
    const type = `com.bos.${ownerId}.thing.happened`;
    const handlerId = `handler-${uniqueSuffix()}`;
    await page.request.post("/api/events/register", {
      data: { handlerId, eventType: type, mode: "headless", ownerId, displayName: "E2E Core Handler", declaredBy: "core" },
    });
    const emitted = await emitTestEvent(page, type, "E2E headless test");
    try {
      // Ack directly (as a handler would) — settleAck always wins over a
      // concurrent internal retry loop when no callId is supplied (there is
      // no real worker behind this synthetic handler, so it would otherwise
      // fail with "no core executor registered").
      await page.request.post(`/api/events/${encodeURIComponent(emitted.id)}/ack`, {
        data: { handlerId, callerId: ownerId, result: { ok: true } },
      });

      await openEventViewer(page);

      const row = page.getByTestId(`event-row-${emitted.id}`);
      await expect(row).toBeVisible();
      await expect(row).toContainText("processed");

      await row.click();
      await expect(page.getByTestId("event-detail")).toContainText(handlerId);
    } finally {
      await markRead(page, emitted.id);
      await unregisterHandler(page, handlerId, ownerId);
    }
  });

  // 086: opening an event is an association, like opening a file. With none set, a
  // click shows the event's own detail view — which lists every app that can handle
  // it (the built-in Assistant handles all of them) — and nothing launches.
  test("US5: clicking an event with no association opens its detail view, listing the apps that can handle it", async ({ page }) => {
    const type = `com.bos.e2e-open-${uniqueSuffix()}.thing`;
    const emitted = await emitTestEvent(page, type, "E2E open test");
    try {
      await openEventViewer(page);
      await page.getByTestId(`event-row-${emitted.id}`).click();

      await expect(page.getByTestId("event-detail")).toBeVisible();
      await expect(page.getByTestId("event-opened-here")).toContainText(type);
      await expect(page.getByTestId("event-open-with-list").locator('[data-testid="event-open-with-row"][data-app="chat"]')).toBeVisible();
      // Marked read as part of the click flow.
      await expect
        .poll(async () => (await page.request.get(`/api/events/${encodeURIComponent(emitted.id)}`).then((r) => r.json())).read)
        .toBe("read");
    } finally {
      await markRead(page, emitted.id);
    }
  });

  test("US6: right-click lists every app that can handle the event, and Open names what it will do", async ({ page }) => {
    const type = `com.bos.e2e-menu-${uniqueSuffix()}.thing`;
    const emitted = await emitTestEvent(page, type, "E2E menu test");
    try {
      await openEventViewer(page);
      await page.getByTestId(`event-row-${emitted.id}`).click({ button: "right" });

      const menu = page.getByTestId("event-context-menu");
      await expect(menu).toBeVisible();
      await expect(menu.getByTestId("event-menu-open-app")).toHaveText("Event Viewer");
      await expect(menu.locator('[data-testid="event-open-with"][data-app="chat"]')).toContainText("Ask the assistant about this event");
      // Mark read works from the menu, and picking nothing changed nothing.
      await menu.getByTestId("event-menu-mark-read").click();
      await expect
        .poll(async () => (await page.request.get(`/api/events/${encodeURIComponent(emitted.id)}`).then((r) => r.json())).read)
        .toBe("read");
    } finally {
      await markRead(page, emitted.id);
    }
  });

  test("US6b: Settings → Associations → Events lists the type, and a choice made there is what Open uses", async ({ page }) => {
    const type = `com.bos.e2e-assoc-${uniqueSuffix()}.thing`;
    const emitted = await emitTestEvent(page, type, "E2E association test");
    try {
      await page.getByTestId("dock-settings").click();
      await page.getByRole("button", { name: "Associations", exact: true }).click();
      await page.getByTestId("associations-section-events").click();
      // Seen, declared by no one: listed, marked undeclared.
      const row = page.getByTestId(`event-row-assoc-${type}`);
      await expect(row).toBeVisible();
      await expect(row).toContainText("undeclared");
      await page.getByTestId(`event-assoc-${type}`).selectOption("chat");

      await expect
        .poll(async () => (await page.request.get("/api/associations/events").then((r) => r.json())).associations[type])
        .toBe("chat");
      await expect(row).toContainText("own association");
    } finally {
      await clearEventAssociations(page);
      await markRead(page, emitted.id);
    }
  });

  test("US7: Processing tab lists handlers; disabling a headless handler stops it from blocking completion", async ({ page }) => {
    const ownerId = `e2e-core-${uniqueSuffix()}`;
    const type = `com.bos.${ownerId}.configurable.thing`;
    const handlerId = `handler-${uniqueSuffix()}`;
    await page.request.post("/api/events/register", {
      data: { handlerId, eventType: type, mode: "headless", ownerId, displayName: "E2E Configurable Handler", declaredBy: "core" },
    });
    try {
      await openEventViewer(page);
      await page.getByTestId("tab-processing").click();
      await expect(page.getByTestId(`config-group-${type}`)).toBeVisible();
      // The UI-handler half moved to Settings → Associations; a link says so.
      await expect(page.getByTestId("processing-settings-link")).toBeVisible();

      const toggle = page.getByTestId(`toggle-${handlerId}`);
      await toggle.click(); // disable

      await expect
        .poll(async () => {
          const groups = await page.request.get("/api/events/handlers").then((r) => r.json());
          return groups[type]?.headless?.find((h: { handlerId: string }) => h.handlerId === handlerId)?.enabled;
        })
        .toBe(false);

      // A disabled handler is not active — a new event of this type must be
      // immediately processed, not stuck pending on the disabled handler.
      const emitted = await emitTestEvent(page, type, "E2E disabled-handler test");
      try {
        const full = await page.request.get(`/api/events/${encodeURIComponent(emitted.id)}`).then((r) => r.json());
        expect(full.processing).toBe("processed");
      } finally {
        await markRead(page, emitted.id);
      }

      await toggle.click(); // re-enable
      await expect
        .poll(async () => {
          const groups = await page.request.get("/api/events/handlers").then((r) => r.json());
          return groups[type]?.headless?.find((h: { handlerId: string }) => h.handlerId === handlerId)?.enabled;
        })
        .toBe(true);
    } finally {
      await unregisterHandler(page, handlerId, ownerId);
    }
  });
});
