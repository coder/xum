/**
 * Hook to manage the kept-worktree cleanup policy (hours + mode) per project.
 *
 * `hours` is null when the idle trigger is disabled; `mode` picks when the project's
 * `.xum/cleanup` hook runs automatically ("manual" = only the explicit action).
 * Persists to backend project config (where idleCleanupService reads it).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useAPI, type APIClient } from "@/browser/contexts/API";
import {
  DEFAULT_WORKTREE_CLEANUP_MODE,
  type WorktreeCleanupMode,
} from "@/common/config/worktreeCleanupMode";

interface UseIdleCleanupHoursParams {
  /** Project path for backend persistence */
  projectPath: string | null;
}

export interface WorktreeCleanupPolicy {
  hours: number | null;
  mode: WorktreeCleanupMode;
}

export interface UseIdleCleanupHoursResult extends WorktreeCleanupPolicy {
  /** False until this project's saved policy answered (controls stay disabled then). */
  loaded: boolean;
  /** Update the cleanup policy (persists to backend) */
  setPolicy: (hours: number | null, mode: WorktreeCleanupMode) => void;
}

const DEFAULT_POLICY: WorktreeCleanupPolicy = {
  hours: null,
  mode: DEFAULT_WORKTREE_CLEANUP_MODE,
};

// Guards for out-of-order async responses (e.g., rapid toggles or project switches) live in
// refs shared with the persist helper, so a stale save can never clobber a newer value.
interface PolicySaveGuards {
  latestSaveRequestIdRef: { current: number };
  currentProjectPathRef: { current: string | null };
}

function persistCleanupPolicy(
  api: APIClient,
  projectPath: string,
  next: WorktreeCleanupPolicy,
  previous: WorktreeCleanupPolicy,
  setPolicyState: (policy: WorktreeCleanupPolicy) => void,
  guards: PolicySaveGuards
) {
  const requestId = ++guards.latestSaveRequestIdRef.current;

  // Optimistic update; reverted only if this is still the latest update for the current
  // project when the write fails (including rejected IPC calls).
  setPolicyState(next);

  void api.projects.idleCleanup
    .set({ projectPath, hours: next.hours, mode: next.mode })
    .then((result) => {
      if (!result.success) {
        throw new Error(result.error ?? "Failed to set idle cleanup policy");
      }
    })
    .catch(() => {
      if (guards.latestSaveRequestIdRef.current !== requestId) return;
      if (guards.currentProjectPathRef.current !== projectPath) return;
      setPolicyState(previous);
    });
}

/**
 * Hook for the per-project kept-worktree cleanup policy.
 * - null hours means the idle trigger is disabled for that project
 * - Persists to backend so idleCleanupService and the archive path can read it
 *
 * @param params - Object containing project path
 * @returns Policy object with hours, mode, loaded and setter
 */
export function useIdleCleanupHours(params: UseIdleCleanupHoursParams): UseIdleCleanupHoursResult {
  const { projectPath } = params;
  const { api } = useAPI();
  const [policy, setPolicyState] = useState<WorktreeCleanupPolicy>(DEFAULT_POLICY);
  const [loaded, setLoaded] = useState(false);

  const currentProjectPathRef = useRef<string | null>(projectPath);
  currentProjectPathRef.current = projectPath;
  const latestSaveRequestIdRef = useRef(0);
  const guards: PolicySaveGuards = { latestSaveRequestIdRef, currentProjectPathRef };

  // Load the saved policy; the cancelled flag drops answers from a project already switched away.
  useEffect(() => {
    if (!projectPath || !api) return;
    let cancelled = false;
    setLoaded(false);
    void api.projects.idleCleanup
      .get({ projectPath })
      .then((result) => {
        if (cancelled) return;
        setPolicyState({ hours: result.hours, mode: result.mode });
        setLoaded(true);
      })
      .catch(() => {
        // Ignore load errors; leaving state unchanged avoids clobbering newer
        // values when switching projects quickly.
      });
    return () => {
      cancelled = true;
    };
  }, [api, projectPath]);

  const setPolicy = useCallback(
    (hours: number | null, mode: WorktreeCleanupMode) => {
      if (!projectPath || !api) return;
      persistCleanupPolicy(api, projectPath, { hours, mode }, policy, setPolicyState, guards);
    },
    [api, projectPath, policy]
  );

  return { hours: policy.hours, mode: policy.mode, loaded, setPolicy };
}
