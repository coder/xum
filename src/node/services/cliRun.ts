import { ORPCError } from "@orpc/server";
import type { CliRunInput } from "@/common/orpc/schemas/workspaceCli";
import type { WorkspaceMetadata } from "@/common/types/workspace";
import { runtimeModeSupportsSharedTaskWorkspace } from "@/common/types/runtime";
import { AGENT_SPEED_SERVICE_TIERS, parseModelSelection } from "@/common/utils/ai/modelEffortSlug";
import { detectDefaultTrunkBranch } from "@/node/git";
import { getRuntimeType } from "@/node/runtime/initHook";
import { createRuntimeContextForWorkspace } from "@/node/runtime/runtimeHelpers";
import { isProjectTrusted, isWorkspaceProjectTrusted } from "@/node/utils/projectTrust";
import { listAgentDefinitions } from "./agentDefinitions/agentDefinitionsService";
import type { CliServices } from "./cliReceipts";
import { readWorkspaceBranch } from "./taskUtils";

function runModel(input: CliRunInput) {
  if (input.model == null) return undefined;
  const selection = parseModelSelection(input.model);
  if (!selection)
    throw new ORPCError("BAD_REQUEST", {
      message:
        'Invalid model. Expected "provider:model-id", a known alias, or "<model>-<effort>[-fast]".',
    });
  return selection;
}

async function validateAgent(services: CliServices, input: CliRunInput) {
  if (!input.agentId) return;
  const agents = await listAgentDefinitions(
    services,
    input.dir ? { projectPath: input.dir } : { workspaceId: input.parentId }
  );
  // A hidden but runnable role (e.g. explore) need not appear in the UI picker. Internal
  // agents such as the workspace namer are neither selectable nor runnable.
  const agent = agents.find((candidate) => candidate.id === input.agentId);
  if (!agent || !(agent.uiSelectable || agent.subagentRunnable))
    throw new ORPCError("BAD_REQUEST", { message: "Choose an enabled, runnable workspace agent." });
  if (agent.bashOnlyRefusal) throw new ORPCError("BAD_REQUEST", { message: agent.bashOnlyRefusal });
}

interface RunSource {
  dir: string;
  workspace?: WorkspaceMetadata;
}

async function trustedSource(services: CliServices, id: string): Promise<RunSource> {
  const result = await services.aiService.getWorkspaceMetadata(id);
  if (!result.success) throw new ORPCError("NOT_FOUND", { message: result.error });
  const source = result.data;
  if (!isWorkspaceProjectTrusted(services.config, source))
    throw new ORPCError("FORBIDDEN", { message: "Choose a trusted source workspace." });
  if ((source.projects?.length ?? 0) > 1)
    throw new ORPCError("BAD_REQUEST", { message: "Choose a single project with --dir." });
  return { dir: source.projectPath, workspace: source };
}

async function runSource(services: CliServices, input: CliRunInput): Promise<RunSource> {
  if (input.isolation && (!input.parentId || input.dir || input.runtime))
    throw new ORPCError("BAD_REQUEST", {
      message:
        "--isolation needs a source workspace and cannot be combined with --dir or --runtime.",
    });
  if (input.dir) {
    if (!isProjectTrusted(services.config, input.dir))
      throw new ORPCError("FORBIDDEN", { message: "Choose a trusted Xum project with --dir." });
    return { dir: input.dir };
  }
  if (!input.parentId)
    throw new ORPCError("BAD_REQUEST", {
      message: "Choose a project with --dir or a source workspace.",
    });
  return trustedSource(services, input.parentId);
}

// An explicit fork from a Local project needs a worktree, not a second chat writing
// directly in the project directory. A plain Local run preserves the source runtime.
function runRuntime(input: CliRunInput, source?: WorkspaceMetadata) {
  if (input.runtime === "local") return { type: "local" as const };
  if (input.runtime === "worktree") return undefined;
  const inherited = source?.runtimeConfig;
  if (input.isolation === "fork" && inherited?.type === "local") return undefined;
  return inherited;
}

function sharesCheckout(input: CliRunInput, source: WorkspaceMetadata): boolean {
  return (
    input.isolation === "none" &&
    runtimeModeSupportsSharedTaskWorkspace(getRuntimeType(source.runtimeConfig))
  );
}

async function createRunWorkspace(
  services: CliServices,
  input: CliRunInput,
  { dir, workspace: source }: RunSource,
  assertActive: () => void
) {
  const { workspaceService, config } = services;
  const options = { sourceWorkspaceId: input.parentId, defaultUnrelatedConsent: "none" as const };
  if (source?.kind === "scratch") {
    assertActive();
    return workspaceService.createScratch(input.title, undefined, options);
  }
  const runtime = runRuntime(input, source);
  const trunk = await runTrunk(config, dir, source, runtime);
  assertActive();
  if (source && sharesCheckout(input, source)) {
    return workspaceService.createSharedCheckout(source.id, {
      title: input.title ?? "Shared workspace",
      tags: {},
      trunkBranch: trunk ?? source.name,
      defaultUnrelatedConsent: "none",
    });
  }
  return workspaceService.create(
    dir,
    undefined,
    trunk,
    input.title,
    runtime,
    source?.subProjectPath,
    undefined,
    undefined,
    { ...options, awaitMaterialization: true }
  );
}

async function runTrunk(
  config: CliServices["config"],
  dir: string,
  source: WorkspaceMetadata | undefined,
  runtime: WorkspaceMetadata["runtimeConfig"] | undefined
) {
  if (runtime?.type === "local") return undefined;
  if (source && source.runtimeConfig.type !== "local") {
    return readWorkspaceBranch(source.runtimeConfig, source.taskTrunkBranch ?? source.name, () =>
      createRuntimeContextForWorkspace(source)
    );
  }
  const project = config.loadConfigOrDefault().projects.get(dir);
  return detectDefaultTrunkBranch(project?.parentProjectPath ?? dir).catch(() => {
    throw new ORPCError("BAD_REQUEST", {
      message: "No usable Git branch. Choose a checked-out project or use --runtime local.",
    });
  });
}

/** Placement is independent of the authenticated sender. There is no owner handle or report. */
export async function createCliWorkspace(
  services: CliServices,
  input: CliRunInput,
  assertActive: () => void
) {
  const selection = runModel(input);
  const source = await runSource(services, input);
  await validateAgent(services, input);
  const result = await createRunWorkspace(services, input, source, assertActive);
  if (!result.success) throw new ORPCError("BAD_REQUEST", { message: result.error });
  return {
    workspaceId: result.data.metadata.id,
    // As in the task tool, explicit thinking and speed win over the slug's.
    initialSettings: {
      agentId: input.agentId,
      model: selection?.model,
      thinking: input.thinking ?? selection?.thinkingLevel,
      serviceTier:
        input.speed != null ? AGENT_SPEED_SERVICE_TIERS[input.speed] : selection?.serviceTier,
    },
  };
}
