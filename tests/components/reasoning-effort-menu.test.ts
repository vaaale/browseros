// 065-reasoning-effort-control (FR-004, FR-005, FR-007 – FR-009, FR-011): the
// framework-free logic behind the Brain icon button in the chat input's
// controls row — `src/components/apps/assistant/ReasoningEffortMenu.ts`.
//
//   npm run test:unit -- tests/components/reasoning-effort-menu.test.ts
//
// Why a pure module rather than a rendered component: the unit suite runs with
// `--conditions=react-server`, where `react` has no `createContext`, so any
// component importing `lucide-react` (which this button does — that is the
// Brain icon) cannot be loaded here at all. The repo's answer to that is the
// `ToolCardSummary` pattern: the DECISIONS live in a `.ts` sibling that both
// the component and this test import, and the real DOM is proven in
// `e2e/065-reasoning-effort-control.spec.ts`.
//
// What is pinned here is exactly what a reader of the menu is told:
//
//   - the five rows, in order, and which one is ticked (an override wins over
//     the default; its ABSENCE is "Use default", never a copy of the default);
//   - that "Use default" NAMES the default it will follow, so choosing it is
//     not a guess;
//   - that choosing it writes `null` — the clear — and the four levels write
//     themselves, "None" included (it is a choice, not an absence);
//   - that the button says, without being opened, what is in force.

import { test, expect } from "@playwright/test";
import {
  reasoningMenuItems,
  reasoningButtonLabel,
  reasoningIsEngaged,
  reasoningSupported,
  reasoningUnsupportedLabel,
  providerDefaultEffort,
} from "../../src/components/apps/assistant/ReasoningEffortMenu";

test.describe("FR-005 — the menu rows", () => {
  test("offers 'Use default' first, then all four levels, in order", () => {
    const items = reasoningMenuItems("medium", undefined);
    expect(items.map((i) => i.value)).toEqual([null, "none", "low", "medium", "high"]);
    expect(items.map((i) => i.label)).toEqual(["Use default (medium)", "None", "Low", "Medium", "High"]);
  });

  test("'Use default' names the CURRENT default, so the user need not look it up", () => {
    expect(reasoningMenuItems("high", undefined)[0].label).toBe("Use default (high)");
    // No default configured reads as "none" — the body BOS has always sent.
    expect(reasoningMenuItems(undefined, undefined)[0].label).toBe("Use default (none)");
  });

  test("a conversation with no override has 'Use default' ticked, not the default's own row", () => {
    const items = reasoningMenuItems("medium", undefined);
    expect(items.filter((i) => i.selected).map((i) => i.value)).toEqual([null]);
  });

  test("an override ticks its own row, and only it", () => {
    const items = reasoningMenuItems("medium", "high");
    expect(items.filter((i) => i.selected).map((i) => i.value)).toEqual(["high"]);
  });

  test("an override EQUAL to the default still ticks the level, because that is what is stored", () => {
    // Clarify: the UI shows what is stored and does not infer that an override
    // has become redundant. These two conversations behave differently when the
    // default next changes, so they must not look identical.
    const items = reasoningMenuItems("medium", "medium");
    expect(items.filter((i) => i.selected).map((i) => i.value)).toEqual(["medium"]);
  });

  test("'none' is a choice that beats a default of 'high' — not an absence", () => {
    const items = reasoningMenuItems("high", "none");
    expect(items.filter((i) => i.selected).map((i) => i.value)).toEqual(["none"]);
  });
});

test.describe("FR-005 — what each row writes", () => {
  test("'Use default' writes null: the CLEAR, so the fallback stays dynamic", () => {
    expect(reasoningMenuItems("medium", "high")[0].value).toBeNull();
  });

  test("each level writes itself", () => {
    const items = reasoningMenuItems("medium", undefined);
    for (const i of items.slice(1)) expect(i.value).toBe(i.label.toLowerCase());
  });
});

test.describe("FR-004 — what the closed button says", () => {
  test("names the level in force and where it came from", () => {
    expect(reasoningButtonLabel("medium", undefined)).toBe("Reasoning effort: medium (provider default)");
    expect(reasoningButtonLabel("medium", "high")).toBe("Reasoning effort: high (this conversation)");
    expect(reasoningButtonLabel(undefined, undefined)).toBe("Reasoning effort: none (provider default)");
  });

  test("is 'engaged' exactly when the model is actually being asked to think", () => {
    // The lit state is about the REQUEST, so it follows the resolved level —
    // an override of "none" over a default of "high" is off, not on.
    expect(reasoningIsEngaged("high", "none")).toBe(false);
    expect(reasoningIsEngaged("none", "low")).toBe(true);
    expect(reasoningIsEngaged("none", undefined)).toBe(false);
    expect(reasoningIsEngaged(undefined, undefined)).toBe(false);
    expect(reasoningIsEngaged("medium", undefined)).toBe(true);
  });
});

test.describe("FR-011 — providers with no reasoning control", () => {
  test("every provider type in the table is answered, by the table", () => {
    expect(reasoningSupported("anthropic")).toBe(true);
    expect(reasoningSupported("openai")).toBe(true);
    expect(reasoningSupported("openai-codex")).toBe(true);
    expect(reasoningSupported("openai-compatible")).toBe(true);
    expect(reasoningSupported("openai-responses")).toBe(true);
  });

  test("an unknown or not-yet-loaded provider is assumed to support it (silent fallback)", () => {
    // Clarify: detection is runtime with a silent fallback. Hiding the control
    // while the provider config is still loading would make it flicker away
    // from under the user on every chat open.
    expect(reasoningSupported(undefined)).toBe(true);
  });

  test("names the provider it is not applicable for", () => {
    expect(reasoningUnsupportedLabel("anthropic")).toBe("Reasoning effort is not applicable for Anthropic");
  });
});

test.describe("reading the stored default", () => {
  test("a level is taken as itself", () => {
    expect(providerDefaultEffort("low")).toBe("low");
  });

  test("anything that is not a level reads as 'none' — the request BOS has always sent", () => {
    expect(providerDefaultEffort(undefined)).toBe("none");
    expect(providerDefaultEffort(null)).toBe("none");
    expect(providerDefaultEffort("")).toBe("none");
    expect(providerDefaultEffort("extreme")).toBe("none");
    expect(providerDefaultEffort(7)).toBe("none");
  });
});
