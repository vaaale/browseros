# Configuration system (pluggable Settings tabs = assistant tools)

A feature registers a **config namespace**; that single registration yields **both**
a Settings tab **and** assistant configuration tools. This is the preferred way to
make any value user‑editable.

---

## Pieces

- **`src/lib/config/types.ts`** — `ConfigSchema` (`namespace`, `title`,
  `description?`, `order?`, `fields: ConfigField[]`, `customComponent?`) and
  `ConfigField` (`key`, `label`, `type: text|password|number|boolean|select|
  textarea`, `options?`, `secret?`). `ConfigSchemaView` adds `values` (secrets
  blanked) + `secretsSet`.
- **`src/lib/config/registry.ts`** — `REGISTRATIONS: ConfigRegistration[]`, each
  `{ schema, load(), save(patch) }`. Helpers: `listConfigSchemas()`,
  `getRegistration(ns)`, `getConfigValue(ns, key)`. `listConfigSchemas()` is the
  single point where built‑ins and plugin panels are merged **and ordered**: it
  returns them sorted **A→Z by `title`** (case‑insensitive, tie‑broken by
  `namespace`), so the sidebar stays alphabetical as modules are added. A schema
  with **`drawnIn`** is listed but is not a tab: another tab draws it. An item's
  voice-engine panel is `drawnIn: "voice"` when none of the item's engines is an
  audio sink (066 FR-020, `voiceDrawsPanel`) — the sidebar leaves it out,
  `checkSettingsLink` answers a link to it with the tab that draws it, and
  `/api/config` and the assistant's config tools reach it as before.
- **`src/lib/config/store.ts`** — generic per‑namespace JSON at
  `data/config/<ns>.json` (`readNamespace` / `patchNamespace`). Some namespaces
  delegate to their own stores instead (provider → `provider.ts`, appearance →
  `settings.ts`). A namespace with no file yet reads as `{}`; a file that exists
  but cannot be read or parsed **throws**, because read as `{}` the next
  `patchNamespace` would write one field back and wipe the rest. `GET /api/config`
  contains such a failure per namespace — the schema carries `loadError`, its tab
  shows it, and every other tab still loads
  (`tests/config/config-store-damaged.test.ts`). Writes to one namespace run one at a time, in order —
  a patch reads and writes inside its own turn — so two changes at once both
  land (`tests/config/config-patch-race.test.ts`). A caller that reads, edits
  and then calls `writeNamespace` is outside that turn: use `patchNamespace`.
  Every write says so to the log's redaction of declared secrets
  (`secretValuesChanged()`), so a changed secret is redacted at once.

---

## HTTP

`/api/config`:

- **GET** → `{ schemas: ConfigSchemaView[] }` — all schemas with current `values`
  (secret fields blanked) and `secretsSet`. The masking is one policy,
  `src/lib/config/mask.ts` (`maskConfigValues`, `maskSecrets`, `isBlankSecret`),
  used by this route, the assistant's `config_list`/`config_set` and a service's
  config (`/api/services/<id>/config`, its manifest's `secretFields`) alike.
- **PATCH** `{ namespace, values }` → calls that registration's `save`.

The same schema is **auto‑exposed to the assistant** as the
`listConfigurableSettings` / `updateSetting` actions
([Actions & tools](../assistant/actions-and-tools.md)) — so adding a tab gives the
agent a config tool for free.

---

## Rendering (`src/apps/settings/index.tsx`)

The Settings app fetches `/api/config` and renders a tab per schema. If
`schema.customComponent` is set, a mapped React component renders instead of the
generic `<ConfigForm>`. Current `CUSTOM_TABS`:

```
appearance → AppearanceTab      ai-provider → ProviderSettings
assistant  → AssistantTab       skills      → SkillsTab
apps       → AppsTab            dev-harness → DevHarnessTab
datafs     → DataFsTab          self-modification → VersionsTab
```

Namespaces with `fields: []` + a `customComponent` are pure custom UIs (no generic
form).

---

## Registered namespaces (today)

Listed below by `order` for historical reference — note that `order` no longer
drives sidebar position (see `listConfigSchemas()` above); the sidebar is A→Z by
title and `order` is retained only as inert schema data.

| Namespace | Title | order | UI |
|---|---|---|---|
| `assistant` | Assistant | 5 | custom |
| `skills` | Skills | 6 | custom |
| `apps` | Apps | 8 | custom |
| `appearance` | Appearance | 10 | fields → `settings.ts` |
| `ai-provider` | AI Provider | 20 | custom → `provider.ts` |
| `dev-harness` | Dev Harness | 30 | custom → `config/store` |
| `datafs` | Data Isolation | 35 | custom |
| `self-modification` | Versions | 36 | custom |
| `browser-automation` | Browser Automation | 40 | generic fields → `config/store` |

---

## Adding a tab (recipe)

1. Add a `ConfigRegistration` to `REGISTRATIONS` in `registry.ts`
   (`schema.namespace`, `title`, `fields` and/or `customComponent`;
   `load`/`save`). For simple key/values, `save` can use `patchNamespace(ns, patch)`.
   You do **not** need to pick a position: the sidebar sorts A→Z by `title`, so a
   new tab slots itself in. (`order` is still accepted on the schema, but nothing
   reads it for ordering.)
2. For a custom UI, add `src/components/apps/settings/MyTab.tsx` and map it in
   `CUSTOM_TABS` in `src/apps/settings/index.tsx` by the `customComponent` key.
3. The fields are auto‑exposed to the assistant via `updateSetting` — no extra work.
4. Mark sensitive fields `secret: true` so they're masked in `/api/config` and
   the assistant's config tools, and their value is redacted from the log
   wherever it appears (`src/lib/config/secret-values.ts`, central logging
   FR-005a). A namespace that keeps its values somewhere other than the config
   store or `provider.json` calls `secretValuesChanged()` after it writes, so
   a changed secret is redacted from the next record on.
