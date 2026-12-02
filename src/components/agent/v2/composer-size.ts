// The Assistant's message box height (user request, 2026-11-08: resizable
// "the same way as it is in the role playing app"). Pure, so the rule is unit
// testable without a DOM (tests/agent/composer-size.test.ts); ChatInputV2
// measures and writes.
//
// The box is as tall as its text, and resizable by hand from its top edge: the
// height the user drags to becomes its FLOOR, so typing never shrinks it below
// their choice. On its own it grows no further than `cap` — a share of the
// chat — and then scrolls. A floor above the cap (the chat got shorter since
// the drag) is kept, and the text scrolls inside it.

/** The height for text `natural` px tall, given the user's floor (null: never
 *  dragged) and the cap. */
export function composerHeight(natural: number, floor: number | null, cap: number): number {
  const base = floor ?? 0;
  return Math.min(Math.max(base, natural), Math.max(base, cap));
}

/** The floor for the height a drag reached: at least one `line`, at most
 *  `max`. */
export function floorFor(size: number, line: number, max: number): number {
  return Math.min(Math.max(size, line), max);
}
