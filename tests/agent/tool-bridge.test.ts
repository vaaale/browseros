// The tool bridge (039, generalized by 062): register/unregister/collision/schema-validation + the
// invoke() dispatch path — real Ajv validation, a fake in-memory dispatcher
// (no real worker_threads needed here; that's covered end-to-end by
// tests/services/tool-integration.test.ts). Also asserts the structured
// services.tool-bridge logging (T004/T017) fires at the right events.
//   npx playwright test -c playwright.unit.config.ts tests/agent/tool-bridge.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { captureLogs } from "../_capture-logs";
import { ToolBridge, ToolRegistrationRefusedError, type ToolOwner } from "../../src/lib/agent/tool-bridge";
import { listCapabilities, unregisterCapabilities } from "../../src/lib/agent/capabilities-registry";
import { unregisterToolGroups } from "../../src/lib/agent/tool-groups";
import type { ToolInvocation, ToolInvocationResult } from "../../src/core/service/serviceToolTypes";

// Leave the shared (globalThis) dynamic-capabilities registry clean, whichever
// test ran: tests in this file share a Playwright worker process with every other
// unit-test file, so an un-cleaned dynamic capability leaks into unrelated ones.
//
// DERIVED FROM THE REGISTRY, not a hand-kept list. It used to be
// `["echo_tool", "tool_one", "tool_two", "tool_three"]` — and drifted the moment
// a test registered `read_thing`/`write_thing` without updating it. The leak was
// invisible here and surfaced as an intermittent failure in
// tool-groups.test.ts ("capabilities pointing at a non-existent group"), because
// the GROUP was unregistered while the capabilities naming it were not.
//
// Everything this file registers belongs to GROUPS below, so filtering on that
// catches any name a future test invents.
test.afterEach(() => {
  unregisterCapabilities(listCapabilities().filter((c) => c.group === "test-tools").map((c) => c.id));
  unregisterToolGroups(["test-tools"]);
});

// 041-tool-groups: registerTool now takes the owning service's manifest-declared
// groups. A tool resolving to none of them is rejected outright — there is no
// fallback group any more (FR-041), which is why every call here supplies one.
const GROUPS = [
  { id: "test-tools", name: "Test Tools", description: "Tools declared by the fixture service in these tests." },
];

const svc = (id: string): ToolOwner => ({ kind: "service", id });
const CTX = { signal: new AbortController().signal, runId: "run-1", agentId: "agent-1" };

function declaration(name = "echo_tool") {
  return {
    name,
    description: "Echoes the given text back",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
  };
}


test.describe("register", () => {
  test("adds a valid declaration to the registry and logs tool:registered", async () => {
    const bridge = new ToolBridge();
    const { records } = await captureLogs(() => bridge.register(svc("svc-a"), declaration(), GROUPS));

    expect(bridge.toolsOf(svc("svc-a")).map((t) => t.declaration.name)).toEqual(["echo_tool"]);
    expect(records).toContainEqual(
      expect.objectContaining({ level: "info", component: "services.tool-bridge", msg: "tool:registered" }),
    );
  });

  test("rejects a duplicate serviceId:name and logs a warning instead of overwriting", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), declaration(), GROUPS);
    const { records } = await captureLogs(() =>
      expect(bridge.register(svc("svc-a"), { ...declaration(), description: "a different description" }, GROUPS)).rejects.toThrow(ToolRegistrationRefusedError),
    );

    // The FIRST registration's declaration is untouched.
    expect(bridge.toolsOf(svc("svc-a"))[0]?.declaration.description).toBe("Echoes the given text back");
    expect(records).toContainEqual(expect.objectContaining({ level: "warn", msg: "tool:register-rejected" }));
  });

  test("rejects a malformed inputSchema without registering", async () => {
    const bridge = new ToolBridge();
    const bad = { ...declaration(), inputSchema: { type: "not-a-real-json-schema-type" } };
    await expect(bridge.register(svc("svc-a"), bad, GROUPS)).rejects.toThrow(ToolRegistrationRefusedError);
    expect(bridge.toolsOf(svc("svc-a"))).toHaveLength(0);
  });

});

// 062 FR-009, A-7 — a tool's name is unique across BOS, services and items.
// 039 R3 let two services each register a same-named tool, and the registry
// kept whichever came LAST (`out[declaration.name] = …`); a service tool named
// like a built-in was silently shadowed by it. Neither was ever usable — the
// second registration is refused now, by name, and its owner is told.
test.describe("names are unique (062 FR-009)", () => {
  const refusalOf = async (p: Promise<void>) => {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ToolRegistrationRefusedError);
    return err as ToolRegistrationRefusedError;
  };

  test("a built-in's name is refused: it is BrowserOS's", async () => {
    const err = await refusalOf(new ToolBridge().register(svc("svc-a"), declaration("file_read"), GROUPS));
    expect(err.reason).toBe("name-taken");
    expect(err.message).toBe('tool "file_read" may not be registered by service "svc-a": it is BrowserOS\'s');
  });

  test("a capability id with no built-in tool of that name is refused too", async () => {
    const err = await refusalOf(new ToolBridge().register(svc("svc-a"), declaration("gmail_messages_send"), GROUPS));
    expect(err.reason).toBe("name-taken");
  });

  test("another service's tool name is refused, naming that service — and the first stays", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("okf-kb"), declaration("kb_search"), GROUPS);
    const err = await refusalOf(bridge.register(svc("svc-b"), declaration("kb_search"), GROUPS));
    expect(err.reason).toBe("name-taken");
    expect(err.message).toContain('it belongs to service "okf-kb"');
    expect(bridge.toolsOf(svc("okf-kb"))).toHaveLength(1);
    expect(bridge.toolsOf(svc("svc-b"))).toHaveLength(0);
  });

  test("a name providers refuse is refused at registration", async () => {
    const err = await refusalOf(new ToolBridge().register(svc("svc-a"), declaration("bad name!"), GROUPS));
    expect(err.reason).toBe("name-shape");
  });

  test("a group id of BrowserOS's is refused", async () => {
    const err = await refusalOf(
      new ToolBridge().register(svc("svc-a"), declaration("my_tool"), [{ id: "files", name: "Mine", description: "not BOS's files" }]),
    );
    expect(err.reason).toBe("group");
    expect(err.message).toContain('"files"');
  });

  test("one group id from two owners: the same declaration is shared, a different one is refused", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), declaration("tool_one"), GROUPS);
    await bridge.register(svc("svc-b"), declaration("tool_two"), GROUPS);
    const err = await refusalOf(
      bridge.register(svc("svc-c"), declaration("tool_three"), [{ ...GROUPS[0], description: "a different description" }]),
    );
    expect(err.reason).toBe("group");
    expect(err.message).toContain('service "svc-a"');
  });
});

test.describe("unregister / unregisterOwner", () => {
  test("unregister removes exactly the named tool", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), declaration("tool_one"), GROUPS);
    await bridge.register(svc("svc-a"), declaration("tool_two"), GROUPS);

    bridge.unregister(svc("svc-a"), "tool_one");

    expect(bridge.toolsOf(svc("svc-a")).some((t) => t.declaration.name === "tool_one")).toBe(false);
    expect(bridge.toolsOf(svc("svc-a")).some((t) => t.declaration.name === "tool_two")).toBe(true);
  });

  test("unregisterOwner removes every tool owned by that service only", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), declaration("tool_one"), GROUPS);
    await bridge.register(svc("svc-a"), declaration("tool_two"), GROUPS);
    await bridge.register(svc("svc-b"), declaration("tool_three"), GROUPS);

    bridge.unregisterOwner(svc("svc-a"));

    expect(bridge.toolsOf(svc("svc-a"))).toHaveLength(0);
    expect(bridge.toolsOf(svc("svc-b"))).toHaveLength(1);
  });

  test("a subsequent invoke() on an unregistered tool fails without a tool_call", async () => {
    const bridge = new ToolBridge();
    let dispatched = false;
    bridge.setDispatcher(async (_serviceId, invocation) => {
      dispatched = true;
      return { callId: invocation.callId, result: "ok" };
    });
    await bridge.register(svc("svc-a"), declaration(), GROUPS);
    bridge.unregister(svc("svc-a"), "echo_tool");

    await expect(bridge.invoke("echo_tool", { text: "hi" }, CTX)).rejects.toThrow(/unknown tool/);
    expect(dispatched).toBe(false);
  });
});

test.describe("capability registration (FR-005 wiring)", () => {
  // gate.ts / tool-gate.ts build their `registryIds` from
  // listCapabilities().map(c => c.id) and gate a tool by comparing that set
  // against the tool's model-facing NAME. If registerTool() only stored the
  // declaration and never told the capability registry, a real service tool
  // would never appear in registryIds and tool-gate.ts's
  // `!registryIds.has(name) => always allow` branch would auto-execute it
  // regardless of allowlist/deferred settings — silently breaking FR-005 for
  // every real service tool despite gate.test.ts/tool-gate.test.ts passing
  // (those tests register the capability by hand, bypassing the bridge).
  test("register adds a capability descriptor whose id equals the tool name", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), declaration(), GROUPS);

    const cap = listCapabilities().find((c) => c.id === "echo_tool");
    expect(cap).toBeTruthy();
    // 041-tool-groups: filed under the service's own declared group, not the
    // old catch-all "Service Tools" bucket.
    expect(cap?.group).toBe("test-tools");
    expect(cap?.context).toBe("tool");
    expect(cap?.description).toBe("Echoes the given text back");
  });

  test("unregister removes the capability descriptor", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), declaration(), GROUPS);
    bridge.unregister(svc("svc-a"), "echo_tool");

    expect(listCapabilities().some((c) => c.id === "echo_tool")).toBe(false);
  });

  test("unregisterOwner removes every capability descriptor it owned", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), declaration("tool_one"), GROUPS);
    await bridge.register(svc("svc-a"), declaration("tool_two"), GROUPS);

    bridge.unregisterOwner(svc("svc-a"));

    expect(listCapabilities().some((c) => c.id === "tool_one")).toBe(false);
    expect(listCapabilities().some((c) => c.id === "tool_two")).toBe(false);
  });

});

test.describe("cache re-arm (version)", () => {
  test("version increments on register and unregister so a stale consumer can detect staleness", async () => {
    const bridge = new ToolBridge();
    const v0 = bridge.version;
    await bridge.register(svc("svc-a"), declaration(), GROUPS);
    const v1 = bridge.version;
    expect(v1).toBeGreaterThan(v0);

    bridge.unregisterOwner(svc("svc-a"));
    expect(bridge.version).toBeGreaterThan(v1);
  });

  test("a tool registered after a consumer's first read is visible on the next read (assistantTools()-style re-arm)", async () => {
    const bridge = new ToolBridge();
    // Simulate a cache keyed by bridge.version, exactly like registry.ts's
    // assistantTools() cache.
    let cache: Record<string, unknown> | undefined;
    let cachedVersion = -1;
    const read = () => {
      if (cache && cachedVersion === bridge.version) return cache;
      cache = Object.fromEntries([...bridge.registry.entries()].map(([k, v]) => [k, v.declaration.name]));
      cachedVersion = bridge.version;
      return cache;
    };

    expect(Object.keys(read())).toHaveLength(0);
    await bridge.register(svc("svc-a"), declaration(), GROUPS);
    expect(Object.values(read())).toContain("echo_tool");
  });
});

test.describe("invoke — schema validation (FR-004)", () => {
  test("valid args pass validation and dispatch a tool_call", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), declaration(), GROUPS);
    let received: ToolInvocation | undefined;
    bridge.setDispatcher(async (_serviceId, invocation) => {
      received = invocation;
      return { callId: invocation.callId, result: `echo:${(invocation.args as { text: string }).text}` };
    });

    const result = await bridge.invoke("echo_tool", { text: "hello" }, CTX);

    expect(result).toBe("echo:hello");
    expect(received?.name).toBe("echo_tool");
    expect(received?.args).toEqual({ text: "hello" });
  });

  test("invalid args (missing required field) are rejected without dispatching, and log tool_call:schema-rejected", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), declaration(), GROUPS);
    let dispatched = false;
    bridge.setDispatcher(async (_serviceId, invocation) => {
      dispatched = true;
      return { callId: invocation.callId, result: "should never happen" };
    });

    const { records } = await captureLogs(async () => {
      await expect(bridge.invoke("echo_tool", {}, CTX)).rejects.toThrow();
    });

    expect(dispatched).toBe(false);
    expect(records).toContainEqual(
      expect.objectContaining({ level: "warn", component: "services.tool-bridge", msg: "tool_call:schema-rejected" }),
    );
  });

  test("invalid args (wrong type) are rejected without dispatching", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), declaration(), GROUPS);
    let dispatched = false;
    bridge.setDispatcher(async (_serviceId, invocation) => {
      dispatched = true;
      return { callId: invocation.callId, result: "should never happen" };
    });

    await expect(bridge.invoke("echo_tool", { text: 42 }, CTX)).rejects.toThrow();
    expect(dispatched).toBe(false);
  });

  test("a tool_error result from the dispatcher surfaces as a rejected invoke(), and logs tool_call:error", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), declaration(), GROUPS);
    bridge.setDispatcher(async (_serviceId, invocation): Promise<ToolInvocationResult> => ({
      callId: invocation.callId,
      error: { code: "boom", message: "the service tool threw" },
    }));

    const { records } = await captureLogs(async () => {
      await expect(bridge.invoke("echo_tool", { text: "hi" }, CTX)).rejects.toThrow(/the service tool threw/);
    });
    expect(records).toContainEqual(
      expect.objectContaining({ level: "error", component: "services.tool-bridge", msg: "tool_call:error" }),
    );
  });

  test("forwards the caller's signal to the dispatcher (039-service-tool-exposure T033)", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), declaration(), GROUPS);
    let receivedSignal: AbortSignal | undefined;
    bridge.setDispatcher(async (_serviceId, invocation, signal) => {
      receivedSignal = signal;
      return { callId: invocation.callId, result: "ok" };
    });
    const controller = new AbortController();

    await bridge.invoke("echo_tool", { text: "hi" }, { ...CTX, signal: controller.signal });

    expect(receivedSignal).toBe(controller.signal);
  });

  test("a dispatcher rejection tagged 'timeout' logs tool_call:timeout (warn), not tool_call:error", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), declaration(), GROUPS);
    bridge.setDispatcher(async () => {
      throw Object.assign(new Error("timed out waiting for tool call"), { code: "timeout" });
    });

    const { records } = await captureLogs(async () => {
      await expect(bridge.invoke("echo_tool", { text: "hi" }, CTX)).rejects.toThrow(/timed out/);
    });
    expect(records).toContainEqual(
      expect.objectContaining({ level: "warn", component: "services.tool-bridge", msg: "tool_call:timeout" }),
    );
    expect(records).not.toContainEqual(expect.objectContaining({ msg: "tool_call:error" }));
  });

  test("a dispatcher rejection tagged 'cancelled' (run abort) logs tool_call:cancelled (warn), not tool_call:error", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), declaration(), GROUPS);
    bridge.setDispatcher(async () => {
      throw Object.assign(new Error("tool call cancelled (run aborted)"), { code: "cancelled" });
    });

    const { records } = await captureLogs(async () => {
      await expect(bridge.invoke("echo_tool", { text: "hi" }, CTX)).rejects.toThrow(/cancelled/);
    });
    expect(records).toContainEqual(
      expect.objectContaining({ level: "warn", component: "services.tool-bridge", msg: "tool_call:cancelled" }),
    );
    expect(records).not.toContainEqual(expect.objectContaining({ msg: "tool_call:error" }));
  });

  test("a dispatcher rejection with no code (e.g. worker crash) logs tool_call:error", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), declaration(), GROUPS);
    bridge.setDispatcher(async () => {
      throw new Error(`worker exited before resolving tool call "x"`);
    });

    const { records } = await captureLogs(async () => {
      await expect(bridge.invoke("echo_tool", { text: "hi" }, CTX)).rejects.toThrow(/worker exited/);
    });
    expect(records).toContainEqual(
      expect.objectContaining({ level: "error", component: "services.tool-bridge", msg: "tool_call:error" }),
    );
  });

  test("invoke() without a wired dispatcher throws (never silently succeeds)", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), declaration(), GROUPS);

    await expect(bridge.invoke("echo_tool", { text: "hi" }, CTX)).rejects.toThrow(/dispatch is not wired/);
  });
});

test.describe("parallelSafe passthrough (039 → AssistantTool)", () => {
  test("a declaration's parallelSafe survives registration verbatim", async () => {
    const bridge = new ToolBridge();
    await bridge.register(svc("svc-a"), { ...declaration("read_thing"), parallelSafe: true }, GROUPS);
    await bridge.register(svc("svc-a"), declaration("write_thing"), GROUPS);

    const stored = [...bridge.registry.values()];
    const read = stored.find((t) => t.declaration.name === "read_thing");
    const write = stored.find((t) => t.declaration.name === "write_thing");

    // The bridge must not strip or invent the flag: a service that declares it
    // gets it, and one that says nothing stays sequential (the safe default).
    expect(read?.declaration.parallelSafe).toBe(true);
    expect(write?.declaration.parallelSafe).toBeUndefined();
  });
});
