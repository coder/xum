import { randomUUID } from "node:crypto";
import * as path from "node:path";

import * as jsonc from "jsonc-parser";
import type { z } from "zod";
import type { HostFiles } from "@/node/services/hostFiles/hostFiles";
import { nodeHostFiles } from "@/node/services/hostFiles/nodeHostFiles";
import { appCredentialKey, type CredentialKey } from "@/node/config/credentialKey";
import {
  decryptProviders,
  encryptProviders,
  type ProvidersConfig,
} from "@/node/config/providersConfigStore";

import {
  CONFIG_FILE_REGISTRY,
  type ConfigDocumentFor,
  type ConfigFileKey,
} from "@/common/config/schemaRegistry";

// Tools operate on raw on-disk documents (no Config class normalization), so reads/writes
// intentionally parse and serialize the exact file formats used on disk. Only the encrypted
// provider secrets are opened, so an operation on a field such as apiKey finds it.
const PROVIDERS_JSONC_COMMENT_HEADER = `// Providers configuration for mux
// Configure your AI providers here
// Example:
// {
//   "anthropic": {
//     "apiKey": "sk-ant-..."
//   },
//   "openai": {
//     "apiKey": "sk-..."
//   },
//   "xai": {
//     "apiKey": "sk-xai-..."
//   },
//   "ollama": {
//     "baseUrl": "http://localhost:11434/api"  // Optional - only needed for remote/custom URL
//   }
// }
`;

interface JsonParseErrorLike {
  message?: unknown;
}

function getConfigDocumentPath(xumHomeDir: string, fileKey: ConfigFileKey): string {
  const entry = CONFIG_FILE_REGISTRY[fileKey];
  return path.join(xumHomeDir, entry.fileName);
}

// Shared parse-only logic: reads file from disk, returns raw parsed object (no schema validation).
async function readParsedConfigDocument(
  xumHomeDir: string,
  fileKey: ConfigFileKey,
  files: HostFiles
): Promise<unknown> {
  const entry = CONFIG_FILE_REGISTRY[fileKey];
  const filePath = getConfigDocumentPath(xumHomeDir, fileKey);

  let raw: string;
  try {
    raw = await files.promises.readFile(filePath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }

    throw error;
  }

  return entry.fileKind === "jsonc"
    ? parseJsoncDocument(raw, filePath)
    : parseJsonDocument(raw, filePath);
}

// Parse-only read for mutation workflows: schema validation is deferred
// until after mutations are applied, allowing writes to repair invalid configs.
// `files` defaults to the host. Tests pass the memory layer (configReadWrite.test.ts).
export async function readConfigDocumentUnvalidated(
  xumHomeDir: string,
  fileKey: ConfigFileKey,
  files: HostFiles = nodeHostFiles,
  credentialKey: CredentialKey = appCredentialKey
): Promise<unknown> {
  const document = await readParsedConfigDocument(xumHomeDir, fileKey, files);
  return fileKey === "providers"
    ? decryptProviders(document as ProvidersConfig, credentialKey)
    : document;
}

// Prevent writes from escaping the mux config boundary via symlinked targets.
async function assertWritableConfigTarget(
  filePath: string,
  fileKey: ConfigFileKey,
  files: HostFiles
): Promise<void> {
  try {
    const stat = await files.promises.lstat(filePath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to write symlinked mux config target for "${fileKey}"`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return; // file doesn't exist yet — creation is fine
    }

    throw error;
  }
}

export async function writeConfigDocument<TKey extends ConfigFileKey>(
  xumHomeDir: string,
  fileKey: TKey,
  document: unknown,
  files: HostFiles = nodeHostFiles,
  credentialKey: CredentialKey = appCredentialKey
): Promise<ConfigDocumentFor<TKey>> {
  const entry = CONFIG_FILE_REGISTRY[fileKey];
  const filePath = getConfigDocumentPath(xumHomeDir, fileKey);
  // config.json carries a per-save write stamp (see Config.configFileWriteGeneration). A raw
  // rewrite refreshes it like a Config save does — the document read from disk carries the
  // previous one — or a reader comparing generations around this write would not see it.
  const stamped =
    fileKey === "config" &&
    typeof document === "object" &&
    document !== null &&
    !Array.isArray(document)
      ? { ...document, writeId: randomUUID() }
      : document;
  const validatedDocument = parseAndValidateDocument(fileKey, entry.schema, stamped, filePath);
  const onDisk =
    fileKey === "providers"
      ? encryptProviders(validatedDocument as ProvidersConfig, credentialKey)
      : validatedDocument;
  const serialized = JSON.stringify(onDisk, null, 2);

  await files.promises.mkdir(xumHomeDir, { recursive: true });
  await assertWritableConfigTarget(filePath, fileKey, files);

  if (entry.fileKind === "jsonc") {
    files.writeFileAtomicSync(filePath, `${PROVIDERS_JSONC_COMMENT_HEADER}${serialized}`, {
      encoding: "utf-8",
      mode: 0o600,
    });

    return validatedDocument;
  }

  await files.writeFileAtomic(filePath, serialized, { encoding: "utf-8" });
  return validatedDocument;
}

function parseAndValidateDocument<TKey extends ConfigFileKey>(
  fileKey: TKey,
  schema: z.ZodTypeAny,
  document: unknown,
  sourceLabel: string
): ConfigDocumentFor<TKey> {
  const parseResult = schema.safeParse(document);
  if (parseResult.success) {
    return document as ConfigDocumentFor<TKey>;
  }

  throw new Error(
    `Config schema validation failed for "${fileKey}" (${sourceLabel}): ${parseResult.error.message}`
  );
}

function parseJsonDocument(raw: string, filePath: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Unable to parse JSON config at ${filePath}: ${formatParseErrorMessage(error)}`
    );
  }
}

function parseJsoncDocument(raw: string, filePath: string): unknown {
  const parseErrors: jsonc.ParseError[] = [];
  const parsed: unknown = jsonc.parse(raw, parseErrors);

  if (parseErrors.length === 0) {
    return parsed;
  }

  const firstError = parseErrors[0];
  const errorCode = jsonc.printParseErrorCode(firstError.error);
  throw new Error(
    `Unable to parse JSONC config at ${filePath}: ${errorCode} (offset ${firstError.offset}, length ${firstError.length})`
  );
}

function formatParseErrorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error) {
    const maybeMessage = (error as JsonParseErrorLike).message;
    if (typeof maybeMessage === "string") {
      return maybeMessage;
    }
  }

  return "Unknown parsing error";
}
