import type { BaseProviderConfig } from "@/common/config/schemas/providersConfig";

/**
 * Provider credentials that the credential broker holds. In memory a secret field holds a
 * placeholder, which the broker swaps for the value on the way to the provider. On disk the field
 * is absent and `credentialRefs` names the placeholder instead: a Xum from before the broker keeps
 * the unknown field and shows the provider as not configured, where it would send a placeholder
 * as the key.
 */
export const CREDENTIAL_PLACEHOLDER = /xumcred_[0-9a-f]{32}/;
const WHOLE_PLACEHOLDER = /^xumcred_[0-9a-f]{32}$/;
const CREDENTIAL_REFS_KEY = "credentialRefs";

const SECRET_FIELDS = ["apiKey", "bearerToken"] as const;
export const SECRET_HEADER_NAME = /(authorization|api[-_]?key|token|secret|password|cookie)/i;

type Section = Record<string, unknown>;

/** One place in a provider section that can hold a secret. */
export interface SecretSlot {
  field: string;
  header?: string;
  value: string;
}

export function isCredentialPlaceholder(value: unknown): value is string {
  return typeof value === "string" && WHOLE_PLACEHOLDER.test(value);
}

function isRecord(value: unknown): value is Section {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The secrets of a section, as plaintext or placeholder. Blank values are not secrets. */
export function listSecretSlots(section: unknown): SecretSlot[] {
  if (!isRecord(section)) return [];
  const slots: SecretSlot[] = [];
  for (const field of SECRET_FIELDS) {
    const value = section[field];
    if (typeof value === "string" && value.trim() !== "") slots.push({ field, value });
  }
  if (isRecord(section.headers)) {
    for (const [header, value] of Object.entries(section.headers)) {
      if (typeof value === "string" && value.trim() !== "" && SECRET_HEADER_NAME.test(header)) {
        slots.push({ field: "headers", header, value });
      }
    }
  }
  return slots;
}

/** A copy of `section` with `value` in the slot, or without the slot when `value` is undefined. */
export function withSecretSlot(
  section: Section,
  slot: Pick<SecretSlot, "field" | "header">,
  value: string | undefined
): Section {
  if (slot.header === undefined) {
    const { [slot.field]: _previous, ...rest } = section;
    return value === undefined ? rest : { ...rest, [slot.field]: value };
  }
  const headers = isRecord(section[slot.field]) ? (section[slot.field] as Section) : {};
  const { [slot.header]: _previous, ...rest } = headers;
  return { ...section, [slot.field]: value === undefined ? rest : { ...rest, [slot.header]: value } };
}

function readRefs(section: Section): SecretSlot[] {
  const refs = section[CREDENTIAL_REFS_KEY];
  if (!isRecord(refs)) return [];
  const slots: SecretSlot[] = [];
  for (const field of SECRET_FIELDS) {
    const value = refs[field];
    if (isCredentialPlaceholder(value)) slots.push({ field, value });
  }
  if (isRecord(refs.headers)) {
    for (const [header, value] of Object.entries(refs.headers)) {
      if (isCredentialPlaceholder(value)) slots.push({ field: "headers", header, value });
    }
  }
  return slots;
}

function mapSections<T>(config: T, map: (section: Section) => Section): T {
  if (!isRecord(config)) return config;
  return Object.fromEntries(
    Object.entries(config).map(([id, section]) => [id, isRecord(section) ? map(section) : section])
  ) as T;
}

/** Disk to memory: puts each referenced placeholder in its field. */
export function hydrateCredentialRefs<T extends Record<string, BaseProviderConfig>>(config: T): T {
  return mapSections(config, (section) => {
    const { [CREDENTIAL_REFS_KEY]: _refs, ...plain } = section;
    // A value next to its reference is newer: an older Xum or a hand edit wrote it.
    const taken = new Set(listSecretSlots(plain).map(slotKey));
    return readRefs(section)
      .filter((slot) => !taken.has(slotKey(slot)))
      .reduce((next, slot) => withSecretSlot(next, slot, slot.value), plain);
  });
}

/** Memory to disk: moves each placeholder out of its field. Plaintext stays where it is. */
export function dehydrateCredentialRefs<T extends Record<string, BaseProviderConfig>>(config: T): T {
  return mapSections(config, (section) => {
    const { [CREDENTIAL_REFS_KEY]: _refs, ...plain } = section;
    const sealed = listSecretSlots(plain).filter((slot) => isCredentialPlaceholder(slot.value));
    if (sealed.length === 0) return plain;
    const stripped = sealed.reduce((next, slot) => withSecretSlot(next, slot, undefined), plain);
    const refs = sealed.reduce<Section>((next, slot) => withSecretSlot(next, slot, slot.value), {});
    return { ...stripped, [CREDENTIAL_REFS_KEY]: refs };
  });
}

function slotKey(slot: Pick<SecretSlot, "field" | "header">): string {
  return `${slot.field}\0${slot.header ?? ""}`;
}
