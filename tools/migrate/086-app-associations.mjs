#!/usr/bin/env node
// 086 — the move of what the user chose into ONE configuration:
//
//   data/system/file-handlers.json   { "<mime>": "<appId>" }          → config/app-associations.json  files
//   data/events/preferences.json     [ { eventType, preferredHandlerId } ] →                         events
//
// and the removal of the manifest-declared UI handlers 034 persisted in
// data/events/handlers.json (a handler is derived from the installed apps on every
// request now; only headless handlers are registrations).
//
// Across canonical data AND every data clone — the Supervisor runs it at startup
// (tools/supervisor/lib/data-migrations.mjs); a human runs
//
//     node tools/migrate/086-app-associations.mjs [canonicalData] [clonesDir]
//
// when BOS is run without one (its boot refuses the old layout and names this
// command). Plain Node, no BOS imports. EVERY STEP IS IDEMPOTENT: a run that
// stopped half way is finished by the next.
//
// What it cannot do is ask the installed apps whether the app a choice names still
// declares the key; BOS judges that when it reads (an association that cannot be
// honoured is skipped, with the reason, and Settings shows it).
//
// One behaviour is carried over on purpose: before 086 `html-viewer` declared
// itself the default for text/html. 086 removes app-declared defaults, so data that
// predates it gets `text/html → html-viewer` unless the user chose another — the
// same double-click they had. Data that BOS never ran on gets nothing.

import { promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SELECTIONS = "system/file-handlers.json";
const PREFERENCES = "events/preferences.json";
const HANDLERS = "events/handlers.json";
const ASSOCIATIONS = "config/app-associations.json";

async function readJson(file) {
  let raw;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return undefined;
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`086 migration: ${file} is not valid JSON (${err.message}); fix or remove it by hand, then run the migration again.`, { cause: err });
  }
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.086-${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  await fs.rename(tmp, file);
}

async function exists(p) {
  try {
    await fs.stat(p);
    return true;
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return false;
    throw err;
  }
}

async function cloneDirs(clonesDir) {
  if (!clonesDir) return [];
  let entries;
  try {
    entries = await fs.readdir(path.join(clonesDir, "bos"), { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  return entries.filter((e) => e.isDirectory() && !e.name.endsWith(".provisioning")).map((e) => path.join(clonesDir, "bos", e.name));
}

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

async function migrateOne(dir, log) {
  const selectionsFile = path.join(dir, SELECTIONS);
  const preferencesFile = path.join(dir, PREFERENCES);
  const handlersFile = path.join(dir, HANDLERS);
  const assocFile = path.join(dir, ASSOCIATIONS);

  const selections = await readJson(selectionsFile);
  const preferences = await readJson(preferencesFile);
  const handlers = await readJson(handlersFile);
  const uiRows = Array.isArray(handlers) ? handlers.filter((h) => h?.mode === "ui") : [];

  // Pre-086 data is data that still holds one of the three old things.
  const legacy = selections !== undefined || preferences !== undefined || uiRows.length > 0;
  if (!legacy) return false;
  if (selections !== undefined && !isObject(selections)) throw new Error(`086 migration: ${selectionsFile} is not an object; fix it by hand.`);
  if (preferences !== undefined && !Array.isArray(preferences)) throw new Error(`086 migration: ${preferencesFile} is not a list; fix it by hand.`);

  const stored = (await readJson(assocFile)) ?? {};
  if (!isObject(stored)) throw new Error(`086 migration: ${assocFile} is not an object; fix it by hand.`);

  const files = {};
  for (const [mime, appId] of Object.entries(selections ?? {})) {
    if (typeof appId === "string" && appId) files[mime.trim().toLowerCase()] = appId;
  }
  // The seed: html-viewer was the declared default for text/html.
  if (!("text/html" in files) && (await exists(path.join(dir, "system")))) files["text/html"] = "html-viewer";
  Object.assign(files, isObject(stored.files) ? stored.files : {}); // what is already there wins

  const events = {};
  for (const p of preferences ?? []) {
    const owner = typeof p?.preferredHandlerId === "string" ? p.preferredHandlerId.split(":")[0] : "";
    if (typeof p?.eventType === "string" && owner) events[p.eventType] = owner;
  }
  Object.assign(events, isObject(stored.events) ? stored.events : {});

  const next = { ...stored, files, ...(Object.keys(events).length ? { events } : {}) };
  await writeJson(assocFile, next);
  if (uiRows.length) await writeJson(handlersFile, handlers.filter((h) => h?.mode !== "ui"));
  // Only now, with their content safe in the new file, do the old ones go.
  await fs.rm(selectionsFile, { force: true });
  await fs.rm(preferencesFile, { force: true });
  log(`migrated ${dir}: ${Object.keys(files).length} file association(s), ${Object.keys(events).length} event association(s), ${uiRows.length} UI handler row(s) removed`);
  return true;
}

/** Run over canonical data and every data clone. Returns `{ changed }`. Throws,
 *  naming the file, on the first one it cannot read. */
export async function migrateAppAssociations({ canonicalData, clonesDir, log = () => {} }) {
  let changed = false;
  for (const dir of [canonicalData, ...(await cloneDirs(clonesDir))]) {
    if (await migrateOne(dir, log)) changed = true;
  }
  return { changed };
}

// Run directly: `node tools/migrate/086-app-associations.mjs [canonicalData] [clonesDir]`.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const repo = process.cwd();
  const canonicalData = path.resolve(process.argv[2] ?? process.env.BOS_CANONICAL_DATA ?? process.env.BOS_DATA_DIR ?? path.join(repo, "data"));
  const clonesDir = path.resolve(process.argv[3] ?? process.env.BOS_DATA_CLONES ?? path.join(repo, "bos-data-clones"));
  migrateAppAssociations({ canonicalData, clonesDir, log: (m) => console.log(m) }).then(
    ({ changed }) => console.log(changed ? "086 migration: done." : "086 migration: nothing to do."),
    (err) => {
      console.error(err.message);
      process.exitCode = 1;
    },
  );
}
