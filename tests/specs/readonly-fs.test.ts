// Unit tests for ReadonlyFS (027-vfs-specfs): reads pass straight through to
// LocalFS, every write op refuses. Used for /Templates so agents can read
// BOS-owned reference material but never write it.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdirSync, writeFileSync } from "fs";
import { useTestDataDir } from "../services/_test-env";
import { ReadonlyFS } from "../../src/os/fs/readonly-fs";

function makeFixture(dir: string): string {
  const root = join(dir, "templates");
  mkdirSync(join(root, "sub"), { recursive: true });
  writeFileSync(join(root, "a.md"), "# A\n");
  writeFileSync(join(root, "sub", "b.md"), "# B\n");
  return root;
}

test("reads (list/stat/readText/readBuffer/exists) pass straight through", async () => {
  const { dir, cleanup } = useTestDataDir("readonly-fs-reads");
  try {
    const root = makeFixture(dir);
    const fs = new ReadonlyFS(root);

    const entries = await fs.list("");
    expect(entries.map((e) => e.name).sort()).toEqual(["a.md", "sub"]);

    const stat = await fs.stat("a.md");
    expect(stat.type).toBe("file");

    expect(await fs.readText("a.md")).toBe("# A\n");
    expect((await fs.readBuffer("sub/b.md")).toString("utf8")).toBe("# B\n");
    expect(await fs.exists("a.md")).toBe(true);
    expect(await fs.exists("missing.md")).toBe(false);
  } finally {
    await cleanup();
  }
});

test("every write method refuses — read-only means read-only", async () => {
  const { dir, cleanup } = useTestDataDir("readonly-fs-writes");
  try {
    const root = makeFixture(dir);
    const fs = new ReadonlyFS(root);

    await expect(fs.writeText("a.md", "hacked")).rejects.toThrow("This filesystem is read-only");
    await expect(fs.writeBuffer("a.md", Buffer.from("hacked"))).rejects.toThrow("This filesystem is read-only");
    await expect(fs.mkdir("new-dir")).rejects.toThrow("This filesystem is read-only");
    await expect(fs.remove("a.md")).rejects.toThrow("This filesystem is read-only");
    await expect(fs.rename("a.md", "z.md")).rejects.toThrow("This filesystem is read-only");
  } finally {
    await cleanup();
  }
});

// 091: a method's templates mount is LAYERED — a flavor's own files over its
// method's runtime, an active release over the pack — and the layers are
// resolved on every read, so activating or rolling back a release is seen at
// once, by every module instance, with nothing to remount.
test("layered: per file the first layer that has it wins, a listing merges the layers, roots are resolved per call", async () => {
  const { dir, cleanup } = useTestDataDir("readonly-fs-layers");
  try {
    const top = join(dir, "top");
    const base = join(dir, "base");
    mkdirSync(join(top, "templates"), { recursive: true });
    mkdirSync(join(base, "templates"), { recursive: true });
    writeFileSync(join(top, "templates", "spec.md"), "top spec\n");
    writeFileSync(join(base, "templates", "spec.md"), "base spec\n");
    writeFileSync(join(base, "templates", "plan.md"), "base plan\n");
    writeFileSync(join(top, "hooks.yml"), "top hooks\n");
    let layers = [top, base];
    const fs = new ReadonlyFS(async () => layers);

    expect(await fs.readText("templates/spec.md")).toBe("top spec\n");
    expect(await fs.readText("templates/plan.md")).toBe("base plan\n");
    expect((await fs.readBuffer("hooks.yml")).toString("utf8")).toBe("top hooks\n");
    expect((await fs.stat("templates/plan.md")).type).toBe("file");
    expect(await fs.exists("templates/plan.md")).toBe(true);
    expect(await fs.exists("templates/none.md")).toBe(false);
    expect((await fs.list("")).map((e) => e.name)).toEqual(["templates", "hooks.yml"]);
    expect((await fs.list("templates")).map((e) => e.name)).toEqual(["plan.md", "spec.md"]);
    await expect(fs.readText("templates/none.md")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.list("nowhere")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.writeText("templates/spec.md", "x")).rejects.toThrow("This filesystem is read-only");

    layers = [base];
    expect(await fs.readText("templates/spec.md"), "the next read sees the new layers").toBe("base spec\n");
  } finally {
    await cleanup();
  }
});

test("layered: nothing outside a layer is read", async () => {
  const { dir, cleanup } = useTestDataDir("readonly-fs-layers-jail");
  try {
    const root = makeFixture(dir);
    writeFileSync(join(dir, "outside.md"), "outside\n");
    const fs = new ReadonlyFS(async () => [root, join(root, "sub")]);
    // The jail clamps `..` at each layer's root: nothing outside a layer is read.
    await expect(fs.readText("../outside.md")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.exists("../outside.md")).toBe(false);
    expect(await fs.readText("../a.md")).toBe("# A\n");
  } finally {
    await cleanup();
  }
});
