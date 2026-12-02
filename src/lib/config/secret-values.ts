import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { dataDir } from "@/os/data-dir";
import { orAbsent } from "@/os/path-exists";
import type { ConfigRegistration } from "@/lib/config/registry";
import type { ConfigSchema } from "@/lib/config/types";
// The one log redaction (004 FR-005, FR-005a).
import { redactSecrets } from "../../../tools/supervisor/redact.cjs";

// The CURRENT values of every secret BOS holds — each config field declared
// `secret: true` (002-configuration-system FR-003: the built-in ones and an
// item panel's `secretFields`), a service's `secretFields`, and the stores
// listed at `heldSources` (the voice key, the encrypted secrets store, the MCP
// servers' credentials, Dev Harness's credential files) — which BOS's logging
// and git-ops.log replace wherever
// they appear in a record before it leaves the process (004-central-logging
// FR-005a; the replacing is `redactSecrets`' literal rule,
// tools/supervisor/redact.cjs). The Supervisor cannot know them; BOS does.
//
// Read through each namespace's own `load`, so a value comes from wherever that
// namespace keeps it (provider.json, data/config/<ns>.json, the environment's
// ANTHROPIC_API_KEY) — and, for a service whose manifest declares
// `secretFields`, from its `<id>.json` (003-item-services). Kept until a
// setting is written: every writer of a setting calls `secretValuesChanged()`
// — the config store (every namespace file) and the provider settings
// (provider.json); a service's file, which its own worker may write, is
// stamped by its stat instead. The cache is also keyed by the data dir and by
// WHICH fields are declared secret, so an item panel or a service registered or
// removed is seen at once without a hook.
//
// The list is never logged, and nothing here logs through the logger: this
// runs inside a log flush. A namespace whose settings cannot be read is said on
// stderr, with its cause, and its values are left out until the next write —
// a deliberate containment: refusing every log line while one settings file is
// damaged would hide the very records that explain the damage.

interface Cache {
  key: string;
  generation: number;
  values: readonly string[];
}

interface State {
  generation: number;
  cache: Cache | null;
}

// On globalThis: a setting written from a route handler's module graph must
// invalidate the cache the logger reads in instrumentation's graph.
const g = globalThis as unknown as { __bosDeclaredSecretValues?: State };
function state(): State {
  return (g.__bosDeclaredSecretValues ??= { generation: 0, cache: null });
}

/** A setting was written: the next record is redacted with the values as they
 *  are now. Called by every writer of settings. */
export function secretValuesChanged(): void {
  state().generation += 1;
}

/** Where secrets are kept: what to read, and — for a store BOS does not
 *  write alone, or that has no `secretValuesChanged` hook — a stamp that
 *  changes when it is written. `read` answers the secret values themselves. */
interface SecretSource {
  label: string;
  stamp: unknown;
  read: () => Promise<readonly string[]>;
}

/** A file's identity and last write, or null when it is not there: a
 *  rename-over (every atomic write) or an edit in place both change it. */
async function fileStamp(file: string): Promise<unknown> {
  const st = await orAbsent(fs.stat(file));
  return st ? [file, st.ino, st.size, st.mtimeMs] : [file, null];
}

/** Every config namespace that declares a secret field. Written only through
 *  BOS (the store and the provider settings call `secretValuesChanged`). */
function namespaceSources(schemas: ConfigSchema[], getRegistration: (ns: string) => ConfigRegistration | undefined): SecretSource[] {
  const out: SecretSource[] = [];
  for (const schema of schemas) {
    const keys = schema.fields.filter((f) => f.secret).map((f) => f.key);
    const reg = getRegistration(schema.namespace);
    if (!keys.length || !reg) continue;
    out.push({
      label: `the settings of "${schema.namespace}"`,
      stamp: keys,
      read: async () => {
        const stored = await reg.load();
        return keys.map((k) => stored[k]).filter((v): v is string => typeof v === "string" && !!v);
      },
    });
  }
  return out;
}

/** Every registered service that declares `secretFields` (keys of its
 *  `<id>.json`). Its worker may write that file itself, so the file's stat is
 *  the stamp: any write, by anyone, is seen at the next record. */
async function serviceSources(): Promise<SecretSource[]> {
  const { serviceRegistry } = await import("@/core/service/ServiceRegistry");
  const { readServiceConfigFile } = await import("@/core/service/service-config");
  const out: SecretSource[] = [];
  for (const def of serviceRegistry().getAllServices()) {
    const keys = def.manifest.secretFields ?? [];
    if (!keys.length) continue;
    out.push({
      label: `the config of service "${def.id}"`,
      stamp: [keys, await fileStamp(path.join(def.configDirPath, `${def.id}.json`))],
      read: async () => {
        const stored = await readServiceConfigFile(def, def.id);
        return keys.map((k) => stored?.[k]).filter((v): v is string => typeof v === "string" && !!v);
      },
    });
  }
  return out;
}

/** The secrets BOS holds outside the config registry, each read through its
 *  one reader and stamped by its file(s):
 *  - the voice OpenAI key (voice-config.json);
 *  - the encrypted store (integrations/secrets.json): git remotes' tokens and
 *    SSH keys, providers' and integrations' OAuth tokens and client secrets,
 *    webhook secrets, Telegram's session — `SecretsStore.secretValues`, which
 *    says which of its entries could not be decrypted;
 *  - the MCP servers' apiKey, credential headers and environment;
 *  - Dev Harness's pasted credential files, which the CLIs also rewrite.
 *  Not here, because BOS never holds the value: a headless-client secret
 *  (service-secrets.ts keeps only its salted hash; credentials-index.json a
 *  fast hash). Nor the integrations keyfile: binary key material BOS never
 *  handles as text. */
async function heldSources(): Promise<SecretSource[]> {
  const voice = await import("@/lib/voice/config");
  const { getSecretsStore } = await import("@/lib/integrations/secrets/store");
  const { secretsFile } = await import("@/lib/integrations/paths");
  const mcp = await import("@/lib/mcp/store");
  const harness = await import("@/lib/devharness/harness-config");
  return [
    { label: "the voice settings", stamp: await fileStamp(voice.voiceConfigFile()), read: voice.voiceSecretValues },
    {
      label: "the encrypted secrets store",
      stamp: await fileStamp(secretsFile()),
      read: async () => {
        const { values, failures } = await getSecretsStore().secretValues();
        if (failures.length) {
          console.error(`logging: ${failures.length} entr${failures.length === 1 ? "y" : "ies"} of the encrypted secrets store could not be decrypted, so their values are not redacted from the log: ${failures.join("; ")}`);
        }
        return values;
      },
    },
    // BOS_MCP_SERVERS (the fallback when there is no file) is fixed for the process.
    { label: "the MCP servers' settings", stamp: await fileStamp(mcp.mcpServersFile()), read: mcp.mcpSecretValues },
    {
      label: "Dev Harness's credential files",
      stamp: await Promise.all(harness.harnessCredentialFiles().map(fileStamp)),
      read: harness.harnessCredentialSecrets,
    },
  ];
}

/** The current value of every secret BOS holds — declared settings and the
 *  stores of `heldSources` — that has one. */
export async function currentSecretValues(): Promise<readonly string[]> {
  // Imported here, not at load: the config store and the provider settings
  // import THIS module to say they were written, and the registry imports them.
  const { listConfigSchemas, getRegistration } = await import("@/lib/config/registry");
  const s = state();
  const generation = s.generation;
  const sources = [...namespaceSources(listConfigSchemas(), getRegistration), ...(await serviceSources()), ...(await heldSources())];
  const key = JSON.stringify([dataDir(), sources.map(({ label, stamp }) => [label, stamp])]);
  if (s.cache && s.cache.key === key && s.cache.generation === generation) return s.cache.values;

  const values = new Set<string>();
  for (const source of sources) {
    let found: readonly string[];
    try {
      found = await source.read();
    } catch (err) {
      console.error(`logging: ${source.label} could not be read, so its secret values are not redacted from the log until it is saved again`, err);
      continue;
    }
    for (const v of found) if (v) values.add(v);
  }
  const list = [...values];
  // Cached under the generation it was READ at: a write during the read
  // leaves it stale, and the next call reads again.
  s.cache = { key, generation, values: list };
  return list;
}

/** `value` with every secret BOS holds replaced, by the one log redaction —
 *  for a writer of a log of its own (git-ops.log); the central log's sinks get
 *  the same through RedactingLogSink. */
export async function redactHeldSecrets<T>(value: T): Promise<T> {
  return redactSecrets(value, await currentSecretValues());
}

/** Forget the cached values and the generation (tests: they hold fixture
 *  secrets on globalThis, which a worker keeps across files). */
export function _resetSecretValuesForTests(): void {
  delete g.__bosDeclaredSecretValues;
}
