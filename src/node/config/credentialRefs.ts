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

/** The secrets of a section besides its headers, as paths into it. */
const SECRET_PATHS: ReadonlyArray<readonly string[]> = [
  ["apiKey"],
  ["bearerToken"],
  ["codexOauth", "access"],
  ["codexOauth", "refresh"],
  ["coderOauth", "access"],
  ["coderOauth", "clientSecret"],
  ["coderOauth", "registrationAccessToken"],
  ["coderOauth", "refresh"],
];
const SECRET_HEADER_NAME = /(authorization|api[-_]?key|token|secret|password|cookie)/i;

type Section = Record<string, unknown>;

/** One place in a provider section that can hold a secret. */
export interface SecretSlot {
  path: readonly string[];
  value: string;
}

export function isCredentialPlaceholder(value: string): boolean {
  return WHOLE_PLACEHOLDER.test(value);
}

function isRecord(value: unknown): value is Section {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPresent(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function valueAt(section: Section, path: readonly string[]): unknown {
  return path.reduce<unknown>((node, key) => (isRecord(node) ? node[key] : undefined), section);
}

/** The secrets of a section, as plaintext or placeholder. Blank values are not secrets. */
export function listSecretSlots(section: unknown): SecretSlot[] {
  if (!isRecord(section)) return [];
  const headers = isRecord(section.headers) ? Object.keys(section.headers) : [];
  const paths = [
    ...SECRET_PATHS,
    ...headers.filter((name) => SECRET_HEADER_NAME.test(name)).map((name) => ["headers", name]),
  ];
  return paths.flatMap((path) => {
    const value = valueAt(section, path);
    return isPresent(value) ? [{ path, value }] : [];
  });
}

/** A copy of `section` with `value` at the path, or without that field when it is undefined. */
export function withSecretAt(
  section: Section,
  [key, ...rest]: readonly string[],
  value: string | undefined
): Section {
  const { [key]: previous, ...others } = section;
  if (rest.length > 0) {
    return { ...section, [key]: withSecretAt(isRecord(previous) ? previous : {}, rest, value) };
  }
  return value === undefined ? others : { ...others, [key]: value };
}

function readRefs(section: Section): SecretSlot[] {
  return listSecretSlots(section[CREDENTIAL_REFS_KEY]).filter((slot) =>
    isCredentialPlaceholder(slot.value)
  );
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
    return (
      readRefs(section)
        // A value next to its reference is newer: an older Xum or a hand edit wrote it. A login
        // or header list that is gone was removed there.
        .filter(({ path }) => !isPresent(valueAt(plain, path)))
        .filter(({ path }) => path.length === 1 || isRecord(plain[path[0]]))
        .reduce((next, { path, value }) => withSecretAt(next, path, value), plain)
    );
  });
}

/** Memory to disk: moves each placeholder out of its field. Plaintext stays where it is. */
export function dehydrateCredentialRefs<T extends Record<string, BaseProviderConfig>>(
  config: T
): T {
  return mapSections(config, (section) => {
    const { [CREDENTIAL_REFS_KEY]: _refs, ...plain } = section;
    const sealed = listSecretSlots(plain).filter((slot) => isCredentialPlaceholder(slot.value));
    if (sealed.length === 0) return plain;
    const stripped = sealed.reduce((next, { path }) => withSecretAt(next, path, undefined), plain);
    const refs = sealed.reduce<Section>(
      (next, { path, value }) => withSecretAt(next, path, value),
      {}
    );
    return { ...stripped, [CREDENTIAL_REFS_KEY]: refs };
  });
}
