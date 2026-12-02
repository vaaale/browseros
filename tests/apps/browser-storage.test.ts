// A preference kept in localStorage survives the browser refusing storage —
// and nothing else is mistaken for that refusal.
//
//   npm run test:unit -- tests/apps/browser-storage.test.ts
//
// The browser refuses with a DOMException: a SecurityError when storage is
// disabled, a QuotaExceededError when it is full. Four components each wrote
// `try { localStorage.… } catch (err) { if (!(err instanceof DOMException)) throw err; }`
// for this, and Build Studio wrote `catch {}` instead, which also hid a bug.

import { test, expect } from "@playwright/test";
import { readLocal, writeLocal } from "../../src/lib/browser-storage";

const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

function useStorage(storage: Partial<Storage>): void {
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
}

test.afterEach(() => {
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else delete (globalThis as { localStorage?: Storage }).localStorage;
});

test("reads and writes the browser's storage", () => {
  const kept = new Map<string, string>();
  useStorage({ getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) });
  writeLocal("bos.width", "320");
  expect(kept.get("bos.width")).toBe("320");
  expect(readLocal("bos.width")).toBe("320");
  expect(readLocal("bos.other")).toBeNull();
});

test("storage the browser refuses reads as nothing kept", () => {
  useStorage({
    getItem: () => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    },
  });
  expect(readLocal("bos.width")).toBeNull();
});

test("a write the browser refuses is not kept, and not an error", () => {
  useStorage({
    setItem: () => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    },
  });
  expect(() => writeLocal("bos.width", "320")).not.toThrow();
});

test("any other failure is not a refusal, and propagates", () => {
  useStorage({
    getItem: () => {
      throw new TypeError("storage.getItem is broken");
    },
    setItem: () => {
      throw new TypeError("storage.setItem is broken");
    },
  });
  expect(() => readLocal("bos.width")).toThrow(TypeError);
  expect(() => writeLocal("bos.width", "1")).toThrow(TypeError);
});
