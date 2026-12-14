import { EXPERIMENT_IDS, type ExperimentId } from "@/common/constants/experiments";

export interface SlashCommandExperimentSnapshot {
  memory?: boolean;
  memoryConsolidation?: boolean;
}

export function resolveSlashCommandExperimentValue(
  experimentId: ExperimentId,
  snapshot: SlashCommandExperimentSnapshot
): boolean | undefined {
  switch (experimentId) {
    case EXPERIMENT_IDS.MEMORY_CONSOLIDATION:
      // Sub-experiment of MEMORY: the backend rejects consolidation unless
      // BOTH flags are on, so /dream must not surface on the sub-flag alone.
      return snapshot.memoryConsolidation === true && snapshot.memory === true;
    default:
      return undefined;
  }
}
