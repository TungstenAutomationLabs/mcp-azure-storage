/**
 * Settings renamed in v1.7.0, and reading them under either name.
 *
 * The customer map settings that began with `KD_` (the host application's
 * prefix, which an open-source server need not carry) are read under new
 * names, the prefix dropped. The old names still work, so a deployment's
 * existing templates keep working: a setting is read under its new name
 * first, and under its old name only when the new one is unset or empty.
 * Each setting read under its old name is recorded, so the server can warn
 * once at start-up naming both (never the value).
 *
 * @module accounts/setting-names
 */

/** Each renamed setting's new name, and the old name read when the new one is unset. */
export const RENAMED_SETTINGS = Object.freeze({
  CUSTOMER_MAP_FILE: "KD_CUSTOMER_MAP_FILE",
  CUSTOMER_MAP_SOURCE: "KD_CUSTOMER_MAP_SOURCE",
  CUSTOMER_STORAGE_PREFIX: "KD_CUSTOMER_STORAGE_PREFIX",
  CUSTOMER_MAP_MAX_CUSTOMERS: "KD_CUSTOMER_MAP_MAX_CUSTOMERS",
  CUSTOMER_MAP_REREAD_SECONDS: "KD_CUSTOMER_MAP_REREAD_SECONDS",
  CUSTOMER_MAP_PUBLIC_KEYS: "KD_CUSTOMER_MAP_PUBLIC_KEYS",
  CUSTOMER_MAP_CELL_ID: "KD_CELL_ID",
  CUSTOMER_MAP_MAX_AGE_DAYS: "KD_CUSTOMER_MAP_MAX_AGE_DAYS",
} as const);

/** A renamed setting's new name. */
export type SettingName = keyof typeof RENAMED_SETTINGS;

/** A setting read under its old name, or set under both (the new name's value is used). */
export interface OldSettingName {
  readonly oldName: string;
  readonly newName: SettingName;
  /** True when both names are set: the old one is ignored. */
  readonly ignored: boolean;
}

/** A setting's value and the name it was read under (for messages that name the setting). */
export interface ReadSetting {
  /** The value, trimmed; undefined when neither name is set. */
  readonly value: string | undefined;
  /** The name it was read under: the new name unless only the old one is set. */
  readonly name: string;
}

/** Whether an environment value counts as set: present and not blank. */
function isSet(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "";
}

/** Reads renamed settings from one environment, and remembers which were read under an old name. */
export class RenamedSettingReader {
  private readonly old: OldSettingName[] = [];

  constructor(private readonly env: NodeJS.ProcessEnv) {}

  /** The setting `name`, under its new name or else its old one. */
  read(name: SettingName): ReadSetting {
    const oldName = RENAMED_SETTINGS[name];
    const current = this.env[name];
    const previous = this.env[oldName];
    if (isSet(current)) {
      if (isSet(previous)) this.old.push(Object.freeze({ oldName, newName: name, ignored: true }));
      return { value: current.trim(), name };
    }
    if (isSet(previous)) {
      this.old.push(Object.freeze({ oldName, newName: name, ignored: false }));
      return { value: previous.trim(), name: oldName };
    }
    return { value: undefined, name };
  }

  /** The settings read so far under an old name, or set under both. */
  oldNames(): readonly OldSettingName[] {
    return Object.freeze([...this.old]);
  }
}
