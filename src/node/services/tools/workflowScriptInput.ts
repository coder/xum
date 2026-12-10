import type { ToolConfiguration } from "@/common/utils/tools/tools";
import { toolSandboxGate } from "@/node/services/agentSandbox/fileToolSandbox";
import { resolveSkillStorageContext } from "@/node/services/agentSkills/skillStorageContext";
import { toolRuntimeFactory } from "@/node/services/runtimeFactory/nodeRuntimeFactory";
import {
  resolveWorkflowScript,
  type ResolvedWorkflowScript,
} from "@/node/services/workflows/workflowScriptResolver";

/** The script a workflow tool call names, read as this workspace is allowed to run it. */
export async function resolveToolWorkflowScript(
  config: ToolConfiguration,
  args: { script_path?: string | null; script_source?: string | null }
): Promise<ResolvedWorkflowScript> {
  const skillCtx =
    config.xumScope?.type === "project"
      ? resolveSkillStorageContext({
          runtime: config.runtime,
          runtimeFactory: toolRuntimeFactory(config),
          workspacePath: config.cwd,
          xumScope: config.xumScope,
        })
      : null;
  return await resolveWorkflowScript({
    scriptPath: args.script_path,
    scriptSource: args.script_source,
    runtime: config.runtime,
    workspacePath: config.cwd,
    projectTrusted: config.trusted === true,
    ...(skillCtx != null ? { skillStorageContext: skillCtx } : {}),
    runtimeFactory: toolRuntimeFactory(config),
    sandboxGate: toolSandboxGate(config),
  });
}
