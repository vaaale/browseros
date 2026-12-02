// Pluggable configuration system: features/apps register a config "schema"
// (a settings tab) whose fields render in Settings and are auto-exposed to the
// assistant as configuration tools.

/** `map` (086): a keyed list of text values — `Record<string, string>` — for a
 *  namespace drawn by a custom component (Settings → Associations). A custom tab
 *  draws it, so ConfigForm never renders one. */
export type ConfigFieldType = "text" | "password" | "number" | "boolean" | "select" | "textarea" | "map";

export interface ConfigOption {
  value: string;
  label: string;
}

export interface ConfigField {
  key: string;
  label: string;
  type: ConfigFieldType;
  description?: string;
  placeholder?: string;
  options?: ConfigOption[];
  /** Secret values are never returned in plaintext by the API. */
  secret?: boolean;
  /**
   * URL from which the frontend fetches select options at render time.
   * When set, the field renders as a select regardless of declared `type`.
   * The endpoint may return `{ options: (string | ConfigOption)[] }`, a bare
   * array of strings, or a bare array of `{ value, label }` — extraction is
   * handled by ConfigForm.
   */
  optionsEndpoint?: string;
}

export interface ConfigSchema {
  namespace: string;
  title: string;
  description?: string;
  fields: ConfigField[];
  /** If set, Settings renders this client component instead of the generic form. */
  customComponent?: string;
  order?: number;
  /** What an app may open this tab at (068 ADR-9): its sections, and the kind
   *  of item it can select. Absent: the tab opens, and has neither. */
  link?: { sections?: readonly string[]; item?: "agent" | "file" };
  /** The tab that draws this namespace, when it has no tab of its own (066
   *  FR-020): an item's voice-engine panel is drawn only in Settings → Voice.
   *  Still listed — a page reads and saves it through /api/config, and the
   *  assistant's config tools find it — but the sidebar leaves it out, and a
   *  link to it opens the tab named here. */
  drawnIn?: string;
}

export interface ConfigSchemaView extends ConfigSchema {
  /** Current values; secret fields are blanked. */
  values: Record<string, unknown>;
  /** Which secret fields currently have a value set. */
  secretsSet: Record<string, boolean>;
  /** Set when this namespace's stored settings could not be read (e.g. a
   *  damaged file). The tab shows it; every other namespace still loads. */
  loadError?: string;
}
