import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./fixtures";

// 086 app associations: Open (double-click) uses the default app the user chose in
// Settings → Associations — or the Files app's own preview/editor when none — and
// Open with (right-click) lists every app that declared the file and changes nothing.
//
// Only built-in apps and files this spec writes through the API: nothing is assumed
// to be installed or seeded. Each test works in its own scratch folder under
// /Documents and removes it, and every test that sets an association clears it in a
// finally block (`config/app-associations.json` is shared process state).

async function mkdir(request: APIRequestContext, vfsPath: string): Promise<void> {
  expect((await request.post("/api/fs", { data: { op: "mkdir", path: vfsPath } })).ok()).toBeTruthy();
}
async function writeFile(request: APIRequestContext, vfsPath: string, content: string): Promise<void> {
  expect((await request.post("/api/fs", { data: { op: "write", path: vfsPath, content } })).ok()).toBeTruthy();
}
async function removeVfsPath(request: APIRequestContext, vfsPath: string): Promise<void> {
  await request.post("/api/fs", { data: { op: "delete", path: vfsPath } });
}
/** Replace the user's file associations (Settings' own route). */
async function setAssociations(request: APIRequestContext, files: Record<string, string>) {
  return request.patch("/api/config", { data: { namespace: "app-associations", values: { files } } });
}

async function openFilesAt(page: Page, folderName: string) {
  await page.getByTestId("dock-files").click();
  const win = page.getByTestId("window-files");
  await expect(win).toBeVisible();
  await win.getByRole("button", { name: "root" }).click();
  await win.locator('[data-testid="files-entry"][data-name="Documents"]').dblclick();
  await win.locator(`[data-testid="files-entry"][data-name="${folderName}"]`).dblclick();
  return win;
}

type Capable = { appId: string; label: string; icon: string };
type Answer = { mime: string; open: { appId: string } | null; capable: Capable[] };
const answerFor = async (request: APIRequestContext, path: string): Promise<Answer> => {
  const res = await request.get(`/api/associations/file?path=${encodeURIComponent(path)}`);
  expect(res.ok()).toBeTruthy();
  return (await res.json()) as Answer;
};

test.describe("Open with: every app that declared the file", () => {
  test("html-viewer lists for an .html file, with its own label and icon, and nothing is the default", async ({ request }) => {
    const dir = `/Documents/e2e-assoc-api-${Date.now()}`;
    await mkdir(request, dir);
    await writeFile(request, `${dir}/report.html`, "<h1>hi</h1>");
    try {
      const a = await answerFor(request, `${dir}/report.html`);
      expect(a.mime).toBe("text/html");
      expect(a.open).toBeNull();
      const viewer = a.capable.find((c) => c.appId === "html-viewer");
      // Hidden from the dock, and still a valid handler.
      expect(viewer).toMatchObject({ label: "Web View", icon: "Code2" });
    } finally {
      await removeVfsPath(request, dir);
    }
  });

  test("it also lists for video, image and audio files — by family, with no per-type code", async ({ request }) => {
    const dir = `/Documents/e2e-assoc-media-${Date.now()}`;
    await mkdir(request, dir);
    for (const f of ["clip.mp4", "pic.png", "song.mp3"]) await writeFile(request, `${dir}/${f}`, "x");
    try {
      for (const f of ["clip.mp4", "pic.png", "song.mp3"]) {
        expect((await answerFor(request, `${dir}/${f}`)).capable.map((c) => c.appId)).toContain("html-viewer");
      }
    } finally {
      await removeVfsPath(request, dir);
    }
  });
});

test.describe("Open: the default the user chose, else the Files app", () => {
  test("nothing configured: double-click opens an .html file in the Files app's own editor", async ({ page }) => {
    const folderName = `e2e-assoc-fallback-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    await writeFile(page.request, `${dir}/report.html`, "<h1>source, not rendered</h1>");
    try {
      const win = await openFilesAt(page, folderName);
      await win.locator('[data-testid="files-entry"][data-name="report.html"]').dblclick();
      await expect(win.locator("textarea")).toHaveValue("<h1>source, not rendered</h1>");
      await expect(page.getByTestId("window-html-viewer")).toHaveCount(0);
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("text/html → html-viewer: double-click opens a rendered preview", async ({ page }) => {
    const folderName = `e2e-assoc-open-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    await writeFile(page.request, `${dir}/report.html`, "<h1>rendered by web_view</h1>");
    expect((await setAssociations(page.request, { "text/html": "html-viewer" })).ok()).toBeTruthy();
    try {
      const win = await openFilesAt(page, folderName);
      await win.locator('[data-testid="files-entry"][data-name="report.html"]').dblclick();
      const preview = page.getByTestId("window-html-viewer");
      await expect(preview).toBeVisible();
      await expect(preview.frameLocator("iframe").locator("h1")).toHaveText("rendered by web_view");
    } finally {
      await setAssociations(page.request, {});
      await removeVfsPath(page.request, dir);
    }
  });

  test("a previewed page loads the CSS and JS sitting beside it", async ({ page }) => {
    // Kept from 036: the document must be served from a PATH-shaped URL, or a
    // relative href resolves against /api/fs/ and 404s (an unstyled or blank page).
    const folderName = `e2e-assoc-relative-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    await writeFile(page.request, `${dir}/style.css`, "h1{color:rgb(0,128,0)}");
    await writeFile(page.request, `${dir}/app.js`, `document.body.insertAdjacentHTML("beforeend","<p id=late>built by app.js</p>")`);
    await writeFile(page.request, `${dir}/index.html`, `<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><h1>styled</h1><script src="app.js"></script></body></html>`);
    expect((await setAssociations(page.request, { ".html": "html-viewer" })).ok()).toBeTruthy();
    try {
      const win = await openFilesAt(page, folderName);
      await win.locator('[data-testid="files-entry"][data-name="index.html"]').dblclick();
      const frame = page.getByTestId("window-html-viewer").frameLocator("iframe");
      await expect(frame.locator("h1")).toHaveCSS("color", "rgb(0, 128, 0)");
      await expect(frame.locator("#late")).toHaveText("built by app.js");
    } finally {
      await setAssociations(page.request, {});
      await removeVfsPath(page.request, dir);
    }
  });

  test("an association is refused for an app that did not declare the type", async ({ request }) => {
    const res = await setAssociations(request, { "video/*": "files" });
    expect(res.status()).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/does not declare video\/\*/);
  });
});

test.describe("Right-click → Open with: opens once, changes nothing", () => {
  test("the menu lists Web View and Files; picking Web View opens it and leaves the default alone", async ({ page }) => {
    const folderName = `e2e-assoc-menu-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    await writeFile(page.request, `${dir}/report.html`, "<h1>once</h1>");
    try {
      const win = await openFilesAt(page, folderName);
      await win.locator('[data-testid="files-entry"][data-name="report.html"]').click({ button: "right" });

      const menu = page.getByTestId("files-context-menu");
      await expect(menu.getByTestId("files-context-menu-open-app")).toHaveText("Files");
      await expect(menu.locator('[data-testid="files-open-with"][data-app="html-viewer"]')).toHaveText(/Open with Web View/);
      await expect(menu.getByTestId("files-open-with-files")).toBeVisible();

      await menu.locator('[data-testid="files-open-with"][data-app="html-viewer"]').click();
      const preview = page.getByTestId("window-html-viewer");
      await expect(preview.frameLocator("iframe").locator("h1")).toHaveText("once");

      // The pick set nothing: Open still has no app for this file.
      expect((await answerFor(page.request, `${dir}/report.html`)).open).toBeNull();
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("with a default set, the menu marks it; Open names it", async ({ page }) => {
    const folderName = `e2e-assoc-default-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    await writeFile(page.request, `${dir}/report.html`, "<h1>x</h1>");
    expect((await setAssociations(page.request, { "text/html": "html-viewer" })).ok()).toBeTruthy();
    try {
      const win = await openFilesAt(page, folderName);
      await win.locator('[data-testid="files-entry"][data-name="report.html"]').click({ button: "right" });
      const menu = page.getByTestId("files-context-menu");
      await expect(menu.getByTestId("files-context-menu-open-app")).toHaveText("Web View");
      await expect(menu.locator('[data-testid="files-open-with"][data-app="html-viewer"]').getByTestId("files-open-with-default")).toBeVisible();
    } finally {
      await setAssociations(page.request, {});
      await removeVfsPath(page.request, dir);
    }
  });
});

test.describe("Settings → Associations", () => {
  async function openAssociations(page: Page) {
    await page.getByTestId("dock-settings").click();
    await page.getByRole("button", { name: "Associations", exact: true }).click();
    await expect(page.getByTestId("associations-tab")).toBeVisible();
  }

  test("add an association for an extension; the row is offered only apps that declared it; remove it", async ({ page }) => {
    await openAssociations(page);
    await page.getByTestId("associations-add").click();
    await page.getByTestId("association-key").fill(".html");
    // BOS says what it made of the key, and offers only apps that declared it.
    await expect(page.getByTestId("association-key-hint")).toContainText("text/html");
    await expect(page.getByTestId("association-app").locator("option")).toContainText(["Web View — via text/html"]);
    try {
      await page.getByTestId("association-add").click();
      const row = page.getByTestId("association-.html");
      await expect(row).toBeVisible();
      await expect(page.getByTestId("association-app-.html")).toHaveValue("html-viewer");
      await row.getByTestId("association-remove-.html").click();
      await expect(row).toHaveCount(0);
    } finally {
      await setAssociations(page.request, {});
    }
  });

  test("a bad key is explained; a key nothing declared cannot be added", async ({ page }) => {
    await openAssociations(page);
    await page.getByTestId("associations-add").click();
    await page.getByTestId("association-key").fill("video/");
    await expect(page.getByTestId("association-key-hint")).toContainText("is not a file type");
    await page.getByTestId("association-key").fill("application/zip");
    await expect(page.getByTestId("association-add")).toBeDisabled();
  });

  test("Check a file explains what Open will do, and why", async ({ page }) => {
    const dir = `/Documents/e2e-assoc-check-${Date.now()}`;
    await mkdir(page.request, dir);
    await writeFile(page.request, `${dir}/notes.md`, "# hi");
    try {
      await openAssociations(page);
      await page.getByTestId("check-file-path").fill(`${dir}/notes.md`);
      await page.getByTestId("check-file-go").click();
      await expect(page.getByTestId("check-file-result")).toContainText("text/markdown");
      await expect(page.getByTestId("check-file-open-uses")).toContainText("Files — its text editor");
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });

  test("Change default… in the Files menu opens Settings with that file checked", async ({ page }) => {
    const folderName = `e2e-assoc-change-${Date.now()}`;
    const dir = `/Documents/${folderName}`;
    await mkdir(page.request, dir);
    await writeFile(page.request, `${dir}/report.html`, "<h1>x</h1>");
    try {
      const win = await openFilesAt(page, folderName);
      await win.locator('[data-testid="files-entry"][data-name="report.html"]').click({ button: "right" });
      await page.getByTestId("files-open-with-change-default").click();
      await expect(page.getByTestId("check-file-path")).toHaveValue(`${dir}/report.html`);
      await expect(page.getByTestId("check-file-result")).toContainText("text/html");
    } finally {
      await removeVfsPath(page.request, dir);
    }
  });
});
