import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { test, expect } from "./fixtures";

// 008-files-multiselect-dragdrop — end-to-end coverage for the Files app's
// multi-selection, whole-selection context menu, and drag-and-drop move/copy
// (including across two open Files instances). Each test works in its own
// timestamped scratch folder under /Documents so runs are isolated, and removes
// it afterward.
//
// Mechanics worth noting:
//  - A *second* Files window is opened by double-clicking the Files DESKTOP
//    icon (which calls os-store `launch` and always creates a new instance).
//    The DOCK button instead focuses the existing window, so it cannot open a
//    second one.
//  - The in-app VFS drag is reproduced exactly as the app does it: a
//    DataTransfer carrying the custom `application/x-bos-vfs-paths` MIME (see
//    src/apps/files/dnd.ts), dispatched as `dragover` then `drop` on the target.
//    Playwright cannot synthesize a *native* HTML5 drag, so this drives the same
//    handlers a real drop would — `onDragOver` (which must preventDefault for
//    the drop to fire, PD-1) and `onDrop`. Asserting the VFS change after a
//    dispatch is the proof that `drop` actually fired on that target.
//  - `window.confirm` (batch Delete) blocks the page's main thread, so the
//    dialog must be handled by a persistent `page.on("dialog")` listener
//    registered BEFORE the click (accepting it unblocks the thread); a
//    `waitForEvent`-then-accept after the click deadlocks on the click's
//    post-action stability wait. "Move…" is NOT such a dialog — it opens the
//    in-app breadcrumb folder chooser (`files-folder-picker`), which is driven
//    with ordinary clicks.
//  - The marquee and context menu are portalled to document.body, so they are
//    queried at the page level, not within a window locator.

const VFS_MIME = "application/x-bos-vfs-paths";

test.describe.configure({ timeout: 120_000 });

async function mkdir(request: APIRequestContext, vfsPath: string): Promise<void> {
  const res = await request.post("/api/fs", { data: { op: "mkdir", path: vfsPath } });
  expect(res.ok()).toBeTruthy();
}
async function writeFile(request: APIRequestContext, vfsPath: string, content: string): Promise<void> {
  const res = await request.post("/api/fs", { data: { op: "write", path: vfsPath, content } });
  expect(res.ok()).toBeTruthy();
}
async function removeVfsPath(request: APIRequestContext, vfsPath: string): Promise<void> {
  await request.post("/api/fs", { data: { op: "delete", path: vfsPath } });
}
async function listNames(request: APIRequestContext, vfsPath: string): Promise<string[]> {
  const res = await request.get(`/api/fs?op=list&path=${encodeURIComponent(vfsPath)}`);
  const { entries } = await res.json();
  return entries.map((e: { name: string }) => e.name);
}

// The completion toast (SC-002's count feedback) is transient (auto-hides), so
// poll for its text rather than asserting once.
async function expectToast(page: Page, text: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const t = page.getByTestId("files-toast");
        return (await t.count()) > 0 ? (await t.first().innerText()) : "";
      },
      { timeout: 15_000 },
    )
    .toContain(text);
}

// The VFS is the ground truth for a move/copy/delete; poll until it settles.
async function expectDirNames(request: APIRequestContext, dir: string, expected: string[]): Promise<void> {
  await expect.poll(async () => (await listNames(request, dir)).sort(), { timeout: 15_000 }).toEqual(expected);
}

const desktopFilesIcon = (page: Page): Locator =>
  page.locator('div[class*="left-3"][class*="top-11"]').getByRole("button", { name: "Files" });

// Open a fresh Files window (a new instance) and navigate it to a folder that
// lives directly under /Documents, waiting for the listing to settle.
async function openFilesAt(page: Page, folderName: string): Promise<Locator> {
  const before = await page.getByTestId("window-files").count();
  await desktopFilesIcon(page).dblclick();
  await expect(page.getByTestId("window-files")).toHaveCount(before + 1);
  const win = page.getByTestId("window-files").nth(before);
  await expect(win).toBeVisible();
  await win.getByRole("button", { name: "root" }).click();
  await win.locator('[data-testid="files-entry"][data-name="Documents"]').dblclick();
  await win.locator(`[data-testid="files-entry"][data-name="${folderName}"]`).dblclick();
  // The title updates as the navigation lands; give the async listing a beat to
  // settle so the window is fully showing its folder before we interact.
  await expect(win).toHaveAttribute("aria-label", new RegExp(folderName));
  await page.waitForTimeout(250);
  return win;
}

const row = (win: Locator, name: string) => win.locator(`[data-testid="files-entry"][data-name="${name}"]`);
const selectedRows = (win: Locator) => win.locator('[data-testid="files-entry"][data-selected="true"]');

async function expectSelected(win: Locator, name: string, expected: boolean): Promise<void> {
  const attr = await row(win, name).getAttribute("data-selected");
  await expect(attr, `expected "${name}" selected=${expected}`).toBe(expected ? "true" : null);
}

// Build a DataTransfer handle exactly as the app encodes a VFS drag.
async function vfsDataTransfer(page: Page, paths: string[], sourceCwd: string) {
  return page.evaluateHandle(
    ({ mime, payload }: { mime: string; payload: string }) => {
      const dt = new DataTransfer();
      dt.setData(mime, payload);
      dt.setData("text/plain", payload);
      return dt;
    },
    { mime: VFS_MIME, payload: JSON.stringify({ paths, sourceCwd }) },
  );
}

// Dispatch `dragover` (PD-1: the target must accept the VFS drag) then `drop`.
async function vfsDropTo(page: Page, target: Locator, paths: string[], sourceCwd: string) {
  const dt = await vfsDataTransfer(page, paths, sourceCwd);
  await target.dispatchEvent("dragover", { dataTransfer: dt });
  await target.dispatchEvent("drop", { dataTransfer: dt });
}

test.describe("Files — multi-selection (US1)", () => {
  test("shift-click selects the contiguous range (SC-001)", async ({ page }) => {
    const folderName = `008-range-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    for (let i = 1; i <= 10; i++) await writeFile(page.request, `${dir}/f${String(i).padStart(2, "0")}.txt`, `f${i}`);
    try {
      const win = await openFilesAt(page, folderName);
      const rows = win.locator('[data-testid="files-entry"]');
      await expect(rows).toHaveCount(10);

      await rows.nth(0).click(); // plain click anchors row 0
      await rows.nth(5).click({ modifiers: ["Shift"] }); // range row 0..5 inclusive
      await expect(selectedRows(win)).toHaveCount(6);
      await expect(win.getByTestId("files-selection-chip")).toHaveText("6 selected");
      await expect(rows.nth(6)).not.toHaveAttribute("data-selected", "true");
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("ctrl/cmd+click toggles items without disturbing the rest (FR-014)", async ({ page }) => {
    const folderName = `008-toggle-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    for (const n of ["a", "b", "c"]) await writeFile(page.request, `${dir}/${n}.txt`, n);
    try {
      const win = await openFilesAt(page, folderName);
      await row(win, "a.txt").click();
      await row(win, "c.txt").click({ modifiers: ["Control"] }); // add c
      await expectSelected(win, "a.txt", true);
      await expectSelected(win, "c.txt", true);
      await expectSelected(win, "b.txt", false);

      await row(win, "a.txt").click({ modifiers: ["Control"] }); // remove a
      await expectSelected(win, "a.txt", false);
      await expectSelected(win, "c.txt", true);
      await expect(selectedRows(win)).toHaveCount(1);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("a marquee over empty space selects the rows it crosses (FR-003)", async ({ page }) => {
    const folderName = `008-marquee-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    for (const n of ["m1", "m2", "m3"]) await writeFile(page.request, `${dir}/${n}.txt`, n);
    try {
      const win = await openFilesAt(page, folderName);
      const r1 = await row(win, "m1.txt").boundingBox();
      const r2 = await row(win, "m2.txt").boundingBox();
      const r3 = await row(win, "m3.txt").boundingBox();
      expect(r1 && r2 && r3).toBeTruthy();
      const startX = r1!.x + 8;
      const startY = r3!.y + r3!.height + 14; // empty list space, below the last row
      const endX = r1!.x + 140; // diagonal so the marquee has non-zero width
      const endY = (r1!.y + r1!.height + r2!.y) / 2; // just below row m1 -> crosses m2, m3
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(endX, endY, { steps: 8 });
      await expect(page.getByTestId("files-marquee")).toBeVisible();
      await page.mouse.up();

      await expectSelected(win, "m1.txt", false);
      await expectSelected(win, "m2.txt", true);
      await expectSelected(win, "m3.txt", true);
      await expect(selectedRows(win)).toHaveCount(2);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  // Reproduction for the as-shipped marquee defect (FR-017, Q3=B).
  //
  // The rows used to render full-width, so the ONLY empty list space was the
  // strip below the last row — the test above. Every click-and-drag beside a
  // row landed ON the row (rows are `draggable`) and became a file drag, so a
  // marquee was unreachable in a folder that filled the window. The fix caps
  // each row at ~65% of the list width, leaving a persistent empty band to
  // their right. This test starts the marquee in THAT band.
  //
  // Without the cap on the row in src/apps/files/FileList.tsx, `startX` lands
  // inside the row, `onPointerDown` bails at its `closest("[data-rowsel]")`
  // guard, and files-marquee never appears.
  //
  //   npx playwright test e2e/008-files-multiselect-dragdrop.spec.ts -g "right of the capped rows"
  test("a marquee started in the empty band right of the capped rows selects the rows it crosses (FR-017)", async ({
    page,
  }) => {
    const folderName = `008-marqueeright-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    for (const n of ["w1", "w2", "w3"]) await writeFile(page.request, `${dir}/${n}.txt`, n);
    try {
      const win = await openFilesAt(page, folderName);
      const list = await win.getByTestId("files-list").boundingBox();
      const r1 = await row(win, "w1.txt").boundingBox();
      const r2 = await row(win, "w2.txt").boundingBox();
      const r3 = await row(win, "w3.txt").boundingBox();
      expect(list && r1 && r2 && r3).toBeTruthy();

      // The cap itself: a row must leave a usable empty band to its right.
      expect(r1!.width).toBeLessThan(list!.width * 0.75);
      const bandLeft = r1!.x + r1!.width;
      expect(list!.x + list!.width - bandLeft).toBeGreaterThan(40);

      // Start in the band, level with w3; drag up-left so the rectangle crosses
      // w2 and w3 but stops below w1.
      const startX = bandLeft + 20;
      const startY = r3!.y + r3!.height / 2;
      const endX = r1!.x + 8;
      const endY = r2!.y + r2!.height / 2;
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(endX, endY, { steps: 8 });
      // The proof the gesture became a marquee and not a row drag.
      await expect(page.getByTestId("files-marquee")).toBeVisible();
      await page.mouse.up();

      await expectSelected(win, "w1.txt", false);
      await expectSelected(win, "w2.txt", true);
      await expectSelected(win, "w3.txt", true);
      await expect(selectedRows(win)).toHaveCount(2);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  // SC-007 — the long-name case the width cap (Q3=B) exists for.
  //
  // The marquee tests above use short names, so their rows are narrow whether
  // or not the cap is applied — they cannot tell a capped row from an
  // uncapped one. Here every row carries a name long enough to fill the cap
  // (and truncate inside it), which is exactly the folder where an uncapped
  // row would swallow the whole list width and leave nowhere to start a
  // marquee. The gesture starts to the RIGHT of the rows' maximum extent.
  //
  //   npx playwright test e2e/008-files-multiselect-dragdrop.spec.ts -g "long names"
  test("a marquee starts in the reserved band even when the rows carry long names (SC-007)", async ({ page }) => {
    const folderName = `008-longnames-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    // ~190 chars — comfortably wider than the row cap at any window size this
    // suite runs at, so the name genuinely has to truncate inside the cap.
    const long = (n: number) => `l${n}-${"a-deliberately-very-long-name-segment-".repeat(5)}end.txt`;
    await mkdir(page.request, dir);
    for (const n of [1, 2, 3]) await writeFile(page.request, `${dir}/${long(n)}`, `body ${n}`);
    try {
      const win = await openFilesAt(page, folderName);
      const list = await win.getByTestId("files-list").boundingBox();
      const r1 = await row(win, long(1)).boundingBox();
      const r2 = await row(win, long(2)).boundingBox();
      const r3 = await row(win, long(3)).boundingBox();
      expect(list && r1 && r2 && r3).toBeTruthy();

      // The name really is too long for the row — it is truncated inside the
      // cap rather than widening the row past it.
      const overflows = await row(win, long(1))
        .locator("span")
        .first()
        .evaluate((el) => el.scrollWidth > el.clientWidth);
      expect(overflows).toBeTruthy();

      // …and the cap still leaves a usable empty band to the right of the rows.
      expect(r1!.width).toBeLessThan(list!.width * 0.75);
      const bandLeft = r1!.x + r1!.width;
      expect(list!.x + list!.width - bandLeft).toBeGreaterThan(40);

      // Start beyond the rows' horizontal extent (x > the row max-width),
      // level with row 3, and drag up-left across rows 3 and 2 only.
      const startX = bandLeft + 20;
      const startY = r3!.y + r3!.height / 2;
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(r1!.x + 8, r2!.y + r2!.height / 2, { steps: 8 });
      await expect(page.getByTestId("files-marquee")).toBeVisible();
      await page.mouse.up();

      await expectSelected(win, long(1), false);
      await expectSelected(win, long(2), true);
      await expectSelected(win, long(3), true);
      await expect(selectedRows(win)).toHaveCount(2);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  // A marquee confined to the empty band never touches a row's box, so it must
  // select NOTHING — the horizontal half of the hit test (FR-003). Before the
  // both-axes fix, `marqueeSelect` compared only the vertical spans ("rows are
  // full-width, so horizontal always overlaps" — no longer true under FR-017),
  // and dragging straight down the reserved band selected every row it passed.
  test("a marquee kept inside the empty band selects nothing (FR-003)", async ({ page }) => {
    const folderName = `008-bandonly-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    for (const n of ["n1", "n2", "n3"]) await writeFile(page.request, `${dir}/${n}.txt`, n);
    try {
      const win = await openFilesAt(page, folderName);
      const list = await win.getByTestId("files-list").boundingBox();
      const r1 = await row(win, "n1.txt").boundingBox();
      const r3 = await row(win, "n3.txt").boundingBox();
      expect(list && r1 && r3).toBeTruthy();
      const bandLeft = r1!.x + r1!.width;
      expect(list!.x + list!.width - bandLeft).toBeGreaterThan(40);

      // Straight down the band, from above row 1 to below row 3 — it crosses
      // all three rows vertically and none of them horizontally.
      await page.mouse.move(bandLeft + 12, r1!.y + 2);
      await page.mouse.down();
      await page.mouse.move(bandLeft + 32, r3!.y + r3!.height - 2, { steps: 8 });
      await expect(page.getByTestId("files-marquee")).toBeVisible();
      await page.mouse.up();

      await expect(selectedRows(win)).toHaveCount(0);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  // FR-005 with a REAL keyboard, after a pointer gesture.
  //
  // The list's keydown handler only runs when the list actually has focus. It
  // is `tabIndex={0}`, but the marquee branch of `onPointerDown` calls
  // `preventDefault()`, which suppresses the browser's own focus-on-mousedown —
  // so after a marquee the focus was still wherever it had been, and a real
  // Ctrl/Cmd+A did nothing. The pre-existing select-all tests hid that by
  // calling `.focus()` on the list first; this one deliberately does NOT.
  //
  //   npx playwright test e2e/008-files-multiselect-dragdrop.spec.ts -g "after a marquee"
  test("ctrl/cmd+A works after a marquee with no programmatic focus (FR-005)", async ({ page }) => {
    const folderName = `008-selectall-after-marquee-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    for (const n of ["k1", "k2", "k3", "k4"]) await writeFile(page.request, `${dir}/${n}.txt`, n);
    try {
      const win = await openFilesAt(page, folderName);
      const r1 = await row(win, "k1.txt").boundingBox();
      const r3 = await row(win, "k3.txt").boundingBox();
      const r4 = await row(win, "k4.txt").boundingBox();
      expect(r1 && r3 && r4).toBeTruthy();

      // Marquee from the band right of the rows, up-left across k3 and k4.
      const bandLeft = r1!.x + r1!.width;
      await page.mouse.move(bandLeft + 20, r4!.y + r4!.height / 2);
      await page.mouse.down();
      await page.mouse.move(r1!.x + 8, r3!.y + r3!.height / 2, { steps: 8 });
      await page.mouse.up();
      await expect(selectedRows(win)).toHaveCount(2);

      // No .focus() call anywhere — the pointer gesture must have left the list
      // focused for this to reach its keydown handler.
      await page.keyboard.press("Control+a");
      await expect(selectedRows(win)).toHaveCount(4);
      await expect(win.getByTestId("files-selection-chip")).toHaveText("4 selected");
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("ctrl/cmd+A selects all items in the folder (FR-005)", async ({ page }) => {
    const folderName = `008-selectall-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    for (let i = 1; i <= 7; i++) await writeFile(page.request, `${dir}/f${i}.txt`, `f${i}`);
    try {
      const win = await openFilesAt(page, folderName);
      await win.getByTestId("files-list").focus();
      await page.keyboard.press("Control+a");
      await expect(selectedRows(win)).toHaveCount(7);
      await expect(win.getByTestId("files-selection-chip")).toHaveText("7 selected");
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("a plain click clears the prior multi-selection (FR-004)", async ({ page }) => {
    const folderName = `008-clear-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    for (const n of ["a", "b", "c", "d"]) await writeFile(page.request, `${dir}/${n}.txt`, n);
    try {
      const win = await openFilesAt(page, folderName);
      await win.getByTestId("files-list").focus();
      await page.keyboard.press("Control+a");
      await expect(selectedRows(win)).toHaveCount(4);
      await row(win, "b.txt").click(); // plain click -> only b
      await expectSelected(win, "b.txt", true);
      await expectSelected(win, "a.txt", false);
      await expect(selectedRows(win)).toHaveCount(1);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });
});

test.describe("Files — context menu on the whole selection (US2)", () => {
  test("the menu greys single-only actions for a multi-item selection (FR-007)", async ({ page }) => {
    const folderName = `008-menu-multi-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    for (const n of ["a", "b", "c"]) await writeFile(page.request, `${dir}/${n}.txt`, n);
    try {
      const win = await openFilesAt(page, folderName);
      await row(win, "a.txt").click();
      await row(win, "b.txt").click({ modifiers: ["Control"] });
      await row(win, "c.txt").click({ modifiers: ["Control"] }); // a,b,c selected
      await row(win, "b.txt").click({ button: "right" });

      await expect(page.getByTestId("files-context-menu")).toContainText("3 items selected");
      await expect(page.getByTestId("files-context-menu-open")).toBeDisabled();
      await expect(page.getByTestId("files-context-menu-rename")).toBeDisabled();
      await expect(page.getByTestId("files-context-menu-copy")).toBeEnabled();
      await expect(page.getByTestId("files-context-menu-move")).toBeEnabled();
      await expect(page.getByTestId("files-context-menu-delete")).toBeEnabled();
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("a single-item menu is the full no-regression surface (US2.4, FR-013)", async ({ page }) => {
    const folderName = `008-menu-single-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    await writeFile(page.request, `${dir}/note.txt`, "hi");
    try {
      const win = await openFilesAt(page, folderName);
      await row(win, "note.txt").click({ button: "right" });

      await expect(page.getByTestId("files-context-menu")).toContainText("1 item");
      await expect(page.getByTestId("files-context-menu-open")).toBeEnabled();
      await expect(page.getByTestId("files-context-menu-rename")).toBeEnabled();
      await expect(page.getByTestId("files-context-menu-copy")).toBeEnabled();
      await expect(page.getByTestId("files-context-menu-move")).toBeEnabled();
      await expect(page.getByTestId("files-context-menu-download")).toBeEnabled();
      await expect(page.getByTestId("files-context-menu-download")).toHaveText("Download");
      await expect(page.getByTestId("files-context-menu-delete")).toBeEnabled();
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("batch Copy duplicates the whole selection with collision-safe names (SC-002, FR-010)", async ({ page }) => {
    const folderName = `008-batch-copy-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    await writeFile(page.request, `${dir}/a.txt`, "a");
    await writeFile(page.request, `${dir}/b.txt`, "b");
    try {
      const win = await openFilesAt(page, folderName);
      await row(win, "a.txt").click();
      await row(win, "b.txt").click({ modifiers: ["Control"] });
      await row(win, "a.txt").click({ button: "right" });
      await page.getByTestId("files-context-menu-copy").click();

      await expectToast(page, "Copied 2 items");
      await expectDirNames(page.request, dir, ["a (1).txt", "a.txt", "b (1).txt", "b.txt"]);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("batch Move relocates the whole selection (SC-002)", async ({ page }) => {
    const folderName = `008-batch-move-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    const dest = `${dir}/dest`;
    await mkdir(page.request, dir);
    await mkdir(page.request, dest);
    await writeFile(page.request, `${dir}/a.txt`, "a");
    await writeFile(page.request, `${dir}/b.txt`, "b");
    try {
      const win = await openFilesAt(page, folderName);
      await row(win, "a.txt").click();
      await row(win, "b.txt").click({ modifiers: ["Control"] });
      await row(win, "a.txt").click({ button: "right" });
      await page.getByTestId("files-context-menu-move").click();

      // The destination is chosen by BROWSING (no window.prompt, no typed VFS
      // path): the chooser opens on the instance's own folder and "dest" is
      // entered by clicking its row, then confirmed.
      const picker = page.getByTestId("files-folder-picker");
      await expect(picker).toBeVisible();
      await expect(picker).toContainText("Move 2 items to…");
      await expect(picker.getByTestId("files-folder-picker-path")).toHaveAttribute("data-path", dir);
      await picker.locator('[data-testid="files-folder-picker-entry"][data-name="dest"]').click();
      await expect(picker.getByTestId("files-folder-picker-path")).toHaveAttribute("data-path", dest);
      await picker.getByTestId("files-folder-picker-confirm").click();

      await expectToast(page, "Moved 2 items");
      await expectDirNames(page.request, dir, ["dest"]);
      await expectDirNames(page.request, dest, ["a.txt", "b.txt"]);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  // The folder chooser's navigation model (design §2.5 — breadcrumb/folder
  // browsing instead of a typed VFS path). Enter sub-folders, walk back out
  // with Up, and confirm against whatever folder is showing; Cancel leaves the
  // VFS untouched.
  test("the Move… chooser browses folders and Cancel moves nothing (FR-006)", async ({ page }) => {
    const folderName = `008-move-picker-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    await mkdir(page.request, `${dir}/x/deep`);
    await writeFile(page.request, `${dir}/a.txt`, "a");
    try {
      const win = await openFilesAt(page, folderName);
      const picker = page.getByTestId("files-folder-picker");

      // Cancel is a clean no-op.
      await row(win, "a.txt").click();
      await row(win, "a.txt").click({ button: "right" });
      await page.getByTestId("files-context-menu-move").click();
      await expect(picker).toBeVisible();
      await picker.getByTestId("files-folder-picker-cancel").click();
      await expect(picker).toHaveCount(0);
      await expectDirNames(page.request, dir, ["a.txt", "x"]);

      // Reopen and browse: x -> x/deep -> (Up) x, then confirm.
      await row(win, "a.txt").click({ button: "right" });
      await page.getByTestId("files-context-menu-move").click();
      await expect(picker.getByTestId("files-folder-picker-path")).toHaveAttribute("data-path", dir);
      await picker.locator('[data-testid="files-folder-picker-entry"][data-name="x"]').click();
      await expect(picker.getByTestId("files-folder-picker-path")).toHaveAttribute("data-path", `${dir}/x`);
      await picker.locator('[data-testid="files-folder-picker-entry"][data-name="deep"]').click();
      await expect(picker.getByTestId("files-folder-picker-path")).toHaveAttribute("data-path", `${dir}/x/deep`);
      await picker.getByTestId("files-folder-picker-up").click();
      await expect(picker.getByTestId("files-folder-picker-path")).toHaveAttribute("data-path", `${dir}/x`);
      await picker.getByTestId("files-folder-picker-confirm").click();

      await expectToast(page, "Moved 1 item");
      await expectDirNames(page.request, dir, ["x"]);
      await expectDirNames(page.request, `${dir}/x`, ["a.txt", "deep"]);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("batch Delete removes the whole selection (SC-002)", async ({ page }) => {
    const folderName = `008-batch-delete-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    for (const n of ["a", "b", "c"]) await writeFile(page.request, `${dir}/${n}.txt`, n);
    try {
      const win = await openFilesAt(page, folderName);
      await row(win, "a.txt").click();
      await row(win, "b.txt").click({ modifiers: ["Control"] });
      await row(win, "c.txt").click({ modifiers: ["Control"] });
      page.on("dialog", (d) => void d.accept()); // confirm delete
      await row(win, "a.txt").click({ button: "right" });
      await page.getByTestId("files-context-menu-delete").click();

      await expectToast(page, "Deleted 3 items");
      await expect(selectedRows(win)).toHaveCount(0);
      await expectDirNames(page.request, dir, []);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });
});

test.describe("Files — drag-and-drop move/copy (US3)", () => {
  test("an in-window drop into a different folder moves the selection", async ({ page }) => {
    const folderName = `008-dd-move-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    const dest = `${dir}/dest`;
    await mkdir(page.request, dir);
    await mkdir(page.request, dest);
    await writeFile(page.request, `${dir}/a.txt`, "a");
    await writeFile(page.request, `${dir}/b.txt`, "b");
    try {
      const win = await openFilesAt(page, folderName);
      await row(win, "a.txt").click();
      await row(win, "b.txt").click({ modifiers: ["Control"] });

      await vfsDropTo(page, row(win, "dest"), [`${dir}/a.txt`, `${dir}/b.txt`], dir);
      await expectToast(page, "Moved 2 items");
      await expectDirNames(page.request, dir, ["dest"]);
      await expectDirNames(page.request, dest, ["a.txt", "b.txt"]);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("an in-window drop on the folder background copies (collision-safe, SC-004)", async ({ page }) => {
    const folderName = `008-dd-copy-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    await writeFile(page.request, `${dir}/a.txt`, "a");
    try {
      const win = await openFilesAt(page, folderName);
      await row(win, "a.txt").click();

      await vfsDropTo(page, win.getByTestId("files-drop-zone"), [`${dir}/a.txt`], dir);
      await expectToast(page, "Copied 1 item");
      await expectDirNames(page.request, dir, ["a (1).txt", "a.txt"]);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("drop fires on a same-instance target (PD-1)", async ({ page }) => {
    const folderName = `008-dd-same-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    const dest = `${dir}/dest`;
    await mkdir(page.request, dir);
    await mkdir(page.request, dest);
    await writeFile(page.request, `${dir}/a.txt`, "a");
    try {
      const win = await openFilesAt(page, folderName);
      await row(win, "a.txt").click();

      // dragover on THIS window's drop zone: the VFS overlay proves onDragOver
      // accepted the in-app drag (it called preventDefault, so drop can fire).
      const dt = await vfsDataTransfer(page, [`${dir}/a.txt`], dir);
      await row(win, "dest").dispatchEvent("dragover", { dataTransfer: dt });
      await expect(win.getByTestId("files-vfs-drop-overlay")).toBeVisible();
      await row(win, "dest").dispatchEvent("drop", { dataTransfer: dt });

      await expectToast(page, "Moved 1 item");
      await expectDirNames(page.request, dir, ["dest"]);
      await expectDirNames(page.request, dest, ["a.txt"]);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("a cross-instance move between two windows updates both views (FR-015/016, PD-1, PD-2)", async ({ page }) => {
    const tag = Date.now();
    const srcName = `008-xi-src-${tag}`;
    const dstName = `008-xi-dst-${tag}`;
    const src = `/Documents/${srcName}`;
    const dst = `/Documents/${dstName}`;
    await mkdir(page.request, src);
    await mkdir(page.request, dst);
    for (const n of ["a.txt", "b.txt", "c.txt"]) await writeFile(page.request, `${src}/${n}`, n);
    try {
      // Non-overlapping side-by-side geometry (PD-2): a wide viewport and the
      // two title bars dragged to the left and right halves. The drop is
      // dispatched on the target element, so correctness does not depend on the
      // exact placement — this mirrors the mockup's reliable cross-window case.
      await page.setViewportSize({ width: 1920, height: 1080 });
      const A = await openFilesAt(page, srcName);
      const B = await openFilesAt(page, dstName);
      await placeSideBySide(page, A, B);

      await A.getByTestId("files-list").focus();
      await page.keyboard.press("Control+a");
      await expect(A.getByTestId("files-selection-chip")).toHaveText("3 selected");

      // Drop into B (a separate instance). dragover must be accepted (PD-1).
      const dt = await vfsDataTransfer(page, [`${src}/a.txt`, `${src}/b.txt`, `${src}/c.txt`], src);
      await B.getByTestId("files-drop-zone").dispatchEvent("dragover", { dataTransfer: dt });
      await expect(B.getByTestId("files-vfs-drop-overlay")).toBeVisible();
      await B.getByTestId("files-drop-zone").dispatchEvent("drop", { dataTransfer: dt });

      // The destination shows the moved items; the source drops them — no
      // manual refresh of either (SC-006 / FR-016).
      await expect(row(B, "a.txt")).toBeVisible();
      await expect(row(B, "b.txt")).toBeVisible();
      await expect(row(B, "c.txt")).toBeVisible();
      await expect(row(A, "a.txt")).toHaveCount(0);
      await expect(row(A, "b.txt")).toHaveCount(0);
      await expectToast(page, "Moved 3 items");
      await expectDirNames(page.request, src, []);
      await expectDirNames(page.request, dst, ["a.txt", "b.txt", "c.txt"]);
    } finally {
      await removeVfsPath(page.request, src);
      await removeVfsPath(page.request, dst);
    }
  });

  test("a cross-instance drop into the same folder copies (US3.6)", async ({ page }) => {
    const tag = Date.now();
    const folderName = `008-xi-same-${tag}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    await writeFile(page.request, `${dir}/a.txt`, "a");
    try {
      // Side-by-side (non-overlapping) so A's rows are reachable to select —
      // a later-opened window otherwise covers the earlier one. Same PD-2
      // geometry as the cross-instance move test.
      await page.setViewportSize({ width: 1920, height: 1080 });
      const A = await openFilesAt(page, folderName);
      const B = await openFilesAt(page, folderName);
      await placeSideBySide(page, A, B);
      await A.getByTestId("files-list").focus();
      await A.locator('[data-testid="files-entry"]').first().click();

      // Same folder on both instances -> same-folder semantics -> a copy.
      await vfsDropTo(page, B.getByTestId("files-drop-zone"), [`${dir}/a.txt`], dir);
      await expectToast(page, "Copied 1 item");
      await expectDirNames(page.request, dir, ["a (1).txt", "a.txt"]);
      // Both views show the copy without a manual refresh.
      await expect(row(A, "a (1).txt")).toBeVisible();
      await expect(row(B, "a (1).txt")).toBeVisible();
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("a descendant-of-a-dragged-folder drop is a no-op, not a move (PD-3)", async ({ page }) => {
    const tag = Date.now();
    const folderName = `008-desc-${tag}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, `${dir}/A`);
    await mkdir(page.request, `${dir}/A/sub`);
    try {
      // Window 1 shows the folder (so A is a draggable row); window 2 is inside
      // A (so A/sub is a visible drop row). Dropping A onto A/sub would be
      // fs.rename(A -> A/sub/A) — a clean no-op is required instead.
      const A = await openFilesAt(page, folderName);
      const B = await openFilesAt(page, folderName);
      await B.locator('[data-testid="files-entry"][data-name="A"]').dblclick();
      await expect(B).toHaveAttribute("aria-label", /A$/);
      await page.waitForTimeout(250);

      await vfsDropTo(page, row(B, "sub"), [`${dir}/A`], dir);
      await expectToast(page, "No valid drop target");
      // Nothing moved: A is still directly in the folder, and sub is still in A.
      await expectDirNames(page.request, dir, ["A"]);
      await expectDirNames(page.request, `${dir}/A`, ["sub"]);
      await expect(row(A, "A")).toHaveCount(1);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("a drop onto a file row is a no-op (FR-012)", async ({ page }) => {
    const folderName = `008-filedrop-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    await writeFile(page.request, `${dir}/a.txt`, "a");
    await writeFile(page.request, `${dir}/b.txt`, "b");
    try {
      const win = await openFilesAt(page, folderName);
      await row(win, "b.txt").click();

      // Drop b.txt onto a.txt (a file) — invalid, items stay put, still selected.
      await vfsDropTo(page, row(win, "a.txt"), [`${dir}/b.txt`], dir);
      await expectToast(page, "No valid drop target");
      await expectDirNames(page.request, dir, ["a.txt", "b.txt"]);
      await expectSelected(win, "b.txt", true);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("a 50-item drag-drop completes within the responsiveness budget (SC-003)", async ({ page }) => {
    test.setTimeout(180_000);
    const tag = Date.now();
    const srcName = `008-50-src-${tag}`;
    const dstName = `008-50-dst-${tag}`;
    const src = `/Documents/${srcName}`;
    const dst = `/Documents/${dstName}`;
    await mkdir(page.request, src);
    await mkdir(page.request, dst);
    const names = Array.from({ length: 50 }, (_, i) => `f${String(i).padStart(2, "0")}.txt`);
    for (const n of names) await writeFile(page.request, `${src}/${n}`, n);
    try {
      const A = await openFilesAt(page, srcName);
      const B = await openFilesAt(page, dstName);
      await A.getByTestId("files-list").focus();
      await page.keyboard.press("Control+a");
      await expect(A.getByTestId("files-selection-chip")).toHaveText("50 selected");

      const paths = names.map((n) => `${src}/${n}`);
      const start = Date.now();
      await vfsDropTo(page, B.getByTestId("files-drop-zone"), paths, src);
      await expect
        .poll(async () => (await listNames(page.request, dst)).length, { timeout: 120_000 })
        .toBe(50);
      const elapsed = Date.now() - start;
      expect(elapsed, `50-item drop took ${elapsed}ms`).toBeLessThan(120_000);
      // The UI stayed responsive enough to surface the completion toast.
      await expectToast(page, "Moved 50 items");
      await expectDirNames(page.request, src, []);
    } finally {
      await removeVfsPath(page.request, src);
      await removeVfsPath(page.request, dst);
    }
  });
});

test.describe("Files — no-regression (FR-013, R3, T021)", () => {
  test("the existing data-testid contract is intact", async ({ page }) => {
    const folderName = `008-testids-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    await writeFile(page.request, `${dir}/note.txt`, "hi");
    try {
      const win = await openFilesAt(page, folderName);
      await expect(win.getByTestId("files-drop-zone")).toBeVisible();
      await expect(win.getByTestId("files-list")).toBeVisible();
      await expect(row(win, "note.txt")).toBeVisible();
      await row(win, "note.txt").click({ button: "right" });
      await expect(page.getByTestId("files-context-menu")).toBeVisible();
      await expect(page.getByTestId("files-context-menu-download")).toBeVisible();
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("the external-file upload drop path is unchanged (FR-013)", async ({ page }) => {
    const folderName = `008-upload-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    try {
      const win = await openFilesAt(page, folderName);
      const dataTransfer = await page.evaluateHandle(() => {
        const dt = new DataTransfer();
        dt.items.add(new File(["hello upload"], "dropped.txt", { type: "text/plain" }));
        return dt;
      });
      await win.getByTestId("files-drop-zone").dispatchEvent("drop", { dataTransfer });
      await expect(row(win, "dropped.txt")).toBeVisible();
      await expectDirNames(page.request, dir, ["dropped.txt"]);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("double-click opens and the in-app viewer still works (FR-013)", async ({ page }) => {
    const folderName = `008-open-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    await writeFile(page.request, `${dir}/note.txt`, "open me please");
    try {
      const win = await openFilesAt(page, folderName);
      await row(win, "note.txt").dblclick();
      // The in-app text viewer takes over the window body and shows the file.
      const textarea = win.locator("textarea");
      await expect(textarea).toBeVisible();
      await expect(textarea).toHaveValue("open me please");
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });
});

// Drag each window's title bar so the two Files windows sit side by side in a
// wide viewport (left half / right half) — the non-overlapping geometry PD-2
// calls out as the reliable cross-instance case. Best-effort: the assertions
// dispatch on the target element and do not depend on exact pixels.
async function placeSideBySide(page: Page, left: Locator, right: Locator): Promise<void> {
  // viewportSize() is null for a browser context with no fixed viewport, so it
  // cannot be dereferenced directly; fall back to the config's default width.
  const vw = page.viewportSize()?.width ?? 1920;
  const l = await left.locator(".cursor-grab").first().boundingBox();
  const r = await right.locator(".cursor-grab").first().boundingBox();
  if (!l || !r) return;
  await dragCenterTo(page, l.x + l.width / 2, l.y + l.height / 2, vw / 4, l.y + l.height / 2);
  await dragCenterTo(page, r.x + r.width / 2, r.y + r.height / 2, (3 * vw) / 4, r.y + r.height / 2);
}

async function dragCenterTo(page: Page, fromX: number, fromY: number, toX: number, toY: number): Promise<void> {
  await page.mouse.move(fromX, fromY);
  await page.mouse.down();
  await page.mouse.move(toX, toY, { steps: 12 });
  await page.mouse.up();
}
