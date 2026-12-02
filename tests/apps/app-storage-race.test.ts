// Per-app storage lost its writes under concurrency.
//
// `/api/app-storage` served every op as read-modify-write on one file per app:
//
//     const store = await readStore(file);     // ← snapshot
//     store[key] = value;
//     await writeFileAtomic(file, JSON.stringify(store));   // ← whole file back
//
// Two sets for DIFFERENT keys that overlap in time therefore both start from
// the same snapshot, and the one that finishes second writes the other away.
// Atomic writes do not help: each write is individually atomic and complete,
// which is precisely the problem.
//
// Reproduced against a live BOS before this test was written:
//
//     round 1: {"data":{"b":"B1"}}              ← "a" lost
//     round 2: {"data":{"b":"B1","a":"A2"}}     ← "b" lost
//
// The app that showed it is the Agentic Text Editor, which writes a document
// snapshot on a debounce and its custom-style registry on every style edit —
// so an agent's `agentic_editor_add_style` landed and then vanished whenever a
// document write was in flight, with every layer reporting success.
//
// Driven through the route handler: the serialization has to hold for the thing
// apps actually call.
//   npm run test:unit -- tests/apps/app-storage-race.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { GET, POST } from "../../src/app/api/app-storage/route";

function post(body: Record<string, unknown>) {
  return POST(new Request("http://t/api/app-storage", { method: "POST", body: JSON.stringify(body) }) as never);
}

async function snapshot(app: string): Promise<Record<string, string>> {
  const res = await GET(new Request(`http://t/api/app-storage?app=${app}`) as never);
  return ((await res.json()) as { data: Record<string, string> }).data;
}

test("concurrent writes to different keys all survive", async () => {
  const { cleanup } = useTestDataDir("app-storage-race");
  try {
    const keys = ["state", "styles", "chat", "tabs", "settings"];
    // Issued together, as a real app does: a debounced snapshot write landing
    // while a tool handler writes a different key.
    await Promise.all(keys.map((key) => post({ app: "editor", op: "set", key, value: `${key}-value` })));

    const data = await snapshot("editor");
    expect(Object.keys(data).sort()).toEqual([...keys].sort());
    for (const key of keys) expect(data[key]).toBe(`${key}-value`);
  } finally {
    await cleanup();
  }
});

test("the last write to the SAME key wins, and nothing else is disturbed", async () => {
  const { cleanup } = useTestDataDir("app-storage-same-key");
  try {
    await post({ app: "editor", op: "set", key: "keep", value: "kept" });
    // Serialized by the store, so "second" is applied after "first".
    await post({ app: "editor", op: "set", key: "k", value: "first" });
    await post({ app: "editor", op: "set", key: "k", value: "second" });

    const data = await snapshot("editor");
    expect(data.k).toBe("second");
    expect(data.keep).toBe("kept");
  } finally {
    await cleanup();
  }
});

test("a remove racing a set of another key removes only its own", async () => {
  const { cleanup } = useTestDataDir("app-storage-remove-race");
  try {
    await post({ app: "editor", op: "set", key: "doomed", value: "x" });
    await post({ app: "editor", op: "set", key: "survivor", value: "y" });

    await Promise.all([
      post({ app: "editor", op: "remove", key: "doomed" }),
      post({ app: "editor", op: "set", key: "fresh", value: "z" }),
    ]);

    const data = await snapshot("editor");
    expect(data.doomed).toBeUndefined();
    expect(data.survivor).toBe("y");
    expect(data.fresh).toBe("z");
  } finally {
    await cleanup();
  }
});

test("apps keep separate namespaces, and an unusable app id is refused", async () => {
  const { cleanup } = useTestDataDir("app-storage-isolation");
  try {
    await Promise.all([
      post({ app: "one", op: "set", key: "k", value: "1" }),
      post({ app: "two", op: "set", key: "k", value: "2" }),
    ]);
    expect((await snapshot("one")).k).toBe("1");
    expect((await snapshot("two")).k).toBe("2");

    const escape = await post({ app: "../etc", op: "set", key: "k", value: "nope" });
    expect(escape.status).toBe(400);
  } finally {
    await cleanup();
  }
});
