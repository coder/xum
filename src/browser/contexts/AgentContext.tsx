import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";

import { useAPI } from "@/browser/contexts/API";
import { isConnectionLostError } from "@/browser/contexts/connectionLink";
import { useOptionalWorkspaceMetadata } from "@/browser/contexts/WorkspaceContext";
import type { FrontendWorkspaceMetadata } from "@/common/types/workspace";
import { subscribeAgentPluginsMutated } from "@/browser/utils/agentPluginMutations";
import { CUSTOM_EVENTS, createCustomEvent } from "@/common/constants/events";
import { matchesKeybind, KEYBINDS, paneHandlesKeyEvent } from "@/browser/utils/ui/keybinds";
import { useChatPaneScope } from "@/browser/contexts/ChatPaneScopeContext";
import { getProjectScopeId, GLOBAL_SCOPE_ID } from "@/common/constants/storage";
import { useUserPreferences } from "@/browser/stores/AppConfigStore";
import {
  readScopedAiDefault,
  useScopedAiDefault,
  writeScopedAiDefault,
} from "@/browser/utils/scopedAiDefaults";
import { setAgentBases } from "@/browser/utils/aiSelectionIntent";
import type { AgentDefinitionDescriptor } from "@/common/types/agentDefinition";
import { sortAgentsStable } from "@/browser/utils/agents";
import { normalizeAgentId, resolveRemovedBuiltinAgentId } from "@/common/utils/agentIds";
import { WORKSPACE_DEFAULTS } from "@/constants/workspaceDefaults";
import { useExperimentValue } from "@/browser/hooks/useExperiments";
import { EXPERIMENT_IDS } from "@/common/constants/experiments";

/** A bash-only chat's picker shows the agents it cannot run disabled; the cycle skips them. */
function isSelectableHere(agent: AgentDefinitionDescriptor): boolean {
  return agent.uiSelectable && agent.bashOnlyRefusal == null;
}

export interface AgentContextValue {
  agentId: string;
  setAgentId: Dispatch<SetStateAction<string>>;
  /** The current agent's descriptor, or undefined if agents haven't loaded yet */
  currentAgent: AgentDefinitionDescriptor | undefined;
  agents: AgentDefinitionDescriptor[];
  loaded: boolean;
  loadFailed: boolean;
  /** Reload agent definitions from the backend */
  refresh: () => Promise<void>;
  /** True while a refresh is in progress */
  refreshing: boolean;
  /** True when workspace metadata locks agent selection changes. */
  isAgentSelectionLocked?: boolean;
}

const AgentContext = createContext<AgentContextValue | undefined>(undefined);

type AgentProviderProps =
  | { value: AgentContextValue; children: ReactNode }
  | {
      workspaceId?: string;
      projectPath?: string;
      /** Overrides the choice scope (a creation draft's scope; projectPath still lists agents). */
      scopeId?: string;
      /**
       * For hosts without WorkspaceProvider (the VS Code webview, #4738): the workspace's persisted
       * agent identity, so the sub-agent lock still applies. Ignored when metadata is available.
       */
      workspaceMetaFallback?: Pick<FrontendWorkspaceMetadata, "parentWorkspaceId" | "agentId">;
      children: ReactNode;
    };

function getScopeId(workspaceId: string | undefined, projectPath: string | undefined): string {
  return workspaceId ?? (projectPath ? getProjectScopeId(projectPath) : GLOBAL_SCOPE_ID);
}

function coerceAgentId(value: unknown): string {
  return normalizeAgentId(value, WORKSPACE_DEFAULTS.agentId);
}

export function AgentProvider(props: AgentProviderProps) {
  if ("value" in props) {
    return <AgentContext.Provider value={props.value}>{props.children}</AgentContext.Provider>;
  }

  return <AgentProviderWithState {...props} />;
}

function AgentProviderWithState(props: {
  workspaceId?: string;
  projectPath?: string;
  scopeId?: string;
  workspaceMetaFallback?: Pick<FrontendWorkspaceMetadata, "parentWorkspaceId" | "agentId">;
  children: ReactNode;
}) {
  const { api } = useAPI();
  // The VS Code webview mounts no WorkspaceProvider (#4711). Without metadata the workspace is
  // treated like one with no metadata entry: agent selection stays unlocked. The desktop app always
  // mounts AgentProvider inside WorkspaceProvider, so its sub-agent lock is unchanged.
  const workspaceMetadata = useOptionalWorkspaceMetadata()?.workspaceMetadata;
  const currentMeta = props.workspaceId
    ? workspaceMetadata
      ? workspaceMetadata.get(props.workspaceId)
      : props.workspaceMetaFallback
    : undefined;

  const scopeId = props.scopeId ?? getScopeId(props.workspaceId, props.projectPath);
  const isProjectScope = !props.workspaceId && Boolean(props.projectPath);

  const globalDefaultAgentId =
    useUserPreferences((preferences) => preferences.ai?.globalDefaults?.agentId) ??
    WORKSPACE_DEFAULTS.agentId;

  const scopedAgentId =
    useScopedAiDefault(scopeId, "agentId") ?? (isProjectScope ? null : WORKSPACE_DEFAULTS.agentId);
  const explicitScopedAgentId =
    typeof scopedAgentId === "string" && scopedAgentId.trim().length > 0 ? scopedAgentId : null;

  const setAgentId: Dispatch<SetStateAction<string>> = useCallback(
    (value) => {
      const prev = readScopedAiDefault(scopeId, "agentId");
      const explicitPrevAgentId =
        typeof prev === "string" && prev.trim().length > 0 ? prev : globalDefaultAgentId;
      const previousAgentId = coerceAgentId(isProjectScope ? explicitPrevAgentId : prev);
      const next = typeof value === "function" ? value(previousAgentId) : value;
      writeScopedAiDefault(scopeId, "agentId", coerceAgentId(next));
    },
    [globalDefaultAgentId, isProjectScope, scopeId]
  );

  const [agents, setAgents] = useState<AgentDefinitionDescriptor[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const [refreshing, setRefreshing] = useState(false);

  const fetchParamsRef = useRef({
    projectPath: props.projectPath,
    workspaceId: props.workspaceId,
    generation: 0,
  });

  const fetchAgents = useCallback(
    async (
      projectPath: string | undefined,
      workspaceId: string | undefined,
      agentScopeId: string
    ) => {
      // Each fetch takes the next generation, and only the latest one commits. Two fetches of the
      // same scope can overlap (a plugin-mutation refresh during the initial load, #6629), and an
      // older answer must not replace a newer one.
      const generation = fetchParamsRef.current.generation + 1;
      fetchParamsRef.current = { projectPath, workspaceId, generation };

      if (!api || (!projectPath && !workspaceId)) {
        if (isMountedRef.current) {
          // No setAgents([]): offline, keep the agents shown for this scope, the reconnect
          // reloads them. A scope change (also to no scope) already cleared them in the load
          // effect below.
          setLoaded(true);
          setLoadFailed(false);
        }
        return;
      }

      try {
        const result = await api.agents.list({ projectPath, workspaceId });
        if (fetchParamsRef.current.generation === generation && isMountedRef.current) {
          setAgents(result);
          setAgentBases(agentScopeId, result);
          setLoadFailed(false);
          setLoaded(true);
        }
      } catch (error) {
        // A lost connection (or the reconnect that replaced the client) is no load failure.
        if (isConnectionLostError(error)) return;
        if (fetchParamsRef.current.generation === generation && isMountedRef.current) {
          setAgents([]);
          setAgentBases(agentScopeId, []);
          setLoadFailed(true);
          setLoaded(true);
        }
      }
    },
    [api]
  );

  // Bash-only changes which agents a root chat can run (bashOnlyRefusal): a toggle reloads them.
  const bashOnlyExperiment = useExperimentValue(EXPERIMENT_IDS.BASH_ONLY);

  // The scope whose agents are shown. Only a new scope clears them: a new client (reconnect)
  // reloads the same scope behind the shown agents.
  const shownScopeRef = useRef<string | null>(null);
  useEffect(() => {
    const scope = JSON.stringify([props.projectPath, props.workspaceId]);
    if (shownScopeRef.current !== scope) {
      shownScopeRef.current = scope;
      setAgents([]);
      setLoaded(false);
      setLoadFailed(false);
    }
    void fetchAgents(props.projectPath, props.workspaceId, scopeId);
  }, [fetchAgents, props.projectPath, props.workspaceId, scopeId, bashOnlyExperiment]);

  const refresh = useCallback(async () => {
    if (!props.projectPath && !props.workspaceId) return;
    if (!isMountedRef.current) return;

    setRefreshing(true);
    try {
      await fetchAgents(props.projectPath, props.workspaceId, scopeId);
    } finally {
      if (isMountedRef.current) {
        setRefreshing(false);
      }
    }
  }, [fetchAgents, props.projectPath, props.workspaceId, scopeId]);

  // Project-scoped providers should inherit the global default agent until a
  // project-scoped preference is explicitly set. Child/subagent workspaces keep
  // the backend-assigned agent so local persisted overrides cannot drift.
  const isCurrentAgentLocked = currentMeta?.parentWorkspaceId != null;

  // For locked workspaces, use the backend-assigned agent — persisted localStorage
  // may contain a stale selection from before locking, and the picker is disabled
  // so there's no in-UI recovery path.
  const normalizedAgentId =
    isCurrentAgentLocked && currentMeta?.agentId
      ? currentMeta.agentId
      : coerceAgentId(
          isProjectScope ? (explicitScopedAgentId ?? globalDefaultAgentId) : scopedAgentId
        );
  const canResolveRemovedBuiltinAgentId = loaded && !loadFailed;
  const effectiveAgentId = canResolveRemovedBuiltinAgentId
    ? resolveRemovedBuiltinAgentId(
        normalizedAgentId,
        agents.map((agent) => agent.id),
        WORKSPACE_DEFAULTS.agentId
      )
    : normalizedAgentId;
  const currentAgent = loaded ? agents.find((a) => a.id === effectiveAgentId) : undefined;

  useEffect(() => {
    if (
      !canResolveRemovedBuiltinAgentId ||
      effectiveAgentId === normalizedAgentId ||
      isProjectScope
    ) {
      return;
    }

    writeScopedAiDefault(scopeId, "agentId", effectiveAgentId);
  }, [
    canResolveRemovedBuiltinAgentId,
    effectiveAgentId,
    isProjectScope,
    normalizedAgentId,
    scopeId,
  ]);

  const selectableAgents = useMemo(
    () => sortAgentsStable(agents.filter(isSelectableHere)),
    [agents]
  );

  const cycleToNextAgent = useCallback(() => {
    if (isCurrentAgentLocked) {
      return;
    }

    const activeAgentId = effectiveAgentId;
    if (selectableAgents.length === 0) return;

    if (selectableAgents.length < 2) return;

    const currentIndex = selectableAgents.findIndex((a) => a.id === activeAgentId);
    const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % selectableAgents.length;
    const nextAgent = selectableAgents[nextIndex];
    if (nextAgent) {
      setAgentId(nextAgent.id);
    }
  }, [effectiveAgentId, isCurrentAgentLocked, selectableAgents, setAgentId]);

  // The main chat and the /side chat tab each mount an AgentProvider; only the pane that owns the
  // focused element reacts, so one keystroke never cycles both chats' agents. The picker this opens
  // is routed by focus too (see AgentModePicker's OPEN_AGENT_PICKER listener).
  const paneScope = useChatPaneScope();
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!paneHandlesKeyEvent(paneScope, e.target)) return;
      if (matchesKeybind(e, KEYBINDS.TOGGLE_AGENT)) {
        e.preventDefault();
        if (!isCurrentAgentLocked) {
          window.dispatchEvent(createCustomEvent(CUSTOM_EVENTS.OPEN_AGENT_PICKER));
        }
        return;
      }

      if (matchesKeybind(e, KEYBINDS.CYCLE_AGENT)) {
        e.preventDefault();
        cycleToNextAgent();
        return;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [cycleToNextAgent, isCurrentAgentLocked, paneScope]);

  useEffect(() => {
    const handleRefreshRequested = () => {
      void refresh();
    };

    window.addEventListener(CUSTOM_EVENTS.AGENTS_REFRESH_REQUESTED, handleRefreshRequested);
    // A plugin install, update or component review changes which plugin agents load (#6629).
    const unsubscribe = subscribeAgentPluginsMutated(handleRefreshRequested);
    return () => {
      window.removeEventListener(CUSTOM_EVENTS.AGENTS_REFRESH_REQUESTED, handleRefreshRequested);
      unsubscribe();
    };
  }, [refresh]);

  const agentContextValue = useMemo(
    () => ({
      agentId: effectiveAgentId,
      setAgentId,
      currentAgent,
      agents,
      loaded,
      loadFailed,
      refresh,
      refreshing,
      isAgentSelectionLocked: isCurrentAgentLocked,
    }),
    [
      effectiveAgentId,
      setAgentId,
      currentAgent,
      agents,
      loaded,
      loadFailed,
      refresh,
      refreshing,
      isCurrentAgentLocked,
    ]
  );

  return <AgentContext.Provider value={agentContextValue}>{props.children}</AgentContext.Provider>;
}

export function useOptionalAgent(): AgentContextValue | undefined {
  return useContext(AgentContext);
}

export function useAgent(): AgentContextValue {
  const ctx = useContext(AgentContext);
  if (!ctx) {
    throw new Error("useAgent must be used within an AgentProvider");
  }
  return ctx;
}
