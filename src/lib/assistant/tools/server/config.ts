import "server-only";
import type { AssistantTool } from "../../tools";
import { serverTool, schema, p } from "./util";
import { listConfigSchemas, getRegistration } from "@/lib/config/registry";
import type { ConfigField } from "@/lib/config/types";
import { coerceMapField } from "@/lib/config/map-field";
import { isBlankSecret, maskConfigValues } from "@/lib/config/mask";

// Configuration tools, ported from ConfigActions.tsx: every registered config
// namespace is readable/writable by the assistant. Secret values are masked on
// read and empty secrets are skipped on write — the one policy of
// src/lib/config/mask.ts, which /api/config uses too.

function coerce(fields: ConfigField[], input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (!(f.key in input)) continue;
    const v = input[f.key];
    if (f.secret && isBlankSecret(v)) continue; // a blank secret keeps the stored one
    if (f.type === "number") {
      const n = Number(v);
      if (!Number.isNaN(n) && v !== "") out[f.key] = n;
    } else if (f.type === "boolean") {
      out[f.key] = v === "false" ? false : !!v;
    } else if (f.type === "map") {
      out[f.key] = coerceMapField(f.key, v);
    } else {
      out[f.key] = v;
    }
  }
  return out;
}

export function configTools(): Record<string, AssistantTool> {
  return {
    config_list: serverTool(
      "config_list",
      "List all configurable settings namespaces and their fields.",
      schema(),
      async () => {
        const out: unknown[] = [];
        for (const s of listConfigSchemas()) {
          const reg = getRegistration(s.namespace);
          if (!reg) continue;
          const raw = await reg.load();
          out.push({
            namespace: s.namespace,
            title: s.title,
            fields: s.fields.map((f) => f.key),
            values: maskConfigValues(s.fields, raw).values,
          });
        }
        return JSON.stringify(out);
      },
    ),

    config_set: serverTool(
      "config_set",
      "Update a configuration value. Use listConfigurableSettings to discover namespaces and field keys.",
      schema(
        {
          namespace: p.str("Config namespace, e.g. ai-provider, appearance, dev-harness"),
          key: p.str("Field key"),
          value: p.str("New value"),
        },
        ["namespace", "key", "value"],
      ),
      async (input) => {
        const namespace = String(input.namespace ?? "");
        const key = String(input.key ?? "");
        const reg = getRegistration(namespace);
        if (!reg) return `Error: config_set: Unknown config namespace: ${namespace} — call config_list to see valid namespaces.`;
        const patch = coerce(reg.schema.fields, { [key]: input.value });
        await reg.save(patch);
        return `Updated ${namespace}.${key}.`;
      },
    ),
  };
}
