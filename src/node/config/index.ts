import { sanitizePullRequestUrls } from "@/common/utils/pullRequestUrl";
import * as path from "path";
import { isWorkspaceArchived } from "@/common/utils/archive";
import * as fs from "fs";
import * as crypto from "crypto";
import { EventEmitter } from "events";
import writeFileAtomic from "@/node/utils/writeFileAtomic";
import { isTaskAttemptId } from "@/node/utils/taskAttemptId";
import { Effect, Semaphore } from "effect";
import { resolveXumEnvironmentValue } from "@/common/compat/legacyMux";
import { log } from "@/node/services/log";
import { getErrorMessage } from "@/common/utils/errors";
import { rememberLogKey } from "@/node/utils/logDedupe";
import { EXPERIMENT_OVERRIDES_FILE_NAME } from "@/node/services/experimentsService";
import { ProvidersConfigStore } from "./providersConfigStore";
import { FileLeaseManager } from "./fileLeaseManager";
import { SecretsStore } from "./secretsStore";
import { WorkspaceSessionLocator } from "./sessionLocator";
import type { WorkspaceMetadata, FrontendWorkspaceMetadata } from "@/common/types/workspace";
import type { Result } from "@/common/types/result";
import assert from "node:assert/strict";
import type {
  Workspace,
  ProjectConfig,
  ProjectsConfig,
  UpdateChannel,
} from "@/common/types/project";
import type {
  AppConfigMigrations,
  AppConfigOnDisk,
  BaseProviderConfig as ProviderConfig,
  EvaluationDefaults,
  ModelFallbacks,
} from "@/common/config/schemas";
import {
  DEFAULT_MODEL_FALLBACKS,
  FABLE_5_1_DEFAULT_MODEL_FALLBACKS,
  FABLE_5_DEFAULT_MODEL_FALLBACKS,
  LEGACY_DEFAULT_MODEL_FALLBACKS,
  SEEDED_MODEL_FALLBACKS,
  sanitizeFallbackModelString,
  sanitizeModelFallbacks,
} from "@/common/utils/ai/modelFallbacks";
import { DEFAULT_TASK_SETTINGS, normalizeTaskSettings } from "@/common/types/tasks";
import { PREVIOUS_TASK_SETTINGS_DEFAULTS } from "@/common/config/schemas/taskSettings";
import {
  normalizeAgentResourceLimits,
  type AgentResourceLimits,
} from "@/common/config/schemas/agentResourceLimits";
import {
  patchAgentSandbox,
  salvageAgentSandbox,
  type AgentSandboxPatch,
} from "@/common/config/schemas/agentSandbox";
import {
  getDefaultAutoModelRoutingConfig,
  normalizeAutoModelRoutingConfig,
  type AutoModelRoutingConfigInput,
} from "@/common/types/autoModelRouting";
import {
  normalizeUserPreferences,
  type UserPreferences,
} from "@/common/config/schemas/userPreferences";
import { applyUserPreferencesPatches } from "@/node/config/userPreferencesPatch";
import { SettingsBackupSchema } from "@/common/config/schemas/settingsBackup";
import {
  deriveLegacySubagentAiDefaultsProjection,
  mergeLegacySubagentAiDefaults,
  normalizeAgentAiDefaults,
} from "@/common/types/agentAiDefaults";
import {
  isWorktreeRuntime,
  normalizeRuntimeEnablement,
  RUNTIME_ENABLEMENT_IDS,
  withoutCoderWorkspaceOwnership,
  type RuntimeEnablementId,
} from "@/common/types/runtime";
import {
  nearestSupportedIsolation,
  resolveDefaultIsolation,
  runtimeIdFromIsolation,
  type IsolationChoice,
} from "@/common/types/isolation";
import { SCRATCH_PROJECT_NAME } from "@/common/constants/scratch";
import {
  DEFAULT_RUNTIME_CONFIG,
  WORKSPACE_CHECKOUT_PROBE_TIMEOUT_MS,
} from "@/common/constants/workspace";
import { isIncompatibleRuntimeConfig } from "@/common/utils/runtimeCompatibility";
import { LEGACY_MUX_PRODUCT_NAME, LEGACY_MUX_PRODUCT_SLUG } from "@/common/compat/legacyMux";
import { XUM_PRODUCT_NAME, XUM_PRODUCT_SLUG } from "@/common/constants/product";
import { GATEWAY_PROVIDERS } from "@/common/constants/providers";
import {
  DEFAULT_CODER_ARCHIVE_BEHAVIOR,
  isCoderWorkspaceArchiveBehavior,
  type CoderWorkspaceArchiveBehavior,
} from "@/common/config/coderArchiveBehavior";
import {
  DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR,
  isWorktreeArchiveBehavior,
  type WorktreeArchiveBehavior,
} from "@/common/config/worktreeArchiveBehavior";
import { PlatformPaths } from "@/common/utils/paths";
// process.platform-based: the common helper reads navigator, which Node 20 lacks (#6485).
import { PlatformPaths as NodePlatformPaths } from "@/node/utils/paths.main";
import { sharesPlanDirectory } from "@/common/utils/planStorage";
import { stableStringify } from "@/common/utils/stableStringify";
import type { RuntimeConfig } from "@/common/types/runtime";
import {
  DelegatedCreationMarkSchema,
  PendingArchiveSchema,
  PendingRemovalSchema,
  WorkspaceConfigSchema,
} from "@/common/schemas/project";
import { sanitizeLaunchToolPolicy } from "@/common/utils/tools/launchToolPolicyRecord";
import {
  getValidAgentMessageDispatchMode,
  getValidMessagingTag,
  getValidUnrelatedWorkspaceConsent,
} from "@/common/orpc/schemas/workspace";
import {
  HEARTBEAT_CONTEXT_MODE_VALUES,
  HEARTBEAT_DEFAULT_INTERVAL_MS,
  HEARTBEAT_MAX_INTERVAL_MS,
  HEARTBEAT_MIN_INTERVAL_MS,
  isHeartbeatTrigger,
  isHeartbeatWhenBusy,
  isValidHeartbeatScheduleUpdatedAt,
  resolveHeartbeatSchedulePolicy,
} from "@/constants/heartbeat";
import { DEFAULT_GOAL_DEFAULTS, normalizeGoalDefaults } from "@/constants/goals";
import {
  isValidModelFormat,
  normalizeSelectedModel,
  normalizeToCanonical,
} from "@/common/utils/ai/models";
import { ensurePrivateDirSync } from "@/node/utils/fs";
import { raceWithAbortAndTimeout } from "@/node/utils/concurrency/withTimeout";
import { stripTrailingSlashes } from "@/node/utils/pathUtils";
import { isProviderAutoRouteEligible } from "@/node/utils/providerRequirements";
import { getContainerName as getDockerContainerName } from "@/node/runtime/DockerRuntime";
import { deriveProjectHierarchy } from "@/common/utils/subProjects";
import { isSourceOnly } from "@/common/utils/creatorTree";
import { backfillCreatorWorkspaceIds, relinkCreatedWorkspaces } from "./creatorWorkspaceIds";
import {
  delegatedRegistrationFields,
  keepDelegatedWorkOfCreatedWorkspaces,
  keptDelegatedWorkStamp,
  normalizeDelegatedWorkStamp,
} from "./delegatedWork";
import { keptHardStopStamp, normalizeHardStopStamp } from "./hardStopStamp";
import {
  keepIsolationOfCreatedWorkspaces,
  normalizeInheritedMessagingIsolation,
} from "./messagingIsolation";
import { deriveSharedTaskCheckouts } from "./sharedTaskCheckouts";
import { loadOrCreateInstallationId } from "./installationIdentity";
import {
  decodeCyberReasoningModesFromDisk,
  encodeCyberReasoningModesForDisk,
  hasCyberReasoningMode,
} from "./cyberReasoningModeDisk";
import {
  type ProjectRegistrationLockHandle,
  projectRegistrationLockFilePath,
  tryProjectRegistrationFileLock,
  withProjectRegistrationFileLock,
} from "@/node/config/projectRegistrationLock";
import { acquireProcessFileLock } from "@/node/utils/concurrency/fileLock";
import { coerceThinkingLevel, type ThinkingLevel } from "@/common/types/thinking";
import {
  isSameSshDirectory,
  normalizeTrustedSshDirectories,
} from "@/common/utils/sshDirectoryTrust";

// Re-export project/provider types from dedicated schema/types files (for preload usage)
export type { Workspace, ProjectConfig, ProjectsConfig, ProviderConfig };

// Retired advisor settings are inert downgrade data, never part of the current API
// or agent defaults. Carry them with each snapshot so unrelated saves cannot erase
// them, and a later disk reload can replace or remove them without stale side caches.
type LegacyAdvisorProjectsConfig = ProjectsConfig & {
  legacyAdvisorSettings?: {
    root: Record<string, unknown>;
    agentEnabled: Record<string, unknown>;
  };
};

export { FileLeaseManager } from "./fileLeaseManager";
export { ProvidersConfigStore, type ProvidersConfig } from "./providersConfigStore";
export { SecretsStore } from "./secretsStore";
export { WorkspaceSessionLocator } from "./sessionLocator";

/** True only for fs errors whose errno code is ENOENT (genuinely missing path). */
function isEnoentError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function isValidHeartbeatIntervalMs(intervalMs: unknown): intervalMs is number {
  return (
    typeof intervalMs === "number" &&
    Number.isInteger(intervalMs) &&
    intervalMs >= HEARTBEAT_MIN_INTERVAL_MS &&
    intervalMs <= HEARTBEAT_MAX_INTERVAL_MS
  );
}

function isWorkspaceHeartbeatContextMode(
  value: unknown
): value is NonNullable<NonNullable<WorkspaceMetadata["heartbeat"]>["contextMode"]> {
  return (
    typeof value === "string" &&
    HEARTBEAT_CONTEXT_MODE_VALUES.some((candidate) => candidate === value)
  );
}

function normalizeWorkspaceMetadataHeartbeat(
  heartbeat: Workspace["heartbeat"] | undefined,
  config: ProjectsConfig
): WorkspaceMetadata["heartbeat"] | undefined {
  if (!heartbeat) {
    return undefined;
  }

  const persisted = heartbeat as Partial<NonNullable<Workspace["heartbeat"]>>;
  const defaultIntervalMs = isValidHeartbeatIntervalMs(config.heartbeatDefaultIntervalMs)
    ? config.heartbeatDefaultIntervalMs
    : HEARTBEAT_DEFAULT_INTERVAL_MS;
  const message = typeof persisted.message === "string" ? persisted.message : undefined;
  const contextMode = isWorkspaceHeartbeatContextMode(persisted.contextMode)
    ? persisted.contextMode
    : undefined;
  // Copy schedule fields through so metadata consumers (frontend modal, HeartbeatService's
  // metadata-event handler) see persisted values instead of silently falling back to the
  // read-time defaults. Invalid values are dropped (self-healing), which resolves to the
  // same defaults resolveHeartbeatSchedulePolicy would apply.
  const trigger = isHeartbeatTrigger(persisted.trigger) ? persisted.trigger : undefined;
  const whenBusy = isHeartbeatWhenBusy(persisted.whenBusy) ? persisted.whenBusy : undefined;
  const scheduleUpdatedAt = isValidHeartbeatScheduleUpdatedAt(persisted.scheduleUpdatedAt)
    ? persisted.scheduleUpdatedAt
    : undefined;

  return {
    enabled: persisted.enabled === true,
    intervalMs: isValidHeartbeatIntervalMs(persisted.intervalMs)
      ? persisted.intervalMs
      : defaultIntervalMs,
    ...(message != null ? { message } : {}),
    ...(contextMode != null ? { contextMode } : {}),
    ...(trigger != null ? { trigger } : {}),
    ...(whenBusy != null ? { whenBusy } : {}),
    ...(scheduleUpdatedAt != null ? { scheduleUpdatedAt } : {}),
  };
}

function parseOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * `evaluationDefaults` is stored only when it carries a model: a trimmed
 * non-empty string. Blank or malformed input clears the block so a stale
 * `{}` never lingers on disk and `getClientConfig()` reports "no default".
 */
function normalizeEvaluationDefaults(value: unknown): EvaluationDefaults | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const model = parseOptionalNonEmptyString((value as { model?: unknown }).model);
  return model ? { model } : undefined;
}

interface LegacyTaskVariantGroup {
  groupId: string;
  index: number;
  total: number;
  kind: "variants";
  label?: string;
}

interface LegacyTaskVariantWorkspace {
  id: string;
  projectPath: string;
  parentWorkspaceId?: string;
  agentId?: string;
  agentType?: string;
  title?: string;
  createdAt?: string;
  taskStatus?: Workspace["taskStatus"];
  bestOf: LegacyTaskVariantGroup;
}

function parseLegacyTaskVariantGroup(value: unknown): LegacyTaskVariantGroup | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const groupId = parseOptionalNonEmptyString(record.groupId);
  const label = parseOptionalNonEmptyString(record.label);
  const index = record.index;
  const total = record.total;
  if (
    record.kind !== "variants" ||
    !groupId ||
    !Number.isInteger(index) ||
    (index as number) < 0 ||
    !Number.isInteger(total) ||
    (total as number) < 2 ||
    (index as number) >= (total as number)
  ) {
    return undefined;
  }

  return {
    groupId,
    index: index as number,
    total: total as number,
    kind: "variants",
    ...(label ? { label } : {}),
  };
}

function isLegacyTaskVariantGroup(value: unknown): boolean {
  return parseLegacyTaskVariantGroup(value) != null;
}

function normalizeWorkspaceBestOf(value: unknown): WorkspaceMetadata["bestOf"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  // Variants were coupled to one-off sibling lanes. Persistent sub-agents need stable identities,
  // so legacy variant children intentionally load as ordinary children instead of retaining a
  // grouping that current code can no longer continue coherently.
  if (isLegacyTaskVariantGroup(record)) {
    return undefined;
  }

  const groupId = parseOptionalNonEmptyString(record.groupId);
  const index = record.index;
  const total = record.total;
  if (
    !groupId ||
    !Number.isInteger(index) ||
    (index as number) < 0 ||
    !Number.isInteger(total) ||
    (total as number) < 2 ||
    (index as number) >= (total as number)
  ) {
    return undefined;
  }

  return { groupId, index: index as number, total: total as number };
}

function parseOptionalEnvBoolean(value: unknown): boolean | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }

  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") {
    return true;
  }

  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") {
    return false;
  }

  return undefined;
}
function parseOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/**
 * Privacy opt-outs fail CLOSED on corruption: a present-but-invalid
 * telemetryEnabled (valid JSON, wrong type — "false", 0, null) must read as
 * disabled, not as an absent opt-out that silently resumes telemetry. Only a
 * genuinely absent field keeps the enabled-by-default semantics.
 */
function parseTelemetryEnabled(value: unknown): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  return value === true;
}

/** Startup budget for the telemetry marker reconciliation's registration-lock wait. */
const TELEMETRY_RECONCILE_LOCK_TIMEOUT_MS = 2_000;

function parseUpdateChannel(value: unknown): UpdateChannel | undefined {
  if (value === "stable" || value === "nightly" || value === "npm") {
    return value;
  }

  return undefined;
}

function parseCoderWorkspaceArchiveBehavior(
  value: unknown
): CoderWorkspaceArchiveBehavior | undefined {
  return isCoderWorkspaceArchiveBehavior(value) ? value : undefined;
}

function parseWorktreeArchiveBehavior(value: unknown): WorktreeArchiveBehavior | undefined {
  return isWorktreeArchiveBehavior(value) ? value : undefined;
}

function resolveDeleteWorktreeOnArchive(deleteWorktreeOnArchive: unknown): boolean {
  return parseOptionalBoolean(deleteWorktreeOnArchive) ?? false;
}

function resolveWorktreeArchiveBehavior(
  worktreeArchiveBehavior: unknown,
  deleteWorktreeOnArchive: unknown
): WorktreeArchiveBehavior {
  const parsedBehavior = parseWorktreeArchiveBehavior(worktreeArchiveBehavior);
  if (parsedBehavior !== undefined) {
    return parsedBehavior;
  }

  return resolveDeleteWorktreeOnArchive(deleteWorktreeOnArchive)
    ? "delete"
    : DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR;
}

function getLegacyDeleteWorktreeOnArchiveValue(
  worktreeArchiveBehavior: WorktreeArchiveBehavior
): boolean {
  return worktreeArchiveBehavior === "delete";
}

function resolveWorktreeArchiveBehaviorForSave(
  config: Pick<ProjectsConfig, "worktreeArchiveBehavior" | "deleteWorktreeOnArchive">
): WorktreeArchiveBehavior {
  const parsedBehavior = parseWorktreeArchiveBehavior(config.worktreeArchiveBehavior);
  if (parsedBehavior != null) {
    return parsedBehavior;
  }

  return resolveDeleteWorktreeOnArchive(config.deleteWorktreeOnArchive)
    ? "delete"
    : DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR;
}

function resolveCoderWorkspaceArchiveBehavior(
  coderWorkspaceArchiveBehavior: unknown,
  stopCoderWorkspaceOnArchive: unknown
): CoderWorkspaceArchiveBehavior {
  const parsedBehavior = parseCoderWorkspaceArchiveBehavior(coderWorkspaceArchiveBehavior);
  if (parsedBehavior !== undefined) {
    return parsedBehavior;
  }

  return parseOptionalBoolean(stopCoderWorkspaceOnArchive) === false
    ? "keep"
    : DEFAULT_CODER_ARCHIVE_BEHAVIOR;
}

function getLegacyStopCoderWorkspaceOnArchiveValue(
  coderWorkspaceArchiveBehavior: CoderWorkspaceArchiveBehavior
): false | undefined {
  return coderWorkspaceArchiveBehavior === "keep" ? false : undefined;
}

function resolveCoderWorkspaceArchiveBehaviorForSave(
  config: Pick<ProjectsConfig, "coderWorkspaceArchiveBehavior" | "stopCoderWorkspaceOnArchive">
): CoderWorkspaceArchiveBehavior {
  const parsedBehavior = parseCoderWorkspaceArchiveBehavior(config.coderWorkspaceArchiveBehavior);
  if (parsedBehavior != null) {
    return parsedBehavior;
  }

  if (config.stopCoderWorkspaceOnArchive === false) {
    return "keep";
  }

  return DEFAULT_CODER_ARCHIVE_BEHAVIOR;
}

function parseOptionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  return value.filter((item): item is string => typeof item === "string");
}
function parseOptionalStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === "string") {
      out[key] = item;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeRouteOverridesRecord(value: unknown): Record<string, string> | undefined {
  const parsed = parseOptionalStringRecord(value);
  if (!parsed) {
    return undefined;
  }

  const out: Record<string, string> = {};
  for (const [key, route] of Object.entries(parsed)) {
    out[normalizeToCanonical(key)] = route;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Normalize the per-model minimum thinking level map. Keys are canonicalized and
 * values that aren't valid thinking levels are dropped, keeping a malformed config
 * from bricking startup (self-healing on load).
 */
function normalizeMinThinkingLevelByModel(
  value: unknown
): Record<string, ThinkingLevel> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }

  const out: Record<string, ThinkingLevel> = {};
  for (const [key, level] of Object.entries(value as Record<string, unknown>)) {
    const coerced = coerceThinkingLevel(level);
    if (coerced !== undefined) {
      // Gateway-preserving key: explicit coder:<instance>/<model> floors
      // must not collapse into (and clobber) the direct provider's entry.
      out[normalizeSelectedModel(key)] = coerced;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeModelFallbacks(value: unknown): ModelFallbacks | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }

  // Lenient-on-read: sanitizeModelFallbacks canonicalizes keys, drops
  // self-fallbacks/duplicates/empty chains, and caps chain length, so malformed
  // entries self-heal instead of breaking config load or sends.
  const sanitizedEntries: ModelFallbacks = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      continue;
    }
    const candidate = entry as { enabled?: unknown; triggers?: unknown; models?: unknown };
    if (!Array.isArray(candidate.models)) {
      continue;
    }
    sanitizedEntries[key] = {
      ...(typeof candidate.enabled === "boolean" ? { enabled: candidate.enabled } : {}),
      ...(Array.isArray(candidate.triggers)
        ? {
            triggers: candidate.triggers.filter((t): t is "model_refusal" => t === "model_refusal"),
          }
        : {}),
      models: candidate.models.filter((m): m is string => typeof m === "string"),
    };
  }

  const sanitized = sanitizeModelFallbacks(sanitizedEntries);
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function areStringArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }

  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }

  return true;
}

function normalizeOptionalModelString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  const normalized = normalizeSelectedModel(trimmed);
  if (!isValidModelFormat(normalized)) {
    return undefined;
  }

  return normalized;
}

function normalizeOptionalModelStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const out: string[] = [];
  const seen = new Set<string>();

  for (const item of value) {
    const normalized = normalizeOptionalModelString(item);
    if (!normalized) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }

  return value.length > 0 && out.length === 0 ? undefined : out;
}

function normalizeAiDefaultsModelStrings<
  T extends Record<string, { modelString?: string; subagent?: { modelString?: string } }>,
>(value: T): T {
  let modified = false;
  const normalizedEntries = Object.entries(value).map(([id, entry]) => {
    const normalizedModelString = normalizeOptionalModelString(entry.modelString);
    const normalizedSubagentModelString = entry.subagent
      ? normalizeOptionalModelString(entry.subagent.modelString)
      : undefined;
    const subagentChanged =
      entry.subagent != null && normalizedSubagentModelString !== entry.subagent.modelString;
    if (normalizedModelString !== entry.modelString || subagentChanged) {
      modified = true;
      return [
        id,
        {
          ...entry,
          modelString: normalizedModelString,
          ...(entry.subagent
            ? { subagent: { ...entry.subagent, modelString: normalizedSubagentModelString } }
            : {}),
        },
      ];
    }

    return [id, entry];
  });

  return modified ? (Object.fromEntries(normalizedEntries) as T) : value;
}

/** Whether the former workspace-heartbeats experiment was enabled in feature_flags.json. */
function readLegacyWorkspaceHeartbeatsExperiment(rootDir: string): boolean {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(rootDir, EXPERIMENT_OVERRIDES_FILE_NAME), "utf-8")
    ) as unknown;
    if (!parsed || typeof parsed !== "object") return false;
    const overrides = (parsed as { overrides?: unknown }).overrides;
    if (!overrides || typeof overrides !== "object") return false;
    return (overrides as Record<string, unknown>)["workspace-heartbeats"] === true;
  } catch {
    return false;
  }
}

function normalizeConfigMigrations(value: unknown): AppConfigMigrations {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  const record = value as Record<string, unknown>;
  // Pass through every true-valued flag, including ones this version does not
  // know about. Migration flags from newer app versions must survive a
  // downgrade-to-here + save, otherwise their one-time migrations re-run after
  // re-upgrade (e.g. re-seeding defaults a user deleted).
  const migrations: AppConfigMigrations = {};
  for (const [flag, flagValue] of Object.entries(record)) {
    if (flagValue === true) {
      migrations[flag] = true;
    }
  }
  return migrations;
}

/**
 * Move task limits that still hold PREVIOUS_TASK_SETTINGS_DEFAULTS to the current defaults and
 * keep every other value. Saves write the normalized settings, so an old default on disk is
 * almost always Xum's write, not the user's choice. Known limit: a user who picked exactly an
 * old default is moved once; after the migration flag is set, a value they set back sticks.
 */
function raisePreviousTaskSettingsDefaults(raw: unknown): Record<string, unknown> {
  const record =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>) }
      : {};
  for (const key of ["maxParallelAgentTasks", "maxTaskNestingDepth"] as const) {
    if (record[key] === PREVIOUS_TASK_SETTINGS_DEFAULTS[key]) {
      record[key] = DEFAULT_TASK_SETTINGS[key];
    }
  }
  return record;
}

/**
 * Run the one-time raised-defaults migration on `parsed` (mutated in place) and return whether
 * the config now needs a write-back: true when it already did or when this migration ran.
 */
function migrateRaisedTaskSettingsDefaults(
  parsed: Partial<AppConfigOnDisk> & Record<string, unknown>,
  configModified: boolean
): boolean {
  const migrations = normalizeConfigMigrations(parsed.migrations);
  if (migrations.taskSettingsDefaultsRaised === true) return configModified;
  parsed.taskSettings = raisePreviousTaskSettingsDefaults(parsed.taskSettings);
  parsed.migrations = { ...migrations, taskSettingsDefaultsRaised: true };
  return true;
}

/**
 * Source-model keys under which one raw on-disk fallback entry counts as "already has
 * a chain" for the seed. A `coder:` key keeps the persistence key form
 * (sanitizeFallbackModelString): runtime lookup is raw-first, so a Coder-scoped chain
 * serves only its own selection and must not stand in for the direct default (a
 * cross-typed or shadowed Coder instance never shares the direct chain). Read-time
 * sanitizing drops an entry whose chain sanitizes away, such as a hand-written
 * `{enabled: false, models: []}`. A default-typed Coder selection then falls through to
 * the direct key, so such an entry also covers its direct key, as it did before.
 */
function fallbackSeedGapKeys(key: string, entry: unknown): string[] {
  const scopedKey = sanitizeFallbackModelString(key);
  if (!scopedKey.startsWith("coder:")) return [scopedKey];
  const keptAtRuntime = normalizeModelFallbacks({ [key]: entry }) !== undefined;
  // scopedKey, not key: normalizeToCanonical does not trim, so a raw key with a
  // leading space would keep its " coder" prefix and miss the direct key.
  return keptAtRuntime ? [scopedKey] : [scopedKey, normalizeToCanonical(scopedKey)];
}

/**
 * One-time seed passes for the default refusal-fallback chains (e.g. Fable →
 * Opus), one per migration flag. Each fable alias move adds a pass: older
 * configs only have a chain for the old source key, and the new key is a new
 * default that deserves one seed of its own (still never overwriting an
 * existing chain for it).
 *
 * Each chain is gated on its own flag. Claiming a flag tells a downgraded build
 * (whose FABLE is that era's id) that its own default was seeded, so the pass
 * that claims a flag must carry that era's chain, or a downgrade would silently
 * lose refusal fallback. A flag that is already set is never re-run, so users
 * who later edit or delete a default chain are not overridden.
 * SEEDED_MODEL_FALLBACKS, not DEFAULT_MODEL_FALLBACKS: chains added after these
 * flags shipped reach fresh installs only (#5087).
 */
const MODEL_FALLBACK_SEED_PASSES = [
  ["defaultModelFallbacksSeeded", FABLE_5_DEFAULT_MODEL_FALLBACKS],
  ["defaultModelFallbacksSeededFable51", FABLE_5_1_DEFAULT_MODEL_FALLBACKS],
  ["defaultModelFallbacksSeededFable52", SEEDED_MODEL_FALLBACKS],
] as const;

/** Every seed-pass flag claimed; fresh installs start with all of them. */
const ALL_MODEL_FALLBACK_SEED_FLAGS = Object.fromEntries(
  MODEL_FALLBACK_SEED_PASSES.map(([flag]) => [flag, true])
) as Record<(typeof MODEL_FALLBACK_SEED_PASSES)[number][0], true>;

/**
 * Run the pending MODEL_FALLBACK_SEED_PASSES on `parsed` (mutated in place).
 * Returns true when it changed the config (it then claims every pass flag).
 */
function seedDefaultModelFallbacks(
  parsed: Partial<AppConfigOnDisk> & Record<string, unknown>
): boolean {
  const migrationsBeforeSeed = normalizeConfigMigrations(parsed.migrations);
  const pendingPasses = MODEL_FALLBACK_SEED_PASSES.filter(
    ([flag]) => migrationsBeforeSeed[flag] !== true
  );
  if (pendingPasses.length === 0) {
    return false;
  }
  // Gap-check against the RAW on-disk map (keys from fallbackSeedGapKeys), not
  // the sanitized map: a hand-edited entry whose chain sanitizes away (e.g.
  // {enabled:false, models:[]}) is still user intent and must not be
  // overwritten. Merging into the raw map also keeps unrelated chains
  // byte-identical on disk (lenient-on-read preserved).
  const rawFallbacks =
    typeof parsed.modelFallbacks === "object" &&
    parsed.modelFallbacks !== null &&
    !Array.isArray(parsed.modelFallbacks)
      ? (parsed.modelFallbacks as Record<string, unknown>)
      : {};
  const existingCanonicalKeys = new Set(
    Object.entries(rawFallbacks).flatMap(([key, entry]) => fallbackSeedGapKeys(key, entry))
  );
  const missingDefaults = Object.fromEntries(
    pendingPasses
      .flatMap(([, chains]) => Object.entries(chains))
      .filter(([sourceModel]) => !existingCanonicalKeys.has(sourceModel))
  );
  if (Object.keys(missingDefaults).length > 0) {
    // Write through the raw-record view: user entries are deliberately kept
    // unvalidated on disk (normalizeModelFallbacks sanitizes on every read),
    // so the merged map is not a ModelFallbacks yet.
    const rawParsed: Record<string, unknown> = parsed;
    rawParsed.modelFallbacks = { ...rawFallbacks, ...missingDefaults };
  }
  parsed.migrations = { ...migrationsBeforeSeed, ...ALL_MODEL_FALLBACK_SEED_FLAGS };
  return true;
}

function parseOptionalPort(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    return undefined;
  }

  if (value < 0 || value > 65535) {
    return undefined;
  }

  return value;
}

function parseOptionalHeartbeatIntervalMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    return undefined;
  }

  if (value < HEARTBEAT_MIN_INTERVAL_MS || value > HEARTBEAT_MAX_INTERVAL_MS) {
    return undefined;
  }

  return value;
}

function normalizeRuntimeEnablementId(value: unknown): RuntimeEnablementId | undefined {
  const trimmed = parseOptionalNonEmptyString(value);
  if (!trimmed) {
    return undefined;
  }

  const normalized = trimmed.toLowerCase();
  if (RUNTIME_ENABLEMENT_IDS.includes(normalized as RuntimeEnablementId)) {
    return normalized as RuntimeEnablementId;
  }

  return undefined;
}

function normalizeRuntimeEnablementOverrides(
  value: unknown
): Partial<Record<RuntimeEnablementId, false>> | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const overrides: Partial<Record<RuntimeEnablementId, false>> = {};

  for (const runtimeId of RUNTIME_ENABLEMENT_IDS) {
    // Default ON: store `false` only so config.json stays minimal.
    if (record[runtimeId] === false) {
      overrides[runtimeId] = false;
    }
  }

  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

function normalizeProjectKind(value: unknown): "user" | "system" | undefined {
  if (value === "user" || value === "system") {
    return value;
  }

  return undefined;
}

/**
 * Self-healing for a corrupted or foreign-written `taskAttemptId` (anything but att_ + 16 hex).
 * Task-ness comes from the row's task markers, never from the id's validity: a task row keeps an
 * attempt identity, so its sends stay behind the admission/Stop/settlement fence (a missing id
 * would read as a pre-identity entry). The bad value is replaced by a valid id derived from it —
 * identical on every load, so readers and CAS writers agree before and after the healed value is
 * persisted — and the attempt is marked unproven (its lineage cannot be vouched for). A non-task
 * row simply drops the value.
 */
function healMalformedTaskAttemptId(
  persisted: Record<string, unknown> & { id?: unknown; parentWorkspaceId?: unknown }
): void {
  if (!Object.hasOwn(persisted, "taskAttemptId") || persisted.taskAttemptId === undefined) return;
  if (isTaskAttemptId(persisted.taskAttemptId)) return;
  if (typeof persisted.parentWorkspaceId !== "string" || persisted.parentWorkspaceId.length === 0) {
    delete persisted.taskAttemptId;
    return;
  }
  const digest = crypto
    .createHash("sha256")
    .update(`${String(persisted.id)}\0${JSON.stringify(persisted.taskAttemptId)}`)
    .digest("hex");
  persisted.taskAttemptId = `att_${digest.slice(0, 16)}`;
  persisted.taskAttemptUnproven = true;
}

/** #4983: the metadata flag for a delegated target the startup resolver flagged. */
function delegatedCreationInterruptedField(workspace: Workspace): {
  delegatedCreationInterrupted?: true;
} {
  return workspace.delegatedCreation?.interruptedAt != null
    ? { delegatedCreationInterrupted: true }
    : {};
}

/** The notify map gains an entry per auto-notified workspace, so entries of removed ones go. */
function dropRemovedWorkspaceNotifications(
  preferences: UserPreferences | undefined,
  projects: Map<string, ProjectConfig>
): UserPreferences | undefined {
  const notifyByWorkspace = preferences?.notifications?.notifyOnResponseByWorkspace;
  if (!notifyByWorkspace) {
    return preferences;
  }
  const workspaces = [...projects.values()].flatMap((project) => project.workspaces);
  // A legacy id-less row resolves its ID only after this load; a later load prunes once the ID
  // migration has persisted it.
  if (workspaces.some((workspace) => !workspace.id)) {
    return preferences;
  }
  const workspaceIds = new Set(workspaces.map((workspace) => workspace.id));
  return normalizeUserPreferences({
    ...preferences,
    notifications: {
      ...preferences.notifications,
      notifyOnResponseByWorkspace: Object.fromEntries(
        Object.entries(notifyByWorkspace).filter(([workspaceId]) => workspaceIds.has(workspaceId))
      ),
    },
  });
}

/**
 * An empty `id` (hand edit, corruption) names no workspace, so it reads as absent. The row is kept:
 * it still records a checkout and its settings, and dropping it would strand that checkout with
 * nothing left to remove it. Without its empty id it is a legacy row without one, which the
 * read-time id migration gives its generated id and persists; no API call, lock or session
 * directory can address an empty id (`sessions/` + "" is every session).
 *
 * An empty `parentWorkspaceId` stays: it is a damaged child marker, and the messaging tag rule
 * (sharesMessagingTag) reads any present marker as a child, so a sub-agent that copied its
 * parent's tag is never promoted into a tagged root. The creator tree already reads it as no
 * creator, and backfillCreatorWorkspaceIds drops an empty `creatorWorkspaceId`.
 */
function dropEmptyWorkspaceId(
  workspace: ProjectConfig["workspaces"][number]
): ProjectConfig["workspaces"][number] {
  if (workspace.id !== "") return workspace;
  const { id: _empty, ...rest } = workspace;
  return rest;
}

function normalizeWorkspaceCliState(persisted: ProjectConfig["workspaces"][number]) {
  const hasMalformedCliGeneration =
    persisted.workspaceCliGeneration != null &&
    !WorkspaceConfigSchema.shape.workspaceCliGeneration.safeParse(persisted.workspaceCliGeneration)
      .success;
  const hasMalformedTaskCli =
    persisted.taskCli !== undefined &&
    !WorkspaceConfigSchema.shape.taskCli.safeParse(persisted.taskCli).success;
  if (!hasMalformedCliGeneration && !hasMalformedTaskCli) return persisted;
  const workspace = { ...persisted };
  if (hasMalformedCliGeneration) workspace.workspaceCliGeneration = null;
  if (hasMalformedTaskCli) delete workspace.taskCli;
  return workspace;
}

function normalizePersistedWorkspace(
  raw: ProjectConfig["workspaces"][number]
): ProjectConfig["workspaces"][number] {
  const workspace = normalizeWorkspaceCliState(raw);
  const persisted = workspace as ProjectConfig["workspaces"][number] &
    Record<string, unknown> & {
      workflowSchedule?: unknown;
    };
  const hasLegacyWorkflowSchedule = Object.hasOwn(persisted, "workflowSchedule");
  const hasBestOf = Object.hasOwn(persisted, "bestOf");
  // Children read experiments from ExperimentsService; a spawn-time snapshot must not linger.
  const hasLegacyTaskExperiments = Object.hasOwn(persisted, "taskExperiments");
  const hasMalformedTaskAttemptId =
    persisted.taskAttemptId !== undefined && !isTaskAttemptId(persisted.taskAttemptId);
  // A malformed removal marker (hand edit, corruption) is dropped rather than kept: every task
  // admission refuses while one is set, and the removal could not judge its owner, so the
  // workspace could neither be used nor removed.
  const hasMalformedPendingRemoval =
    persisted.pendingRemoval !== undefined &&
    !PendingRemovalSchema.safeParse(persisted.pendingRemoval).success;
  // Likewise an archive marker (#4928): sub-agent creations under it refuse while it is set.
  const hasMalformedPendingArchive =
    persisted.pendingArchive !== undefined &&
    !PendingArchiveSchema.safeParse(persisted.pendingArchive).success;
  // Only `true` is meaningful; any other value (hand edit, corruption) reads as absent, so one
  // bad row cannot fail output validation of the whole project list.
  const hasMalformedConsentPending =
    Object.hasOwn(persisted, "unrelatedWorkspaceConsentPending") &&
    persisted.unrelatedWorkspaceConsentPending !== true;
  // The migration flag is monotone: any other value (hand edit, corruption) reads as migrated,
  // which can only hide a legacy plan Xum never deletes, never bring back a cleared one (#5174).
  const hasMalformedRemotePlanMigrated =
    Object.hasOwn(persisted, "remotePlanMigrated") && persisted.remotePlanMigrated !== true;
  // A malformed delegated-creation mark reads as absent: the startup resolver then leaves the row
  // alone, as it does every row without the creator's mark (#4983).
  const hasMalformedDelegatedCreation =
    Object.hasOwn(persisted, "delegatedCreation") &&
    !DelegatedCreationMarkSchema.safeParse(persisted.delegatedCreation).success;
  // Reservation tombstones (hand edit, corruption): keep only the string IDs, so one bad entry
  // can neither fail output validation of the project list nor drop the valid tombstones.
  const reservationTombstones: unknown = persisted.taskReservationTombstones;
  const hasMalformedReservationTombstones =
    Object.hasOwn(persisted, "taskReservationTombstones") &&
    !(
      Array.isArray(reservationTombstones) &&
      reservationTombstones.every((id) => typeof id === "string")
    );
  if (
    !hasLegacyWorkflowSchedule &&
    !hasBestOf &&
    !hasLegacyTaskExperiments &&
    !hasMalformedTaskAttemptId &&
    !hasMalformedPendingRemoval &&
    !hasMalformedPendingArchive &&
    !hasMalformedConsentPending &&
    !hasMalformedRemotePlanMigrated &&
    !hasMalformedDelegatedCreation &&
    !hasMalformedReservationTombstones
  ) {
    return workspace;
  }

  const nextWorkspace = { ...persisted };
  delete nextWorkspace.workflowSchedule;
  delete nextWorkspace.taskExperiments;
  if (hasMalformedPendingRemoval) delete nextWorkspace.pendingRemoval;
  if (hasMalformedPendingArchive) delete nextWorkspace.pendingArchive;
  if (hasMalformedTaskAttemptId) healMalformedTaskAttemptId(nextWorkspace);
  if (hasMalformedConsentPending) delete nextWorkspace.unrelatedWorkspaceConsentPending;
  if (hasMalformedRemotePlanMigrated) nextWorkspace.remotePlanMigrated = true;
  if (hasMalformedDelegatedCreation) delete nextWorkspace.delegatedCreation;
  if (hasMalformedReservationTombstones) {
    const ids = Array.isArray(reservationTombstones)
      ? reservationTombstones.filter((id): id is string => typeof id === "string")
      : [];
    if (ids.length > 0) nextWorkspace.taskReservationTombstones = ids;
    else delete nextWorkspace.taskReservationTombstones;
  }

  if (hasBestOf) {
    const bestOf = normalizeWorkspaceBestOf(persisted.bestOf);
    if (bestOf) {
      nextWorkspace.bestOf = bestOf;
    } else {
      delete nextWorkspace.bestOf;
    }
  }

  return nextWorkspace;
}

/**
 * A malformed launch record (hand edit, corruption) would fail output validation of the whole
 * project list. It reads as sanitizeLaunchToolPolicy reads it, a bound that enables no tool, never
 * as absent: an absent record lets the next automatic send launch unbounded.
 */
function normalizeLaunchToolPolicy(
  workspace: ProjectConfig["workspaces"][number]
): ProjectConfig["workspaces"][number] {
  if (!Object.hasOwn(workspace, "launchToolPolicy")) return workspace;
  const { launchToolPolicy: raw, ...rest } = workspace;
  const launchToolPolicy = sanitizeLaunchToolPolicy(raw);
  return launchToolPolicy == null ? rest : { ...rest, launchToolPolicy };
}

/**
 * #5569: only `true` on a row without a creation mark is a birth stamp. Anything else (hand edit,
 * corruption) reads as absent, so the active-turn lookup falls back to its global scan. Runs before
 * normalizePersistedWorkspace, so a malformed mark (dropped there) still cancels the stamp.
 */
function normalizeBirthStamp(
  workspace: ProjectConfig["workspaces"][number]
): ProjectConfig["workspaces"][number] {
  const stamp: unknown = workspace.bornWithoutDelegation;
  if (!Object.hasOwn(workspace, "bornWithoutDelegation")) return workspace;
  if (stamp === true && workspace.delegatedCreation === undefined) return workspace;
  const { bornWithoutDelegation: _dropped, ...rest } = workspace;
  return rest;
}

/**
 * Load-time repairs of task-tree links: shared checkouts follow their owner's path, and legacy rows
 * name their creator. Returns whether any row changed, so load persists the repair.
 */
function deriveTaskTreeLinks(projects: Map<string, ProjectConfig>): boolean {
  const checkoutsChanged = deriveSharedTaskCheckouts(projects);
  const creatorsChanged = backfillCreatorWorkspaceIds(projects);
  return checkoutsChanged || creatorsChanged;
}

const HAND_EDITABLE_STRING_PROJECT_FIELDS = [
  "customInstructions",
  "codeWorkspaceSyncPath",
  "icon",
] as const;

/** Store the valid limits in `value` on the project, or remove its limits when there are none. */
function setProjectAgentResourceLimits(project: ProjectConfig, value: unknown): void {
  const normalized = normalizeAgentResourceLimits(value);
  if (normalized) project.agentResourceLimits = normalized;
  else delete project.agentResourceLimits;
}

/**
 * `defaultIsolation` is canonical; `defaultRuntime` is the flat runtime id older builds read.
 * Resolving both from either field is the migration for legacy configs (only `defaultRuntime`),
 * and deriving the legacy mirror from the resolved pair keeps downgrades working. A pair with no
 * backend yet (e.g. ssh × docker) mirrors its nearest supported runtime so old builds still get a
 * usable default. Returns no fields when neither is set, so callers delete both.
 */
function resolvePersistedDefaultIsolation(record: {
  defaultIsolation?: unknown;
  defaultRuntime?: unknown;
}): { defaultIsolation: IsolationChoice; defaultRuntime: RuntimeEnablementId | undefined } | null {
  const defaultIsolation = resolveDefaultIsolation(
    record.defaultIsolation,
    normalizeRuntimeEnablementId(record.defaultRuntime)
  );
  if (!defaultIsolation) {
    return null;
  }
  const defaultRuntime =
    runtimeIdFromIsolation(nearestSupportedIsolation(defaultIsolation)) ?? undefined;
  return { defaultIsolation, defaultRuntime };
}

/** Write the canonical isolation default and its legacy mirror onto `target`, or delete both. */
function applyPersistedDefaultIsolation(
  target: { defaultIsolation?: IsolationChoice; defaultRuntime?: RuntimeEnablementId },
  resolved: ReturnType<typeof resolvePersistedDefaultIsolation>
): void {
  if (resolved) {
    target.defaultIsolation = resolved.defaultIsolation;
  } else {
    delete target.defaultIsolation;
  }
  if (resolved?.defaultRuntime) {
    target.defaultRuntime = resolved.defaultRuntime;
  } else {
    delete target.defaultRuntime;
  }
}

/**
 * The isolation default fields of `record` as config.json stores them: only the keys that
 * resolve, so a missing default writes neither key.
 */
function persistedDefaultIsolationFields(record: {
  defaultIsolation?: unknown;
  defaultRuntime?: unknown;
}): { defaultIsolation?: IsolationChoice; defaultRuntime?: RuntimeEnablementId } {
  const fields: { defaultIsolation?: IsolationChoice; defaultRuntime?: RuntimeEnablementId } = {};
  applyPersistedDefaultIsolation(fields, resolvePersistedDefaultIsolation(record));
  return fields;
}

/** Store the valid sandbox fields in `value` on the project, or remove its override. */
function setProjectAgentSandbox(project: ProjectConfig, value: unknown): void {
  const salvaged = salvageAgentSandbox(value);
  if (salvaged) project.agentSandbox = salvaged;
  else delete project.agentSandbox;
}

function normalizeProjectRuntimeSettings(projectConfig: ProjectConfig): ProjectConfig {
  // Per-project runtime overrides are optional; keep config.json sparse by persisting only explicit
  // overrides (false enablement + explicit default runtime selections).
  if (!projectConfig || typeof projectConfig !== "object") {
    return { workspaces: [] };
  }

  const record = projectConfig as ProjectConfig & {
    runtimeEnablement?: unknown;
    defaultIsolation?: unknown;
    defaultRuntime?: unknown;
    runtimeOverridesEnabled?: unknown;
    projectKind?: unknown;
    customInstructions?: unknown;
    codeWorkspaceSyncPath?: unknown;
    icon?: unknown;
    trustedSshDirectories?: unknown;
  };
  const runtimeEnablement = normalizeRuntimeEnablementOverrides(record.runtimeEnablement);
  const defaultIsolation = resolvePersistedDefaultIsolation(record);
  const runtimeOverridesEnabled = record.runtimeOverridesEnabled === true ? true : undefined;

  const next = { ...record };
  delete (next as ProjectConfig & { sections?: unknown }).sections;
  if (runtimeEnablement) {
    next.runtimeEnablement = runtimeEnablement;
  } else {
    delete next.runtimeEnablement;
  }

  if (runtimeOverridesEnabled) {
    next.runtimeOverridesEnabled = runtimeOverridesEnabled;
  } else {
    delete next.runtimeOverridesEnabled;
  }

  // Runs on both load and save: load migrates legacy defaultRuntime-only projects (so the
  // projects list carries defaultIsolation), save rewrites the legacy mirror for older builds.
  applyPersistedDefaultIsolation(next, defaultIsolation);

  const workspaces = Array.isArray(record.workspaces) ? record.workspaces : [];
  next.workspaces = workspaces.map((workspace) =>
    normalizeLaunchToolPolicy(
      normalizePersistedWorkspace(
        normalizeBirthStamp(
          normalizeHardStopStamp(
            normalizeDelegatedWorkStamp(
              normalizeInheritedMessagingIsolation(dropEmptyWorkspaceId(workspace))
            )
          )
        )
      )
    )
  );

  const projectKind = normalizeProjectKind(record.projectKind);
  if (projectKind !== undefined) {
    next.projectKind = projectKind;
  } else {
    delete next.projectKind;
  }

  // config.json is hand-editable: a non-string value in these fields would fail
  // the projects.list output schema (z.string()) and brick the whole project
  // list, so discard malformed values here where both load and save pass.
  // Unknown icon names are kept so a newer version's icon survives a downgrade;
  // the sidebar shows the initial for them.
  for (const field of HAND_EDITABLE_STRING_PROJECT_FIELDS) {
    const value = record[field];
    if (typeof value === "string" && value.trim()) {
      next[field] = value;
    } else {
      delete next[field];
    }
  }

  // Hand-editable too: an out-of-range limit is dropped instead of failing projects.list.
  setProjectAgentResourceLimits(next, record.agentResourceLimits);
  setProjectAgentSandbox(next, record.agentSandbox);

  // Self-healing: malformed or duplicate SSH directory trust entries are dropped, never fatal.
  const trustedSshDirectories = normalizeTrustedSshDirectories(record.trustedSshDirectories);
  if (trustedSshDirectories) {
    next.trustedSshDirectories = trustedSshDirectories;
  } else {
    delete next.trustedSshDirectories;
  }

  // Legacy named workflow schedules are intentionally dropped while workflow
  // scheduling is disabled during the explicit script_path migration.
  delete (next as ProjectConfig & { workflowSchedules?: unknown }).workflowSchedules;

  return next;
}

interface StoredProjectEntry {
  /** The key exactly as config.json stores it. */
  storedKey: string;
  /** The normalized project path the loader uses as the map key. */
  key: string;
  config: ProjectConfig;
}

/**
 * Merge one group of aliases (stored keys that normalize to the same path). Rows with distinct
 * ids are combined, and a duplicate row is kept once. Rows are compared with their properties in
 * sorted order: the same row written with another property order is a duplicate, not a conflict
 * (#5929). Two different rows with one id are a conflict. The project keeps one row for that id,
 * at the first row's position, with the content of the last alias that holds it: the row the
 * previous `new Map(pairs)` loader kept. Two live rows with one id would break removeWorkspace and
 * the metadata index, so the loader backs up the original bytes, which keep the other variant
 * (see Config.preserveAliasConflictBytes). Project settings come from the last entry, as the
 * previous loader did: a setting only an earlier alias holds may be one the user cleared since.
 * The project is trusted only when every alias was: the canonical spelling says nothing about
 * which alias the user trusted.
 */
function mergeProjectAliases(group: StoredProjectEntry[]): {
  config: ProjectConfig;
  conflictingIds: string[];
} {
  const workspaces: ProjectConfig["workspaces"] = [];
  const rowById = new Map<string, { index: number; json: string }>();
  const conflictingIds = new Set<string>();
  // Legacy rows without an id: an identical copy in two aliases is one workspace. Keeping
  // both would let the id migration give both copies the same stable id.
  const idlessRowJson = new Set<string>();
  for (const { config } of group) {
    // normalizeProjectRuntimeSettings gives every entry a workspaces array.
    assert(Array.isArray(config.workspaces), "project alias entry has no workspaces array");
    for (const workspace of config.workspaces) {
      const json = stableStringify(workspace);
      if (!workspace.id) {
        if (!idlessRowJson.has(json)) workspaces.push(workspace);
        idlessRowJson.add(json);
        continue;
      }
      const seen = rowById.get(workspace.id);
      if (seen === undefined) {
        rowById.set(workspace.id, { index: workspaces.length, json });
        workspaces.push(workspace);
      } else if (seen.json !== json) {
        conflictingIds.add(workspace.id);
        workspaces[seen.index] = workspace;
        seen.json = json;
      }
    }
  }
  const merged: ProjectConfig = { ...group[group.length - 1].config, workspaces };
  delete merged.trusted;
  if (group.every(({ config }) => config.trusted === true)) {
    merged.trusted = true;
  } else if (group.some(({ config }) => config.trusted !== undefined)) {
    merged.trusted = false;
  }
  // Like project trust: an SSH directory stays trusted only when every alias trusted it.
  const trustedSshDirectories = merged.trustedSshDirectories?.filter((directory) =>
    group.every(({ config }) =>
      (config.trustedSshDirectories ?? []).some((entry) => isSameSshDirectory(entry, directory))
    )
  );
  if (trustedSshDirectories && trustedSshDirectories.length > 0) {
    merged.trustedSshDirectories = trustedSshDirectories;
  } else {
    delete merged.trustedSshDirectories;
  }
  return { config: merged, conflictingIds: [...conflictingIds] };
}

/**
 * The ids of the rows that have one, by checkout path. Rows without a string path are left out:
 * config.json rows are not schema-checked, and a load must not throw on a malformed row (#5929).
 */
function idRowIdsByPath(workspaces: ProjectConfig["workspaces"]): Map<string, string[]> {
  const idsByPath = new Map<string, string[]>();
  for (const workspace of workspaces) {
    if (!workspace.id || typeof workspace.path !== "string") continue;
    const ids = idsByPath.get(workspace.path);
    if (ids) ids.push(workspace.id);
    else idsByPath.set(workspace.path, [workspace.id]);
  }
  return idsByPath;
}

/**
 * Drop each id-less legacy row that is the same workspace as an id row on its checkout path
 * (#5929). One alias can hold a legacy row while another holds its migrated copy. The read-time
 * id migration would give the legacy row that same id, and config.json would then keep two rows
 * with one id. `resolveLegacyId` returns the id the migration would give a row, or undefined
 * when that id is unknown. An unknown or different id keeps both rows: the legacy row is then
 * another identity with its own session history. Returns the ids whose legacy copy was dropped.
 */
function dropLegacyDuplicateRows(
  workspaces: ProjectConfig["workspaces"],
  resolveLegacyId: (workspace: Workspace) => string | undefined,
  idsByPath = idRowIdsByPath(workspaces)
): string[] {
  const dropped: string[] = [];
  for (let index = workspaces.length - 1; index >= 0; index--) {
    const workspace = workspaces[index];
    // Only a legacy row that shares its path with an id row costs a lookup. idsByPath holds only
    // string paths, so a row without one never matches.
    const pathIds = workspace.id ? undefined : idsByPath.get(workspace.path);
    if (pathIds === undefined) continue;
    const resolvedId = resolveLegacyId(workspace);
    if (resolvedId === undefined || !pathIds.includes(resolvedId)) continue;
    workspaces.splice(index, 1);
    dropped.push(resolvedId);
  }
  return dropped;
}

/**
 * The non-empty string `id` that a legacy metadata.json names. Null when the file does not exist,
 * undefined when it cannot be read or parsed, or names no id.
 */
function readLegacyMetadataId(file: string): string | null | undefined {
  try {
    const id = (JSON.parse(fs.readFileSync(file, "utf-8")) as { id?: unknown } | null)?.id;
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch (error) {
    return isEnoentError(error) ? null : undefined;
  }
}

/**
 * One stored key can also hold an id-less legacy row next to its migrated copy (a hand edit or
 * another tool; Xum's own migration fills in the id on the same row). Drop the legacy copy the
 * same way as in an alias group (#6595). Gated on an id-less row with a string path, so a
 * migrated project pays one in-memory pass on a cold load and no file access.
 */
function dropSingleKeyLegacyCopies(
  key: string,
  entry: StoredProjectEntry,
  conflicts: ProjectAliasConflict[],
  resolveLegacyId: (projectPath: string, workspace: Workspace) => string | undefined
): void {
  const workspaces = entry.config.workspaces;
  if (!workspaces.some((workspace) => !workspace.id && typeof workspace.path === "string")) return;
  const conflictingIds = dropLegacyDuplicateRows(workspaces, (workspace) =>
    resolveLegacyId(key, workspace)
  );
  if (conflictingIds.length > 0) {
    conflicts.push({ path: key, storedKeys: [entry.storedKey], conflictingIds });
  }
}

/**
 * True when two rows share a workspace id. Allocates nothing for 0 or 1 rows, and stops at the
 * first duplicate.
 */
function hasDuplicateRowId(workspaces: ProjectConfig["workspaces"]): boolean {
  if (workspaces.length < 2) return false;
  const seen = new Set<string>();
  for (const workspace of workspaces) {
    if (!workspace.id) continue;
    if (seen.has(workspace.id)) return true;
    seen.add(workspace.id);
  }
  return false;
}

/** The ids that more than one row holds, each once, in one pass. */
function duplicateRowIds(workspaces: ProjectConfig["workspaces"]): string[] {
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const workspace of workspaces) {
    if (!workspace.id) continue;
    if (seen.has(workspace.id)) duplicated.add(workspace.id);
    else seen.add(workspace.id);
  }
  return [...duplicated];
}

/**
 * The ids that one alias entry holds in more than one row. The alias merge keeps an identical
 * copy once without a conflict, so without this list a save would drop the copy with no backup.
 */
function aliasEntryDuplicateIds(group: StoredProjectEntry[]): string[] {
  return group.flatMap((entry) =>
    hasDuplicateRowId(entry.config.workspaces) ? duplicateRowIds(entry.config.workspaces) : []
  );
}

/**
 * One stored key can already hold two rows with one workspace id: an earlier build saved them, and
 * no merge repairs them, because neither row is an alias or a legacy copy (#6717). Keep the first
 * row for each id: the row lookups and the task index already resolve a repeated id to its first
 * row (#4550), so the user sees the same workspace and parent as before. Record a conflict for every repair, an identical copy
 * included, so the original bytes are backed up before any save drops a row. All copies share the
 * id's session folder, so no session history is lost. A copy on another checkout path loses only
 * its config row: its checkout stays on disk and its row stays in the backup.
 */
function healSingleKeyDuplicateIds(
  key: string,
  entry: StoredProjectEntry,
  conflicts: ProjectAliasConflict[]
): ProjectConfig {
  if (!hasDuplicateRowId(entry.config.workspaces)) return entry.config;
  const duplicatedIds = duplicateRowIds(entry.config.workspaces);
  const keptIds = new Set<string>();
  // The rows only: settings and trust stay exactly as stored for a single key.
  entry.config.workspaces = entry.config.workspaces.filter((workspace) => {
    if (!workspace.id) return true;
    if (keptIds.has(workspace.id)) return false;
    keptIds.add(workspace.id);
    return true;
  });
  conflicts.push({ path: key, storedKeys: [entry.storedKey], conflictingIds: duplicatedIds });
  return entry.config;
}

/** A stored project whose rows needed a repair that a save would persist (see the callers). */
interface ProjectAliasConflict {
  path: string;
  storedKeys: string[];
  conflictingIds: string[];
}

/**
 * Build the project map from the loaded entries. Stored keys that normalize to the same path
 * ("/repo" and "/repo/") are aliases of one project. `new Map(pairs)` used to keep only the last
 * alias, so the next save dropped the other aliases' workspace rows. Group every alias first,
 * then merge the group's rows. Groups with a same-id conflict, or with a legacy copy of an id row
 * (see dropLegacyDuplicateRows), go to `conflicts`, so the caller can back up the original bytes
 * before a save drops the other row (#5929).
 */
function buildProjectsFromStoredEntries(
  entries: StoredProjectEntry[],
  conflicts: ProjectAliasConflict[],
  resolveLegacyId: (projectPath: string, workspace: Workspace) => string | undefined
): Map<string, ProjectConfig> {
  const groups = new Map<string, StoredProjectEntry[]>();
  for (const entry of entries) {
    const group = groups.get(entry.key);
    if (group) group.push(entry);
    else groups.set(entry.key, [entry]);
  }
  const projects = new Map<string, ProjectConfig>();
  for (const [key, group] of groups) {
    if (group.length === 1) {
      // Legacy copies first: the heal can drop the only id row on a legacy row's path, and the
      // id migration would then give that legacy row the same id again.
      dropSingleKeyLegacyCopies(key, group[0], conflicts, resolveLegacyId);
      projects.set(key, healSingleKeyDuplicateIds(key, group[0], conflicts));
      continue;
    }
    const storedKeys = group.map((entry) => entry.storedKey);
    // Legacy copies first, against the id rows of every alias (#6869): the merge can drop the
    // only id row on a legacy row's path, and the id migration would then give that legacy row
    // the same id again.
    const idsByPath = idRowIdsByPath(group.flatMap((entry) => entry.config.workspaces));
    const legacyIds = group.flatMap((entry) =>
      dropLegacyDuplicateRows(
        entry.config.workspaces,
        (workspace) => resolveLegacyId(key, workspace),
        idsByPath
      )
    );
    const merged = mergeProjectAliases(group);
    const conflictingIds = [
      ...new Set([...merged.conflictingIds, ...aliasEntryDuplicateIds(group), ...legacyIds]),
    ];
    if (conflictingIds.length > 0) {
      conflicts.push({ path: key, storedKeys, conflictingIds });
    } else {
      log.warn("Merged project config entries with the same path", { path: key, storedKeys });
    }
    projects.set(key, merged.config);
  }
  return projects;
}

/**
 * The built-in Chat with Mux workspace (removed in #3123) lived in a hidden
 * `<xumHome>/system/Mux` project. Real upgraded installs still carry that
 * shipped path/title; later xum-branded leftovers use system/Xum and
 * "Chat with Xum". The removal shipped no config migration, so upgraded
 * installs kept the entry: invisible in the UI (system projects are filtered
 * out) but still swept by config-driven background jobs like
 * AgentStatusService, which sent its stale transcript to the LLM on every
 * launch. Drop both generations on load. Older builds recreate the entry on
 * downgrade; this cleanup re-runs on the next upgrade. The workspace's session
 * data is preserved for downgrades: cleanupOrphanSessionDirs exempts the
 * stable mux-chat id from orphan reaping.
 */
const LEGACY_SYSTEM_CHAT_PROJECT_NAMES = new Set<string>([
  LEGACY_MUX_PRODUCT_NAME,
  XUM_PRODUCT_NAME,
]);
const LEGACY_SYSTEM_CHAT_TITLES = new Set<string>([
  `Chat with ${LEGACY_MUX_PRODUCT_NAME}`,
  `Chat with ${XUM_PRODUCT_NAME}`,
]);
const LEGACY_SYSTEM_CHAT_NAMES = new Set<string>([
  `chat-with-${LEGACY_MUX_PRODUCT_SLUG}`,
  `chat-with-${XUM_PRODUCT_SLUG}`,
]);
const LEGACY_SYSTEM_CHAT_AGENT_IDS = new Set<string>([LEGACY_MUX_PRODUCT_SLUG, XUM_PRODUCT_SLUG]);

function removeLegacyMuxChatEntries(projects: Map<string, ProjectConfig>): boolean {
  // Match by path shape (basename Mux or Xum under "system") rather than the
  // current root dir so stale entries from other roots (e.g. a ~/.xum entry
  // seen by a ~/.xum-dev build) are cleaned too.
  const isSystemMuxPath = (candidate: string): boolean =>
    LEGACY_SYSTEM_CHAT_PROJECT_NAMES.has(path.basename(candidate)) &&
    path.basename(path.dirname(candidate)) === "system";

  let modified = false;
  for (const [projectPath, projectConfig] of projects) {
    const projectIsSystemMux = isSystemMuxPath(projectPath);

    const remaining = projectConfig.workspaces.filter((workspace) => {
      if (workspace.id !== "mux-chat") {
        return true;
      }
      // The subproject merge below may have already relocated the entry into
      // an ancestor project (e.g. ~/.xum registered as a project) on an
      // earlier load, stamping subProjectPath with the original system/Mux
      // (or later system/Xum) path. Match the entry in either location.
      // typeof guard: config JSON is unvalidated at runtime, and a corrupted
      // non-string subProjectPath would make path.basename throw, collapsing
      // the whole config load to empty defaults.
      const legacyProjectPath = projectIsSystemMux
        ? projectPath
        : typeof workspace.subProjectPath === "string" && isSystemMuxPath(workspace.subProjectPath)
          ? workspace.subProjectPath
          : null;
      if (legacyProjectPath === null) {
        return true;
      }
      // Keep unrelated workspaces whose generated id happens to be "mux-chat";
      // only entries carrying the built-in workspace's markers are legacy.
      const looksLikeLegacyMuxChat =
        (workspace.agentId != null && LEGACY_SYSTEM_CHAT_AGENT_IDS.has(workspace.agentId)) ||
        workspace.path === legacyProjectPath ||
        (workspace.name != null && LEGACY_SYSTEM_CHAT_NAMES.has(workspace.name)) ||
        (workspace.title != null && LEGACY_SYSTEM_CHAT_TITLES.has(workspace.title));
      return !looksLikeLegacyMuxChat;
    });

    const removedEntries = remaining.length !== projectConfig.workspaces.length;
    if (removedEntries) {
      projectConfig.workspaces = remaining;
      modified = true;
    }

    // Delete the system Mux/Xum project once empty. The already-empty +
    // projectKind check covers the shell left behind when the subproject
    // merge relocated its only workspace into a parent project.
    if (
      projectIsSystemMux &&
      remaining.length === 0 &&
      (removedEntries || projectConfig.projectKind === "system")
    ) {
      projects.delete(projectPath);
      modified = true;
    }
  }
  return modified;
}

interface ConfigLoadFailureState {
  /** Signature (content + error + backup detail) of the last logged load failure, for log dedupe. */
  failureSignature: string | null;
  /**
   * Content hash of corrupt config bytes whose sidecar backup was verified on disk during
   * the most recent failed load (re-checked every failed load, never trusted across loads).
   */
  backupSignature: string | null;
  /** True when no bytes could be read (EACCES, EISDIR, ...), as opposed to bytes that failed to parse. */
  unreadable: boolean;
  /** Error from the most recent failed load, reported by getConfigLoadError (#5757). */
  errorMessage: string;
}

// Process-scoped, keyed by config file path: production creates short-lived Config
// instances (e.g. runtimeFactory per runtime check), so instance-local dedupe would
// re-log the same corrupt-config error once per instance.
const configLoadFailureStates = new Map<string, ConfigLoadFailureState>();

// Config files whose last load merged conflicting alias rows but could not back up the bytes
// (#5929): the backup error for the edit refusal, and a log-dedupe signature (content hash plus
// errno code: fs messages embed the timestamped sidecar path). Process-scoped as above.
const aliasConflictBackupFailures = new Map<string, { message: string }>();

// Failed alias-conflict backups already logged, per config file: sha256 of the bytes plus the
// errno code (#5929). While backups keep failing, a content that comes back does not log again.
// A load that needs no backup, or a backup that succeeds, clears it. Capped, so a file that
// keeps changing cannot grow it without bound.
const loggedAliasBackupFailures = new Map<string, Set<string>>();
const MAX_LOGGED_ALIAS_BACKUP_FAILURES = 16;
/** Distinct workspace metadata load failures one Config remembers (see logMetadataLoadFailure). */
export const MAX_LOGGED_METADATA_LOAD_FAILURES = 64;

/** Record `signature` for `configFile`; true when it was not recorded before. */
function rememberAliasBackupFailure(configFile: string, signature: string): boolean {
  let seen = loggedAliasBackupFailures.get(configFile);
  if (seen === undefined) {
    seen = new Set();
    loggedAliasBackupFailures.set(configFile, seen);
  }
  return rememberLogKey(seen, signature, MAX_LOGGED_ALIAS_BACKUP_FAILURES);
}

/**
 * A `config.json.<tag>-*` sidecar that already holds exactly `rawBytes`, tightened to 0600, or
 * null when none does.
 */
function findIdenticalConfigSidecar(
  configFile: string,
  tag: string,
  rawBytes: Buffer
): string | null {
  const configDir = path.dirname(configFile);
  const prefix = `${path.basename(configFile)}.${tag}-`;
  // Reuse a byte-identical sidecar only if it can also be secured: one from an older
  // build may be world-readable, so tighten it to 0600 before trusting it as the
  // backup. Skip candidates that are unreadable or untightenable (e.g. owned by
  // another user) and keep scanning; a later usable duplicate must still be found
  // even when creating a fresh sidecar would fail (read-only dir, full disk).
  for (const entry of fs.readdirSync(configDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.startsWith(prefix)) {
      continue;
    }
    const candidatePath = path.join(configDir, entry.name);
    try {
      if (fs.readFileSync(candidatePath).equals(rawBytes)) {
        fs.chmodSync(candidatePath, 0o600);
        return candidatePath;
      }
    } catch {
      // Unusable candidate; keep scanning.
    }
  }
  return null;
}

function sha256Hex(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/**
 * Write `rawBytes` next to config.json as `config.json.<tag>-<ms>`, or reuse a byte-identical
 * sidecar with that tag. Throws when neither works. Shared by the corrupt-file backup and the
 * alias-conflict backup (#5929).
 */
function writeConfigBytesSidecar(
  configFile: string,
  tag: string,
  rawBytes: Buffer
): { path: string; reused: boolean } {
  const reusedPath = findIdenticalConfigSidecar(configFile, tag, rawBytes);
  if (reusedPath !== null) return { path: reusedPath, reused: true };
  // Write the bytes the caller parsed (not a re-read of the file, which another process
  // may have replaced), leaving the source in place so throwOnError cleanup guards
  // continue to reject it. "wx" creates exclusively; on a same-millisecond collision
  // retry with a suffix instead of overwriting an earlier snapshot. Mode 0600 so the
  // backup is no more readable than a protected source file.
  const basePath = `${configFile}.${tag}-${Date.now()}`;
  let backupPath = basePath;
  for (let suffix = 1; ; suffix++) {
    try {
      fs.writeFileSync(backupPath, rawBytes, { flag: "wx", mode: 0o600 });
      break;
    } catch (writeError) {
      if ((writeError as NodeJS.ErrnoException).code !== "EEXIST") {
        throw writeError;
      }
      backupPath = `${basePath}-${suffix}`;
    }
  }
  // The creation mode is reduced by the process umask (a 0777 umask yields an
  // owner-unreadable file); chmod is not, so pin the final mode explicitly.
  fs.chmodSync(backupPath, 0o600);
  return { path: backupPath, reused: false };
}

/** Location of config.json under a Xum root (also used by callers that must stat it without a Config). */
export function configFilePath(rootDir: string): string {
  return path.join(rootDir, "config.json");
}

function configLoadFailureState(configFile: string): ConfigLoadFailureState {
  let state = configLoadFailureStates.get(configFile);
  if (!state) {
    state = { failureSignature: null, backupSignature: null, unreadable: false, errorMessage: "" };
    configLoadFailureStates.set(configFile, state);
  }
  return state;
}

/**
 * Config - Centralized configuration management
 *
 * Encapsulates all config paths and operations, making them dependency-injectable
 * and testable. Pass a custom rootDir for tests to avoid polluting ~/.xum
 */

/**
 * What an edit already holds of the project registration lock when it enters the queue:
 * `held` (issued inside a window, or re-run under a lock editConfig took for it), or `none`.
 */
type RegistrationLockState =
  | { kind: "held"; lock: ProjectRegistrationLockHandle }
  | { kind: "none" };

/**
 * Thrown inside the edit queue when the edit could not take the registration file lock in
 * its slot; `rerun` is the edit's re-run under the lock, already queued behind the edits
 * waiting for it (see Config.lockWaiters).
 */
class ProjectRegistrationLockContended extends Error {
  constructor(readonly rerun: Promise<void>) {
    super("project registration lock held elsewhere");
    this.name = "ProjectRegistrationLockContended";
  }
}

/**
 * Another workspace in the project already has this name, or a workspace in `sharedWithProjectPath`
 * does and keeps its plans in the same plan directory (a same-basename project on the same plan
 * storage, #5139). The text avoids "Workspace already exists", which create() treats as a
 * retry-with-suffix signal.
 */
export class WorkspaceNameTakenError extends Error {
  constructor(workspaceName: string, sharedWithProjectPath?: string) {
    super(
      sharedWithProjectPath === undefined
        ? `Workspace with name "${workspaceName}" already exists in this project`
        : `Workspace with name "${workspaceName}" already exists in ${sharedWithProjectPath}, which keeps its plans in the same directory as this project`
    );
    this.name = "WorkspaceNameTakenError";
  }
}

/**
 * The `projectName` a config row's metadata carries (and its plan directory, plans/<projectName>/):
 * scratch chats use a fixed name, multi-project rows join their projects' names, and every other
 * row uses the basename of the project it is stored under.
 */
function projectNameOfEntry(
  configProjectPath: string,
  workspace: Pick<Workspace, "kind" | "projects">
): string {
  if (workspace.kind === "scratch") return SCRATCH_PROJECT_NAME;
  const workspaceProjects = workspace.projects?.length ? workspace.projects : undefined;
  return workspaceProjects
    ? workspaceProjects.map((projectRef) => projectRef.projectName).join("+")
    : PlatformPaths.getProjectName(configProjectPath);
}

/**
 * The project path a row's metadata reports (getAllWorkspaceMetadata): its first project for a
 * multi-project row, which is stored under _multi.
 */
export function projectPathOfEntry(
  configProjectPath: string,
  workspace: Pick<Workspace, "kind" | "path" | "projects">
): string {
  if (workspace.kind === "scratch") return workspace.path;
  return workspace.projects?.[0]?.projectPath ?? configProjectPath;
}

/**
 * Registered rows that keep their plans in `target`'s plan directory (sharesPlanDirectory): a
 * name such a row uses is taken for `target`, since its plan file is the same file. Rows default
 * their runtime like the metadata the removal's plan guard reads.
 */
export function* workspacesSharingPlanDirectory(
  projects: ProjectsConfig["projects"],
  target: { projectName: string; projectPath: string; runtimeConfig: RuntimeConfig }
): Generator<{ projectPath: string; workspace: Workspace }> {
  for (const [projectPath, project] of projects) {
    for (const workspace of project.workspaces) {
      const row = {
        projectName: projectNameOfEntry(projectPath, workspace),
        projectPath: projectPathOfEntry(projectPath, workspace),
        runtimeConfig: workspace.runtimeConfig ?? DEFAULT_RUNTIME_CONFIG,
      };
      if (sharesPlanDirectory(row, target)) yield { projectPath, workspace };
    }
  }
}

export interface WorkspaceMetadataOptions {
  /**
   * Throw on config read/parse failure instead of silently resolving with
   * the empty default. Callers that make destructive decisions based on
   * "workspace is not in config" (e.g. extension-metadata pruning) must use
   * this: the swallowed-failure default is indistinguishable from a truly
   * empty config. A missing config file still resolves as empty (healthy
   * fresh install), matching loadConfigOrDefault.
   */
  throwOnError?: boolean;
  /**
   * Out-parameter collecting ADDITIONAL stable ids that findWorkspace()
   * can resolve for id-less legacy entries but that are not the returned
   * entry's primary id: when both compatibility files
   * (sessions/<basename>/metadata.json and
   * sessions/<generated-legacy-id>/metadata.json) exist with different
   * ids, only the first becomes the metadata entry, yet the second
   * identity remains registered for targeted lookups. Destructive callers
   * building "known id" sets must include these aliases or they would
   * delete activity data findWorkspace still vouches for.
   */
  legacyAliasIds?: Set<string>;
  /**
   * Out-parameter collecting the ids of entries that a lenient build made from the config row
   * alone, because the entry's own legacy metadata.json could not be read or parsed. Defaults
   * fill the name and runtime that file holds, so the entry's checkout path may be wrong:
   * callers that read files in that checkout must not trust such an entry.
   *
   * A row with no legacy metadata.json at all is not listed: no file holds another name or
   * runtime, and the build persists the defaults as the row's own (the read-time migration), so
   * every reader, the runtime included, resolves the same checkout from them.
   */
  fallbackIds?: Set<string>;
  /**
   * Probe each worktree checkout's existence (fs.access) to classify
   * transcript-only workspaces. Default true. Callers that only need the
   * registry (ids, paths, runtime, parent links) pass false: one stalled
   * mount would otherwise delay the whole enumeration (by up to the probe bound), and per-request
   * callers (workspace MCP override resolution) would pay one probe per
   * registered workspace on every request.
   *
   * CONTRACT: `false` results are memoized per config snapshot and the
   * returned entries are shared between callers. Treat them as read-only;
   * copy before mutating.
   *
   * `"last-known"` classifies each checkout from its last answered probe ("present" when none is
   * known) and issues no probe, for publishers that must never wait on a stalled mount.
   */
  probeCheckouts?: boolean | "last-known";

  archived?: "all" | "active" | "archived";
  /**
   * Persist read-time workspace migrations (missing id/name/createdAt/runtimeConfig) through the
   * editConfig queue. Default true. Callers that must stay read-only — e.g. a cancellable
   * preparation whose result may be discarded, or a read under a lock that must not wait on the
   * config queue — pass false: defaults are still filled in the returned metadata, nothing is
   * written, and the next default build persists them.
   */
  persistMigrations?: boolean;
}

/**
 * Memoized registry-only enumeration for one loaded config snapshot. The
 * build's own alias and fallback collections are retained so later callers
 * passing their own `legacyAliasIds` or `fallbackIds` out-parameter still
 * receive every id.
 */
interface WorkspaceMetadataMemoEntry {
  result: Promise<FrontendWorkspaceMetadata[]>;
  legacyAliasIds: Set<string>;
  fallbackIds: Set<string>;
}

/** Copies a memo entry's ids into a caller's out-parameter, when it passed one. */
function addAll(target: Set<string> | undefined, ids: ReadonlySet<string>): void {
  if (target === undefined) return;
  for (const id of ids) target.add(id);
}

/**
 * Build-internal options: `degraded` is set when a lenient build swallowed a
 * legacy metadata.json read/parse failure and substituted fallback identity
 * for an entry. Such a build reflects a transient or repairable disk state,
 * not the config snapshot, so the memo must not retain it.
 */
interface WorkspaceMetadataBuildOptions extends WorkspaceMetadataOptions {
  degraded?: { value: boolean };
}

/** A config row field that metadata carries with the same type. */
type ConfigTreeField = {
  [K in keyof Workspace & keyof WorkspaceMetadata]: NonNullable<Workspace[K]> extends NonNullable<
    WorkspaceMetadata[K]
  >
    ? K
    : never;
}[keyof Workspace & keyof WorkspaceMetadata];

/**
 * Task-tree fields: the parent link, the agent, the task state and how the task holds its
 * checkout. A legacy row takes them from its config row alone, as a current-format row does, and
 * its legacy metadata.json supplies none of them. The last build that wrote such files (v0.3.0-rc.2) wrote only the id, name, project and
 * createdAt, #303 stopped every write in v0.3.0, and parentWorkspaceId came later (#1219), in
 * config.json only. Read from the file, a value would hold only until the read-time migration (a
 * migrated row reads the row alone): a stray file could attach a legacy row to a parent, or detach
 * one, for a single read. None of these fields is copied from the file either. TaskService reads
 * them from config rows, except listLegacyTaskVariantWorkspaces: the in-memory variant registry
 * (rememberLegacyTaskVariantWorkspace) still takes a legacy variant's parent link and taskStatus
 * from the file, for the first build only.
 */
export const CONFIG_TREE_FIELDS = [
  "parentWorkspaceId",
  "creatorWorkspaceId",
  "agentType",
  "agentId",
  "workflowTask",
  "taskOutputSchema",
  "taskStatus",
  "taskPendingGuidance",
  "taskLaunchError",
  "reportedAt",
  "taskModelString",
  "taskThinkingLevel",
  "taskPrompt",
  "taskTrunkBranch",
  "taskIsolation",
  "sideChatParentWorkspaceId",
  "taskDesktopOwnerWorkspaceId",
  "taskSticky",
  "taskExecutionId",
  "taskExecutionStatus",
] as const satisfies readonly ConfigTreeField[];

function workspaceOrigin(row: Workspace) {
  return isSourceOnly(row)
    ? { sourceWorkspaceId: row.creatorWorkspaceId, creatorWorkspaceId: undefined }
    : { creatorWorkspaceId: row.creatorWorkspaceId, sourceWorkspaceId: undefined };
}

/** Sets each CONFIG_TREE_FIELDS value of `metadata` to the config row's, absent included. */
function takeTreeFieldsFromConfig(metadata: WorkspaceMetadata, row: Workspace): void {
  for (const key of CONFIG_TREE_FIELDS) Object.assign(metadata, { [key]: row[key] });
  Object.assign(metadata, workspaceOrigin(row));
}

/** Marks a build degraded; `fallbackId` names an entry built from its config row alone. */
function markDegraded(
  options: WorkspaceMetadataBuildOptions | undefined,
  fallbackId?: string
): void {
  if (options?.degraded) options.degraded.value = true;
  if (fallbackId !== undefined) options?.fallbackIds?.add(fallbackId);
}

/** Symlinks a config.json watch follows before it stops, like the kernel's ELOOP bound. */
const CONFIG_FILE_WATCH_MAX_LINKS = 40;
/** Watch reinstalls one event does while config.json keeps changing; the next event retries. */
const CONFIG_FILE_WATCH_MAX_REINSTALLS = 8;
/** Separators in a symlink's text: Windows also accepts "/", POSIX allows a backslash in names. */
const LINK_TEXT_SEPARATOR = path.sep === "\\" ? /[\\/]/ : /\//;

/**
 * The dirs a config.json watch needs, each with the entry names that matter there. Watch dirs,
 * not files: atomic saves rename a temp file over the target, and a file watch follows the old
 * inode. The walk resolves the path one entry at a time, as realpath does, and watches:
 * - the parent of every symlink on the way (repointing a link changes only its parent dir),
 * - the target's dir (writeFileAtomic renames over a symlink's target, not the link),
 * - for a missing entry (a dangling link), its nearest existing ancestor, so its creation
 *   shows up as an event.
 */
function configFileWatchDirs(configFile: string): Map<string, Set<string>> {
  const dirs = new Map<string, Set<string>>();
  const watch = (dir: string, name: string) =>
    dirs.set(dir, (dirs.get(dir) ?? new Set<string>()).add(name));
  const absolute = path.resolve(configFile);
  // `resolved` never contains a symlink, so ".." can drop its last entry, as the kernel does.
  let resolved = path.parse(absolute).root;
  const pending = absolute.slice(resolved.length).split(path.sep);
  let links = 0;
  for (let name = pending.shift(); name !== undefined; name = pending.shift()) {
    if (name === "..") {
      resolved = path.dirname(resolved);
      continue;
    }
    const entry = path.join(resolved, name);
    const stat = walkableEntryStat(entry, pending.length > 0);
    if (stat === null) {
      watch(resolved, name);
      return dirs;
    }
    if (!stat.isSymbolicLink()) {
      resolved = entry;
      continue;
    }
    watch(resolved, name);
    links += 1;
    if (links > CONFIG_FILE_WATCH_MAX_LINKS) return dirs;
    const step = symlinkWalkStep(entry, resolved);
    if (step === null) return dirs;
    resolved = step.from;
    pending.unshift(...step.entries);
  }
  watch(path.dirname(resolved), path.basename(resolved));
  return dirs;
}

/**
 * The entry's stat when the walk can go on through it, else null. With entries left, a file
 * in a folder's place counts as missing: a watch on the file would follow its inode, and the
 * folder that replaces it would go unseen.
 */
function walkableEntryStat(entry: string, entriesLeft: boolean): fs.Stats | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(entry);
  } catch {
    return null;
  }
  const walkable = !entriesLeft || stat.isDirectory() || stat.isSymbolicLink();
  return walkable ? stat : null;
}

/** Where a path walk goes on from a symlink: the dir its text starts from, and its entries. */
function symlinkWalkStep(
  link: string,
  linkParent: string
): { from: string; entries: string[] } | null {
  let text: string;
  try {
    text = fs.readlinkSync(link);
  } catch {
    return null;
  }
  const root = path.isAbsolute(text) ? path.parse(text).root : "";
  const entries = text
    .slice(root.length)
    .split(LINK_TEXT_SEPARATOR)
    .filter((name) => name !== "" && name !== ".");
  return { from: root === "" ? linkParent : root, entries };
}

function configFileWatchDirsKey(dirs: ReadonlyMap<string, ReadonlySet<string>>): string {
  return JSON.stringify(Array.from(dirs, ([dir, names]) => [dir, Array.from(names)]));
}

/**
 * Returned by an editConfig transform that changed nothing: the edit then writes nothing. The
 * transform runs under the edit's lock on the bytes a write would replace, so the decision is
 * made inside the same hold (a check read before the lock can miss another process's commit).
 */
export const CONFIG_UNCHANGED: unique symbol = Symbol("config unchanged");
/** An editConfig transform (see CONFIG_UNCHANGED). */
export type ConfigEditTransform = (
  config: ProjectsConfig
) => ProjectsConfig | typeof CONFIG_UNCHANGED;

/** Whether a registration's required parent is still the active row it was read as. */
function isStillActiveParent(
  parent: Workspace | undefined,
  workspacePath: string
): parent is Workspace {
  return (
    parent?.path === workspacePath &&
    parent.pendingRemoval == null &&
    parent.pendingArchive == null &&
    !isWorkspaceArchived(parent.archivedAt, parent.unarchivedAt)
  );
}

/** addWorkspace's refusals inside its write: the caller's admission, then the required parent. */
function assertRegistrationAdmitted(
  config: ProjectsConfig,
  projectPath: string,
  options: {
    requireActiveParent?: { workspaceId: string; workspacePath: string };
    admit?: (config: ProjectsConfig) => void;
  }
): void {
  options.admit?.(config);
  const requiredParent = options.requireActiveParent;
  if (requiredParent == null) return;
  const parent = config.projects
    .get(projectPath)
    ?.workspaces.find((workspace) => workspace.id === requiredParent.workspaceId);
  if (!isStillActiveParent(parent, requiredParent.workspacePath)) {
    throw new Error(
      `Parent workspace ${requiredParent.workspaceId} changed or is being archived/removed; retry from an active workspace.`
    );
  }
}

export class Config {
  readonly rootDir: string;
  readonly sessionsDir: string;
  readonly srcDir: string;
  private readonly configFile: string;
  /**
   * Cheap durable change signal for config.json: one stat, no parse. Any
   * backend's rewrite changes size/mtime (atomic replace also changes the
   * inode), so a memo built against a previous stamp knows to rebuild, even
   * before onConfigChanged's watcher delivers another backend's edit. A
   * missing/unreadable file yields a distinct stamp.
   */
  configFileStamp(): string {
    try {
      const st = fs.statSync(this.configFile, { bigint: true });
      return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
    } catch {
      return "missing";
    }
  }
  private readonly providersConfigStore: ProvidersConfigStore;
  private readonly emitter = new EventEmitter();
  /**
   * Legacy variant grouping is hidden from the current runtime but retained here so unrelated
   * config writes remain downgrade-safe. Entries are keyed by stable child workspace ID.
   */
  private readonly legacyTaskVariantGroups = new Map<string, LegacyTaskVariantWorkspace>();
  private readonly legacyTaskVariantMetadataOnlyIds = new Set<string>();
  /** Checkout paths whose latest answered probe found nothing: the fallback while a probe stalls. */
  private readonly missingCheckoutPaths = new Set<string>();
  /** Bounded checkout probes (undefined past the bound), kept until their access answers. */
  private readonly checkoutProbes = new Map<string, Promise<boolean | undefined>>();
  /**
   * Serializes editConfig calls; see editConfig for why. An Effect Semaphore (FIFO
   * permits) replaces the old promise-chain queue 1:1: each edit holds the single
   * permit for its whole read-modify-write cycle, and a failed edit releases its
   * permit on the way out, which preserves the old queue-keep-alive behavior (one
   * edit's failure never wedges later edits).
   */
  private readonly editSemaphore = Semaphore.makeUnsafe(1);
  /**
   * The edits that left their queue slot to wait for the registration file lock, as a chain
   * in slot order; null while none is waiting. The file lock is not fair — waiters poll it,
   * and two polling independently would acquire in arbitrary order, so the later of two
   * edits could write first and the earlier one then overwrite it, reversing the order
   * editConfig promises. Waiting edits therefore re-run one after another off this chain,
   * and while it is non-empty every edit reaching its slot joins the tail instead of trying
   * the lock: it would otherwise take a lock that had just been released ahead of an edit
   * that has been waiting for it since before the later edit was issued.
   */
  private lockWaiters: Promise<void> | null = null;
  /** One-shot guard for the queued load-time migration persist; see loadConfigOrDefault. */
  private migrationPersist: Promise<void> | null = null;

  constructor(rootDir?: string, providersConfigStore?: ProvidersConfigStore) {
    const sessionLocator = new WorkspaceSessionLocator(rootDir);
    this.rootDir = sessionLocator.rootDir;
    this.sessionsDir = sessionLocator.sessionsDir;
    this.srcDir = sessionLocator.srcDir;
    this.configFile = configFilePath(this.rootDir);
    this.providersConfigStore = providersConfigStore ?? new ProvidersConfigStore(this.rootDir);
  }

  private rememberLegacyTaskVariantWorkspace(
    projectPath: string,
    value: unknown,
    source: "config" | "metadata" = "config"
  ): void {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return;
    }

    const record = value as Record<string, unknown>;
    const id = parseOptionalNonEmptyString(record.id);
    const bestOf = parseLegacyTaskVariantGroup(record.bestOf);
    if (!id || !bestOf) {
      return;
    }

    const taskStatus = record.taskStatus;
    const parsedTaskStatus =
      taskStatus === "queued" ||
      taskStatus === "starting" ||
      taskStatus === "running" ||
      taskStatus === "awaiting_report" ||
      taskStatus === "interrupted" ||
      taskStatus === "reported"
        ? taskStatus
        : undefined;

    if (source === "metadata") {
      this.legacyTaskVariantMetadataOnlyIds.add(id);
    } else {
      this.legacyTaskVariantMetadataOnlyIds.delete(id);
    }
    this.legacyTaskVariantGroups.set(id, {
      id,
      projectPath: stripTrailingSlashes(projectPath),
      parentWorkspaceId: parseOptionalNonEmptyString(record.parentWorkspaceId),
      agentId: parseOptionalNonEmptyString(record.agentId),
      agentType: parseOptionalNonEmptyString(record.agentType),
      title: parseOptionalNonEmptyString(record.title),
      createdAt: parseOptionalNonEmptyString(record.createdAt),
      taskStatus: parsedTaskStatus,
      bestOf,
    });
  }

  getLegacyTaskVariantGroup(workspaceId: string): LegacyTaskVariantGroup | undefined {
    const bestOf = this.legacyTaskVariantGroups.get(workspaceId)?.bestOf;
    return bestOf ? { ...bestOf } : undefined;
  }

  listLegacyTaskVariantWorkspaces(parentWorkspaceId: string): LegacyTaskVariantWorkspace[] {
    return Array.from(this.legacyTaskVariantGroups.values())
      .filter((workspace) => workspace.parentWorkspaceId === parentWorkspaceId)
      .map((workspace) => ({ ...workspace, bestOf: { ...workspace.bestOf } }));
  }

  /**
   * Fires after every config.json change: this process's own edits (notified right after the
   * write), and rewrites by another Xum backend (seen through a watch on the config dir).
   */
  onConfigChanged(callback: () => void): () => void {
    this.emitter.on("configChanged", callback);
    this.ensureConfigFileWatcher();
    return () => {
      this.emitter.off("configChanged", callback);
      this.closeUnusedConfigFileWatcher();
    };
  }

  /**
   * Watches on the config dir (and on a symlinked config.json's target dir); open only while
   * onConfigChanged has listeners.
   */
  private configFileWatchers: fs.FSWatcher[] = [];
  /**
   * The config.json stamp the last notification covers. Own saves set it before they
   * notify, so the watcher's echo of an own save compares equal and stays silent. A stamp
   * read after a foreign rename that raced an own save is adopted too, but the own save's
   * notification then fires after that rename, so listeners still re-read the foreign bytes.
   */
  private notifiedConfigFileStamp = "missing";

  /** configFileWatchDirsKey of the dirs the open watches cover (see startConfigFileWatchers). */
  private watchedConfigFileDirsKey: string | null = null;

  /** Set by stopWatchingConfigFile: a disposed backend never watches again. */
  private configFileWatchStopped = false;

  /** Closes the config.json watches for good (service teardown). Own edits still notify. */
  stopWatchingConfigFile(): void {
    this.configFileWatchStopped = true;
    this.closeConfigFileWatcher();
  }

  private ensureConfigFileWatcher(): void {
    if (this.configFileWatchers.length > 0 || this.configFileWatchStopped) return;
    // The baseline comes before the watch: a rewrite between the two then reads as a new
    // stamp in the check below instead of being adopted silently.
    const baseline = this.configFileStamp();
    try {
      // Another backend can create the root with its first save; a watch needs it to exist.
      ensurePrivateDirSync(this.rootDir);
    } catch (error) {
      log.debug("Config dir not created for the config file watcher", { error });
    }
    this.startConfigFileWatchers();
    // Set without a watch too: the read that starts one later then reports the edits since.
    this.notifiedConfigFileStamp = baseline;
    // Without a watch, the next read of a changed config.json or this process's next save
    // retries.
    if (this.configFileWatchers.length === 0) return;
    // Relink-aware: the link can also change between the realpath read and the root watch.
    this.handleConfigFileEventWithRelink();
  }

  private startConfigFileWatchers(dirs = configFileWatchDirs(this.configFile)): void {
    let complete = true;
    for (const [dir, fileNames] of dirs) {
      const watcher = this.watchConfigDir(dir, fileNames);
      if (watcher) this.configFileWatchers.push(watcher);
      else complete = false;
    }
    // A dir whose watch failed to start is retried by the next relink check (the next event)
    // or by the next read of a changed config.json (retryIncompleteConfigFileWatch).
    this.watchedConfigFileDirsKey = complete ? configFileWatchDirsKey(dirs) : null;
  }

  /** A config.json event: re-resolve a replaced symlink first, so the watch follows it. */
  private handleConfigFileEventWithRelink(): void {
    this.followConfigFileRelinks();
    this.handleConfigFileEvent();
  }

  /** Moves the watches to the dirs config.json resolves through now. */
  private followConfigFileRelinks(): void {
    // A relink that lands while the watches are reinstalled can reach no watch, so resolve
    // again until the watched dirs match the links.
    // A watch that failed to start gets one retry per check, not one per loop pass.
    let tried: string | null = null;
    for (let reinstalls = 0; reinstalls < CONFIG_FILE_WATCH_MAX_REINSTALLS; reinstalls += 1) {
      const dirs = configFileWatchDirs(this.configFile);
      const key = configFileWatchDirsKey(dirs);
      if (key === this.watchedConfigFileDirsKey || key === tried) return;
      tried = key;
      // Keep the notified stamp: the new target's bytes still count as a change.
      this.closeConfigFileWatcher();
      this.startConfigFileWatchers(dirs);
    }
  }

  private watchConfigDir(dir: string, fileNames: ReadonlySet<string>): fs.FSWatcher | null {
    let watcher: fs.FSWatcher;
    try {
      watcher = fs.watch(dir, { persistent: false }, (_event, filename) =>
        this.handleConfigDirEvent(dir, fileNames, filename)
      );
    } catch (error) {
      log.debug("Config file watcher not started", { dir, error });
      return null;
    }
    watcher.on("error", (error) => {
      log.debug("Config file watcher stopped", { dir, error });
      if (!this.configFileWatchers.includes(watcher)) return;
      // Rebuild the set instead of closing every watch for good: the relink check reopens
      // each dir that still resolves (a vanished dir moves to an existing ancestor), and
      // the stamp check after it reports an edit made while the watch was down.
      this.watchedConfigFileDirsKey = null;
      this.configFileWatchErrorDir = dir;
      this.retryIncompleteConfigFileWatch("error");
    });
    return watcher;
  }

  /**
   * The config.json stamp of the last retry each trigger started. Separate per trigger: a
   * read that repaired the set must not hold back the rebuild for a later watcher error.
   */
  private readonly configFileWatchRetryStamps: Record<"read" | "error", string | null> = {
    read: null,
    error: null,
  };
  /** The dir of the last watch that raised an error (see the watch callback). */
  private configFileWatchErrorDir: string | null = null;

  /**
   * Rebuilds a watch set with a failed watch, at most once per config.json stamp and trigger.
   * A read retries a watch that failed to start, so the retry needs no event from another
   * watch. The error bound stops an error that every new watch raises from rebuilding the set
   * at the pace of the OS errors: the next rebuild waits for a watch event or a changed stamp.
   * No timer: until the stamp changes, a retry would see no new edit to report.
   */
  private retryIncompleteConfigFileWatch(trigger: "read" | "error"): void {
    if (!this.configFileWatchIncomplete()) return;
    const stamp = this.configFileStamp();
    if (stamp === this.configFileWatchRetryStamps[trigger]) return;
    this.configFileWatchRetryStamps[trigger] = stamp;
    this.handleConfigFileEventWithRelink();
  }

  /**
   * A listener needs a watch that is missing: one failed to start or raised an error. An
   * empty set with listeners counts too: every watch failed to start.
   */
  private configFileWatchIncomplete(): boolean {
    if (this.configFileWatchStopped || this.emitter.listenerCount("configChanged") === 0) {
      return false;
    }
    return this.configFileWatchers.length === 0 || this.watchedConfigFileDirsKey === null;
  }

  /** An event from the watch on `dir`, which covers the entries in `fileNames`. */
  private handleConfigDirEvent(
    dir: string,
    fileNames: ReadonlySet<string>,
    filename: string | null
  ): void {
    // An event from the replacement of the failed watch shows it works, so its next error
    // may rebuild again. An event from another dir proves nothing about it.
    if (dir === this.configFileWatchErrorDir) this.configFileWatchRetryStamps.error = null;
    // Some platforms omit the filename; treat that as a possible config.json change.
    if (filename != null && !fileNames.has(filename)) return;
    this.handleConfigFileEventWithRelink();
  }

  private closeConfigFileWatcher(): void {
    for (const watcher of this.configFileWatchers) watcher.close();
    this.configFileWatchers = [];
  }

  private closeUnusedConfigFileWatcher(): void {
    if (this.emitter.listenerCount("configChanged") === 0) this.closeConfigFileWatcher();
  }

  /**
   * writeFileAtomic for config.json that keeps the watcher from echoing this write.
   * `beforeRename`: the edit's unchanged-file check (#6568). A refused or failed write records
   * no stamp, so the watcher still announces the foreign bytes that made it refuse.
   */
  private async writeConfigFileTracked(
    text: string,
    beforeRename: (() => void) | undefined
  ): Promise<void> {
    // The watcher can see the rename before this write's stamp is recorded. It holds
    // events until then, so the echo of this write compares equal and stays silent.
    this.configSavesInFlight += 1;
    try {
      await writeFileAtomic(this.configFile, text, { encoding: "utf-8", beforeRename });
      this.notifiedConfigFileStamp = this.configFileStamp();
    } finally {
      this.configSavesInFlight -= 1;
      if (this.configSavesInFlight === 0 && this.configFileEventHeld) {
        this.configFileEventHeld = false;
        this.handleConfigFileEvent();
      }
    }
    // The first save creates the root dir, which a listener's earlier watch attempt lacked.
    if (this.emitter.listenerCount("configChanged") > 0) this.ensureConfigFileWatcher();
  }

  private configSavesInFlight = 0;
  private configFileEventHeld = false;

  private handleConfigFileEvent(): void {
    if (this.configSavesInFlight > 0) {
      this.configFileEventHeld = true;
      return;
    }
    const stamp = this.configFileStamp();
    // Xum replaces config.json by rename, so it never goes missing between writes. A deleted
    // file is not an edit to announce: a listener reading it would see defaults.
    if (stamp === "missing" || stamp === this.notifiedConfigFileStamp) return;
    this.notifiedConfigFileStamp = stamp;
    this.notifyConfigChangedByAnotherProcess();
  }

  private deferredChangeNotificationDepth = 0;
  private changeNotificationPending = false;
  /** A foreign edit's notification deferred by a batch: its flush keeps the listener guard. */
  private foreignChangeNotificationPending = false;

  /** Flush config changes once after the outermost operation, including partial failures. */
  async withDeferredChangeNotifications<T>(operation: () => Promise<T>): Promise<T> {
    this.deferredChangeNotificationDepth += 1;
    try {
      return await operation();
    } finally {
      this.deferredChangeNotificationDepth -= 1;
      if (this.deferredChangeNotificationDepth === 0) this.flushDeferredChangeNotification();
    }
  }

  /**
   * A batch with only own edits notifies as an own save does. A batch with a foreign edit
   * keeps the listener guard of notifyConfigChangedByAnotherProcess.
   */
  private flushDeferredChangeNotification(): void {
    const own = this.changeNotificationPending;
    const foreign = this.foreignChangeNotificationPending;
    this.changeNotificationPending = false;
    this.foreignChangeNotificationPending = false;
    // A foreign edit has no caller to throw to, so it keeps the guard even next to an own edit.
    if (foreign) this.notifyConfigChangedByAnotherProcess();
    else if (own) this.notifyConfigChanged();
  }

  private notifyConfigChanged(): void {
    // The signal has no payload. A batch also includes unrelated edits during its lifetime.
    if (this.deferredChangeNotificationDepth > 0) {
      this.changeNotificationPending = true;
      return;
    }
    this.emitter.emit("configChanged");
  }

  /**
   * An own save's notification lets a listener's throw reach the caller of the save. Another
   * backend's edit arrives in an fs.watch callback with no caller, where a throw would be an
   * uncaught exception: log it and still notify the other listeners.
   */
  private notifyConfigChangedByAnotherProcess(): void {
    if (this.deferredChangeNotificationDepth > 0) {
      this.foreignChangeNotificationPending = true;
      return;
    }
    for (const listener of this.emitter.listeners("configChanged")) {
      try {
        (listener as () => void)();
      } catch (error) {
        log.error("Config change listener failed", { error });
      }
    }
  }

  /**
   * Derive routePriority from currently-configured gateway providers.
   * Returns a priority array when at least one gateway is configured,
   * undefined otherwise — letting callers fall back to their own defaults.
   */
  private seedRoutePriorityFromProviders(): string[] | undefined {
    const providersConfig = this.providersConfigStore.loadProvidersConfig() ?? {};
    const priority: string[] = [];

    for (const gw of GATEWAY_PROVIDERS) {
      if (isProviderAutoRouteEligible(gw, providersConfig[gw] ?? {})) {
        priority.push(gw);
      }
    }
    priority.push("direct");

    return priority.length > 1 ? priority : undefined;
  }

  private handleConfigLoadFailure(rawBytes: Buffer | undefined, error: unknown): void {
    const state = configLoadFailureState(this.configFile);
    this.observedLoadFailure = state;
    const errorMessage = error instanceof Error ? error.message : String(error);
    // Backup confirmation is keyed on content alone: the same corrupt bytes need only one
    // sidecar regardless of which error message they produced.
    const contentSignature =
      rawBytes !== undefined ? crypto.createHash("sha256").update(rawBytes).digest("hex") : null;

    // Re-verify preservation against the disk on every failed load rather than trusting a
    // cached confirmation: a sidecar deleted or truncated since the last load must re-block
    // the edit gate (and be re-created) or a defaults write would destroy the only copy.
    let backupStatus = "No backup was created because the file contents could not be read.";
    // The actionable part of backupStatus (verified sidecar path, or the failure error);
    // folded into the log-dedupe signature so any change in remediation logs again.
    let backupDetail = "<unreadable>";
    let backupConfirmed = false;
    if (rawBytes !== undefined) {
      try {
        const sidecar = writeConfigBytesSidecar(this.configFile, "corrupt", rawBytes);
        if (sidecar.reused) {
          backupStatus = `Backup skipped because identical bytes already exist at ${sidecar.path}.`;
        } else {
          backupStatus = `The original bytes were backed up to ${sidecar.path}.`;
        }
        backupDetail = sidecar.path;
        backupConfirmed = true;
      } catch (backupError) {
        const backupErrorMessage =
          backupError instanceof Error ? backupError.message : String(backupError);
        backupStatus = `Backup failed (${backupErrorMessage}); it will be retried on the next load, and settings changes will not overwrite config.json until a backup succeeds.`;
        // Node fs errors embed the attempted (timestamped) sidecar path in the message, so
        // dedupe on the stable errno code where present or repeated ENOSPC/EACCES failures
        // would log on every load.
        const backupErrorCode = (backupError as NodeJS.ErrnoException).code;
        backupDetail = `failed: ${backupErrorCode ?? backupErrorMessage}`;
      }
    }
    // Until a sidecar is confirmed for these exact bytes, enqueueConfigEdit refuses to
    // overwrite the corrupt source.
    state.backupSignature = backupConfirmed ? contentSignature : null;
    state.unreadable = rawBytes === undefined;
    state.errorMessage = errorMessage;

    // Dedupe on content + error + actionable backup detail: repeated loads of the same
    // state stay silent, while any change in remediation (backup gained or lost, sidecar
    // verified at a different path, a different backup error) replaces stale guidance.
    const logSignature = crypto
      .createHash("sha256")
      .update(rawBytes ?? "<config unreadable>")
      .update("\0")
      .update(errorMessage)
      .update("\0")
      .update(backupDetail)
      .digest("hex");
    if (logSignature === state.failureSignature) {
      return;
    }
    state.failureSignature = logSignature;

    const guidance =
      rawBytes === undefined
        ? `Check that ${this.configFile} is a regular file readable by this user.`
        : `Fix the reported problem in ${this.configFile} or restore it from the backup.`;
    log.error(
      `Failed to load config file ${this.configFile}: ${errorMessage}. ${backupStatus} ${guidance} Xum will continue with default settings and may rewrite config.json with defaults at any time, including at startup, so use the backup to recover your original settings.`
    );
  }

  /**
   * Maximal superset of workspace ids present in the RAW persisted config,
   * for destructive "id is not in config" decisions (extension-metadata
   * pruning, orphan session-dir cleanup).
   *
   * loadConfigOrDefault's validation/normalization is LOSSY: entries it
   * filters or discards (invalid project paths, malformed pairs, entries a
   * migration rewrites) simply vanish from the normalized view, so a pruner
   * keyed on that view would treat their live workspaces as removed and
   * delete their data. This scan instead walks the raw `projects` subtree
   * and collects every string `id` it can find, without judging validity —
   * over-collection merely retains a stale entry a little longer, while
   * under-collection destroys live data. Callers should union this with the
   * normalized view (which contains ids created by in-memory migrations).
   *
   * Throws when the file exists but cannot be read/parsed or the root is not
   * a plain object; a missing file resolves as an empty set (fresh install).
   */
  readPersistedWorkspaceIdSuperset(): Set<string> {
    return this.readPersistedWorkspaceIdEvidence().ids;
  }

  /**
   * readPersistedWorkspaceIdSuperset plus a completeness signal: whether any
   * persisted workspace entry lacks an inline string id. Only such id-less
   * (legacy) entries can be registered "raw-invisibly" — their stable id
   * lives in the session metadata.json, which only the authoritative
   * enumeration resolves. When this reports false, the raw id set is
   * complete registration evidence and callers can skip that per-workspace
   * enumeration. Detection is conservative in the destructive direction:
   * any workspaces container whose entries cannot be verified to carry ids
   * reports true (over-reporting merely costs an extra enumeration, while
   * under-reporting could let a pruner delete a live legacy workspace).
   */
  readPersistedWorkspaceIdEvidence(): {
    ids: Set<string>;
    hasWorkspaceEntriesWithoutIds: boolean;
  } {
    const ids = new Set<string>();
    let hasWorkspaceEntriesWithoutIds = false;
    let raw: string;
    try {
      raw = fs.readFileSync(this.configFile, "utf-8");
    } catch (error) {
      // No existsSync probe: it also returns false for EACCES/ENOTDIR/EIO,
      // which would report a transiently unreadable config as an empty id
      // set and let destructive callers treat every workspace as removed.
      // Only a genuinely missing file is a healthy empty set (fresh install).
      if (isEnoentError(error)) {
        return { ids, hasWorkspaceEntriesWithoutIds };
      }
      throw error;
    }
    const parsedValue: unknown = JSON.parse(raw);
    if (!parsedValue || typeof parsedValue !== "object" || Array.isArray(parsedValue)) {
      throw new Error("Config root must be a JSON object");
    }
    const hasInlineStringId = (value: unknown): boolean => {
      if (value === null || typeof value !== "object") {
        return false;
      }
      const id = (value as { id?: unknown }).id;
      return typeof id === "string" && id.length > 0;
    };
    // Collect ids ONLY from the direct entries of `projects[*][1].workspaces`
    // — never from arbitrary nested objects. Workspace entries carry nested
    // id-bearing objects (e.g. taskPendingGuidance items) and can even carry
    // nested `workspaces`-keyed fields written by other builds; ids found
    // there can reference OTHER (including removed) workspaces, and treating
    // them as registered corrupts registration evidence (aborted deletions,
    // lifted tombstones, ghost activity probes) and unbounds the activity
    // scope. Under-collection stays safe: any workspaces container whose
    // entries cannot be verified (id-less entry, non-array container) flips
    // the incompleteness flag, routing callers to the strict enumeration.
    //
    // The OUTER structure must be interpretable too, or the id set cannot be
    // proven complete: a present non-array `projects`, a non-pair element, a
    // non-object project config, or a project config with no workspaces key
    // at all may be a mangled remnant of real registrations. Only an absent
    // projects key is healthy emptiness (the strict loader accepts it).
    // A malformed sibling project only flips the flag — ids from the
    // remaining well-formed projects are still collected.
    const projects = (parsedValue as { projects?: unknown }).projects;
    if (projects !== undefined) {
      if (!Array.isArray(projects)) {
        hasWorkspaceEntriesWithoutIds = true;
      } else {
        for (const pair of projects) {
          const projectConfig: unknown = Array.isArray(pair) ? pair[1] : undefined;
          if (
            projectConfig === null ||
            typeof projectConfig !== "object" ||
            Array.isArray(projectConfig)
          ) {
            hasWorkspaceEntriesWithoutIds = true;
            continue;
          }
          const workspaces = (projectConfig as { workspaces?: unknown }).workspaces;
          if (!Array.isArray(workspaces)) {
            // A missing key or a PRESENT container in any non-array shape is
            // uninterpretable evidence — the original entries may have been
            // mangled, so the raw id set cannot be proven complete.
            hasWorkspaceEntriesWithoutIds = true;
            continue;
          }
          for (const entry of workspaces) {
            if (hasInlineStringId(entry)) {
              ids.add((entry as { id: string }).id);
            } else {
              hasWorkspaceEntriesWithoutIds = true;
            }
          }
        }
      }
    }
    return { ids, hasWorkspaceEntriesWithoutIds };
  }

  /**
   * After a cacheable load: cache it for readers that passed a snapshot `key`, or give an edit's
   * fresh read back the snapshot it kept (see readConfigOrDefault).
   */
  private storeLoadedSnapshot(
    config: ProjectsConfig,
    parsed: Partial<AppConfigOnDisk>,
    key: string | undefined,
    kept: Config["configSnapshot"]
  ): void {
    if (key !== undefined) {
      this.configSnapshot = {
        key,
        config,
        writeId: typeof parsed.writeId === "string" ? parsed.writeId : "-",
      };
    } else if (kept !== undefined) {
      this.configSnapshot = kept;
    }
  }

  /**
   * Back up the loaded bytes when the load merged alias rows that conflict (#5929): the merged
   * view keeps one variant of each conflicting row, and the backup keeps the other. Returns false
   * when the backup failed. Edits then refuse to write until a later load backs the bytes up, so
   * config.json keeps both variants meanwhile. Reads still get the merged view, not defaults.
   */
  private preserveAliasConflictBytes(rawBytes: Buffer, conflicts: ProjectAliasConflict[]): boolean {
    if (conflicts.length === 0) {
      aliasConflictBackupFailures.delete(this.configFile);
      loggedAliasBackupFailures.delete(this.configFile);
      return true;
    }
    try {
      // Every degraded load retries in full, including the search for an identical sidecar: that
      // search is how a backup that becomes readable again is found (#5929).
      const sidecar = writeConfigBytesSidecar(this.configFile, "alias-conflict", rawBytes);
      aliasConflictBackupFailures.delete(this.configFile);
      loggedAliasBackupFailures.delete(this.configFile);
      // A reused sidecar means an earlier load already logged this content.
      if (!sidecar.reused) {
        log.error(
          `config.json holds more than one row for the same workspace. Xum keeps one row per workspace. The original config.json bytes, with every row, were backed up to ${sidecar.path}.`,
          { conflicts }
        );
      }
      return true;
    } catch (error) {
      this.recordAliasBackupFailure(rawBytes, error, conflicts);
      return false;
    }
  }

  /** Arm the edit gate for a failed alias-conflict backup, and log it once per signature. */
  private recordAliasBackupFailure(
    rawBytes: Buffer,
    error: unknown,
    conflicts: ProjectAliasConflict[]
  ): void {
    const message = error instanceof Error ? error.message : String(error);
    // fs messages embed the timestamped sidecar path: dedupe on the errno code instead.
    const signature = `${sha256Hex(rawBytes)}:${(error as NodeJS.ErrnoException).code ?? message}`;
    if (rememberAliasBackupFailure(this.configFile, signature)) {
      log.error(
        `config.json holds more than one row for the same workspace, and the backup of ${this.configFile} failed (${message}). Settings changes will not overwrite config.json until a backup succeeds.`,
        { conflicts }
      );
    }
    aliasConflictBackupFailures.set(this.configFile, { message });
  }

  /**
   * The stamp an edit records before its fresh read: configFileStamp, the same stamp the
   * cross-process watcher compares, so the two never disagree on what "changed" means.
   */
  private readEditStatKey(): string {
    return this.configFileStamp();
  }

  /** The beforeRename check for a save, or undefined when the save has no read to compare. */
  private unchangedConfigCheck(expectedStatKey: string): () => void {
    return () => this.assertConfigFileUnchanged(expectedStatKey);
  }

  /**
   * Throw when config.json changed since the edit read it (#5929): a writer that skips the
   * registration lock (a manual editor, an older build) replaced it, and this save would drop
   * that write. One stat, right before the rename. An in-place rewrite with the same inode,
   * size and mtime still passes; a content hash would cost a read per save.
   */
  private assertConfigFileUnchanged(expectedStatKey: string): void {
    // configFileStamp stats the configured path, not the writer's resolved target: a
    // config.json symlink retargeted after the writer resolved it then shows up as changed.
    // Any stat failure reads as "missing", which refuses unless the edit also read none.
    const currentKey = this.configFileStamp();
    if (currentKey !== expectedStatKey) {
      throw new Error(
        `config.json changed on disk while Xum was saving it (${this.configFile}). Your change was not saved. Retry the change.`
      );
    }
  }

  /** Failure state this instance's last failed load wrote; see getConfigLoadError. */
  private observedLoadFailure: ConfigLoadFailureState | undefined;
  private configSnapshot?: {
    key: string;
    config: ProjectsConfig;
    writeId: string;
  };
  private workspaceIndexConfig?: ProjectsConfig;
  /**
   * Registry-only (probeCheckouts: false) enumerations keyed on the loaded
   * ProjectsConfig snapshot, then on the filter/strictness options. Every
   * caller of that variant (startup recovery, activity list scoping, MCP
   * override resolution, ...) used to rebuild ~40 fields per registered
   * workspace; with thousands of archived entries a heap walk found ten
   * live copies of the same list. Snapshot identity is the natural change
   * signal: loadConfigOrDefault hands out the same object until config.json's
   * stat key changes, and saveConfig keeps no snapshot of the replaced file, so both this
   * process's edits and other backends' rewrites invalidate the memo. The
   * WeakMap lets a superseded snapshot's memo die with it.
   */
  private readonly workspaceMetadataMemo = new WeakMap<
    ProjectsConfig,
    Map<string, WorkspaceMetadataMemoEntry>
  >();
  /**
   * Metadata load failures already logged with their stack, by checkout path and message. A
   * degraded entry fails the same way on every lenient build, and MCP override reads build once
   * per read (the tool-call gate reads on every call), so each distinct failure logs its stack
   * once and a one-line debug after. Capped (MAX_LOGGED_METADATA_LOAD_FAILURES).
   */
  private readonly loggedMetadataLoadFailures = new Set<string>();
  private workspaceIndex = new Map<
    string,
    {
      projectPath: string;
      project: ProjectConfig;
      workspace: Workspace;
    }
  >();
  private legacyWorkspaceEntries: Array<{
    projectPath: string;
    project: ProjectConfig;
    workspace: Workspace;
  }> = [];
  /**
   * The indexed snapshot holds an id-less row or a "" project key. The full build resolves
   * id-less rows through session files and skips "" keys, so its first row with an id can differ
   * from the index entry; findWorkspaceMetadata then runs the full build (#5727 F1b).
   */
  private workspaceIndexNeedsFullBuild = false;

  private configStatKey(stat: fs.Stats): string {
    return [stat.ino, stat.mtimeMs, stat.size].join(":");
  }

  private readConfigStatKey(): string | undefined {
    try {
      return this.configStatKey(fs.statSync(this.configFile));
    } catch {
      return undefined;
    }
  }

  // File-backed snapshots are shared and read-only; mutations must use editConfig's fresh read.
  // A read can have side effects (#6699): a read that sees a changed file retries a failed
  // config.json watch, and that retry can notify onConfigChanged listeners synchronously,
  // before this call returns. A listener that reads config again gets this read's snapshot.
  loadConfigOrDefault(options?: { throwOnError?: boolean }): ProjectsConfig {
    const key = this.readConfigStatKey();
    if (key !== undefined && this.configSnapshot?.key === key) {
      return this.configSnapshot.config;
    }
    const config = this.readConfigOrDefault(options, key);
    // A changed file: retry a failed watch after the read, so a listener it notifies reads
    // the snapshot this read stored.
    this.retryIncompleteConfigFileWatch("read");
    return config;
  }

  private readConfigOrDefault(
    options?: {
      throwOnError?: boolean;
      keepSnapshot?: boolean;
      /** A missing config.json fails the read like an unreadable one (see readConfigBytes). */
      requireFile?: boolean;
    },
    key?: string
  ): ProjectsConfig {
    // Read as a Buffer and hand the same snapshot to the failure handler: backing up via a
    // second read could preserve a concurrent writer's replacement instead of the bytes that
    // actually failed parsing.
    let rawBytes: Buffer | undefined;
    // An edit's fresh read stores nothing, so the snapshot of the unchanged file stays valid
    // for readers until the save's rename; dropping it made every reader during the edit parse
    // the same bytes again. It is still key-guarded: a miss as soon as the file changes.
    const kept = options?.keepSnapshot ? this.configSnapshot : undefined;
    this.configSnapshot = undefined;
    try {
      rawBytes = this.readConfigBytes(options?.requireFile);
      if (rawBytes !== undefined) {
        const parsedValue: unknown = JSON.parse(rawBytes.toString("utf-8"));
        if (!parsedValue || typeof parsedValue !== "object" || Array.isArray(parsedValue)) {
          throw new Error("Config root must be a JSON object");
        }
        const parsed = parsedValue as Partial<AppConfigOnDisk> & Record<string, unknown>;
        // A lossy lenient load must never satisfy a later destructive, strict read.
        let cacheable = true;
        try {
          this.validateConfigStructure(parsed);
        } catch (error) {
          if (options?.throwOnError) throw error;
          cacheable = false;
        }
        const aliasConflicts: ProjectAliasConflict[] = [];
        const config = this.normalizeParsedConfig(parsed, aliasConflicts);
        // The merged view keeps one variant of a conflicting row, so the next save would drop
        // the other one. Back up the bytes first. Every save loads through here, so no save
        // can run on this view before the backup exists (#5929).
        if (!this.preserveAliasConflictBytes(rawBytes, aliasConflicts)) cacheable = false;
        // An uncacheable load stores nothing and leaves `kept` cleared: otherwise later gate
        // loads would hit it and never retry the read that clears a recorded load failure (or
        // the alias-conflict backup), refusing every edit until a restart.
        if (cacheable) this.storeLoadedSnapshot(config, parsed, key, kept);
        configLoadFailureStates.delete(this.configFile);
        return config;
      }
      // The last load decides the alias-conflict gate (#5929): a missing or corrupt file has
      // no merged rows to protect, and the corrupt-file gate below covers the latter.
      aliasConflictBackupFailures.delete(this.configFile);
      loggedAliasBackupFailures.delete(this.configFile);
      configLoadFailureStates.delete(this.configFile);
    } catch (error) {
      aliasConflictBackupFailures.delete(this.configFile);
      loggedAliasBackupFailures.delete(this.configFile);
      this.handleConfigLoadFailure(rawBytes, error);
      if (options?.throwOnError) throw error;
    }

    // Return default config
    return {
      projects: new Map(),
      taskSettings: DEFAULT_TASK_SETTINGS,
      agentAiDefaults: {},
      routePriority: this.seedRoutePriorityFromProviders(),
      coderWorkspaceArchiveBehavior: DEFAULT_CODER_ARCHIVE_BEHAVIOR,
      worktreeArchiveBehavior: DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR,
      deleteWorktreeOnArchive: false,
      // Fresh installs get the default refusal-fallback chains immediately; the
      // migration flag rides along so the first save locks in seed-once
      // semantics (later loads never re-apply the defaults).
      modelFallbacks: { ...LEGACY_DEFAULT_MODEL_FALLBACKS, ...DEFAULT_MODEL_FALLBACKS },
      ...(readLegacyWorkspaceHeartbeatsExperiment(this.rootDir)
        ? { agentHeartbeatsEnabled: true }
        : {}),
      migrations: {
        ...ALL_MODEL_FALLBACK_SEED_FLAGS,
        persistentSubagentsDefaulted: true,
        agentHeartbeatsSeeded: true,
        taskSettingsDefaultsRaised: true,
      },
    };
  }

  /**
   * config.json's bytes, or undefined when it does not exist. No existsSync probe: it also
   * returns false for EACCES/ENOTDIR/EIO, which would silently select the fresh-install default
   * while the config is merely transiently unreadable — in strict mode that empty view feeds
   * destructive "not in config" decisions. Non-ENOENT failures throw into the caller's shared
   * failure path (throwOnError callers rethrow); only ENOENT means missing, and with
   * `requireFile` (editConfigIfChanged) it throws too.
   */
  private readConfigBytes(requireFile: boolean | undefined): Buffer | undefined {
    try {
      return fs.readFileSync(this.configFile);
    } catch (readError) {
      if (requireFile || !isEnoentError(readError)) throw readError;
      return undefined;
    }
  }

  private validateConfigStructure(parsed: Partial<AppConfigOnDisk>): void {
    // Config is stored as array of [path, config] pairs.
    // Older/newer files may omit `projects`; treat missing/invalid values as an empty map
    // so top-level settings (provider/runtime/server preferences) still load.
    //
    // Strict mode must NOT accept that lenient normalization: callers that
    // make destructive "id is not in config" decisions (extension-metadata
    // pruning, orphan session-dir cleanup) would interpret a structurally
    // invalid-but-parseable file (e.g. `projects: {}` or a non-array
    // `workspaces`) as an empty/partial workspace set and delete live
    // data. A genuinely ABSENT `projects` key stays valid in strict mode:
    // it is how older/newer builds persist a config with no projects.
    if (parsed.projects !== undefined) {
      if (!Array.isArray(parsed.projects)) {
        throw new Error("Config projects must be an array of [path, config] pairs");
      }
      for (const pair of parsed.projects) {
        if (!Array.isArray(pair)) {
          throw new Error("Config projects entries must be [path, config] pairs");
        }
        const projectKey: unknown = pair[0];
        // The lenient normalization below silently drops the WHOLE
        // project when its key is non-string ("Filtering out project with
        // invalid path"). An empty key now loads as "/" there (#5917), but
        // strict mode keeps failing closed on it until a save rewrites the
        // key; an id-less legacy workspace
        // inside it is raw-invisible too (its stable id lives only in
        // session metadata.json, which only the normalized enumeration
        // resolves). Accepting the pair here would hand destructive
        // strict callers an authoritative id set missing every one of
        // that project's workspaces — the startup prune would then
        // permanently delete their recency/goal/status snapshots.
        if (typeof projectKey !== "string" || projectKey.length === 0) {
          throw new Error("Config project entries must have a non-empty string path");
        }
        const projectConfig: unknown = pair[1];
        // Arrays pass typeof "object": lenient normalization would turn
        // an array-valued project config into a project with no
        // workspaces, and destructive strict callers would then classify
        // every one of its workspaces as removed.
        if (
          projectConfig === null ||
          typeof projectConfig !== "object" ||
          Array.isArray(projectConfig)
        ) {
          throw new Error("Config project entries must be objects");
        }
        const workspaces = (projectConfig as { workspaces?: unknown }).workspaces;
        // ProjectConfigSchema persists `workspaces` as a REQUIRED array,
        // so a present project entry without the key is mangled state
        // (readPersistedWorkspaceIdEvidence flags it incomplete too).
        // Accepting it here would hand destructive callers an
        // authoritatively-empty workspace set for that project.
        if (!Array.isArray(workspaces)) {
          throw new Error("Config project workspaces must be an array");
        }
        for (const workspaceEntry of workspaces) {
          // WorkspaceSchema persists workspace entries as objects; a
          // non-object entry is mangled state whose identity cannot be
          // established.
          if (
            workspaceEntry === null ||
            typeof workspaceEntry !== "object" ||
            Array.isArray(workspaceEntry)
          ) {
            throw new Error("Config workspace entries must be objects");
          }
          const workspaceId = (workspaceEntry as { id?: unknown }).id;
          // A truthy non-string id (42, {}) would ride the modern-entry
          // branch of getAllWorkspaceMetadata as the authoritative id,
          // so the prune's known set would omit the workspace's REAL
          // string identity and delete its activity snapshot. Nullish
          // ids stay valid: legacy entries resolve their stable id
          // through session metadata.json, and the strict guard there
          // fails closed when that resolution yields no usable id.
          if (workspaceId != null && !(typeof workspaceId === "string" && workspaceId.length > 0)) {
            throw new Error("Config workspace ids must be non-empty strings");
          }
        }
      }
    }
  }

  /**
   * The one id that an id-less legacy row stands for, or undefined when that is not certain. The
   * read-time migration reads sessions/<legacy id>/metadata.json, and findWorkspace also resolves
   * the old layout's sessions/<checkout basename>/metadata.json. Every such file that exists must
   * name the same id. Two different ids, a file that cannot be read, or a file without an id
   * give undefined, so the caller keeps the row: dropping it would hide the other identity from
   * known-id checks that delete data (#5929). With no file, the row stands for the legacy id.
   */
  private resolveLegacyRowId(projectPath: string, workspace: Workspace): string | undefined {
    const legacyId = this.generateLegacyId(projectPath, workspace.path);
    // The same basename as buildWorkspaceMetadata and findWorkspace; PlatformPaths also splits on
    // "\\" on Windows, where checkout paths use backslashes (#6485).
    const basename = NodePlatformPaths.basename(workspace.path) ?? "unknown";
    const ids = new Set<string | undefined>();
    for (const candidate of basename === legacyId ? [legacyId] : [legacyId, basename]) {
      const id = readLegacyMetadataId(path.join(this.sessionsDir, candidate, "metadata.json"));
      if (id !== null) ids.add(id);
    }
    if (ids.size === 0) return legacyId;
    return ids.size === 1 ? [...ids][0] : undefined;
  }

  private normalizeConfigProjects(
    projects: AppConfigOnDisk["projects"] | undefined,
    aliasConflicts: ProjectAliasConflict[]
  ): Map<string, ProjectConfig> {
    const rawPairs = Array.isArray(projects) ? projects : [];
    // Migrate: normalize project paths by stripping trailing slashes
    // This fixes configs created with paths like "/home/user/project/"
    // Also filter out any malformed entries (null/undefined paths)
    // Rebuild config-backed entries from the current on-disk snapshot. Metadata-only entries
    // survive until the legacy metadata migration writes them into config.json below.
    for (const workspaceId of this.legacyTaskVariantGroups.keys()) {
      if (!this.legacyTaskVariantMetadataOnlyIds.has(workspaceId)) {
        this.legacyTaskVariantGroups.delete(workspaceId);
      }
    }
    const storedEntries = rawPairs
      .filter(([projectPath]) => {
        // "" is accepted: earlier saves wrote the root project "/" as "" (#5917). It loads as
        // "/" below instead of dropping the project and its workspace rows.
        if (typeof projectPath !== "string") {
          log.warn("Filtering out project with invalid path", { projectPath });
          return false;
        }
        return true;
      })
      .map(([storedProjectPath, projectConfig]) => {
        const projectPath = storedProjectPath === "" ? "/" : storedProjectPath;
        if (Array.isArray(projectConfig?.workspaces)) {
          for (const workspace of projectConfig.workspaces) {
            this.rememberLegacyTaskVariantWorkspace(projectPath, workspace);
          }
        }
        return {
          storedKey: storedProjectPath,
          key: stripTrailingSlashes(projectPath),
          config: normalizeProjectRuntimeSettings(projectConfig),
        };
      });
    return buildProjectsFromStoredEntries(storedEntries, aliasConflicts, (projectPath, workspace) =>
      this.resolveLegacyRowId(projectPath, workspace)
    );
  }

  private normalizeParsedConfig(
    parsed: Partial<AppConfigOnDisk> & Record<string, unknown>,
    aliasConflicts: ProjectAliasConflict[]
  ): ProjectsConfig {
    decodeCyberReasoningModesFromDisk(parsed);
    let configModified = false;
    let shouldInvalidateSessionUsageCaches = false;

    const normalizeNestedModelStrings = (value: unknown): boolean => {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return false;
      }

      let modified = false;
      for (const entry of Object.values(value as Record<string, unknown>)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          continue;
        }

        const modelString = (entry as { modelString?: unknown }).modelString;
        if (typeof modelString !== "string") {
          continue;
        }

        const normalized = normalizeSelectedModel(modelString.trim());
        if (normalized !== modelString) {
          (entry as { modelString?: string }).modelString = normalized;
          modified = true;
        }
      }

      return modified;
    };

    // Seed routePriority only when the field does not exist yet.
    // Once routePriority is an array, it becomes user-owned state, so
    // read-time backfill is intentionally skipped here. Credential-driven
    // gateway additions/removals are handled at write time by
    // providerService.syncGatewayLifecycle().
    if (!Array.isArray(parsed.routePriority)) {
      const seeded = this.seedRoutePriorityFromProviders();
      if (seeded) {
        parsed.routePriority = seeded;
        configModified = true;
      }
    }

    // Normalize persisted model preferences while preserving explicit gateway selections.
    if (typeof parsed.defaultModel === "string") {
      const normalized = normalizeSelectedModel(parsed.defaultModel.trim());
      if (normalized !== parsed.defaultModel) {
        parsed.defaultModel = normalized;
        configModified = true;
        shouldInvalidateSessionUsageCaches = true;
      }
    }

    if (Array.isArray(parsed.hiddenModels)) {
      const normalizedHiddenModels = normalizeOptionalModelStringArray(parsed.hiddenModels);
      if (
        normalizedHiddenModels === undefined ||
        !areStringArraysEqual(parsed.hiddenModels, normalizedHiddenModels)
      ) {
        parsed.hiddenModels = normalizedHiddenModels;
        configModified = true;
        shouldInvalidateSessionUsageCaches = true;
      }
    }

    if (normalizeNestedModelStrings(parsed.agentAiDefaults)) {
      configModified = true;
      shouldInvalidateSessionUsageCaches = true;
    }
    if (normalizeNestedModelStrings(parsed.subagentAiDefaults)) {
      configModified = true;
      shouldInvalidateSessionUsageCaches = true;
    }

    const projectsMap = deriveProjectHierarchy(
      this.normalizeConfigProjects(parsed.projects, aliasConflicts)
    );

    // Run before the subproject merge below so a hierarchy edge case
    // cannot relocate a legacy workspace into a parent project first.
    if (removeLegacyMuxChatEntries(projectsMap)) {
      configModified = true;
    }

    for (const [projectPath, projectConfig] of projectsMap) {
      const parentProjectPath = projectConfig.parentProjectPath;
      if (!parentProjectPath || projectConfig.workspaces.length === 0) {
        continue;
      }
      const parentProject = projectsMap.get(parentProjectPath);
      if (!parentProject) {
        continue;
      }
      parentProject.workspaces.push(
        ...projectConfig.workspaces.map((workspace) => ({
          ...workspace,
          subProjectPath: workspace.subProjectPath ?? projectPath,
        }))
      );
      projectConfig.workspaces = [];
      configModified = true;
    }

    if (deriveTaskTreeLinks(projectsMap)) {
      configModified = true;
    }

    // Persistent sub-agents must survive a downgrade too. On first load of this behavior,
    // rewrite the previous false/missing default before TaskService startup can create durable
    // children; older builds will then keep their reported histories. The migration marker
    // makes this a one-time default change rather than permanently overriding explicit config.
    const retentionMigrations = normalizeConfigMigrations(parsed.migrations);
    if (retentionMigrations.persistentSubagentsDefaulted !== true) {
      parsed.taskSettings = {
        ...(parsed.taskSettings ?? {}),
        preserveSubagentsUntilArchive: true,
      };
      parsed.migrations = {
        ...retentionMigrations,
        persistentSubagentsDefaulted: true,
      };
      configModified = true;
    }
    if (parsed.taskSettings?.preserveSubagentsUntilArchive !== true) {
      parsed.taskSettings = {
        ...(parsed.taskSettings ?? {}),
        preserveSubagentsUntilArchive: true,
      };
      configModified = true;
    }
    // Agent-scheduled heartbeats became an explicit opt-in when the workspace-heartbeats
    // experiment was promoted: keep them on only for users who had enabled the experiment.
    const heartbeatMigrations = normalizeConfigMigrations(parsed.migrations);
    if (heartbeatMigrations.agentHeartbeatsSeeded !== true) {
      if (
        parsed.agentHeartbeatsEnabled === undefined &&
        readLegacyWorkspaceHeartbeatsExperiment(this.rootDir)
      ) {
        parsed.agentHeartbeatsEnabled = true;
      }
      parsed.migrations = { ...heartbeatMigrations, agentHeartbeatsSeeded: true };
      configModified = true;
    }
    // The task-limit defaults were raised for orchestration fan-out and depth. Configs that
    // still hold the previous defaults (written by every save) move once; explicit values stay.
    configModified = migrateRaisedTaskSettingsDefaults(parsed, configModified);
    const taskSettings = normalizeTaskSettings(parsed.taskSettings);

    const routePriority = parseOptionalStringArray(parsed.routePriority);
    const routeOverrides = normalizeRouteOverridesRecord(parsed.routeOverrides);
    const minThinkingLevelByModel = normalizeMinThinkingLevelByModel(
      parsed.minThinkingLevelByModel
    );
    // One-time seed passes of the default refusal-fallback chains (see
    // MODEL_FALLBACK_SEED_PASSES).
    if (seedDefaultModelFallbacks(parsed)) {
      configModified = true;
    }

    const modelFallbacks = normalizeModelFallbacks(parsed.modelFallbacks);
    // Absent stays absent so defaults are not written back to disk until the user edits tiers.
    const autoModelRouting =
      parsed.autoModelRouting === undefined
        ? undefined
        : normalizeAutoModelRoutingConfig(parsed.autoModelRouting);

    const defaultModel = normalizeOptionalModelString(parsed.defaultModel);
    const hiddenMigrations = normalizeConfigMigrations(parsed.migrations);
    const existingHiddenModels = normalizeOptionalModelStringArray(parsed.hiddenModels);
    if (existingHiddenModels === undefined && hiddenMigrations.hiddenModelsInitialized === true) {
      hiddenMigrations.hiddenModelsInitialized = false;
      parsed.migrations = hiddenMigrations;
      configModified = true;
    }
    const hiddenModels = normalizeOptionalModelStringArray(parsed.hiddenModels);
    // Legacy root subagentAiDefaults (written by older builds and by the
    // save-time downgrade projection) folds into the canonical nested
    // `subagent` profile here; nothing outside this load and the save
    // projection may read or write the legacy root map.
    const agentAiDefaults = mergeLegacySubagentAiDefaults(
      normalizeAgentAiDefaults(parsed.agentAiDefaults),
      parsed.subagentAiDefaults
    );

    if (shouldInvalidateSessionUsageCaches) {
      // Invalidate stale usage caches only when model id formats changed.
      try {
        if (fs.existsSync(this.sessionsDir)) {
          for (const sessionEntry of fs.readdirSync(this.sessionsDir, {
            withFileTypes: true,
          })) {
            if (!sessionEntry.isDirectory()) {
              continue;
            }

            const usagePath = path.join(this.sessionsDir, sessionEntry.name, "session-usage.json");
            fs.rmSync(usagePath, { force: true });
          }
        }
      } catch (error) {
        // Best-effort cleanup; never fail startup on cache invalidation issues.
        log.warn("Failed to invalidate session usage cache during config migration", { error });
      }
    }

    if (configModified && this.migrationPersist == null) {
      // Persist load-time migrations through the serialized editConfig queue instead of
      // writing `parsed` synchronously here: a sync write bypasses the queue, so a
      // concurrent editConfig write landing between this load's read and the write-back
      // would be clobbered with stale data (same lost-update class that resurrected
      // removed workspaces via the old public saveConfig). Migrations are idempotent and
      // re-applied on every load, so the identity transform re-reads disk, re-runs them,
      // and persists the migrated form under the queue. One-shot guard: while a persist
      // is in flight, the loads it performs internally must not re-schedule.
      this.migrationPersist = this.enqueueGatedConfigEdit(
        (migratedConfig) => migratedConfig,
        /* strictRead */ false
      )
        .catch((error: unknown) => {
          // Keep startup resilient even if persisting migration fails.
          log.warn("Failed to persist migrated config", { error });
        })
        .finally(() => {
          this.migrationPersist = null;
        });
    }

    const coderWorkspaceArchiveBehavior = resolveCoderWorkspaceArchiveBehavior(
      parsed.coderWorkspaceArchiveBehavior,
      parsed.stopCoderWorkspaceOnArchive
    );
    const worktreeArchiveBehavior = resolveWorktreeArchiveBehavior(
      parsed.worktreeArchiveBehavior,
      parsed.deleteWorktreeOnArchive
    );
    const deleteWorktreeOnArchive = getLegacyDeleteWorktreeOnArchiveValue(worktreeArchiveBehavior);
    const stopCoderWorkspaceOnArchive = getLegacyStopCoderWorkspaceOnArchiveValue(
      coderWorkspaceArchiveBehavior
    );
    const updateChannel = parseUpdateChannel(parsed.updateChannel);

    const runtimeEnablement = normalizeRuntimeEnablementOverrides(parsed.runtimeEnablement);
    // Migrates legacy configs that only stored the flat defaultRuntime.
    const { defaultIsolation, defaultRuntime } = persistedDefaultIsolationFields(parsed);

    const userPreferences = dropRemovedWorkspaceNotifications(
      normalizeUserPreferences(parsed.userPreferences),
      projectsMap
    );
    const migrations = normalizeConfigMigrations(parsed.migrations);

    const config: LegacyAdvisorProjectsConfig = {
      projects: projectsMap,
      apiServerBindHost: parseOptionalNonEmptyString(parsed.apiServerBindHost),
      apiServerServeWebUi: parseOptionalBoolean(parsed.apiServerServeWebUi) ? true : undefined,
      apiServerPort: parseOptionalPort(parsed.apiServerPort),
      mdnsAdvertisementEnabled: parseOptionalBoolean(parsed.mdnsAdvertisementEnabled),
      mdnsServiceName: parseOptionalNonEmptyString(parsed.mdnsServiceName),
      serverSshHost: parsed.serverSshHost,
      serverAuthGithubOwner: parseOptionalNonEmptyString(parsed.serverAuthGithubOwner),
      defaultProjectDir: parseOptionalNonEmptyString(parsed.defaultProjectDir),
      viewedSplashScreens: parsed.viewedSplashScreens,
      userPreferences,
      taskSettings,
      chatTranscriptFullWidth: parseOptionalBoolean(parsed.chatTranscriptFullWidth),
      llmDebugLogs: parseOptionalBoolean(parsed.llmDebugLogs),
      keepScreenAwake: parseOptionalBoolean(parsed.keepScreenAwake),
      toolSearchEnabled: parseOptionalBoolean(parsed.toolSearchEnabled),
      bashAiProxyEnabled: parseOptionalBoolean(parsed.bashAiProxyEnabled),
      agentHeartbeatsEnabled: parseOptionalBoolean(parsed.agentHeartbeatsEnabled),
      telemetryEnabled: parseTelemetryEnabled(parsed.telemetryEnabled),
      heartbeatDefaultPrompt: parseOptionalNonEmptyString(parsed.heartbeatDefaultPrompt),
      heartbeatDefaultIntervalMs: parseOptionalHeartbeatIntervalMs(
        parsed.heartbeatDefaultIntervalMs
      ),
      agentResourceLimits: normalizeAgentResourceLimits(parsed.agentResourceLimits),
      agentResourceLimitsEnabled: parseOptionalBoolean(parsed.agentResourceLimitsEnabled),
      agentSandbox: salvageAgentSandbox(parsed.agentSandbox),
      goalDefaults: normalizeGoalDefaults(parsed.goalDefaults),
      evaluationDefaults: normalizeEvaluationDefaults(parsed.evaluationDefaults),
      routePriority,
      routeOverrides,
      minThinkingLevelByModel,
      modelFallbacks,
      autoModelRouting,
      defaultModel,
      hiddenModels,
      agentAiDefaults,
      migrations,
      useSSH2Transport: parseOptionalBoolean(parsed.useSSH2Transport),
      coderWorkspaceArchiveBehavior,
      worktreeArchiveBehavior,
      deleteWorktreeOnArchive,
      stopCoderWorkspaceOnArchive,
      terminalDefaultShell: parseOptionalNonEmptyString(parsed.terminalDefaultShell),
      updateChannel,
      defaultIsolation,
      defaultRuntime,
      runtimeEnablement,
      // Validated here rather than trusted: a hand-edited or older-build value that fails the
      // schema would otherwise reach the IPC output validator and fail the whole settings
      // read, so one bad field would report a load failure for every setting on the screen.
      settingsBackup: SettingsBackupSchema.optional().catch(undefined).parse(parsed.settingsBackup),
      legacyOnePasswordAccountName: parseOptionalNonEmptyString(parsed.onePasswordAccountName),
    };
    const root = Object.fromEntries(
      [
        "advisorModelString",
        "advisorThinkingLevel",
        "advisorReasoningMode",
        "advisorMaxUsesPerTurn",
        "advisorMaxOutputTokens",
        "advisorCyberReasoningMode",
      ]
        .filter((key) => Object.hasOwn(parsed, key))
        .map((key) => [key, parsed[key]])
    );
    const agentEnabled = Object.fromEntries(
      Object.entries(parsed.agentAiDefaults ?? {}).flatMap(([agentId, entry]) =>
        entry &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        Object.hasOwn(entry, "advisorEnabled")
          ? [[agentId, (entry as { advisorEnabled: unknown }).advisorEnabled]]
          : []
      )
    );
    if (Object.keys(root).length > 0 || Object.keys(agentEnabled).length > 0) {
      // Preserve raw values, including malformed ones: they must never be validated
      // as active settings or make an unrelated load/edit fail.
      config.legacyAdvisorSettings = { root, agentEnabled };
    }
    return config;
  }

  /**
   * Write the full config snapshot to disk (atomic write). Rejects when the file was not
   * replaced, so editConfig never reports an unsaved edit as durable (#4444).
   *
   * PRIVATE on purpose: this is editConfig's write primitive only. Direct external
   * callers used to write stale full snapshots outside the editConfig queue, which
   * caused lost-update races — e.g. a snapshot read before a concurrent
   * removeWorkspace() and written after it resurrected the removed workspace entry
   * as a permanent sidebar ghost. All mutations must go through editConfig so each
   * write is derived from a fresh serialized read.
   *
   * Kept as a Promise facade (tests spy on it with Promise mocks to simulate a write
   * that did not land); saveConfigEffect below holds the actual pipeline.
   */
  /**
   * `expectedStatKey`: the stat key of the bytes the edit read. The save then fails without
   * writing when config.json no longer has it. Required, so no save path can skip the check
   * (#6595).
   */
  private saveConfig(config: ProjectsConfig, expectedStatKey: string): Promise<void> {
    return Effect.runPromise(this.saveConfigEffect(config, expectedStatKey));
  }

  /**
   * Fails when config.json was not replaced (#4444). Every failure (serialization or the
   * atomic write) happens before the rename, so a failure means the previous bytes are
   * still on disk; nothing after the write can fail.
   */
  private saveConfigEffect(
    config: LegacyAdvisorProjectsConfig,
    expectedStatKey: string
  ): Effect.Effect<void, unknown> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- Effect.gen generator bodies do not inherit `this`
    const self = this;
    return Effect.gen(function* () {
      if (!fs.existsSync(self.rootDir)) {
        ensurePrivateDirSync(self.rootDir);
      }

      const data: Partial<Record<keyof AppConfigOnDisk, unknown>> & {
        projects: Array<[string, ProjectConfig]>;
      } = {
        // Stamped by every save; see configFileWriteGeneration.
        writeId: crypto.randomUUID(),
        projects: Array.from(config.projects.entries()).map(([projectPath, projectConfig]) => {
          const normalizedProjectConfig = normalizeProjectRuntimeSettings(projectConfig);
          const persistedProjectConfig = {
            ...normalizedProjectConfig,
            workspaces: normalizedProjectConfig.workspaces.map((workspace) => ({ ...workspace })),
          };
          for (const workspace of persistedProjectConfig.workspaces) {
            const workspaceId = parseOptionalNonEmptyString(workspace.id);
            const legacy = workspaceId ? self.legacyTaskVariantGroups.get(workspaceId) : undefined;
            if (legacy && workspace.bestOf == null) {
              // Keep downgrade-only metadata on disk without exposing it to current runtime types,
              // UI grouping, or provider-facing task schemas.
              // eslint-disable-next-line local/no-chained-type-assertions -- grandfathered when the rule was introduced; fix the underlying type instead of copying this pattern
              (workspace as unknown as Record<string, unknown>).bestOf = { ...legacy.bestOf };
            }
          }
          return [projectPath, persistedProjectConfig] as [string, ProjectConfig];
        }),
        taskSettings: config.taskSettings ?? DEFAULT_TASK_SETTINGS,
      };
      deriveSharedTaskCheckouts(new Map(data.projects));

      const chatTranscriptFullWidth = parseOptionalBoolean(config.chatTranscriptFullWidth);
      if (chatTranscriptFullWidth === true) {
        data.chatTranscriptFullWidth = true;
      }

      const llmDebugLogs = parseOptionalBoolean(config.llmDebugLogs);
      if (llmDebugLogs !== undefined) {
        data.llmDebugLogs = llmDebugLogs;
      }

      // Opt-in flag: only the enabled state is written so "off" leaves no key behind.
      if (parseOptionalBoolean(config.keepScreenAwake) === true) {
        data.keepScreenAwake = true;
      }

      // Default-on flag: only the opt-out is written so "on" leaves no key behind.
      if (parseOptionalBoolean(config.toolSearchEnabled) === false) {
        data.toolSearchEnabled = false;
      }

      // Default-off flag: only the opt-in is written.
      if (parseOptionalBoolean(config.bashAiProxyEnabled) === true) {
        data.bashAiProxyEnabled = true;
      }

      if (parseOptionalBoolean(config.agentHeartbeatsEnabled) === true) {
        data.agentHeartbeatsEnabled = true;
      }

      const telemetryEnabled = parseOptionalBoolean(config.telemetryEnabled);
      if (telemetryEnabled !== undefined) {
        data.telemetryEnabled = telemetryEnabled;
      }

      const heartbeatDefaultPrompt = parseOptionalNonEmptyString(config.heartbeatDefaultPrompt);
      if (heartbeatDefaultPrompt) {
        data.heartbeatDefaultPrompt = heartbeatDefaultPrompt;
      }

      const heartbeatDefaultIntervalMs = parseOptionalHeartbeatIntervalMs(
        config.heartbeatDefaultIntervalMs
      );
      if (heartbeatDefaultIntervalMs !== undefined) {
        data.heartbeatDefaultIntervalMs = heartbeatDefaultIntervalMs;
      }

      // Undefined (no limit set, or the limits are off) leaves the key out of the JSON.
      data.agentResourceLimits = normalizeAgentResourceLimits(config.agentResourceLimits);
      data.agentResourceLimitsEnabled = parseOptionalBoolean(config.agentResourceLimitsEnabled);
      data.agentSandbox = salvageAgentSandbox(config.agentSandbox);

      if (config.goalDefaults) {
        data.goalDefaults = normalizeGoalDefaults(config.goalDefaults);
      }

      const evaluationDefaults = normalizeEvaluationDefaults(config.evaluationDefaults);
      if (evaluationDefaults !== undefined) {
        data.evaluationDefaults = evaluationDefaults;
      }

      const defaultModel = normalizeOptionalModelString(config.defaultModel);
      if (defaultModel !== undefined) {
        data.defaultModel = defaultModel;
      }

      const hiddenModels = normalizeOptionalModelStringArray(config.hiddenModels);
      if (hiddenModels !== undefined) {
        data.hiddenModels = hiddenModels;
      }

      const routePriority = parseOptionalStringArray(config.routePriority);
      if (routePriority !== undefined) {
        data.routePriority = routePriority;
      }

      const routeOverrides = normalizeRouteOverridesRecord(config.routeOverrides);
      if (routeOverrides !== undefined) {
        data.routeOverrides = routeOverrides;
      }

      const minThinkingLevelByModel = normalizeMinThinkingLevelByModel(
        config.minThinkingLevelByModel
      );
      if (minThinkingLevelByModel !== undefined) {
        data.minThinkingLevelByModel = minThinkingLevelByModel;
      }

      const modelFallbacks = normalizeModelFallbacks(config.modelFallbacks);
      if (modelFallbacks !== undefined) {
        data.modelFallbacks = modelFallbacks;
      }

      if (config.autoModelRouting !== undefined) {
        data.autoModelRouting = normalizeAutoModelRoutingConfig(config.autoModelRouting);
      }

      const apiServerBindHost = parseOptionalNonEmptyString(config.apiServerBindHost);
      if (apiServerBindHost) {
        data.apiServerBindHost = apiServerBindHost;
      }

      const apiServerServeWebUi = parseOptionalBoolean(config.apiServerServeWebUi);
      if (apiServerServeWebUi) {
        data.apiServerServeWebUi = true;
      }

      const apiServerPort = parseOptionalPort(config.apiServerPort);
      if (apiServerPort !== undefined) {
        data.apiServerPort = apiServerPort;
      }

      const mdnsAdvertisementEnabled = parseOptionalBoolean(config.mdnsAdvertisementEnabled);
      if (mdnsAdvertisementEnabled !== undefined) {
        data.mdnsAdvertisementEnabled = mdnsAdvertisementEnabled;
      }

      const mdnsServiceName = parseOptionalNonEmptyString(config.mdnsServiceName);
      if (mdnsServiceName) {
        data.mdnsServiceName = mdnsServiceName;
      }

      if (config.serverSshHost) {
        data.serverSshHost = config.serverSshHost;
      }
      const serverAuthGithubOwner = parseOptionalNonEmptyString(config.serverAuthGithubOwner);
      if (serverAuthGithubOwner) {
        data.serverAuthGithubOwner = serverAuthGithubOwner;
      }
      const defaultProjectDir = parseOptionalNonEmptyString(config.defaultProjectDir);
      if (defaultProjectDir) {
        data.defaultProjectDir = defaultProjectDir;
      }
      const userPreferences = normalizeUserPreferences(config.userPreferences);
      if (userPreferences) {
        data.userPreferences = userPreferences;
      }

      if (config.viewedSplashScreens) {
        data.viewedSplashScreens = config.viewedSplashScreens;
      }
      const legacyAdvisorSettings = config.legacyAdvisorSettings;
      if (
        (config.agentAiDefaults && Object.keys(config.agentAiDefaults).length > 0) ||
        Object.keys(legacyAdvisorSettings?.agentEnabled ?? {}).length > 0
      ) {
        const normalizedAgentAiDefaults = normalizeAiDefaultsModelStrings(
          config.agentAiDefaults ?? {}
        );
        // Include advisor-only entries omitted at runtime, without overwriting edits
        // or bypassing normalization of current, non-advisor defaults.
        data.agentAiDefaults = Object.fromEntries([
          ...Object.entries(normalizedAgentAiDefaults),
          ...Object.entries(legacyAdvisorSettings?.agentEnabled ?? {}).map(
            ([agentId, advisorEnabled]) => [
              agentId,
              { ...normalizedAgentAiDefaults[agentId], advisorEnabled },
            ]
          ),
        ]);

        // Downgrade-compatibility projection only: older builds resolve
        // delegated runs from the legacy root map. Never read back at runtime;
        // load folds it into the nested `subagent` profile.
        const legacySubagent = deriveLegacySubagentAiDefaultsProjection(normalizedAgentAiDefaults);
        if (Object.keys(legacySubagent).length > 0) {
          data.subagentAiDefaults = legacySubagent;
        }
      }

      const migrations = normalizeConfigMigrations(config.migrations);
      // Any true flag (known or from a newer version) must persist; the spread
      // below writes them all, so gate only on presence.
      if (Object.keys(migrations).length > 0 || config.agentAiDefaults?.exec != null) {
        data.migrations = {
          ...migrations,
          // Written for downgrade compatibility so older builds do not re-run
          // their exec split migration against the projected legacy map.
          ...(config.agentAiDefaults?.exec != null ? { execSubagentDefaultsSplit: true } : {}),
        };
      }

      if (config.useSSH2Transport !== undefined) {
        data.useSSH2Transport = config.useSSH2Transport;
      }

      const coderWorkspaceArchiveBehavior = resolveCoderWorkspaceArchiveBehaviorForSave(config);
      data.coderWorkspaceArchiveBehavior = coderWorkspaceArchiveBehavior;

      const worktreeArchiveBehavior = resolveWorktreeArchiveBehaviorForSave(config);
      data.worktreeArchiveBehavior = worktreeArchiveBehavior;

      const stopCoderWorkspaceOnArchive = getLegacyStopCoderWorkspaceOnArchiveValue(
        coderWorkspaceArchiveBehavior
      );
      if (stopCoderWorkspaceOnArchive !== undefined) {
        data.stopCoderWorkspaceOnArchive = stopCoderWorkspaceOnArchive;
      }

      data.deleteWorktreeOnArchive = getLegacyDeleteWorktreeOnArchiveValue(worktreeArchiveBehavior);

      const terminalDefaultShell = parseOptionalNonEmptyString(config.terminalDefaultShell);
      if (terminalDefaultShell) {
        data.terminalDefaultShell = terminalDefaultShell;
      }

      const updateChannel = parseUpdateChannel(config.updateChannel);
      if (updateChannel) {
        data.updateChannel = updateChannel;
      }

      const runtimeEnablement = normalizeRuntimeEnablementOverrides(config.runtimeEnablement);
      if (runtimeEnablement) {
        data.runtimeEnablement = runtimeEnablement;
      }

      // Write the canonical pair plus the legacy flat mirror so older builds keep the default.
      Object.assign(data, persistedDefaultIsolationFields(config));

      if (config.settingsBackup) {
        data.settingsBackup = config.settingsBackup;
      }

      // Round-trip the legacy 1Password account name so unrelated saves don't
      // delete it from config.json; downgrades depend on it to reinitialize.
      const legacyOnePasswordAccountName = parseOptionalNonEmptyString(
        config.legacyOnePasswordAccountName
      );
      if (legacyOnePasswordAccountName) {
        data.onePasswordAccountName = legacyOnePasswordAccountName;
      }

      if (legacyAdvisorSettings) Object.assign(data, legacyAdvisorSettings.root);

      const persistedWorkspaceIds = new Set<string>();
      for (const [, project] of data.projects) {
        for (const workspace of project.workspaces) {
          const workspaceId = parseOptionalNonEmptyString(workspace.id);
          if (workspaceId) {
            persistedWorkspaceIds.add(workspaceId);
          }
        }
      }
      // Encode a copy: `data` still shares settings objects with runtime state. Without a Cyber
      // slot the encode is a no-op, so skip the whole-config clone (about 27 ms per save at
      // ~4,700 workspaces).
      let diskData: typeof data = data;
      if (hasCyberReasoningMode(data)) {
        diskData = structuredClone(data);
        encodeCyberReasoningModesForDisk(diskData);
      }
      // Serialize in the same synchronous step as the check: without the clone, `diskData` is
      // live runtime state, and a later fiber yield could let a Cyber value the check missed in.
      const text = JSON.stringify(diskData, null, 2);
      // writeFileAtomic writes the whole payload and verifies the temp file's size before
      // the rename: a filling disk makes write(2) accept a short count without an error,
      // and the npm write-file-atomic package renamed that truncated file over
      // config.json, which then loaded as an empty registry (coder/xum#4197).
      yield* Effect.tryPromise({
        try: () => self.writeConfigFileTracked(text, self.unchangedConfigCheck(expectedStatKey)),
        catch: (error) => error,
      });
      // A competing rename may already have replaced our write; only a fresh read can publish it.
      // Keep a snapshot only if a reader already parsed the file that is on disk now (it read
      // real disk bytes, whoever wrote them), so the first reader after the save does not parse
      // the same bytes again.
      if (self.configSnapshot?.key !== self.readConfigStatKey()) self.configSnapshot = undefined;
      for (const workspaceId of self.legacyTaskVariantGroups.keys()) {
        if (!persistedWorkspaceIds.has(workspaceId)) {
          // A load-time settings migration can save before getAllWorkspaceMetadata's queued
          // identity migration adds this legacy workspace ID. Keep metadata-only entries alive
          // until a later save can attach them to the migrated config record.
          if (!self.legacyTaskVariantMetadataOnlyIds.has(workspaceId)) {
            self.legacyTaskVariantGroups.delete(workspaceId);
          }
        } else {
          self.legacyTaskVariantMetadataOnlyIds.delete(workspaceId);
        }
      }
    }).pipe(
      // A defect thrown by the synchronous serialization above is a failed save too.
      Effect.catchDefect((defect) => Effect.fail(defect)),
      Effect.tapError((error) =>
        Effect.sync(() => {
          // Readers must see the unchanged file, however this edit obtained its input.
          self.configSnapshot = undefined;
          log.error("Error saving config:", error);
        })
      )
    );
  }

  /**
   * The config file as a write generation, for a caller that reads the project registry at
   * two points and needs to know whether anything was written in between — a registration, a
   * removal, or a removal and a re-registration with identical config, which the registry's
   * content alone cannot show. Two parts: the `writeId` every save of this class stamps into
   * the file, a fresh random value that two writes cannot share even when they write the same
   * bytes (a timestamp can, on a filesystem with coarse mtimes, and so can an inode the
   * allocator hands out again); and the file's inode, mtime, and size, for writers that do
   * not stamp (an older build, the config tool), whose writes at least usually change those.
   * "absent" when there is no file.
   */
  async configFileWriteGeneration(): Promise<string> {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(this.configFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      throw error;
    }
    const key = this.configStatKey(stat);
    if (this.configSnapshot?.key === key) {
      return this.configSnapshot.writeId + ":" + key;
    }
    let writeId = "-";
    try {
      const parsed: unknown = JSON.parse(await fs.promises.readFile(this.configFile, "utf-8"));
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        typeof (parsed as { writeId?: unknown }).writeId === "string"
      ) {
        writeId = (parsed as { writeId: string }).writeId;
      }
    } catch {
      // Unreadable or not JSON: the stat part still distinguishes most writes, and the
      // caller's content comparison the rest it cares about.
    }
    return `${writeId}:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  }

  /**
   * Edit config atomically using a transformation function
   * @param fn Function that takes current config and returns modified config
   *
   * Edits are serialized on an internal queue: each edit's read happens only
   * after the previous edit's write has landed. Without this, concurrent edits
   * (e.g. parallel task launches updating taskStatus) read the same snapshot
   * and the later write silently clobbers the earlier one.
   *
   * An edit that adds or removes a project key additionally runs under the project
   * registration lock (see `withProjectRegistrationLock`), whichever service it comes from,
   * so a settings-backup restore writing project memory never has the project set change
   * underneath it. A caller already holding that lock passes `withinRegistrationLock`.
   */
  async editConfig(
    fn: (config: ProjectsConfig) => ProjectsConfig,
    options: { withinRegistrationLock?: ProjectRegistrationLockHandle } = {}
  ): Promise<void> {
    if (options.withinRegistrationLock !== undefined) {
      return this.enqueueConfigEdit(
        fn,
        { kind: "held", lock: options.withinRegistrationLock },
        /* strictRead */ false
      );
    }
    return this.enqueueGatedConfigEdit(fn, /* strictRead */ false);
  }

  /**
   * editConfig for a transform that may find nothing to change: returning CONFIG_UNCHANGED writes
   * nothing. An edit that changes nothing otherwise still rewrites the whole config.json.
   *
   * Its read under the lock is strict: a read that fails for any reason (I/O, JSON, structure, or
   * a config.json missing under the lock) fails the edit before `fn` runs. editConfig's lenient
   * read hands `fn` defaults instead, which hold nothing to change, so CONFIG_UNCHANGED would
   * report success for a file nobody read (a settings clear then left a legacy enabled server in
   * config.json). So CONFIG_UNCHANGED only ever answers the parsed config.json. It also fails
   * when config.json was replaced after that read, as a write's save does (#5929).
   */
  async editConfigIfChanged(fn: ConfigEditTransform): Promise<void> {
    return this.enqueueGatedConfigEdit(fn, /* strictRead */ true);
  }

  /**
   * The cross-process gate for an edit issued outside any registration window; shared by
   * editConfig and the load-time migration persist (which must not call the public, commonly
   * spied editConfig). Every edit persists the whole config, project map included, from the
   * bytes its transform read, so every edit's read and write have to happen under the
   * cross-process lock or a registration another process makes in between is silently
   * dropped by this process's save — even by an edit that never touched the project set.
   */
  private async enqueueGatedConfigEdit(
    fn: ConfigEditTransform,
    strictRead: boolean
  ): Promise<void> {
    // Straight into the queue, in call order: the edit takes its own hold of the file lock
    // inside its slot, at write time. When the lock is held elsewhere — another process, or
    // a restore, import, or create window in this one — the edit fails the slot before
    // writing and is re-run once it has waited for the lock, outside the queue (so an edit
    // issued inside the window is not held up behind its wait) but behind the edits already
    // waiting (see lockWaiters). Its first run was discarded: nothing it mutated survives,
    // since loadConfigOrDefault parses fresh bytes on every call.
    try {
      return await this.enqueueConfigEdit(fn, { kind: "none" }, strictRead);
    } catch (error) {
      if (!(error instanceof ProjectRegistrationLockContended)) throw error;
      return error.rerun;
    }
  }

  /**
   * Queues `fn` to re-run under the registration file lock after every edit already waiting
   * for it, and records the chain's new tail. Called synchronously from the edit's queue
   * slot, so the chain order is the slot order.
   */
  private joinLockWaiters(fn: ConfigEditTransform, strictRead: boolean): Promise<void> {
    const rerun = (this.lockWaiters ?? Promise.resolve()).then(() =>
      withProjectRegistrationFileLock(this.rootDir, (lock) =>
        this.enqueueConfigEdit(fn, { kind: "held", lock }, strictRead)
      )
    );
    // The tail settles either way, so one edit's failure never wedges the ones behind it.
    const tail: Promise<void> = rerun.then(
      () => this.leaveLockWaiters(tail),
      () => this.leaveLockWaiters(tail)
    );
    this.lockWaiters = tail;
    return rerun;
  }

  private leaveLockWaiters(tail: Promise<void>): void {
    if (this.lockWaiters === tail) this.lockWaiters = null;
  }

  getClientConfig() {
    const config = this.loadConfigOrDefault();
    return {
      userPreferences: config.userPreferences,
      taskSettings: config.taskSettings ?? DEFAULT_TASK_SETTINGS,
      routePriority: config.routePriority,
      routeOverrides: config.routeOverrides,
      minThinkingLevelByModel: config.minThinkingLevelByModel,
      modelFallbacks: config.modelFallbacks,
      autoModelRouting: config.autoModelRouting ?? getDefaultAutoModelRoutingConfig(),
      defaultModel: config.defaultModel,
      hiddenModels: config.hiddenModels,
      hiddenModelsInitialized: config.migrations?.hiddenModelsInitialized === true,
      coderWorkspaceArchiveBehavior:
        config.coderWorkspaceArchiveBehavior ?? DEFAULT_CODER_ARCHIVE_BEHAVIOR,
      worktreeArchiveBehavior: config.worktreeArchiveBehavior ?? DEFAULT_WORKTREE_ARCHIVE_BEHAVIOR,
      runtimeEnablement: normalizeRuntimeEnablement(config.runtimeEnablement),
      defaultIsolation: persistedDefaultIsolationFields(config).defaultIsolation ?? null,
      agentAiDefaults: config.agentAiDefaults ?? {},
      chatTranscriptFullWidth: config.chatTranscriptFullWidth === true,
      llmDebugLogs: config.llmDebugLogs === true,
      keepScreenAwake: config.keepScreenAwake === true,
      toolSearchEnabled: config.toolSearchEnabled !== false,
      bashAiProxyEnabled: config.bashAiProxyEnabled === true,
      agentHeartbeatsEnabled: config.agentHeartbeatsEnabled === true,
      heartbeatDefaultPrompt: config.heartbeatDefaultPrompt ?? undefined,
      heartbeatDefaultIntervalMs: config.heartbeatDefaultIntervalMs ?? undefined,
      goalDefaults: normalizeGoalDefaults(config.goalDefaults ?? DEFAULT_GOAL_DEFAULTS),
      evaluationDefaults: normalizeEvaluationDefaults(config.evaluationDefaults),
    };
  }

  async updateCoderPrefs(input: {
    coderWorkspaceArchiveBehavior: CoderWorkspaceArchiveBehavior;
    worktreeArchiveBehavior: WorktreeArchiveBehavior;
  }): Promise<void> {
    await this.editConfig((config) => ({ ...config, ...input }));
  }

  async updateChatTranscriptFullWidth(enabled: boolean): Promise<void> {
    await this.editConfig((config) => {
      if (enabled) config.chatTranscriptFullWidth = true;
      else delete config.chatTranscriptFullWidth;
      return config;
    });
  }

  async updateLlmDebugLogs(enabled: boolean): Promise<void> {
    await this.editConfig((config) => ({ ...config, llmDebugLogs: enabled }));
  }

  async updateKeepScreenAwake(enabled: boolean): Promise<void> {
    await this.editConfig((config) => {
      if (enabled) config.keepScreenAwake = true;
      else delete config.keepScreenAwake;
      return config;
    });
  }

  async updateToolSearchEnabled(enabled: boolean): Promise<void> {
    await this.editConfig((config) => {
      if (enabled) delete config.toolSearchEnabled;
      else config.toolSearchEnabled = false;
      return config;
    });
  }

  async updateBashAiProxyEnabled(enabled: boolean): Promise<void> {
    await this.editConfig((config) => {
      if (enabled) config.bashAiProxyEnabled = true;
      else delete config.bashAiProxyEnabled;
      return config;
    });
  }

  async updateAgentHeartbeatsEnabled(enabled: boolean): Promise<void> {
    await this.editConfig((config) => {
      if (enabled) config.agentHeartbeatsEnabled = true;
      else delete config.agentHeartbeatsEnabled;
      return config;
    });
  }

  async updateHeartbeatDefaultPrompt(defaultPrompt: string | null | undefined): Promise<void> {
    await this.editConfig((config) => {
      const trimmed = defaultPrompt?.trim();
      if (trimmed) config.heartbeatDefaultPrompt = trimmed;
      else delete config.heartbeatDefaultPrompt;
      return config;
    });
  }

  async updateHeartbeatDefaultIntervalMs(intervalMs: number | null | undefined): Promise<void> {
    await this.editConfig((config) => {
      const resolveDefault = (value: unknown) =>
        isValidHeartbeatIntervalMs(value) ? value : HEARTBEAT_DEFAULT_INTERVAL_MS;
      const before = resolveDefault(config.heartbeatDefaultIntervalMs);
      if (intervalMs != null) config.heartbeatDefaultIntervalMs = intervalMs;
      else delete config.heartbeatDefaultIntervalMs;
      // A fixed-interval heartbeat that follows the default anchors its first deadline
      // after a restart on max(last firing, scheduleUpdatedAt), so a default change must
      // stamp it like a cadence edit does (#5741). In this same edit: no extra read or write.
      if (resolveDefault(config.heartbeatDefaultIntervalMs) !== before) {
        const now = Date.now();
        for (const project of config.projects.values()) {
          for (const workspace of project.workspaces) {
            const heartbeat = workspace.heartbeat;
            if (
              heartbeat?.enabled === true &&
              !isValidHeartbeatIntervalMs(heartbeat.intervalMs) &&
              resolveHeartbeatSchedulePolicy(heartbeat).trigger === "interval"
            ) {
              heartbeat.scheduleUpdatedAt = now;
            }
          }
        }
      }
      return config;
    });
  }

  async updateAgentResourceLimits(limits: AgentResourceLimits): Promise<void> {
    await this.editConfig((config) => {
      const normalized = normalizeAgentResourceLimits(limits);
      if (normalized) config.agentResourceLimits = normalized;
      else delete config.agentResourceLimits;
      return config;
    });
  }

  async updateAgentResourceLimitsEnabled(enabled: boolean): Promise<void> {
    await this.editConfig((config) => {
      if (enabled) config.agentResourceLimitsEnabled = true;
      else delete config.agentResourceLimitsEnabled;
      return config;
    });
  }

  /** Replaces both limits of one project: an omitted field removes that limit. */
  async updateProjectAgentResourceLimits(
    projectPath: string,
    limits: AgentResourceLimits
  ): Promise<void> {
    await this.editConfig((config) => {
      const project = config.projects.get(projectPath);
      if (!project) {
        throw new Error(`Project not found: ${projectPath}`);
      }
      // Sub-project workspaces belong to the parent's checkout, and their commands join the
      // parent's cgroup, so a limit of its own would never apply. Clearing one is still allowed.
      if (project.parentProjectPath && normalizeAgentResourceLimits(limits)) {
        throw new Error(
          `Sub-project ${projectPath} shares the resource limits of its parent project ${project.parentProjectPath}.`
        );
      }
      setProjectAgentResourceLimits(project, limits);
      return config;
    });
  }

  /** Saves fields of the global sandbox setting over the latest saved value (AgentSandboxPatch). */
  async updateAgentSandbox(patch: AgentSandboxPatch): Promise<void> {
    await this.editConfig((config) => {
      const next = patchAgentSandbox(config.agentSandbox, patch);
      if (next) config.agentSandbox = next;
      else delete config.agentSandbox;
      return config;
    });
  }

  /** Saves fields of one project's sandbox override; a removed field follows the global one. */
  async updateProjectAgentSandbox(projectPath: string, patch: AgentSandboxPatch): Promise<void> {
    await this.editConfig((config) => {
      const project = config.projects.get(projectPath);
      if (!project) {
        throw new Error(`Project not found: ${projectPath}`);
      }
      setProjectAgentSandbox(project, patchAgentSandbox(project.agentSandbox, patch));
      return config;
    });
  }

  async updateGoalDefaults(
    goalDefaults: Parameters<typeof normalizeGoalDefaults>[0]
  ): Promise<void> {
    await this.editConfig((config) => ({
      ...config,
      goalDefaults: normalizeGoalDefaults(goalDefaults),
    }));
  }

  /** Settings → Tasks & Workflows → Evaluation model; blank/whitespace clears the default. */
  async updateEvaluationDefaults(input: { model?: string | null }): Promise<void> {
    await this.editConfig((config) => {
      const evaluationDefaults = normalizeEvaluationDefaults(input);
      if (evaluationDefaults) config.evaluationDefaults = evaluationDefaults;
      else delete config.evaluationDefaults;
      return config;
    });
  }

  async updateAgentAiDefaults(agentAiDefaults: unknown): Promise<void> {
    await this.editConfig((config) => {
      const normalized = normalizeAgentAiDefaults(agentAiDefaults);
      return {
        ...config,
        agentAiDefaults: Object.keys(normalized).length > 0 ? normalized : undefined,
      };
    });
  }

  async markSplashScreenViewed(splashId: string): Promise<void> {
    await this.editConfig((config) => {
      const viewed = config.viewedSplashScreens ?? [];
      if (!viewed.includes(splashId)) viewed.push(splashId);
      return { ...config, viewedSplashScreens: viewed };
    });
  }

  async updateRoutePreferences(input: {
    routePriority: ProjectsConfig["routePriority"];
    routeOverrides?: ProjectsConfig["routeOverrides"];
    validateRouteOverrides: (overrides: Record<string, string>) => Result<void, string>;
  }): Promise<void> {
    const routeOverrides = input.routeOverrides ?? this.loadConfigOrDefault().routeOverrides ?? {};
    const validation = input.validateRouteOverrides(routeOverrides);
    if (!validation.success) {
      throw new Error(validation.error);
    }

    await this.editConfig((config) => ({
      ...config,
      routePriority: input.routePriority,
      routeOverrides,
    }));
  }

  async updateMinThinkingLevels(
    minThinkingLevelByModel: ProjectsConfig["minThinkingLevelByModel"]
  ): Promise<void> {
    await this.editConfig((config) => ({ ...config, minThinkingLevelByModel }));
  }

  async updateModelFallbacks(modelFallbacks: ModelFallbacks): Promise<void> {
    const sanitized = sanitizeModelFallbacks(modelFallbacks);
    await this.editConfig((config) => ({
      ...config,
      modelFallbacks: Object.keys(sanitized).length > 0 ? sanitized : undefined,
    }));
  }

  async updateAutoModelRouting(autoModelRouting: AutoModelRoutingConfigInput): Promise<void> {
    const normalized = normalizeAutoModelRoutingConfig(autoModelRouting);
    await this.editConfig((config) => ({ ...config, autoModelRouting: normalized }));
  }

  async updateModelPreferences(input: {
    defaultModel?: string;
    hiddenModels?: string[];
  }): Promise<void> {
    await this.editConfig((config) => {
      const next = { ...config };
      if (input.defaultModel !== undefined) {
        next.defaultModel = normalizeOptionalModelString(input.defaultModel);
      }
      if (input.hiddenModels !== undefined) {
        next.hiddenModels = normalizeOptionalModelStringArray(input.hiddenModels) ?? [];
        next.migrations = { ...next.migrations, hiddenModelsInitialized: true };
      }
      return next;
    });
  }

  async updateRuntimeEnablement(input: {
    runtimeEnablement?: Partial<Record<RuntimeEnablementId, boolean>> | null;
    /** null clears the default; undefined leaves it unchanged. */
    defaultIsolation?: IsolationChoice | null;
    runtimeOverridesEnabled?: boolean | null;
    projectPath?: string | null;
  }): Promise<void> {
    await this.editConfig((config) => {
      const shouldUpdateRuntimeEnablement = input.runtimeEnablement !== undefined;
      const shouldUpdateDefaultIsolation = input.defaultIsolation !== undefined;
      const shouldUpdateOverridesEnabled = input.runtimeOverridesEnabled !== undefined;
      const projectPath = input.projectPath?.trim();

      if (
        !shouldUpdateRuntimeEnablement &&
        !shouldUpdateDefaultIsolation &&
        !shouldUpdateOverridesEnabled
      ) {
        return config;
      }

      const runtimeEnablement =
        input.runtimeEnablement == null
          ? undefined
          : normalizeRuntimeEnablementOverrides(input.runtimeEnablement);
      // Resolve through the same helper as load/save so the in-memory legacy mirror matches the
      // new pair (a stale defaultRuntime must not survive, or clearing would resurrect it).
      const defaultIsolation = resolvePersistedDefaultIsolation({
        defaultIsolation: input.defaultIsolation ?? undefined,
      });
      const runtimeOverridesEnabled = input.runtimeOverridesEnabled === true ? true : undefined;

      if (projectPath) {
        const project = config.projects.get(projectPath);
        if (!project) {
          log.warn("Runtime settings update requested for missing project", { projectPath });
          return config;
        }

        const nextProject = { ...project };
        if (shouldUpdateRuntimeEnablement) {
          if (runtimeEnablement) nextProject.runtimeEnablement = runtimeEnablement;
          else delete nextProject.runtimeEnablement;
        }
        if (shouldUpdateDefaultIsolation) {
          applyPersistedDefaultIsolation(nextProject, defaultIsolation);
        }
        if (shouldUpdateOverridesEnabled) {
          if (runtimeOverridesEnabled) nextProject.runtimeOverridesEnabled = true;
          else delete nextProject.runtimeOverridesEnabled;
        }
        const nextProjects = new Map(config.projects);
        nextProjects.set(projectPath, nextProject);
        return { ...config, projects: nextProjects };
      }

      const next = { ...config };
      if (shouldUpdateRuntimeEnablement) {
        next.runtimeEnablement = runtimeEnablement;
      }
      if (shouldUpdateDefaultIsolation) {
        applyPersistedDefaultIsolation(next, defaultIsolation);
      }
      return next;
    });
  }

  async updateUserPreferences(patches: readonly unknown[]): Promise<void> {
    await this.editConfig((config) => ({
      ...config,
      userPreferences: applyUserPreferencesPatches(config.userPreferences, patches),
    }));
  }

  async saveUserConfig(input: {
    taskSettings?: unknown;
    agentAiDefaults?: unknown;
  }): Promise<void> {
    await this.editConfig((config) => {
      const result = { ...config };

      if (input.taskSettings != null) {
        const inputRecord =
          input.taskSettings && typeof input.taskSettings === "object"
            ? (input.taskSettings as Record<string, unknown>)
            : {};
        const definedInput = Object.fromEntries(
          Object.entries(inputRecord).filter(([, value]) => value !== undefined)
        );
        // Preserve optional flags when older settings clients send only the required limits.
        result.taskSettings = normalizeTaskSettings({
          ...normalizeTaskSettings(config.taskSettings),
          ...definedInput,
        });
      }

      if (input.agentAiDefaults !== undefined) {
        const normalized = normalizeAgentAiDefaults(input.agentAiDefaults);
        result.agentAiDefaults = Object.keys(normalized).length > 0 ? normalized : undefined;
      }

      return result;
    });
  }

  /**
   * Internal queue primitive shared by editConfig and the load-time migration persist.
   * The migration persist must not call the public editConfig: that method is commonly
   * spied/overridden in tests, and the internally scheduled write is an implementation
   * detail rather than a caller-initiated mutation.
   */
  private enqueueConfigEdit(
    fn: ConfigEditTransform,
    registrationLock: RegistrationLockState,
    /** See editConfigIfChanged. */
    strictRead: boolean
  ): Promise<void> {
    // Defer the fiber start to a microtask: Effect.runPromise executes fibers
    // synchronously on the caller's stack until the first async boundary, but the old
    // promise-chain queue always ran edit bodies on a later microtask.
    // normalizeParsedConfig's one-shot migrationPersist guard depends on that ordering:
    // the edit body's own readConfigOrDefault must observe the `this.migrationPersist`
    // assignment, or a load-time migration would schedule its persist twice.
    // Effect failures reject this promise with the raw error (v4 runPromise does not
    // wrap causes), so callers observe the same rejections as before.
    return Promise.resolve().then(() =>
      Effect.runPromise(this.enqueueConfigEditEffect(fn, registrationLock, strictRead))
    );
  }

  /**
   * Semaphore(1)-serialized edit pipeline: FIFO permits guarantee each edit's read
   * happens only after the previous edit's write has landed, replacing the old
   * promise-chain queue 1:1. The body is uninterruptible so an interruption can never
   * separate the corrupt-file gate from the write it approves, or drop the change
   * notification after a write landed; waiting for the permit stays interruptible (a
   * fiber cancelled while waiting never runs its edit).
   */
  private enqueueConfigEditEffect(
    fn: ConfigEditTransform,
    registrationLock: RegistrationLockState,
    strictRead: boolean
  ): Effect.Effect<void, unknown> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- Effect.gen generator bodies do not inherit `this`
    const self = this;
    /**
     * The transform on fresh bytes. Invoked exactly once per edit, since `fn` need not be
     * pure (callers run their own updaters and record results inside it): only after the
     * edit holds the lock it will write under, so no invocation's result is discarded.
     */
    // The stat key of config.json just before the edit's fresh read: the save refuses to replace
    // bytes this edit did not read (#5929). A rename between this stat and the read only makes
    // the save refuse (fail closed), never overwrite.
    let readStatKey: string | undefined;
    const transform = (): ProjectsConfig | typeof CONFIG_UNCHANGED => {
      readStatKey = self.readEditStatKey();
      return fn(
        self.readConfigOrDefault({
          keepSnapshot: true,
          throwOnError: strictRead,
          requireFile: strictRead,
        })
      );
    };
    // A transform that changes nothing writes nothing, so the save's check that config.json is
    // still the file this edit read (#5929) runs here instead. A file that a manual editor or an
    // older build replaced after the read fails the edit as that save would: a legacy clear then
    // reported success while the replaced file carried a legacy enable.
    const assertReadUnchanged = (): void => {
      const expectedStatKey = readStatKey;
      assert(expectedStatKey !== undefined, "config edit skipped its write without a fresh read");
      self.assertConfigFileUnchanged(expectedStatKey);
    };
    const write = Effect.fn(function* (
      newConfig: ProjectsConfig,
      lock: ProjectRegistrationLockHandle
    ) {
      // Effect.try keeps the pre-Effect contract: a rejected corrupt-file gate reaches the
      // caller as the raw original error.
      yield* Effect.try({
        try: () => self.assertConfigWritable(),
        catch: (error) => error,
      });
      // Every save happens under this process's hold of the registration lock: immediately
      // before the write, confirm the hold is still ours (see ProjectRegistrationLockHandle).
      // A whole-config save from a hold another process reclaimed would drop whatever that
      // process registered meanwhile, whether or not this edit touched the project set.
      yield* Effect.tryPromise({ try: () => lock.assertStillOwned(), catch: (error) => error });
      // Route through the saveConfig Promise facade (not saveConfigEffect) so test
      // spies on saveConfig keep intercepting the serialized write. A failed save rejects
      // the edit and skips the change notification below (#4444).
      // transform() always runs before write and records the key.
      const expectedStatKey = readStatKey;
      assert(expectedStatKey !== undefined, "config edit saved without a fresh read");
      yield* Effect.tryPromise({
        try: () => self.saveConfig(newConfig, expectedStatKey),
        catch: (error) => error,
      });
      // Backend-initiated config edits (for example provider auth changes) use this signal
      // so frontend subscribers can refresh derived state without polling.
      self.notifyConfigChanged();
    });
    return this.editSemaphore.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          // Effect.try keeps the pre-Effect contract: a throwing transform or a rejected
          // corrupt-file gate reaches the caller as the raw original error.
          if (registrationLock.kind === "held") {
            const newConfig = yield* Effect.try({
              try: () => {
                const result = transform();
                self.assertConfigWritable();
                return result;
              },
              catch: (error) => error,
            });
            if (newConfig === CONFIG_UNCHANGED) {
              return yield* Effect.try({ try: assertReadUnchanged, catch: (error) => error });
            }
            return yield* write(newConfig, registrationLock.lock);
          }
          // The gate runs here, before any lock work, so an unreadable config is refused for
          // that reason and not for a lockfile it could not create; `write` re-checks it
          // before saving. The load is what records a failed read for the gate; `fn` is not
          // invoked until the edit holds the lock.
          yield* Effect.try({
            try: () => {
              self.loadConfigOrDefault();
              self.assertConfigWritable();
            },
            catch: (error) => error,
          });
          // The file lock is tried here, inside the queue slot so the edit keeps its order.
          // Held elsewhere — by another process, or by a window in this one — the edit fails
          // the slot and editConfig waits for the lock outside the queue, behind any edit
          // already waiting; while one is, the lock is not even tried, since taking it would
          // put this edit ahead of that one. The transform runs only under the lock, on the
          // bytes as they are: whoever held it may have written config.json meanwhile.
          yield* Effect.tryPromise({
            try: async () => {
              if (self.lockWaiters !== null) {
                throw new ProjectRegistrationLockContended(self.joinLockWaiters(fn, strictRead));
              }
              await using lock = await tryProjectRegistrationFileLock(self.rootDir);
              if (lock === null)
                throw new ProjectRegistrationLockContended(self.joinLockWaiters(fn, strictRead));
              // CONFIG_UNCHANGED writes nothing, so it needs no write gate: editConfigIfChanged's
              // strict read has already failed the edit on a config.json it could not read.
              const newConfig = transform();
              if (newConfig === CONFIG_UNCHANGED) assertReadUnchanged();
              else await Effect.runPromise(write(newConfig, lock));
            },
            catch: (error) => error,
          });
        })
      )
    );
  }

  /**
   * The corrupt-file gate an edit passes immediately before writing. If the load failed, writing
   * would replace the corrupt file with defaults. Only proceed when the bytes on disk right now are
   * the ones with a confirmed sidecar: no confirmed backup, a concurrent replacement since the
   * load, or an unreadable file all reject the edit so callers do not treat the mutation as durable
   * (a failed save rejects the same way). A missing file is safe to overwrite. This cannot fully
   * close the cross-process race (that needs file locking, which editConfig has never had); it
   * binds the approval to the current bytes and shrinks the window to the atomic write itself.
   */
  private assertConfigWritable(): void {
    this.assertAliasConflictsBackedUp();
    const failureState = configLoadFailureStates.get(this.configFile);
    if (!failureState) return;
    const rejectEdit = (reason: string): never => {
      const message = `Skipping config write to ${this.configFile}: ${reason}`;
      log.error(message);
      throw new Error(message);
    };
    // An unreadable file is not corrupt: telling the user to move it aside would be wrong (#5757).
    if (failureState.unreadable) {
      rejectEdit(this.describeConfigLoadFailure(failureState));
    }
    if (failureState.backupSignature === null) {
      rejectEdit(
        "the existing corrupt config has no confirmed backup yet. Fix the reported backup failure or move the corrupt file aside, then retry."
      );
    }
    let currentSignature: string | null = null;
    try {
      const currentBytes = fs.readFileSync(this.configFile);
      currentSignature = crypto.createHash("sha256").update(currentBytes).digest("hex");
    } catch (readError) {
      if ((readError as NodeJS.ErrnoException).code !== "ENOENT") {
        rejectEdit(
          `the file could not be re-read before writing (${readError instanceof Error ? readError.message : String(readError)}). Retry the settings change.`
        );
      }
    }
    if (currentSignature !== null && currentSignature !== failureState.backupSignature) {
      rejectEdit(
        "the file changed after this edit loaded it and the new content has no confirmed backup. Retry the settings change."
      );
    }
  }

  /**
   * The alias-conflict part of the edit gate (#5929): the last load merged rows that conflict
   * but could not back up the bytes, so a save would drop the variant the merge did not keep.
   */
  private assertAliasConflictsBackedUp(): void {
    const failure = aliasConflictBackupFailures.get(this.configFile);
    if (failure === undefined) return;
    const message = `Skipping config write to ${this.configFile}: config.json has project entries that conflict, and Xum could not back them up (${failure.message}). Fix the backup failure, then retry.`;
    log.error(message);
    throw new Error(message);
  }

  private describeConfigLoadFailure(state: ConfigLoadFailureState): string {
    if (state.unreadable) {
      return `config.json could not be read (${state.errorMessage}). Check that ${this.configFile} is a regular file readable by this user, then retry.`;
    }
    const parseError = `config.json could not be parsed (${state.errorMessage}).`;
    return state.backupSignature === null
      ? `${parseError} Xum could not back it up yet, so fix ${this.configFile} by hand and see the log for the backup failure.`
      : `${parseError} Fix ${this.configFile} or restore it from its .corrupt- backup, then retry.`;
  }

  /**
   * Why the most recent load of config.json failed, or null when it succeeded. Callers that
   * found no workspace report this instead of "not found": the defaults view a failed load
   * returns has no workspaces, but they are still registered on disk (#5757). A map lookup
   * with no I/O, so hot paths can call it.
   */
  getConfigLoadError(): string | null {
    const state = configLoadFailureStates.get(this.configFile);
    // The map is shared by every Config for this path, and a successful load deletes its
    // entry. Report it only if this instance's own last load created or refreshed it: another
    // instance's failure says nothing about the snapshot this one serves.
    return state !== undefined && state === this.observedLoadFailure
      ? this.describeConfigLoadFailure(state)
      : null;
  }

  getUpdateChannel(): UpdateChannel {
    const config = this.loadConfigOrDefault();
    return config.updateChannel ?? "stable";
  }

  getLlmDebugLogsEnabled(): boolean {
    return this.loadConfigOrDefault().llmDebugLogs === true;
  }

  getKeepScreenAwakeEnabled(): boolean {
    return this.loadConfigOrDefault().keepScreenAwake === true;
  }

  /**
   * Settings → Behavior telemetry opt-out; absent means enabled.
   *
   * Fail CLOSED: when the persisted state cannot be read, report disabled —
   * corrupted or inaccessible state must not silently override an opt-out. A
   * genuinely missing file is not an error (fresh install ⇒ enabled), but
   * existsSync() masks traversal failures (EACCES on ~/.xum) as "missing", so
   * stat explicitly to tell ENOENT apart from every other failure. Callers
   * stay non-fatal either way.
   */
  isTelemetryDisabledByConfig(): boolean {
    // Downgrade backstop first: older builds' whitelist-based saveConfig drops
    // the (to them unknown) telemetryEnabled field, so opt out -> downgrade ->
    // change any setting -> upgrade would silently re-enable telemetry. The
    // sidecar marker survives that round-trip (old builds never touch unknown
    // files in the config dir, and they have no toggle that could legitimately
    // re-enable), so its presence reads as disabled regardless of the field.
    try {
      fs.lstatSync(this.telemetryOptOutMarkerFile);
      return true;
    } catch (error) {
      // Only a provably absent entry means "no marker". After a downgrade
      // round-trip the marker can be the ONLY record of the opt-out, so a
      // transient lookup failure (EIO, ESTALE, a dangling symlink's target)
      // must fail closed rather than fall through to the now-absent field
      // and resume telemetry. lstat keeps a dangling symlink reading as
      // present.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return true;
      }
    }
    try {
      fs.statSync(this.configFile);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
    try {
      return this.loadConfigOrDefault({ throwOnError: true }).telemetryEnabled === false;
    } catch {
      return true;
    }
  }

  /**
   * Sidecar marker for the telemetry opt-out (`telemetry_opt_out` next to
   * config.json). config.json stays the primary, write-verified record; the
   * marker only exists so the opt-out survives an upgrade↔downgrade round
   * trip (see isTelemetryDisabledByConfig).
   */
  private get telemetryOptOutMarkerFile(): string {
    return path.join(this.rootDir, "telemetry_opt_out");
  }

  /**
   * Persist the telemetry toggle: config.json field write, strict
   * verification, and sidecar-marker sync as ONE guarded sequence. Any
   * failure rolls the field back (best-effort) and throws, so success is only
   * reported when both persisted records agree. The whole sequence runs under
   * one hold of the project registration file lock — the cross-process lock
   * every editConfig save already commits under — so concurrent toggles from
   * peer processes sharing this Xum home cannot interleave the field write
   * and the marker sync into a divergent final state (config says enabled,
   * marker says disabled). The nested edits pass the hold explicitly: the
   * lock is not reentrant, and an edit issued inside the window must commit
   * under the window's hold instead of waiting for it to end.
   */
  async setTelemetryEnabledPersisted(enabled: boolean): Promise<void> {
    await withProjectRegistrationFileLock(this.rootDir, async (lock) => {
      const withinRegistrationLock = { withinRegistrationLock: lock };
      // Prior EFFECTIVE state so failures below can restore it — marker-aware:
      // after a downgrade round trip, or with a malformed marker (a directory,
      // a symlink) and no field, the marker is the only record of the opt-out.
      // Snapshotting just the field would read "enabled", and once the marker
      // sync has quarantined that entry, a failed toggle's rollback would
      // delete the field too — a failed opt-out request silently enabling
      // collection. The fail-closed read (unreadable ⇒ disabled) is the right
      // bias for a rollback target.
      const previousDisabled = this.isTelemetryDisabledByConfig();
      const rollBackTelemetryState = async (): Promise<void> => {
        try {
          // Rollback writes are mutations under the lock like the forward
          // ones: a displaced holder must not restore over a peer's newer
          // toggle (editConfig asserts before its save; the marker needs the
          // same check).
          await lock.assertStillOwned();
          await this.editConfig((config) => {
            if (previousDisabled) {
              config.telemetryEnabled = false;
            } else {
              delete config.telemetryEnabled;
            }
            return config;
          }, withinRegistrationLock);
          // The awaited edit is a displacement window of its own: re-validate
          // before this second mutation, or a stale rollback could recreate a
          // marker over a peer's newer enable (or remove its downgrade backstop).
          await lock.assertStillOwned();
          // Restore the downgrade backstop the marker sync may have
          // quarantined or removed.
          this.setTelemetryOptOutMarker(previousDisabled);
        } catch {
          // Best-effort rollback: the thrown error already reports the toggle
          // as not applied, and any residual mismatch reads fail-closed
          // (disabled), which is the privacy-safe direction.
        }
      };

      // The marker mutation is irreversible work under the lock, like the
      // field save (which asserts inside editConfig): on platforms without
      // process birth identity a holder stalled past the lease can have been
      // displaced by a peer that already completed a newer toggle, and
      // recreating or removing the peer's marker would undo it. Re-validate
      // ownership immediately before touching the marker. The two records
      // must agree before we report success — a lost marker breaks the
      // downgrade guarantee for an opt-out, and a stale marker overrides an
      // explicit re-enable.
      const syncTelemetryOptOutMarker = async (): Promise<void> => {
        try {
          await lock.assertStillOwned();
        } catch {
          await rollBackTelemetryState();
          throw new Error(
            "Lost the configuration lock before the telemetry opt-out marker could be updated; re-open Settings to confirm the current value."
          );
        }
        try {
          this.setTelemetryOptOutMarker(!enabled);
        } catch {
          await rollBackTelemetryState();
          throw new Error(
            "Could not update the telemetry opt-out marker file; the setting was not changed."
          );
        }
      };

      // The config.json write is the step every listener sees: this process
      // notifies after it, and a peer backend sharing this home watches
      // config.json, never the marker. So the effective state must be final
      // once that write lands. An enable removes the marker first: a peer
      // re-reading on the field write would otherwise still see the opt-out
      // marker, and nothing would tell it once the marker went. A disable
      // writes the field first (it alone reads disabled), then the marker.
      if (enabled) {
        await syncTelemetryOptOutMarker();
      }

      try {
        await this.editConfig((config) => {
          // Persist the choice EXPLICITLY in both directions (no sparsify-on-
          // enable): the startup reconciliation repairs the marker only FROM
          // an explicit field (a crash between a disable's verified write and
          // its marker sync, or a stale marker left beside an enable) — an
          // absent field with a marker is indistinguishable from the
          // downgrade-survivor state. Absent still means enabled-by-default
          // for configs that never touched the toggle.
          config.telemetryEnabled = enabled;
          return config;
        }, withinRegistrationLock);
      } catch {
        // editConfig rejects when the save does not land (#4752): the same
        // "not changed" contract as the strict re-read below. The rollback
        // restores the marker an enable already removed.
        await rollBackTelemetryState();
        throw new Error(
          "Failed to persist the telemetry preference to config.json; the setting was not changed."
        );
      }

      // saveConfig swallows write errors (a full disk still resolves), but a
      // privacy opt-out must not report success while the persisted state says
      // "enabled" — the choice would silently un-apply on next launch. Re-read
      // the disk STRICTLY and fail loudly, before touching the live client.
      // isTelemetryDisabledByConfig() is deliberately not used here: its
      // fail-closed read (unreadable ⇒ disabled) is right for enablement
      // checks but would let a failed write + failed read masquerade as a
      // confirmed opt-out.
      let persistedDisabled: boolean;
      try {
        persistedDisabled =
          this.loadConfigOrDefault({ throwOnError: true }).telemetryEnabled === false;
      } catch {
        // The atomic write may have LANDED before this read failed: without a
        // rollback, a persisted opt-out with no marker would survive as a
        // field a downgrade save then silently drops.
        await rollBackTelemetryState();
        throw new Error(
          "Could not verify the telemetry preference was persisted to config.json; the setting was not changed."
        );
      }
      if (persistedDisabled !== !enabled) {
        await rollBackTelemetryState();
        throw new Error(
          "Failed to persist the telemetry preference to config.json; the setting was not changed."
        );
      }

      if (!enabled) {
        await syncTelemetryOptOutMarker();
      }
    });
  }

  /**
   * Startup reconciliation for a crash that split the telemetry records — the
   * process dying between the verified opt-out write and its marker sync in
   * setTelemetryEnabledPersisted. An EXPLICIT telemetryEnabled: false
   * recreates a missing marker (this also durably codifies a hand-edited
   * opt-out). Creating it changes no process's reading — the field already
   * reads disabled — so no peer needs a change notification.
   *
   * It never removes a marker. Removal would resume collection in peer
   * processes with no config.json write to notify them, and a crash cannot
   * leave an explicit true beside a marker (a re-enable removes the marker
   * before it writes the field). Only a hand edit produces that state; it
   * stays fail-closed, with the switch reading off, until the next toggle.
   * An ABSENT field with a marker present is the downgrade round-trip the
   * marker exists to survive. Best-effort by contract: startup
   * initialization must never crash the app.
   */
  async reconcileTelemetryOptOutMarker(): Promise<void> {
    try {
      // Startup critical path: a bounded wait for the registration lock, not
      // the full 60s budget a peer's restore window may legitimately hold it
      // for. Not a single attempt either — the load-time migration persist
      // takes the same lock in the background of this process, and a
      // reconciliation that gave up on that brief hold would silently skip
      // on most first launches. A timeout leaves the records as they are:
      // telemetry safely stays fail-closed meanwhile, and the next explicit
      // toggle (or restart) reconciles.
      await using lock = await acquireProcessFileLock({
        lockPath: projectRegistrationLockFilePath(this.rootDir),
        timeoutMs: TELEMETRY_RECONCILE_LOCK_TIMEOUT_MS,
        label: "project registration lock",
      });
      if (this.loadConfigOrDefault().telemetryEnabled === false) {
        // The field read is a displacement window too: a holder frozen past
        // the lease can be reclaimed by a peer that completes a newer toggle
        // (a re-enable), and a marker created afterwards would undo it.
        await lock.assertStillOwned();
        this.setTelemetryOptOutMarker(true);
      }
    } catch {
      // Best-effort: an unwritable home leaves the records as they were; the
      // next explicit toggle runs the full verified transaction.
    }
  }

  /**
   * Throws on filesystem failure: the two persisted records must agree before
   * the caller reports success — a lost marker silently breaks the downgrade
   * guarantee for an opt-out, and a stale marker overrides an explicit
   * re-enable. setTelemetryEnabledPersisted rolls the config field back when
   * this throws.
   */
  setTelemetryOptOutMarker(disabled: boolean): void {
    this.quarantineMalformedTelemetryOptOutMarker();
    if (disabled) {
      // Create a NEW inode and rename it over the marker path. Whatever sits
      // there is replaced, never truncated in place: a hard link to another
      // file (which lstat reports as a plain file and O_NOFOLLOW cannot
      // catch) or a symlink planted after the quarantine check can therefore
      // never lead the marker text into someone else's file. O_EXCL and
      // O_NOFOLLOW (where the platform has it) guard the temp path itself.
      const tempPath = `${this.telemetryOptOutMarkerFile}.tmp-${process.pid}-${Date.now()}`;
      const fd = fs.openSync(
        tempPath,
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          ((fs.constants.O_NOFOLLOW as number | undefined) ?? 0)
      );
      try {
        fs.writeSync(
          fd,
          "Usage telemetry is disabled while this file exists (Settings → Behavior).\n"
        );
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.renameSync(tempPath, this.telemetryOptOutMarkerFile);
      } catch (error) {
        fs.rmSync(tempPath, { force: true });
        throw error;
      }
    } else {
      fs.rmSync(this.telemetryOptOutMarkerFile, { force: true });
    }
  }

  /**
   * Self-heal a marker path occupied by anything but a regular file. A
   * directory (corrupted state, a stray mkdir) makes writeFileSync and rmSync
   * fail with EISDIR, so every toggle would roll its field back while the
   * entry keeps reading as an opt-out — the Settings control could never
   * re-enable telemetry without manual filesystem repair. A symlink is worse:
   * the marker write would follow it and truncate whatever the link points
   * at. Rename the entry aside (never delete unknown content; renaming a link
   * moves the link, not its target) so the marker write or removal proceeds
   * on a path we own.
   */
  private quarantineMalformedTelemetryOptOutMarker(): void {
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(this.telemetryOptOutMarkerFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }
    if (stats.isFile()) {
      return;
    }
    const quarantinePath = `${this.telemetryOptOutMarkerFile}.malformed-${Date.now()}`;
    fs.renameSync(this.telemetryOptOutMarkerFile, quarantinePath);
    log.warn("Quarantined malformed telemetry opt-out marker", {
      markerPath: this.telemetryOptOutMarkerFile,
      quarantinePath,
    });
  }

  async setUpdateChannel(channel: UpdateChannel): Promise<void> {
    await this.editConfig((config) => {
      config.updateChannel = channel;
      return config;
    });
  }

  /**
   * mDNS advertisement enablement.
   *
   * - true: attempt to advertise (will warn if the API server is loopback-only)
   * - false: never advertise
   * - undefined: "auto" (advertise only when the API server is LAN-reachable)
   */
  getMdnsAdvertisementEnabled(): boolean | undefined {
    const envOverride = parseOptionalEnvBoolean(
      resolveXumEnvironmentValue("MDNS_ADVERTISE", process.env)
    );
    if (envOverride !== undefined) {
      return envOverride;
    }

    const config = this.loadConfigOrDefault();
    return config.mdnsAdvertisementEnabled;
  }

  /** Optional DNS-SD service instance name override. */
  getMdnsServiceName(): string | undefined {
    const envName = parseOptionalNonEmptyString(
      resolveXumEnvironmentValue("MDNS_SERVICE_NAME", process.env)
    );
    if (envName) {
      return envName;
    }

    const config = this.loadConfigOrDefault();
    return config.mdnsServiceName;
  }

  /**
   * Get the configured SSH hostname for this server (used for editor deep links in browser mode).
   */
  getServerSshHost(): string | undefined {
    const config = this.loadConfigOrDefault();
    return config.serverSshHost;
  }

  /**
   * Get the configured GitHub username allowed to authenticate server/browser mode.
   */
  getServerAuthGithubOwner(): string | undefined {
    const envOwner = parseOptionalNonEmptyString(
      resolveXumEnvironmentValue("SERVER_AUTH_GITHUB_OWNER", process.env)
    );
    if (envOwner) {
      return envOwner;
    }

    const config = this.loadConfigOrDefault();
    return config.serverAuthGithubOwner;
  }
  private getProjectName(projectPath: string): string {
    return PlatformPaths.getProjectName(projectPath);
  }

  /**
   * Generate a stable unique workspace ID.
   * Uses 10 random hex characters for readability while maintaining uniqueness.
   *
   * Example: "a1b2c3d4e5"
   */
  generateStableId(): string {
    // Generate 5 random bytes and convert to 10 hex chars
    return crypto.randomBytes(5).toString("hex");
  }

  /**
   * DEPRECATED: Generate legacy workspace ID from project and workspace paths.
   * This method is used only for legacy workspace migration to look up old workspaces.
   * New workspaces use generateStableId() which returns a random stable ID.
   *
   * DO NOT use this method or its format to construct workspace IDs anywhere in the codebase.
   * Workspace IDs are backend implementation details and must only come from backend operations.
   */
  generateLegacyId(projectPath: string, workspacePath: string): string {
    const projectBasename = this.getProjectName(projectPath);
    const workspaceBasename = PlatformPaths.basename(workspacePath);
    return `${projectBasename}-${workspaceBasename}`;
  }

  /**
   * Get the workspace directory path for a given directory name.
   * The directory name is the workspace name (branch name).
   */

  /**
   * Add paths to WorkspaceMetadata to create FrontendWorkspaceMetadata.
   * Helper to avoid duplicating path computation logic.
   */
  private addPathsToMetadata(
    metadata: WorkspaceMetadata,
    workspacePath: string
  ): FrontendWorkspaceMetadata {
    const result: FrontendWorkspaceMetadata = {
      ...metadata,
      namedWorkspacePath: workspacePath,
    };

    // A sub-agent sharing its parent's checkout runs on the parent's Coder workspace and never
    // owns it. Rows older builds wrote copied the parent's ownership; healed here, every reader
    // (the Coder lifecycle hooks, the archive guards, removal) sees the row as non-owning.
    if (metadata.taskIsolation === "none") {
      result.runtimeConfig = withoutCoderWorkspaceOwnership(metadata.runtimeConfig);
    }

    // Check for incompatible runtime configs (from newer xum versions)
    if (isIncompatibleRuntimeConfig(metadata.runtimeConfig)) {
      result.incompatibleRuntime =
        `This workspace was created with a newer version of ${XUM_PRODUCT_NAME}. ` +
        `Please upgrade ${XUM_PRODUCT_NAME} to use this workspace.`;
    }

    return result;
  }

  private async probeWorkspaceCheckout(
    metadata: FrontendWorkspaceMetadata,
    passDeadline: Promise<undefined>
  ): Promise<FrontendWorkspaceMetadata> {
    // The probe is filesystem I/O per registered workspace (bounded by
    // checkoutExists); callers that only need registry data skip it
    // (see getAllWorkspaceMetadata's probeCheckouts) and get no
    // transcriptOnly classification.
    const workspacePathExists = await this.checkoutExists(
      metadata.namedWorkspacePath,
      passDeadline
    );
    return this.classifyWorkspaceCheckout(metadata, workspacePathExists);
  }

  private classifyWorkspaceCheckout(
    metadata: FrontendWorkspaceMetadata,
    workspacePathExists: boolean
  ): FrontendWorkspaceMetadata {
    // Mark worktree workspaces with missing checkout directories as transcript-only.
    // Queued/starting agent tasks can briefly exist without a provisioned checkout, so keep
    // those workspaces interactive until the checkout is created.
    if (
      isWorktreeRuntime(metadata.runtimeConfig) &&
      metadata.taskStatus !== "queued" &&
      metadata.taskStatus !== "starting" &&
      !workspacePathExists
    ) {
      metadata.transcriptOnly = true;
    }

    return metadata;
  }

  /**
   * Past WORKSPACE_CHECKOUT_PROBE_TIMEOUT_MS or the pass deadline, whichever comes first, this
   * answers with the path's last answered result, or "present" when none is known, so a stall
   * never makes a healthy workspace transcript-only.
   */
  private async checkoutExists(
    checkoutPath: string,
    passDeadline: Promise<undefined>
  ): Promise<boolean> {
    // A timed-out access keeps occupying a libuv threadpool thread, so each path has at most one
    // access in flight: overlapping publications join it, and later ones get the fallback at once.
    let probe = this.checkoutProbes.get(checkoutPath);
    if (probe == null) {
      const access = fs.promises
        .access(checkoutPath)
        .then(
          () => true,
          () => false
        )
        .then((exists) => {
          this.checkoutProbes.delete(checkoutPath);
          if (exists) this.missingCheckoutPaths.delete(checkoutPath);
          else this.missingCheckoutPaths.add(checkoutPath);
          return exists;
        });
      probe = raceWithAbortAndTimeout(access, {
        timeoutMs: WORKSPACE_CHECKOUT_PROBE_TIMEOUT_MS,
      }).then((result) => {
        if (result.kind === "ok") return result.value;
        log.warn("Workspace checkout probe timed out; using the last known checkout state", {
          checkoutPath,
          timeoutMs: WORKSPACE_CHECKOUT_PROBE_TIMEOUT_MS,
        });
        return undefined;
      });
      this.checkoutProbes.set(checkoutPath, probe);
    }
    return (
      (await Promise.race([probe, passDeadline])) ?? !this.missingCheckoutPaths.has(checkoutPath)
    );
  }

  private ensureWorkspaceIndex(config: ProjectsConfig): void {
    if (this.workspaceIndexConfig === config) return;
    this.workspaceIndexConfig = config;
    this.workspaceIndex = new Map();
    this.legacyWorkspaceEntries = [];
    this.workspaceIndexNeedsFullBuild = false;
    for (const [projectPath, project] of config.projects) {
      if (!projectPath) this.workspaceIndexNeedsFullBuild = true;
      for (const workspace of project.workspaces) {
        const entry = { projectPath, project, workspace };
        if (!workspace.id) {
          this.workspaceIndexNeedsFullBuild = true;
          this.legacyWorkspaceEntries.push(entry);
        } else if (!this.workspaceIndex.has(workspace.id)) {
          this.workspaceIndex.set(workspace.id, entry);
        }
      }
    }
  }

  /** Indexed row for hot read-only checks. Only a durable id may authorize a workspace. */
  findRegisteredWorkspace(workspaceId: string, snapshot: ProjectsConfig) {
    this.ensureWorkspaceIndex(snapshot);
    return this.workspaceIndex.get(workspaceId);
  }

  /**
   * This installation's identity (installationIdentity.ts), created on first use under this
   * config's root. Rejects with InstallationIdentityError when the file is unusable.
   */
  getInstallationId(): Promise<string> {
    return loadOrCreateInstallationId(this.rootDir);
  }

  /**
   * Whether a workspace's one-shot SSH plan migration (#5174, planLocation.ts) is done, read fresh
   * from config: a clear in this or a sibling backend may have marked it since the caller looked.
   * No row means migrated: there is no workspace left to migrate, and an unreadable config errs
   * the same way (a legacy plan is only ever left unimported, never a cleared plan revived).
   */
  isRemotePlanMigrated(workspaceId: string): boolean {
    for (const project of this.loadConfigOrDefault().projects.values()) {
      const row = project.workspaces.find((workspace) => workspace.id === workspaceId);
      if (row) return row.remotePlanMigrated === true;
    }
    return true;
  }

  /** Record a workspace's SSH plan migration as done, for good (monotone; see the schema field). */
  async markRemotePlanMigrated(workspaceId: string): Promise<void> {
    await this.editConfig((config) => {
      for (const project of config.projects.values()) {
        const row = project.workspaces.find((workspace) => workspace.id === workspaceId);
        if (row) row.remotePlanMigrated = true;
      }
      return config;
    });
  }

  /**
   * Find a workspace by ID.
   * @returns Stored config project key plus a separate attribution project path, or null
   */
  findWorkspace(
    workspaceId: string,
    options?: {
      /**
       * Propagate failures that hide a workspace's identity (unreadable or
       * unparseable config / legacy session metadata.json) instead of
       * skipping the entry. Callers making destructive "id is not
       * registered" decisions must use this: a lenient miss is
       * indistinguishable from a genuine absence.
       */
      throwOnError?: boolean;
    }
  ): {
    workspacePath: string;
    projectPath: string;
    attributionProjectPath?: string;
    projects?: Workspace["projects"];
    workspaceName?: string;
    parentWorkspaceId?: string;
    pendingAutoTitle?: boolean;
    kind?: Workspace["kind"];
  } | null {
    const config = this.loadConfigOrDefault({ throwOnError: options?.throwOnError });

    const indexed = this.findRegisteredWorkspace(workspaceId, config);
    if (indexed) {
      const { projectPath, workspace } = indexed;
      const attributionProjectPath = workspace.projects?.[0]?.projectPath ?? projectPath;

      // NEW FORMAT: Check config first (primary source of truth after migration)
      return {
        workspacePath: workspace.path,
        // Keep the stored config bucket key so mutation callers can round-trip into
        // config.projects.get(projectPath), even for multi-project workspaces under _multi.
        projectPath,
        attributionProjectPath,
        projects: workspace.projects,
        workspaceName: workspace.name,
        parentWorkspaceId: workspace.parentWorkspaceId,
        pendingAutoTitle: workspace.pendingAutoTitle,
        kind: workspace.kind,
      };
    }

    for (const { projectPath, workspace } of this.legacyWorkspaceEntries) {
      const attributionProjectPath = workspace.projects?.[0]?.projectPath ?? projectPath;
      // LEGACY FORMAT: Fall back to metadata.json and legacy ID for unmigrated workspaces
      if (!workspace.id) {
        // Extract workspace basename (could be stable ID or legacy name)
        const workspaceBasename = NodePlatformPaths.basename(workspace.path) ?? "unknown";

        // Try loading metadata with basename as ID (works for old workspaces)
        const metadataPath = path.join(
          path.join(this.sessionsDir, workspaceBasename),
          "metadata.json"
        );
        try {
          const data = fs.readFileSync(metadataPath, "utf-8");
          const metadata = JSON.parse(data) as WorkspaceMetadata;
          this.rememberLegacyTaskVariantWorkspace(projectPath, metadata, "metadata");
          // Parseable-but-id-less metadata (e.g. `{}`) leaves this entry's
          // identity unknowable: strict callers (the extension-metadata
          // discard) must not conclude "not registered" from it, or a live
          // workspace whose stable id lived only here gets its activity
          // deleted and write-tombstoned. Mirrors the strict enumeration
          // guard in getAllWorkspaceMetadata. The catch below rethrows this
          // for strict callers and keeps ignoring it for lenient ones.
          if (
            options?.throwOnError &&
            !(typeof metadata.id === "string" && metadata.id.length > 0)
          ) {
            throw new Error(
              `Legacy workspace metadata at ${metadataPath} resolved without a usable id`
            );
          }
          if (metadata.id === workspaceId) {
            return {
              workspacePath: workspace.path,
              projectPath,
              attributionProjectPath,
              projects: metadata.projects ?? workspace.projects,
              workspaceName: undefined,
              parentWorkspaceId: undefined,
            };
          }
        } catch (error) {
          // A genuinely missing file is the common case (most entries have
          // no legacy metadata.json). The entry's identity may live in an
          // unreadable/unparseable one though, so strict callers must not
          // conclude "absent" from a failed lookup.
          if (!isEnoentError(error) && options?.throwOnError) {
            throw error;
          }
          // Ignore errors, try legacy ID
        }

        // Authoritative legacy path: getAllWorkspaceMetadata resolves an
        // id-less entry's stable id from sessions/<generated-legacy-id>/
        // metadata.json (NOT the basename path above). Callers verifying
        // "is this id still registered" (e.g. the extension-metadata
        // discard) must see the same identity, or a stable id that lives
        // only in that file would be reported absent while its workspace
        // remains registered.
        const legacyId = this.generateLegacyId(projectPath, workspace.path);
        const legacyMetadataPath = path.join(
          path.join(this.sessionsDir, legacyId),
          "metadata.json"
        );
        try {
          const legacyData = fs.readFileSync(legacyMetadataPath, "utf-8");
          const legacyMetadata = JSON.parse(legacyData) as WorkspaceMetadata;
          this.rememberLegacyTaskVariantWorkspace(projectPath, legacyMetadata, "metadata");
          // Same unknowable-identity guard as the basename lookup above:
          // this is the authoritative file getAllWorkspaceMetadata resolves
          // stable ids from, so an id-less parse here must fail closed in
          // strict mode rather than fall through to "not registered".
          if (
            options?.throwOnError &&
            !(typeof legacyMetadata.id === "string" && legacyMetadata.id.length > 0)
          ) {
            throw new Error(
              `Legacy workspace metadata at ${legacyMetadataPath} resolved without a usable id`
            );
          }
          if (legacyMetadata.id === workspaceId) {
            return {
              workspacePath: workspace.path,
              projectPath,
              attributionProjectPath,
              projects: legacyMetadata.projects ?? workspace.projects,
              workspaceName: undefined,
              parentWorkspaceId: undefined,
            };
          }
        } catch (error) {
          // Same strict-mode contract as the basename lookup above.
          if (!isEnoentError(error) && options?.throwOnError) {
            throw error;
          }
          // Ignore errors, try legacy ID
        }

        // Try legacy ID format as last resort
        if (legacyId === workspaceId) {
          return {
            workspacePath: workspace.path,
            projectPath,
            attributionProjectPath,
            projects: workspace.projects,
            workspaceName: undefined,
            parentWorkspaceId: undefined,
          };
        }
      }
    }

    return null;
  }

  /**
   * Workspace Path Architecture:
   *
   * Workspace paths are computed on-demand from projectPath + workspace name using
   * config.getWorkspacePath(projectPath, directoryName). This ensures a single source of truth.
   *
   * - Worktree directory name: uses workspace.name (the branch name)
   * - Workspace ID: stable random identifier for identity and sessions (not used for directories)
   *
   * Backend: Uses getWorkspacePath(metadata.projectPath, metadata.name) for workspace directory paths
   * Frontend: Gets enriched metadata with paths via IPC (FrontendWorkspaceMetadata)
   *
   * WorkspaceMetadata.workspacePath is deprecated and will be removed. Use computed
   * paths from getWorkspacePath() or getWorkspacePaths() instead.
   */

  /**
   * Get all workspace metadata by loading config and metadata files.
   *
   * Returns FrontendWorkspaceMetadata with paths already computed.
   * This eliminates the need for separate "enrichment" - paths are computed
   * once during the loop when we already have all the necessary data.
   *
   * NEW BEHAVIOR: Config is the primary source of truth
   * - If workspace has id/name/createdAt in config, use those directly
   * - If workspace only has path, fall back to reading metadata.json
   * - Migrate old workspaces by copying metadata from files to config
   *
   * This centralizes workspace metadata in config.json and eliminates the need
   * for scattered metadata.json files (kept for backward compat with older versions).
   *
   * GUARANTEE: Every workspace returned will have a createdAt timestamp.
   * If missing from config or legacy metadata, a new timestamp is assigned and
   * saved to config for subsequent loads.
   */
  async getAllWorkspaceMetadata(
    options?: WorkspaceMetadataOptions
  ): Promise<FrontendWorkspaceMetadata[]> {
    const config = this.loadConfigOrDefault({ throwOnError: options?.throwOnError });
    // The probing variant mutates each entry (transcriptOnly) and does per-workspace I/O, so
    // only the registry-only variant is memoized; see workspaceMetadataMemo.
    if (options?.probeCheckouts !== false) {
      return this.buildWorkspaceMetadata(config, config.projects, options);
    }
    // Strict and lenient builds differ in outcome only when a legacy entry is unreadable
    // (strict throws, lenient degrades), so they must not serve each other's slot.
    const memoKey = `${options.archived ?? "all"}:${options.throwOnError ? "strict" : "lenient"}`;
    const memo =
      this.workspaceMetadataMemo.get(config) ?? new Map<string, WorkspaceMetadataMemoEntry>();
    this.workspaceMetadataMemo.set(config, memo);
    let entry = memo.get(memoKey);
    if (entry === undefined) {
      // Memoize the in-flight promise: the startup burst issues several
      // enumerations before the first one resolves.
      const legacyAliasIds = new Set<string>();
      const fallbackIds = new Set<string>();
      const degraded = { value: false };
      const result = this.buildWorkspaceMetadata(config, config.projects, {
        ...options,
        legacyAliasIds,
        fallbackIds,
        degraded,
      });
      const created: WorkspaceMetadataMemoEntry = { result, legacyAliasIds, fallbackIds };
      entry = created;
      memo.set(memoKey, created);
      const forget = () => {
        if (memo.get(memoKey) === created) memo.delete(memoKey);
      };
      result.then(() => {
        // A degraded lenient build substituted fallback identity for a legacy entry whose
        // metadata.json was unreadable or malformed, and it records no migration, so the
        // snapshot identity would never change. Retaining it would hide the real stable id
        // from registry-only callers until an unrelated write or restart even after the
        // file is repaired. Callers already joined on the in-flight promise still share the
        // one build; only the retention is skipped.
        if (!degraded.value) return;
        log.debug("Not memoizing degraded workspace metadata build", { memoKey });
        forget();
      }, forget);
    }
    const metadata = await entry.result;
    addAll(options.legacyAliasIds, entry.legacyAliasIds);
    addAll(options.fallbackIds, entry.fallbackIds);
    // Fresh array, shared entries (see the probeCheckouts CONTRACT): the copy keeps one
    // caller's in-place filter/sort from leaking into another.
    return metadata.slice();
  }

  /**
   * The row `(await getAllWorkspaceMetadata()).find((m) => m.id === workspaceId)` gives, built
   * from that one row (one checkout probe) unless the snapshot needs the full build (see
   * workspaceIndexNeedsFullBuild). No await before the build, so both paths read one snapshot.
   * Other rows' read-time migrations wait for their next full build (#5727 F1b).
   */
  async findWorkspaceMetadata(workspaceId: string): Promise<FrontendWorkspaceMetadata | null> {
    const config = this.loadConfigOrDefault();
    this.ensureWorkspaceIndex(config);
    let projects: Iterable<[string, ProjectConfig]> = config.projects;
    if (!this.workspaceIndexNeedsFullBuild) {
      const entry = this.workspaceIndex.get(workspaceId);
      if (!entry) return null;
      assert(entry.workspace.id === workspaceId, "index entry must match its key");
      projects = [[entry.projectPath, { ...entry.project, workspaces: [entry.workspace] }]];
    }
    const metadata = await this.buildWorkspaceMetadata(config, projects);
    return metadata.find((candidate) => candidate.id === workspaceId) ?? null;
  }

  async getWorkspaceMetadataById(
    workspaceId: string,
    options?: Pick<WorkspaceMetadataOptions, "persistMigrations" | "probeCheckouts">
  ): Promise<FrontendWorkspaceMetadata | null> {
    const config = this.loadConfigOrDefault();
    this.ensureWorkspaceIndex(config);
    let entry = this.workspaceIndex.get(workspaceId);
    if (!entry && this.legacyWorkspaceEntries.length > 0) {
      const found = this.findWorkspace(workspaceId);
      entry = this.legacyWorkspaceEntries.find(
        (candidate) =>
          candidate.projectPath === found?.projectPath &&
          candidate.workspace.path === found.workspacePath
      );
    }
    if (!entry) return null;
    const { projectPath, project, workspace } = entry;
    const metadata = await this.buildWorkspaceMetadata(
      config,
      [[projectPath, { ...project, workspaces: [workspace] }]],
      options
    );
    return metadata.find((candidate) => candidate.id === workspaceId) ?? null;
  }

  /** See loggedMetadataLoadFailures. */
  private logMetadataLoadFailure(workspacePath: string, error: unknown): void {
    const key = `${workspacePath}\0${getErrorMessage(error)}`;
    if (!rememberLogKey(this.loggedMetadataLoadFailures, key, MAX_LOGGED_METADATA_LOAD_FAILURES)) {
      log.debug("Failed to load/migrate workspace metadata (stack logged before)", {
        workspacePath,
        error: getErrorMessage(error),
      });
      return;
    }
    log.error(`Failed to load/migrate workspace metadata:`, error);
  }

  private async buildWorkspaceMetadata(
    config: ProjectsConfig,
    projects: Iterable<[string, ProjectConfig]>,
    options?: WorkspaceMetadataBuildOptions
  ): Promise<FrontendWorkspaceMetadata[]> {
    const probeCheckouts = options?.probeCheckouts ?? true;
    const workspaceMetadata: FrontendWorkspaceMetadata[] = [];
    // Read-time migrations recorded here are re-applied to a FRESH config snapshot inside
    // editConfig below. Persisting the local `config` snapshot directly (the old
    // saveConfig(config) call) raced concurrent removeWorkspace() edits and resurrected
    // removed workspace entries (lost-update). Each `apply` only fills still-missing fields
    // (??=), so re-application onto fresh state is idempotent and never clobbers newer data.
    const pendingWorkspaceMigrations: Array<{
      projectPath: string;
      /** Entry id as persisted on disk BEFORE this load's in-memory migrations. */
      persistedWorkspaceId: string | undefined;
      workspacePath: string;
      apply: (entry: Workspace) => void;
    }> = [];

    for (const [projectPath, projectConfig] of projects) {
      // Validate project path is not empty (defensive check for corrupted config)
      if (!projectPath) {
        log.warn("Skipping project with empty path in config", {
          workspaceCount: projectConfig.workspaces?.length ?? 0,
        });
        continue;
      }

      for (const storedWorkspace of projectConfig.workspaces) {
        const archived = isWorkspaceArchived(
          storedWorkspace.archivedAt,
          storedWorkspace.unarchivedAt
        );
        if (
          storedWorkspace.id &&
          storedWorkspace.name &&
          ((options?.archived === "active" && archived) ||
            (options?.archived === "archived" && !archived))
        )
          continue;
        // Read-time identity migrations must not mutate the shared config snapshot.
        const workspace = {
          ...storedWorkspace,
          tags: storedWorkspace.tags ? { ...storedWorkspace.tags } : undefined,
        };
        // Extract workspace basename from path (could be stable ID or legacy name)
        const workspaceBasename = NodePlatformPaths.basename(workspace.path) ?? "unknown";

        // Captured BEFORE any in-memory migration mutates workspace.id: the queued
        // replay must retarget by persisted identity, never by path alone — paths are
        // reusable after deletion, and applying a stale migration to a replacement
        // workspace at the same path would leak the old workspace's settings into it.
        const persistedWorkspaceId = workspace.id;
        const recordWorkspaceMigration = (
          migrationProjectPath: string,
          workspacePath: string,
          apply: (entry: Workspace) => void
        ) => {
          pendingWorkspaceMigrations.push({
            projectPath: migrationProjectPath,
            persistedWorkspaceId,
            workspacePath,
            apply,
          });
        };

        const workspaceProjects = workspace.projects?.length ? workspace.projects : undefined;
        const primaryWorkspaceProject = workspaceProjects?.[0];
        const resolvedProjectPath =
          workspace.kind === "scratch"
            ? workspace.path
            : (primaryWorkspaceProject?.projectPath ?? projectPath);
        const resolvedProjectName = projectNameOfEntry(projectPath, workspace);

        try {
          // NEW FORMAT: If workspace has metadata in config, use it directly
          if (workspace.id && workspace.name) {
            const metadata: WorkspaceMetadata = {
              kind: workspace.kind,
              id: workspace.id,
              name: workspace.name,
              title: workspace.title,
              pendingAutoTitle: workspace.pendingAutoTitle,
              forkFamilyBaseName: workspace.forkFamilyBaseName,
              projectName: resolvedProjectName,
              projectPath: resolvedProjectPath,
              // GUARANTEE: All workspaces must have createdAt (assign now if missing)
              createdAt: workspace.createdAt ?? new Date().toISOString(),
              // GUARANTEE: All workspaces must have runtimeConfig (apply default if missing)
              runtimeConfig: workspace.runtimeConfig ?? DEFAULT_RUNTIME_CONFIG,
              aiSettings: workspace.aiSettings,
              heartbeat: normalizeWorkspaceMetadataHeartbeat(workspace.heartbeat, config),
              goalDefaults: workspace.goalDefaults,
              // Fail closed: a corrupted/blank consent value publishes as absent (off).
              unrelatedWorkspaceConsent: getValidUnrelatedWorkspaceConsent(
                workspace.unrelatedWorkspaceConsent
              ),
              // Fail closed: a corrupted/invalid tag publishes as absent (untagged).
              messagingTag: getValidMessagingTag(workspace.messagingTag),
              agentMessageDispatchMode: getValidAgentMessageDispatchMode(
                workspace.agentMessageDispatchMode
              ),
              // Display defaults stay ephemeral: no raw Exec bucket means no saved Exec choice.
              aiSettingsByAgent:
                workspace.aiSettingsByAgent ??
                (workspace.aiSettings
                  ? {
                      plan: workspace.aiSettings,
                      exec: workspace.aiSettings,
                    }
                  : undefined),
              parentWorkspaceId: workspace.parentWorkspaceId,
              ...workspaceOrigin(workspace),
              agentType: workspace.agentType,
              agentId: workspace.agentId,
              tags: workspace.tags,
              workflowTask: workspace.workflowTask,
              taskOutputSchema: workspace.taskOutputSchema,
              bestOf: normalizeWorkspaceBestOf(workspace.bestOf),
              taskStatus: workspace.taskStatus,
              taskPendingGuidance: workspace.taskPendingGuidance,
              taskLaunchError: workspace.taskLaunchError,
              ...delegatedCreationInterruptedField(workspace),
              reportedAt: workspace.reportedAt,
              taskModelString: workspace.taskModelString,
              taskThinkingLevel: workspace.taskThinkingLevel,
              taskPrompt: workspace.taskPrompt,
              taskTrunkBranch: workspace.taskTrunkBranch,
              taskIsolation: workspace.taskIsolation,
              sideChatParentWorkspaceId: workspace.sideChatParentWorkspaceId,
              taskDesktopOwnerWorkspaceId: workspace.taskDesktopOwnerWorkspaceId,
              taskSticky: workspace.taskSticky,
              taskExecutionId: workspace.taskExecutionId,
              taskExecutionStatus: workspace.taskExecutionStatus,
              archivedAt: workspace.archivedAt,
              unarchivedAt: workspace.unarchivedAt,
              pinnedAt: workspace.pinnedAt,
              pullRequestUrls: sanitizePullRequestUrls(workspace.pullRequestUrls),
              projects: workspaceProjects,
              subProjectPath: workspace.subProjectPath,
              cleanupStatus: workspace.cleanupStatus,
            };

            // Migrate missing createdAt to config for next load
            if (!workspace.createdAt) {
              workspace.createdAt = metadata.createdAt;
              recordWorkspaceMigration(projectPath, workspace.path, (entry) => {
                entry.createdAt ??= metadata.createdAt;
              });
            }

            if (!workspace.runtimeConfig) {
              workspace.runtimeConfig = metadata.runtimeConfig;
              recordWorkspaceMigration(projectPath, workspace.path, (entry) => {
                entry.runtimeConfig ??= metadata.runtimeConfig;
              });
            }

            if (!workspace.projects && metadata.projects) {
              workspace.projects = metadata.projects;
              recordWorkspaceMigration(projectPath, workspace.path, (entry) => {
                entry.projects ??= metadata.projects;
              });
            }

            // Populate containerName for Docker workspaces (computed from project path and workspace name)
            if (
              metadata.runtimeConfig?.type === "docker" &&
              !metadata.runtimeConfig.containerName
            ) {
              metadata.runtimeConfig = {
                ...metadata.runtimeConfig,
                containerName: getDockerContainerName(metadata.projectPath, metadata.name),
              };
            }

            workspaceMetadata.push(this.addPathsToMetadata(metadata, workspace.path));
            continue; // Skip metadata file lookup
          }

          // LEGACY FORMAT: Fall back to reading metadata.json.
          // findWorkspace resolves an id-less entry's stable id from EITHER
          // sessions/<generated-legacy-id>/metadata.json or
          // sessions/<workspace-basename>/metadata.json (old layout).
          // Enumerate BOTH candidates: destructive callers (the
          // extension-metadata prune) classify ids as stale against this
          // enumeration, so a stable id that findWorkspace can resolve but
          // this walk cannot would be deleted as unknown.
          // The generated-legacy record stays CANONICAL when both exist:
          // this walk's primary id feeds the read-time config migration, and
          // it historically consulted only the generated-legacy file — making
          // a (potentially stale) basename-side file primary would rewrite
          // the workspace's persisted stable id on upgrade and orphan its
          // session history. The basename id is surfaced as an alias below;
          // it becomes primary only when it is the sole surviving record.
          const legacyId = this.generateLegacyId(projectPath, workspace.path);
          let metadataFound = false;

          let metadataPath = "";
          let legacyMetadataRaw: string | undefined;
          const candidateIds =
            workspaceBasename === legacyId ? [legacyId] : [legacyId, workspaceBasename];
          for (const candidateId of candidateIds) {
            const candidatePath = path.join(
              path.join(this.sessionsDir, candidateId),
              "metadata.json"
            );
            let candidateRaw: string | undefined;
            try {
              candidateRaw = fs.readFileSync(candidatePath, "utf-8");
            } catch (readError) {
              // Missing is normal (most entries never had a legacy
              // metadata.json). Any other failure means the workspace's
              // authoritative stable id is unknowable right now — surface it
              // to the catch below instead of silently substituting the
              // generated legacy path id via the !metadataFound branch.
              if (!isEnoentError(readError)) {
                // Secondary-candidate failure with a usable canonical
                // record already in hand: lenient loads keep the canonical
                // identity instead of discarding it for skeletal path-id
                // fallback metadata (which would surface the workspace
                // under the WRONG id with its session history apparently
                // missing). Destructive strict enumeration still fails
                // closed — the unreadable alias file may hide a registered
                // identity.
                if (legacyMetadataRaw !== undefined && !options?.throwOnError) {
                  markDegraded(options);
                  continue;
                }
                throw readError;
              }
              continue;
            }
            if (legacyMetadataRaw === undefined) {
              legacyMetadataRaw = candidateRaw;
              metadataPath = candidatePath;
              continue;
            }
            // A SECOND resolvable compatibility file: findWorkspace() tries
            // every candidate, so its id stays registered for targeted
            // lookups even though only the first file becomes the metadata
            // entry. Surface it through the legacyAliasIds out-parameter so
            // destructive known-id sets retain it. findWorkspace consults
            // candidate files only for id-less entries; for a partially
            // migrated entry (inline id, no name) the alias is
            // over-inclusive, which errs toward retention, never deletion.
            // A corrupt or id-less second file leaves the alias identity
            // unknowable — fail closed in strict mode, mirroring the
            // primary lookup guards.
            let aliasMetadata: WorkspaceMetadata | undefined;
            try {
              aliasMetadata = JSON.parse(candidateRaw) as WorkspaceMetadata;
            } catch (parseError) {
              if (options?.throwOnError) {
                throw parseError;
              }
              markDegraded(options);
            }
            const aliasId = aliasMetadata?.id;
            if (typeof aliasId === "string" && aliasId.length > 0) {
              options?.legacyAliasIds?.add(aliasId);
            } else if (aliasMetadata !== undefined && options?.throwOnError) {
              throw new Error(
                `Legacy workspace metadata at ${candidatePath} resolved without a usable id`
              );
            }
          }
          if (legacyMetadataRaw !== undefined) {
            const metadata = JSON.parse(legacyMetadataRaw) as WorkspaceMetadata;
            const persistedAgentSettings = metadata.aiSettingsByAgent;
            this.rememberLegacyTaskVariantWorkspace(projectPath, metadata, "metadata");

            // Ensure required fields are present
            if (!metadata.name) metadata.name = workspaceBasename;
            if (!metadata.projectPath) metadata.projectPath = resolvedProjectPath;
            if (!metadata.projectName) metadata.projectName = resolvedProjectName;
            metadata.projects ??= workspaceProjects;

            // GUARANTEE: All workspaces must have createdAt
            metadata.createdAt ??= new Date().toISOString();

            // GUARANTEE: All workspaces must have runtimeConfig
            metadata.runtimeConfig ??= DEFAULT_RUNTIME_CONFIG;

            // Preserve any config-only fields that may not exist in legacy metadata.json
            metadata.kind ??= workspace.kind;
            metadata.aiSettingsByAgent ??=
              workspace.aiSettingsByAgent ??
              (workspace.aiSettings
                ? {
                    plan: workspace.aiSettings,
                    exec: workspace.aiSettings,
                  }
                : undefined);
            metadata.aiSettings ??= workspace.aiSettings;
            metadata.heartbeat ??= workspace.heartbeat;

            // Tree/task metadata comes from config alone (see CONFIG_TREE_FIELDS), the grouping
            // and the interrupted-creation mark too.
            takeTreeFieldsFromConfig(metadata, workspace);
            metadata.bestOf = normalizeWorkspaceBestOf(workspace.bestOf);
            metadata.delegatedCreationInterrupted =
              delegatedCreationInterruptedField(workspace).delegatedCreationInterrupted;
            // Preserve archived timestamps from config
            metadata.archivedAt ??= workspace.archivedAt;
            metadata.unarchivedAt ??= workspace.unarchivedAt;
            // Preserve sub-project assignment from config.
            metadata.subProjectPath ??= workspace.subProjectPath;
            metadata.forkFamilyBaseName ??= workspace.forkFamilyBaseName;
            metadata.tags ??= workspace.tags;

            // Persisted config identity fields win over metadata.json values. The queued
            // migration below uses ??= (it must never clobber concurrent edits), so any
            // field already present in config keeps its persisted value — returning a
            // different value here would hand the UI an ID that findWorkspace cannot
            // resolve until the next reload.
            metadata.id = workspace.id ?? metadata.id;
            // Strict callers make destructive "id is not known" decisions (the
            // extension-metadata prune): metadata.json that parses but carries
            // no usable id (e.g. `{}`, or a non-object like an array) resolves
            // to an id-less entry here, and the workspace's REAL stable id —
            // recorded nowhere else — would be classified as stale and its
            // activity data permanently deleted. Successful JSON parsing does
            // not establish identity; fail closed instead.
            if (
              options?.throwOnError &&
              !(typeof metadata.id === "string" && metadata.id.length > 0)
            ) {
              throw new Error(
                `Legacy workspace metadata at ${metadataPath} resolved without a usable id`
              );
            }
            metadata.name = workspace.name ?? metadata.name;
            metadata.createdAt = workspace.createdAt ?? metadata.createdAt;
            metadata.runtimeConfig = workspace.runtimeConfig ?? metadata.runtimeConfig;

            // Migrate genuine metadata buckets, never the display fallback above.
            if (!workspace.aiSettingsByAgent && persistedAgentSettings) {
              workspace.aiSettingsByAgent = persistedAgentSettings;
              recordWorkspaceMigration(projectPath, workspace.path, (entry) => {
                entry.aiSettingsByAgent ??= persistedAgentSettings;
              });
            }

            if (!workspace.heartbeat && metadata.heartbeat) {
              workspace.heartbeat = metadata.heartbeat;
              recordWorkspaceMigration(projectPath, workspace.path, (entry) => {
                entry.heartbeat ??= metadata.heartbeat;
              });
            }

            // Migrate to config for next load
            workspace.id = metadata.id;
            workspace.name = metadata.name;
            workspace.createdAt = metadata.createdAt;
            workspace.runtimeConfig = metadata.runtimeConfig;
            workspace.forkFamilyBaseName = metadata.forkFamilyBaseName;
            recordWorkspaceMigration(projectPath, workspace.path, (entry) => {
              entry.id ??= metadata.id;
              entry.name ??= metadata.name;
              entry.createdAt ??= metadata.createdAt;
              entry.runtimeConfig ??= metadata.runtimeConfig;
              entry.forkFamilyBaseName ??= metadata.forkFamilyBaseName;
            });

            if (!workspace.projects && metadata.projects) {
              workspace.projects = metadata.projects;
              recordWorkspaceMigration(projectPath, workspace.path, (entry) => {
                entry.projects ??= metadata.projects;
              });
            }

            // The messaging tag lives only in config (legacy metadata.json predates it), so
            // overlay the validated config value or a tag write would publish stale metadata.
            // The same holds for the consent, dispatch mode and goal defaults: read from the row
            // as the current-format branch does, so a stray file value never reaches this build.
            workspaceMetadata.push({
              ...this.addPathsToMetadata(metadata, workspace.path),
              messagingTag: getValidMessagingTag(workspace.messagingTag),
              unrelatedWorkspaceConsent: getValidUnrelatedWorkspaceConsent(
                workspace.unrelatedWorkspaceConsent
              ),
              agentMessageDispatchMode: getValidAgentMessageDispatchMode(
                workspace.agentMessageDispatchMode
              ),
              goalDefaults: workspace.goalDefaults,
            });
            metadataFound = true;
          }

          // No metadata found anywhere - create basic metadata
          if (!metadataFound) {
            const legacyId = this.generateLegacyId(projectPath, workspace.path);
            const metadata: WorkspaceMetadata = {
              kind: workspace.kind,
              // Prefer already-persisted identity fields: the queued ??= migration below
              // keeps existing config values, so returning a generated legacyId for a
              // partially-migrated entry that already has an id would expose an ID that
              // findWorkspace cannot resolve until the next reload.
              id: workspace.id ?? legacyId,
              name: workspace.name ?? workspaceBasename,
              projectName: resolvedProjectName,
              projectPath: resolvedProjectPath,
              // GUARANTEE: All workspaces must have createdAt
              createdAt: workspace.createdAt ?? new Date().toISOString(),
              // GUARANTEE: All workspaces must have runtimeConfig
              runtimeConfig: workspace.runtimeConfig ?? DEFAULT_RUNTIME_CONFIG,
              aiSettings: workspace.aiSettings,
              heartbeat: workspace.heartbeat,
              goalDefaults: workspace.goalDefaults,
              unrelatedWorkspaceConsent: getValidUnrelatedWorkspaceConsent(
                workspace.unrelatedWorkspaceConsent
              ),
              // Fail closed: a corrupted/invalid tag publishes as absent (untagged).
              messagingTag: getValidMessagingTag(workspace.messagingTag),
              agentMessageDispatchMode: getValidAgentMessageDispatchMode(
                workspace.agentMessageDispatchMode
              ),
              aiSettingsByAgent:
                workspace.aiSettingsByAgent ??
                (workspace.aiSettings
                  ? {
                      plan: workspace.aiSettings,
                      exec: workspace.aiSettings,
                    }
                  : undefined),
              parentWorkspaceId: workspace.parentWorkspaceId,
              ...workspaceOrigin(workspace),
              agentType: workspace.agentType,
              agentId: workspace.agentId,
              tags: workspace.tags,
              workflowTask: workspace.workflowTask,
              taskOutputSchema: workspace.taskOutputSchema,
              bestOf: normalizeWorkspaceBestOf(workspace.bestOf),
              taskStatus: workspace.taskStatus,
              taskPendingGuidance: workspace.taskPendingGuidance,
              taskLaunchError: workspace.taskLaunchError,
              ...delegatedCreationInterruptedField(workspace),
              reportedAt: workspace.reportedAt,
              taskModelString: workspace.taskModelString,
              taskThinkingLevel: workspace.taskThinkingLevel,
              taskPrompt: workspace.taskPrompt,
              taskTrunkBranch: workspace.taskTrunkBranch,
              taskIsolation: workspace.taskIsolation,
              sideChatParentWorkspaceId: workspace.sideChatParentWorkspaceId,
              taskDesktopOwnerWorkspaceId: workspace.taskDesktopOwnerWorkspaceId,
              taskSticky: workspace.taskSticky,
              taskExecutionId: workspace.taskExecutionId,
              taskExecutionStatus: workspace.taskExecutionStatus,
              archivedAt: workspace.archivedAt,
              unarchivedAt: workspace.unarchivedAt,
              pinnedAt: workspace.pinnedAt,
              pullRequestUrls: sanitizePullRequestUrls(workspace.pullRequestUrls),
              projects: workspaceProjects,
              subProjectPath: workspace.subProjectPath,
              cleanupStatus: workspace.cleanupStatus,
            };

            // Save to config for next load
            workspace.id = metadata.id;
            workspace.name = metadata.name;
            workspace.createdAt = metadata.createdAt;
            workspace.runtimeConfig = metadata.runtimeConfig;
            recordWorkspaceMigration(projectPath, workspace.path, (entry) => {
              entry.id ??= metadata.id;
              entry.name ??= metadata.name;
              entry.createdAt ??= metadata.createdAt;
              entry.runtimeConfig ??= metadata.runtimeConfig;
            });

            workspaceMetadata.push(this.addPathsToMetadata(metadata, workspace.path));
          }
        } catch (error) {
          // Strict callers make destructive "id is not known" decisions (the
          // extension-metadata prune): for a legacy entry whose stable id
          // lives only in its unreadable/unparseable metadata.json, the
          // generated-path-id fallback below would classify the real id's
          // entries as stale. Propagate the identity-lookup failure instead.
          if (options?.throwOnError) {
            throw error;
          }
          this.logMetadataLoadFailure(workspace.path, error);
          // Fallback to basic metadata if migration fails
          const legacyId = this.generateLegacyId(projectPath, workspace.path);
          const metadata: WorkspaceMetadata = {
            kind: workspace.kind,
            // Same invariant as the branches above: never return an ID/name that
            // diverges from a value already persisted in config.
            id: workspace.id ?? legacyId,
            name: workspace.name ?? workspaceBasename,
            projectName: resolvedProjectName,
            projectPath: resolvedProjectPath,
            // GUARANTEE: All workspaces must have createdAt (even in error cases)
            createdAt: workspace.createdAt ?? new Date().toISOString(),
            // GUARANTEE: All workspaces must have runtimeConfig (even in error cases)
            runtimeConfig: workspace.runtimeConfig ?? DEFAULT_RUNTIME_CONFIG,
            aiSettings: workspace.aiSettings,
            heartbeat: workspace.heartbeat,
            goalDefaults: workspace.goalDefaults,
            unrelatedWorkspaceConsent: getValidUnrelatedWorkspaceConsent(
              workspace.unrelatedWorkspaceConsent
            ),
            messagingTag: getValidMessagingTag(workspace.messagingTag),
            agentMessageDispatchMode: getValidAgentMessageDispatchMode(
              workspace.agentMessageDispatchMode
            ),
            aiSettingsByAgent:
              workspace.aiSettingsByAgent ??
              (workspace.aiSettings
                ? {
                    plan: workspace.aiSettings,
                    exec: workspace.aiSettings,
                  }
                : undefined),
            parentWorkspaceId: workspace.parentWorkspaceId,
            ...workspaceOrigin(workspace),
            agentType: workspace.agentType,
            agentId: workspace.agentId,
            tags: workspace.tags,
            workflowTask: workspace.workflowTask,
            taskOutputSchema: workspace.taskOutputSchema,
            bestOf: workspace.bestOf,
            taskStatus: workspace.taskStatus,
            taskPendingGuidance: workspace.taskPendingGuidance,
            taskLaunchError: workspace.taskLaunchError,
            ...delegatedCreationInterruptedField(workspace),
            reportedAt: workspace.reportedAt,
            taskModelString: workspace.taskModelString,
            taskThinkingLevel: workspace.taskThinkingLevel,
            taskPrompt: workspace.taskPrompt,
            taskTrunkBranch: workspace.taskTrunkBranch,
            taskIsolation: workspace.taskIsolation,
            sideChatParentWorkspaceId: workspace.sideChatParentWorkspaceId,
            taskDesktopOwnerWorkspaceId: workspace.taskDesktopOwnerWorkspaceId,
            taskSticky: workspace.taskSticky,
            taskExecutionId: workspace.taskExecutionId,
            taskExecutionStatus: workspace.taskExecutionStatus,
            projects: workspaceProjects,
            subProjectPath: workspace.subProjectPath,
          };

          markDegraded(options, metadata.id);
          workspaceMetadata.push(this.addPathsToMetadata(metadata, workspace.path));
        }
      }
    }

    // Persist migrated workspace fields under the editConfig queue, re-resolving each
    // entry from the fresh snapshot. Entries removed concurrently are skipped so this
    // write can never resurrect them. Matching is by persisted identity: entries with
    // an id must match by id, and only id-less legacy entries may match by path — a
    // path match with a different id is a replacement workspace that must not inherit
    // the removed workspace's migrated settings.
    if (pendingWorkspaceMigrations.length > 0 && options?.persistMigrations !== false) {
      // Best-effort (#4444): startup and every workspace list read land here, so a failed
      // write must not turn the read into a rejection. Migrations re-apply on every load,
      // and the next successful write persists them.
      try {
        await this.editConfig((freshConfig) => {
          for (const migration of pendingWorkspaceMigrations) {
            const project = freshConfig.projects.get(migration.projectPath);
            const entry = migration.persistedWorkspaceId
              ? project?.workspaces.find(
                  (candidate) => candidate.id === migration.persistedWorkspaceId
                )
              : project?.workspaces.find(
                  (candidate) => candidate.path === migration.workspacePath && !candidate.id
                );
            if (!entry) continue; // workspace removed concurrently — do not resurrect
            migration.apply(entry);
          }
          return freshConfig;
        });
      } catch (error) {
        log.warn("Failed to persist workspace migrations; they re-apply on the next load", {
          error,
        });
      }
    }

    const filtered = workspaceMetadata.filter((metadata) => {
      if (options?.archived == null || options.archived === "all") return true;
      return (
        isWorkspaceArchived(metadata.archivedAt, metadata.unarchivedAt) ===
        (options.archived === "archived")
      );
    });
    if (probeCheckouts === false) return filtered;
    if (probeCheckouts === "last-known") {
      return filtered.map((metadata) =>
        this.classifyWorkspaceCheckout(
          metadata,
          !this.missingCheckoutPaths.has(metadata.namedWorkspacePath)
        )
      );
    }
    // One deadline for the whole pass: per-probe bounds alone would stack across the concurrency
    // cap, one more bound for every batch of stalled checkouts.
    let passTimer: ReturnType<typeof setTimeout> | undefined;
    const passDeadline = new Promise<undefined>((resolve) => {
      passTimer = setTimeout(() => resolve(undefined), WORKSPACE_CHECKOUT_PROBE_TIMEOUT_MS);
    });
    try {
      return await Effect.runPromise(
        Effect.forEach(
          filtered,
          (metadata) => Effect.promise(() => this.probeWorkspaceCheckout(metadata, passDeadline)),
          { concurrency: 32 }
        )
      );
    } finally {
      clearTimeout(passTimer);
    }
  }

  /**
   * Add a workspace to config.json (single source of truth for workspace metadata).
   * Creates project entry if it doesn't exist.
   *
   * @param projectPath Absolute path to the project
   * @param metadata Workspace metadata to save
   */
  async addWorkspace(
    projectPath: string,
    metadata: WorkspaceMetadata & { namedWorkspacePath?: string },
    options: {
      /** Written only on a new row, in its registration write (see the schema field). */
      unrelatedWorkspaceConsentPending?: true;
      /**
       * Reject with WorkspaceNameTakenError, writing nothing, when another row in the project has
       * this name, or a row in another project does and keeps its plans in the same plan
       * directory (`metadata.projectName` on shared plan storage, #5139). Checked on the fresh
       * config inside the serialized write, so of two concurrent registrations of one name
       * exactly one lands (#5026). Legacy rows without a `name` are the caller's to check up
       * front; rows registered concurrently always carry one.
       */
      refuseTakenName?: true;
      /**
       * Revalidate a shared-checkout parent's identity/path and lifecycle state inside this
       * registration write. Local task-tree locks cannot fence a different backend's archive
       * or removal, so a side chat must not be registered using a stale parent snapshot.
       */
      requireActiveParent?: { workspaceId: string; workspacePath: string };
      /**
       * Also set this other workspace's runtimeConfig in the same write, so both land or neither
       * does. A Coder fork marks its source as sharing the Coder workspace this way (#5114).
       * Rejects, writing nothing, when that workspace is gone.
       */
      sourceRuntimeConfigUpdate?: {
        workspaceId: string;
        runtimeConfig: WorkspaceMetadata["runtimeConfig"];
      };
      /**
       * A delegated creation's mark and creator link (#4983), written only on a new row in its
       * registration write, as create() writes them.
       */
      delegation?: { creatorWorkspaceId: string } & (
        | { delegatedCreation: NonNullable<Workspace["delegatedCreation"]> }
        | { bornWithoutDelegation: true }
      );
      /**
       * Runs inside the registration write, before the row lands: a throw refuses the
       * registration. A created workspace passes its creator admission (#4928) here, so another
       * backend's cascade archive either sees the row or this write sees its marker.
       */
      admit?: (config: ProjectsConfig) => void;
    } = {}
  ): Promise<void> {
    await this.editConfig((config) => {
      assertRegistrationAdmitted(config, projectPath, options);
      const sourceUpdate = options.sourceRuntimeConfigUpdate;
      if (sourceUpdate != null) {
        const source = [...config.projects.values()]
          .flatMap((p) => p.workspaces)
          .find((w) => w.id === sourceUpdate.workspaceId);
        if (source == null) {
          throw new Error(`Workspace ${sourceUpdate.workspaceId} not found in config`);
        }
        source.runtimeConfig = sourceUpdate.runtimeConfig;
      }

      let project = config.projects.get(projectPath);

      if (!project) {
        project = { workspaces: [] };
        config.projects.set(projectPath, project);
      }

      if (options.refuseTakenName === true) {
        // The caller's plan copy went to plans/<metadata.projectName>/<name>.md: compare that
        // directory, not one derived here, so this check covers the file actually written.
        assert(
          typeof metadata.projectName === "string" && metadata.projectName.length > 0,
          "refuseTakenName needs the projectName of the caller's plan directory"
        );
        if (project.workspaces.some((w) => w.id !== metadata.id && w.name === metadata.name)) {
          throw new WorkspaceNameTakenError(metadata.name);
        }
        const planTarget = {
          projectName: metadata.projectName,
          projectPath: metadata.projectPath,
          runtimeConfig: metadata.runtimeConfig ?? DEFAULT_RUNTIME_CONFIG,
        };
        for (const other of workspacesSharingPlanDirectory(config.projects, planTarget)) {
          if (other.workspace.id !== metadata.id && other.workspace.name === metadata.name) {
            throw new WorkspaceNameTakenError(metadata.name, other.projectPath);
          }
        }
      }

      // Check if workspace already exists (by ID)
      const existingIndex = project.workspaces.findIndex((w) => w.id === metadata.id);

      // Use provided namedWorkspacePath if available (runtime-aware),
      // otherwise fall back to worktree-style path for legacy compatibility
      const projectName = this.getProjectName(projectPath);
      const workspacePath =
        metadata.namedWorkspacePath ?? path.join(this.srcDir, projectName, metadata.name);
      const workspaceEntry: Workspace = {
        path: workspacePath,
        kind: metadata.kind,
        id: metadata.id,
        name: metadata.name,
        title: metadata.title,
        pendingAutoTitle: metadata.pendingAutoTitle,
        forkFamilyBaseName: metadata.forkFamilyBaseName,
        createdAt: metadata.createdAt,
        aiSettingsByAgent: metadata.aiSettingsByAgent,
        runtimeConfig: metadata.runtimeConfig,
        aiSettings: metadata.aiSettings,
        heartbeat: metadata.heartbeat,
        goalDefaults: metadata.goalDefaults,
        // Carried only when the caller's metadata carries it: fork mints a fresh generation
        // (never the source's) and other callers assemble metadata without consent, while a
        // re-add of an existing consented entry does not silently revoke it.
        unrelatedWorkspaceConsent: getValidUnrelatedWorkspaceConsent(
          metadata.unrelatedWorkspaceConsent
        ),
        messagingTag: getValidMessagingTag(metadata.messagingTag),
        agentMessageDispatchMode: getValidAgentMessageDispatchMode(
          metadata.agentMessageDispatchMode
        ),
        parentWorkspaceId: metadata.parentWorkspaceId,
        agentType: metadata.agentType,
        agentId: metadata.agentId,
        tags: metadata.tags,
        workflowTask: metadata.workflowTask,
        taskOutputSchema: metadata.taskOutputSchema,
        bestOf: normalizeWorkspaceBestOf(metadata.bestOf),
        taskStatus: metadata.taskStatus,
        taskPendingGuidance: metadata.taskPendingGuidance,
        taskLaunchError: metadata.taskLaunchError,
        reportedAt: metadata.reportedAt,
        taskModelString: metadata.taskModelString,
        taskThinkingLevel: metadata.taskThinkingLevel,
        taskPrompt: metadata.taskPrompt,
        taskTrunkBranch: metadata.taskTrunkBranch,
        taskIsolation: metadata.taskIsolation,
        sideChatParentWorkspaceId: metadata.sideChatParentWorkspaceId,
        taskDesktopOwnerWorkspaceId: metadata.taskDesktopOwnerWorkspaceId,
        taskSticky: metadata.taskSticky,
        taskExecutionId: metadata.taskExecutionId,
        taskExecutionStatus: metadata.taskExecutionStatus,
        archivedAt: metadata.archivedAt,
        unarchivedAt: metadata.unarchivedAt,
        pinnedAt: metadata.pinnedAt,
        pullRequestUrls: metadata.pullRequestUrls,
        projects: metadata.projects,
        subProjectPath: metadata.subProjectPath,
      };

      if (existingIndex >= 0) {
        // Update existing workspace. Attempt identity is server-owned and not part of
        // WorkspaceMetadata: keep the fresh row's values so a metadata round trip can neither
        // drop them nor restore a stale identity over a later admission's rotation.
        const existing = project.workspaces[existingIndex];
        project.workspaces[existingIndex] = {
          ...workspaceEntry,
          // A stale metadata write must not undo archive or revive a retired CLI binding.
          archivedAt: existing.archivedAt,
          unarchivedAt: existing.unarchivedAt,
          // Written only by updatePullRequests: a stale metadata write must not drop a new link.
          pullRequestUrls: existing.pullRequestUrls,
          workspaceCliGeneration: existing.workspaceCliGeneration,
          taskAttemptId: existing.taskAttemptId,
          taskAttemptUnproven: existing.taskAttemptUnproven,
          // Backend-owned (CREATOR_WORKSPACE_ID_DESCRIPTION): kept from the row, so a metadata
          // round trip can neither drop the link nor name another creator.
          creatorWorkspaceId: existing.creatorWorkspaceId,
          // Written only by removal and unpublished: a round trip must not lift the isolation a
          // moved workspace kept (keepIsolationOfCreatedWorkspaces).
          inheritedMessagingIsolation: existing.inheritedMessagingIsolation,
          // Server-owned, not part of WorkspaceMetadata (see TaskLaunchStart in taskService).
          taskPromptSendId: existing.taskPromptSendId,
          taskCli: existing.taskCli,
          taskAttemptRetiredBy: existing.taskAttemptRetiredBy,
          taskTerminalFailure: existing.taskTerminalFailure,
          taskReservationTombstones: existing.taskReservationTombstones,
          pendingRemoval: existing.pendingRemoval,
          pendingArchive: existing.pendingArchive,
          unrelatedWorkspaceConsentPending: existing.unrelatedWorkspaceConsentPending,
          // Server-owned and unpublished on metadata: a round trip must not drop it,
          // or in-flight tagged sends would read a spurious revocation.
          messagingTagGeneration: existing.messagingTagGeneration,
          delegatedCreation: existing.delegatedCreation,
          // Written only at birth (#5569): kept from the row, never taken from metadata.
          bornWithoutDelegation: existing.bornWithoutDelegation,
          // Monotone and server-owned: kept from the row, never taken from metadata.
          ...keptDelegatedWorkStamp(existing),
          // Server-owned and unpublished on metadata: a round trip must not lift a hard Stop.
          ...keptHardStopStamp(existing),
          // Monotone (#5174): a metadata round trip never un-marks a migrated plan.
          remotePlanMigrated: existing.remotePlanMigrated,
        };
      } else {
        // Add new workspace
        project.workspaces.push({
          ...workspaceEntry,
          // A new workspace has no legacy plan to migrate (#5174).
          remotePlanMigrated: true,
          ...(options.unrelatedWorkspaceConsentPending === true
            ? { unrelatedWorkspaceConsentPending: true as const }
            : {}),
          // The delegation with its birth stamp, in the same write, as create() writes them.
          ...delegatedRegistrationFields(config, options.delegation),
        });
      }

      return config;
    });
  }

  /**
   * Remove a workspace from config.json
   *
   * @param workspaceId ID of the workspace to remove
   * @param options.removalId - the removal's pendingRemoval marker: the row is removed only while
   *   it still carries that marker (throws otherwise), so a removal whose marker another backend
   *   took over cannot deregister the workspace under it.
   */
  /**
   * Deregister a workspace. The workspaces it created move up to its own creator in the same
   * write (relinkCreatedWorkspaces), keeping the messaging isolation they inherited from it
   * (keepIsolationOfCreatedWorkspaces); returns their IDs, whose nesting the caller republishes.
   */
  async removeWorkspace(workspaceId: string, options?: { removalId?: string }): Promise<string[]> {
    let moved: string[] = [];
    await this.editConfig((config) => {
      if (options?.removalId != null) {
        const row = [...config.projects.values()]
          .flatMap((project) => project.workspaces)
          .find((workspace) => workspace.id === workspaceId);
        if (row != null && row.pendingRemoval?.removalId !== options.removalId) {
          throw new Error(`Workspace ${workspaceId} is no longer held by this removal`);
        }
      }
      keepIsolationOfCreatedWorkspaces(config, workspaceId, (id) =>
        this.getLegacyTaskVariantGroup(id)
      );
      keepDelegatedWorkOfCreatedWorkspaces(config, workspaceId);
      moved = relinkCreatedWorkspaces(config.projects, workspaceId);
      let workspaceFound = false;

      for (const [_projectPath, project] of config.projects) {
        const index = project.workspaces.findIndex((w) => w.id === workspaceId);
        if (index !== -1) {
          project.workspaces.splice(index, 1);
          workspaceFound = true;
          // We don't break here in case duplicates exist (though they shouldn't)
        }
      }

      if (!workspaceFound) {
        log.warn(`Workspace ${workspaceId} not found in config during removal`);
      }

      return config;
    });
    return moved;
  }

  /**
   * Update workspace metadata fields (e.g., regenerate missing title/branch)
   * Used to fix incomplete metadata after errors or restarts
   */
  async updateWorkspaceMetadata(
    workspaceId: string,
    updates: Partial<Pick<WorkspaceMetadata, "name" | "runtimeConfig">>
  ): Promise<void> {
    await this.editConfig((config) => {
      for (const [_projectPath, projectConfig] of config.projects) {
        const workspace = projectConfig.workspaces.find((w) => w.id === workspaceId);
        if (workspace) {
          if (updates.name !== undefined) workspace.name = updates.name;
          if (updates.runtimeConfig !== undefined) workspace.runtimeConfig = updates.runtimeConfig;
          return config;
        }
      }
      throw new Error(`Workspace ${workspaceId} not found in config`);
    });
  }
}

export interface ConfigStores {
  config: Config;
  sessionLocator: WorkspaceSessionLocator;
  providersConfigStore: ProvidersConfigStore;
  secretsStore: SecretsStore;
  fileLeaseManager: FileLeaseManager;
}

export function createConfigStores(rootDir?: string): ConfigStores {
  const sessionLocator = new WorkspaceSessionLocator(rootDir);
  const providersConfigStore = new ProvidersConfigStore(sessionLocator.rootDir);
  const secretsStore = new SecretsStore(sessionLocator.rootDir);
  const fileLeaseManager = new FileLeaseManager(sessionLocator.rootDir);
  const config = new Config(sessionLocator.rootDir, providersConfigStore);
  return { config, sessionLocator, providersConfigStore, secretsStore, fileLeaseManager };
}

const defaultStores = createConfigStores();
export const defaultConfig = defaultStores.config;
