// 086: GET /api/mime?name=… — what the resolver says the NAMES are; how the
// browser asks without keeping an extension list of its own (web_view uses it).
//
//   npm run test:unit -- tests/files/mime-route.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { GET } from "../../src/app/api/mime/route";
import { useTestDataDir } from "../services/_test-env";
import { setUpAssociationsEnv, type Env } from "../associations/_fixture";

let env: Env;
test.beforeEach(() => {
  env = setUpAssociationsEnv(useTestDataDir("mime-route"));
});
test.afterEach(() => env.cleanup());

const ask = (...names: string[]) => GET(new NextRequest(`http://bos/api/mime?${names.map((n) => `name=${encodeURIComponent(n)}`).join("&")}`));

test("each name is answered, in order — null for a name no rule knows", async () => {
  const res = await ask("clip.mp4", "a.png", "mystery", "notes.md");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ mimes: ["video/mp4", "image/png", null, "text/markdown"] });
});

test("no name is a 400", async () => {
  expect((await ask()).status).toBe(400);
});
