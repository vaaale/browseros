// Reproduction: any file on the host could be sent out through Telegram.
//
// `readForUpload` in src/lib/integrations/services/telegram/adapters/bot.ts
// decided by the path's TEXT whether to go through the VFS:
//
//   if (pathish.startsWith("/") && !pathish.startsWith("/home/") &&
//       !pathish.startsWith("/tmp/") && !pathish.startsWith("/var/")) {
//     const data = await vfsReadBuffer(pathish);          // the jail
//   }
//   const data = await fs.readFile(pathish);              // anything else
//
// so a relative path, or anything under /home/, /tmp/ or /var/, was read
// straight off the host — and the tool descriptions advertised it ("BOS VFS
// path or absolute filesystem path to upload"). One invoke,
//
//   messages_send_document {"chatId":"…","path":"data/.integrations-key"}
//
// uploaded the key that decrypts every stored credential to any chat.
//
// Expected behaviour: `path` is a VFS path (it starts with "/") and is read
// through the VFS and its real-location jail, nothing else; any other path is
// refused before a byte is read or a request is made. Here the secret is this
// sandbox's own key file (never the checkout's): by its absolute host path, by
// its path relative to the server's working directory, and through a link
// planted in the VFS.
//
// Run: npm run test:unit -- tests/integrations/telegram-upload-jail.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { keyfilePath } from "../../src/lib/integrations/paths";
import { writeText } from "../../src/os/vfs";
import { connectTestBot, invokeBot, openTelegramSandbox, stubTelegramApi, type TelegramStub } from "./_telegram-fixture";

async function rig(label: string): Promise<{ dir: string; api: TelegramStub; dispose: () => Promise<void> }> {
  const { dir, dispose } = openTelegramSandbox(label);
  const api = stubTelegramApi();
  await connectTestBot(); // creates <dir>/.integrations-key
  return {
    dir,
    api,
    dispose: async () => {
      api.restore();
      await dispose();
    },
  };
}

const uploads = (api: TelegramStub) => api.calls.filter((c) => c.method === "sendDocument" || c.method === "sendPhoto");

test.describe("Telegram uploads read only the VFS", () => {
  test("a host file is not uploaded — by absolute path, by relative path, or as a photo", async () => {
    const r = await rig("tg-upload-host");
    try {
      const key = keyfilePath();
      expect(key.startsWith(r.dir)).toBe(true);
      await fs.access(key);

      // Relative: not a VFS path at all — refused by name, before any read.
      for (const method of ["messages_send_document", "messages_send_photo"] as const) {
        const { status, body } = await invokeBot(method, { chatId: "4242", path: path.relative(process.cwd(), key) });
        expect(status, method).toBe(400);
        expect(body.error?.message).toMatch(/not a VFS path/);
      }
      // Absolute: a VFS path, so it names <vfs>/home/…, which does not exist.
      for (const method of ["messages_send_document", "messages_send_photo"] as const) {
        const { status } = await invokeBot(method, { chatId: "4242", path: key });
        expect(status, method).toBeGreaterThanOrEqual(400);
      }
      expect(uploads(r.api)).toHaveLength(0);
    } finally {
      await r.dispose();
    }
  });

  test("a link planted in the VFS that leads out of it is not followed", async () => {
    const r = await rig("tg-upload-link");
    try {
      await writeText("/Documents/placeholder.txt", "x"); // creates the VFS tree
      await fs.symlink(keyfilePath(), path.join(r.dir, "vfs", "Documents", "leak.bin"));

      const { status } = await invokeBot("messages_send_document", { chatId: "4242", path: "/Documents/leak.bin" });
      expect(status).toBeGreaterThanOrEqual(400);
      expect(uploads(r.api)).toHaveLength(0);
    } finally {
      await r.dispose();
    }
  });

  test("a VFS file is uploaded under its own name", async () => {
    const r = await rig("tg-upload-vfs");
    try {
      await writeText("/Documents/report.txt", "quarterly numbers");
      const { status } = await invokeBot("messages_send_document", { chatId: "4242", path: "/Documents/report.txt", caption: "Q3" });
      expect(status).toBe(200);

      const [call] = uploads(r.api);
      expect(call?.method).toBe("sendDocument");
      const file = call!.form!.get("document") as File;
      expect(file.name).toBe("report.txt");
      expect(await file.text()).toBe("quarterly numbers");
      expect(call!.form!.get("chat_id")).toBe("4242");
    } finally {
      await r.dispose();
    }
  });
});
