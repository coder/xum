/**
 * VS Code webview ↔ extension host message protocol.
 *
 * - Webview → extension: {@link WebviewToExtensionMessage} (includes oRPC call/cancel messages)
 * - Extension → webview: {@link ExtensionToWebviewMessage} (includes oRPC responses + chat updates)
 */

import type { WorkspaceChatMessage } from "xum/common/orpc/types";
import type { FrontendWorkspaceMetadata } from "xum/common/types/workspace";

export type UiWorkspaceRuntimeType = "local" | "worktree" | "ssh";

/**
 * The workspace's persisted agent and AI settings: exactly the fields the webview needs to resolve
 * its composer (setWorkspaceAiMetadata) and apply the sub-agent agent lock (#4738).
 * Deliberately narrow: no paths, prompts, runtime settings or other metadata.
 */
export type UiWorkspaceAiState = Pick<
  FrontendWorkspaceMetadata,
  "agentId" | "agentType" | "parentWorkspaceId" | "aiSettings" | "aiSettingsByAgent"
>;

/**
 * Task fields the sub-agent tasks strip reads (#5109); sent for every workspace another one
 * created (sub-agents and task(kind: "workspace") targets), whose creator nests it in the strip.
 */
export type UiWorkspaceTaskState = Pick<
  FrontendWorkspaceMetadata,
  | "title"
  | "creatorWorkspaceId"
  | "taskStatus"
  | "taskExecutionStatus"
  | "workflowTask"
  | "reportedAt"
  | "archivedAt"
>;

/** One workspace's slice of workspace.activity for the dock (#4971, #5109). */
export interface UiWorkspaceActivity {
  activeBashMonitorCount: number;
  /** Bash-only background jobs whose exit wakes the workspace (WorkspaceActivitySnapshot). */
  activeBashExitWakeCount: number;
  streaming: boolean;
  activeWorkflowRunIds: string[];
}

export interface UiWorkspace {
  id: string;

  // Split fields so the webview can render without parsing a formatted label.
  projectName: string;
  workspaceName: string;
  projectPath: string;

  streaming: boolean;
  runtimeType: UiWorkspaceRuntimeType;
  sshHost?: string | undefined;

  createdAt: string;
  unarchivedAt?: string | undefined;

  /** Absent means the settings are unknown: the webview then never persists AI settings (#4755). */
  ai?: UiWorkspaceAiState;
  task?: UiWorkspaceTaskState;
}

export interface UiConnectionStatus {
  mode: "api" | "file";
  baseUrl?: string;
  error?: string;
}

export interface OrpcCall {
  type: "orpcCall";
  requestId: string;
  path: string[];
  input: unknown;
  lastEventId?: string | undefined;
}

export interface OrpcCancel {
  type: "orpcCancel";
  requestId: string;
}

export interface OrpcStreamCancel {
  type: "orpcStreamCancel";
  streamId: string;
}

export type OrpcResponse =
  | {
      type: "orpcResponse";
      requestId: string;
      ok: true;
      kind: "value";
      value: unknown;
    }
  | {
      type: "orpcResponse";
      requestId: string;
      ok: true;
      kind: "stream";
      streamId: string;
    }
  | {
      type: "orpcResponse";
      requestId: string;
      ok: false;
      error: string;
    };

export interface OrpcStreamData {
  type: "orpcStreamData";
  streamId: string;
  value: unknown;
}

export interface OrpcStreamEnd {
  type: "orpcStreamEnd";
  streamId: string;
}

export interface OrpcStreamError {
  type: "orpcStreamError";
  streamId: string;
  error: string;
}

export type WebviewToExtensionMessage =
  | { type: "ready" }
  | { type: "refreshWorkspaces" }
  | { type: "selectWorkspace"; workspaceId: string | null }
  | { type: "openWorkspace"; workspaceId: string }
  | { type: "configureConnection" }
  | { type: "debugLog"; message: string; data?: unknown }
  | { type: "copyDebugLog"; text: string }
  | OrpcCall
  | OrpcCancel
  | OrpcStreamCancel;

export type ExtensionToWebviewMessage =
  | { type: "connectionStatus"; status: UiConnectionStatus }
  | { type: "workspaces"; workspaces: UiWorkspace[] }
  | { type: "setSelectedWorkspace"; workspaceId: string | null }
  | { type: "chatReset"; workspaceId: string }
  | { type: "chatEvent"; workspaceId: string; event: WorkspaceChatMessage }
  // Activity of the selected workspace and its descendants, from workspace.activity (#4971,
  // #5109). A workspace the backend has not reported yet is absent.
  | { type: "workspaceActivity"; workspaceId: string; activity: Record<string, UiWorkspaceActivity> }
  | { type: "uiNotice"; level: "info" | "error"; message: string }
  | { type: "debugProbe"; attempt: number; sentAtMs: number }
  | OrpcResponse
  | OrpcStreamData
  | OrpcStreamEnd
  | OrpcStreamError;
