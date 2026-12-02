// The errors an item's SDK refuses with: a registration (057 FR-002) and an
// undeclared use (065 FR-009). In their own module so every part of the SDK —
// sdk.ts and the bindings it composes, such as item-conversations.ts — can
// throw them without importing sdk.ts back.

export class ItemRegistrationRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ItemRegistrationRefusedError";
  }
}

/** An item's plugin called an SDK binding its manifest did not declare
 *  (065 FR-009): `sdk.embeddings` without `"uses": ["embeddings"]`. Named, so a
 *  CommonJS plugin can tell it apart by `err.name`. */
export class ItemUseRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ItemUseRefusedError";
  }
}
