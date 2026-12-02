import { test, expect, type Locator, type Page } from "./fixtures";
import { openAssistantOnFreshConversation, sendAndWaitForFinish } from "./_chat";

// The Assistant's message box can be resized by hand, the way Role Play's is
// (user request, 2026-11-08: "I want the input field to be resizeable the same
// way as it is in the role playing app").
//
// The grip is on the box's TOP edge and is dragged up: the composer is docked
// at the bottom of the chat, and a textarea's own grip (bottom-right, dragged
// down) runs off the window at once. The height dragged to becomes the box's
// FLOOR — typing a short message, or sending, never shrinks it below the
// user's choice — while a long message still grows it past that floor.
//
// And the conversation's end stays above the box while it grows — the defect
// the same feature had in Role Play. Here it was the box's own measuring that
// hid it: to read its text's height, the box collapsed to `height: auto` (one
// line) for a moment, so the message list above it was tall again in that
// layout — and on most page loads (not all: Chrome's reason was not found)
// the browser clamped the list's scrollTop to that taller list's end. Back at
// the dragged height, the end of the conversation was under the box, on every
// drag step and every keystroke, and the clamp's scroll event read to the list
// as the user scrolling away, so it stopped following. Measured on the rig,
// grabbing the bar 20 px from its left end: hidden on 4 page loads of 6.
//
// So the test asserts the cause, which is deterministic, beside the symptom,
// which is not: in every layout read while the box is dragged or typed into —
// by any code, at any point of its measuring — the list above it is no taller
// than it was at the last frame. (The first fix held the composer's height
// while the box was at `height: auto`, released it, and only then read the
// chat's height for the cap: one more layout with the box collapsed. A probe
// on the box's own `scrollHeight` read alone did not see it.)
//
//   npm run e2e:rig run -- e2e/assistant-composer-resize.spec.ts

const script = (turns: unknown[]) => `@@e2e ${JSON.stringify({ turns })}`;

/** From now on, on every layout read anywhere in the page — `scrollHeight`,
 *  `clientHeight`, `offsetHeight`, `getBoundingClientRect` — record how much
 *  taller the message list is in that layout than at the last frame. */
async function watchListWhileMeasuring(page: Page): Promise<void> {
  await page.evaluate(() => {
    const list = document.querySelector('[data-testid="window-chat"] [data-testid="chat-messages"]') as HTMLElement;
    const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!.get!;
    const listHeight = () => clientHeight.call(list) as number;
    let lastFrame = listHeight();
    const frame = () => {
      lastFrame = listHeight();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    const grew: number[] = [];
    (window as unknown as { __listGrewWhileMeasuring: number[] }).__listGrewWhileMeasuring = grew;
    for (const [proto, prop] of [
      [Element.prototype, "scrollHeight"],
      [Element.prototype, "clientHeight"],
      [HTMLElement.prototype, "offsetHeight"],
    ] as const) {
      const native = Object.getOwnPropertyDescriptor(proto, prop)!.get!;
      Object.defineProperty(proto, prop, {
        configurable: true,
        get() {
          grew.push(listHeight() - lastFrame);
          return native.call(this);
        },
      });
    }
    const rect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      grew.push(listHeight() - lastFrame);
      return rect.call(this);
    };
  });
}
/** What was recorded, once the frame the box re-fits on (typing) has run. */
const listGrewWhileMeasuring = async (page: Page) => {
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  return page.evaluate(() => (window as unknown as { __listGrewWhileMeasuring: number[] }).__listGrewWhileMeasuring.splice(0));
};

/** The box's rendered height. */
const height = async (box: Locator) => (await box.boundingBox())!.height;

/** Drag the composer's top edge `dy` px up. */
async function grow(page: Page, win: Locator, dy: number): Promise<void> {
  const g = (await win.getByRole("separator", { name: "Resize the message box" }).boundingBox())!;
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2 - dy, { steps: 8 });
  await page.mouse.up();
}

test.describe("the Assistant's message box resizes by hand", () => {
  // Windows launch at 80% of the viewport, centered; on the default 720p
  // viewport the composer — and so its grip — sits under the dock, which takes
  // the press. A taller viewport keeps the window clear of it (as 049 does).
  test.use({ viewport: { width: 1600, height: 1000 } });

  test("dragging its top edge up makes it taller, and that height is its floor", async ({ page }) => {
    const win = await openAssistantOnFreshConversation(page);
    const box = win.getByTestId("chat-textarea");
    const before = await height(box);

    await grow(page, win, 80);
    const dragged = await height(box);
    expect(Math.abs(dragged - (before + 80))).toBeLessThanOrEqual(2);

    // A short message does not shrink it back…
    await box.fill("Short.");
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(Math.abs((await height(box)) - dragged)).toBeLessThanOrEqual(2);
    // …a long one still grows past it…
    await box.fill(Array.from({ length: 14 }, (_, i) => `Line ${i + 1}`).join("\n"));
    await expect.poll(() => height(box)).toBeGreaterThan(dragged + 10);
    // …and sending leaves it at the floor, not at one line.
    await sendAndWaitForFinish(page, win, "assistant", script([{ text: "Noted." }]));
    expect(Math.abs((await height(box)) - dragged)).toBeLessThanOrEqual(2);
  });

  test("growing it keeps the end of the conversation in view, above the box", async ({ page }) => {
    const win = await openAssistantOnFreshConversation(page);
    const long = Array.from({ length: 40 }, (_, i) => `Tide paragraph ${i + 1}.`).join("\n\n");
    await sendAndWaitForFinish(page, win, "assistant", script([{ text: long }]));
    const end = win.getByTestId("assistant-message").getByText("Tide paragraph 40.");
    await expect(end).toBeVisible();
    const box = win.getByTestId("chat-textarea");
    const before = await height(box);

    // Read two frames after the change, not polled: the list's own re-pin
    // lands on the next frame, and a later correction would still have shown
    // the user a conversation under the box.
    const endAboveBox = async () => {
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const top = (await win.getByRole("separator", { name: "Resize the message box" }).boundingBox())!.y;
      const b = (await end.boundingBox())!;
      expect(b.y + b.height).toBeLessThanOrEqual(top);
    };

    await watchListWhileMeasuring(page);

    await grow(page, win, 120);
    expect(await height(box)).toBeGreaterThan(before + 100); // it grew: the list above it shrank
    const whileDragging = await listGrewWhileMeasuring(page);
    expect(whileDragging.length).toBeGreaterThan(0);
    expect(Math.max(...whileDragging)).toBeLessThanOrEqual(0);
    await endAboveBox();

    // Typing in the taller box keeps it there too: every keystroke re-fits it.
    await box.pressSequentially("Hm.");
    const whileTyping = await listGrewWhileMeasuring(page);
    expect(whileTyping.length).toBeGreaterThan(0);
    expect(Math.max(...whileTyping)).toBeLessThanOrEqual(0);
    await endAboveBox();
  });
});
