import { InvalidArgumentError } from "commander";
import {
  EXPERIMENT_IDS,
  getExperimentPlatformRestrictionLabel,
  isExperimentSupportedOnPlatform,
  PROMOTED_EXPERIMENT_IDS,
  type ExperimentId,
} from "@/common/constants/experiments";
import { ExperimentsService } from "@/node/services/experimentsService";
import { TelemetryService } from "@/node/services/telemetryService";

/**
 * Experiments `xum run` and `xum workflow` can enable with `-e`. Deliberately
 * absent: MEMORY, because MemoryService derives its storage from the CLI's
 * ephemeral config root, so memories under the user's Xum home would be
 * invisible and new writes deleted on process exit.
 */
const HEADLESS_EXPERIMENT_IDS: readonly ExperimentId[] = [
  EXPERIMENT_IDS.PROGRAMMATIC_TOOL_CALLING,
  EXPERIMENT_IDS.RLM,
  EXPERIMENT_IDS.BASH_ONLY,
];

export function collectHeadlessExperiments(
  value: string,
  previous: ExperimentId[],
  platform: NodeJS.Platform = process.platform
): ExperimentId[] {
  const experimentId = value.trim().toLowerCase();
  if (PROMOTED_EXPERIMENT_IDS.has(experimentId)) {
    return previous;
  }
  const id = HEADLESS_EXPERIMENT_IDS.find((candidate) => candidate === experimentId);
  if (id === undefined) {
    throw new InvalidArgumentError(
      `Unknown or unsupported experiment "${value}". Valid experiments: ${HEADLESS_EXPERIMENT_IDS.join(", ")}`
    );
  }
  // ExperimentsService ignores an override the platform cannot run, so the run would go on
  // without the experiment: refuse it here instead (bash-only on Windows, which has no bridge).
  if (!isExperimentSupportedOnPlatform(id, platform)) {
    const where = getExperimentPlatformRestrictionLabel(id);
    throw new InvalidArgumentError(
      `Experiment "${id}" is unavailable on this platform.${where != null ? ` ${where}.` : ""}`
    );
  }
  return previous.includes(id) ? previous : [...previous, id];
}

/** Experiments for a headless run, persisted on its private temporary root. */
export async function createHeadlessExperimentsService(
  rootDir: string,
  experimentIds: readonly ExperimentId[]
): Promise<ExperimentsService> {
  const service = new ExperimentsService({
    telemetryService: new TelemetryService(rootDir),
    xumHome: rootDir,
  });
  const enabled = new Set(experimentIds);
  // RLM only takes effect under PTC, which Settings expresses by nesting it.
  if (enabled.has(EXPERIMENT_IDS.RLM)) {
    enabled.add(EXPERIMENT_IDS.PROGRAMMATIC_TOOL_CALLING);
  }
  for (const experimentId of enabled) {
    await service.setOverride(experimentId, true);
  }
  return service;
}
