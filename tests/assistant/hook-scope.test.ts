// A hook set's scope — which conversation owners and which run kinds it applies
// to — and the owner a conversation id names (spec 057 FR-006, FR-007, FR-008;
// design §3.3, §8 row 10).
//
//   npm run test:unit -- tests/assistant/hook-scope.test.ts
//
// Before 057 a hook set could not say where it applies, so an item's hooks
// would have run in every chat, and BOS's memory and self-heal hooks inside an
// item's conversations. The scope is a pure predicate, decided once for every
// run by selectRunHooks; these are its rules.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { randomUUID } from "crypto";
import {
  DEFAULT_HOOK_SCOPE,
  normalizeScope,
  scopeApplies,
  type HookScope,
  type RunKind,
} from "../../src/lib/assistant/hooks";
import { ownerOf, type ConversationOwner } from "../../src/os/chats-dir";

const KINDS: RunKind[] = ["chat", "named-delegation", "ephemeral-delegation", "surface-delegation", "headless"];
const BOS: ConversationOwner = "bos";
const KB: ConversationOwner = { item: "kb" };

/** Every (owner, kind) pair the scope applies to, as "owner:kind" strings. */
function reach(scope: HookScope): string[] {
  return [BOS, KB].flatMap((owner) =>
    KINDS.filter((kind) => scopeApplies(scope, owner, kind)).map((kind) => `${owner === "bos" ? "bos" : owner.item}:${kind}`),
  );
}

test.describe("scopeApplies", () => {
  test("the default — a set that declares no scope — is BOS-owned chat runs only (FR-007)", () => {
    expect(DEFAULT_HOOK_SCOPE).toEqual({ owners: ["bos"], runKinds: ["chat"] });
    expect(reach(DEFAULT_HOOK_SCOPE)).toEqual(["bos:chat"]);
  });

  test("an item's own conversations, chat runs only", () => {
    expect(reach({ owners: [KB], runKinds: ["chat"] })).toEqual(["kb:chat"]);
  });

  test("BOS-owned headless runs only", () => {
    expect(reach({ owners: ["bos"], runKinds: ["headless"] })).toEqual(["bos:headless"]);
  });

  test("any owner, every run kind", () => {
    expect(reach({ owners: "any", runKinds: KINDS })).toHaveLength(10);
  });

  test("an owner matches by item id, not by object identity", () => {
    expect(scopeApplies({ owners: [{ item: "kb" }], runKinds: ["chat"] }, { item: "kb" }, "chat")).toBe(true);
    expect(scopeApplies({ owners: [{ item: "kb" }], runKinds: ["chat"] }, { item: "other" }, "chat")).toBe(false);
  });
});

test.describe("normalizeScope — an item's declaration made concrete", () => {
  test("no declaration is the default", () => {
    expect(normalizeScope(undefined, "kb")).toEqual(DEFAULT_HOOK_SCOPE);
  });

  test("each missing field falls back to the default on its own", () => {
    expect(normalizeScope({ runKinds: ["headless"] }, "kb")).toEqual({ owners: ["bos"], runKinds: ["headless"] });
    expect(normalizeScope({ owners: ["self"] }, "kb")).toEqual({ owners: [{ item: "kb" }], runKinds: ["chat"] });
  });

  test("'self' is the declaring item; a set may name both itself and BOS", () => {
    expect(normalizeScope({ owners: ["self", "bos"], runKinds: ["chat", "named-delegation"] }, "kb")).toEqual({
      owners: [{ item: "kb" }, "bos"],
      runKinds: ["chat", "named-delegation"],
    });
    expect(normalizeScope({ owners: "any" }, "kb")).toEqual({ owners: "any", runKinds: ["chat"] });
  });

  test("an unknown run kind or owner is refused by name", () => {
    expect(() => normalizeScope({ runKinds: ["batch" as RunKind] }, "kb")).toThrow(/run kind "batch"/);
    expect(() => normalizeScope({ owners: ["someone" as "bos"] }, "kb")).toThrow(/owner "someone"/);
    expect(() => normalizeScope({ runKinds: "chat" as unknown as RunKind[] }, "kb")).toThrow(/runKinds/);
  });

  test("'self' needs an item to be", () => {
    expect(() => normalizeScope({ owners: ["self"] })).toThrow(/self/);
  });
});

test.describe("ownerOf — the owner a conversation id names (FR-008)", () => {
  const uuid = randomUUID();

  test("app.<itemId>.<uuid> belongs to that item", () => {
    expect(ownerOf(`app.kb.${uuid}`)).toEqual({ item: "kb" });
    expect(ownerOf(`app.role-play.${uuid}`)).toEqual({ item: "role-play" });
  });

  test("an item id may itself contain dots: it is everything between 'app.' and the uuid", () => {
    expect(ownerOf(`app.my.item.${uuid}`)).toEqual({ item: "my.item" });
  });

  test("anything else is BOS-owned", () => {
    for (const id of ["c-123", "", "app.x", `app..${uuid}`, "app.kb.not-a-uuid", `app.${uuid}`, `app/kb/${uuid}`, `app..hidden.${uuid}`, `x.app.kb.${uuid}`]) {
      expect(ownerOf(id), JSON.stringify(id)).toBe("bos");
    }
  });
});
