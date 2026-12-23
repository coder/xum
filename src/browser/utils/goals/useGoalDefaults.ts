import { useContext, useEffect, useState } from "react";

import { APIContext } from "@/browser/contexts/API";
import { followConfigValue } from "@/browser/features/Settings/Sections/followConfigValue";
import { loadGoalDefaults } from "@/browser/utils/goals/resolveGoalSetIntent";
import { isAbortError } from "@/browser/utils/isAbortError";
import { DEFAULT_GOAL_DEFAULTS, type GoalDefaults } from "@/constants/goals";

/**
 * React hook for the in-tab "Set goal" / queue forms that need to pre-fill
 * their inputs with the workspace's effective goal defaults (global config
 * + per-workspace override merged). Both live in the config, so the hook
 * re-reads them after every config change, including one another client made.
 * `reload()` lets the "Change defaults" modal prompt a re-read as well.
 *
 * Always returns a value: while the API call is in flight the hook serves
 * the canonical `DEFAULT_GOAL_DEFAULTS` so callers never have to handle a
 * `null` first render. `isLoading` is exposed so callers that want to
 * disable a Submit button until the defaults arrive can do so cleanly.
 */
export interface UseGoalDefaultsResult {
  defaults: GoalDefaults;
  isLoading: boolean;
  reload: () => void;
}

export function useGoalDefaults(workspaceId?: string): UseGoalDefaultsResult {
  // Read APIContext directly rather than via `useAPI()` so the hook
  // tolerates being mounted outside an APIProvider — required by
  // storybook stories that render the GoalTab without provisioning the
  // full app shell. When no provider is present, we serve canonical
  // defaults and skip the fetch.
  const context = useContext(APIContext);
  const api = context?.api ?? null;
  const [defaults, setDefaults] = useState<GoalDefaults>({ ...DEFAULT_GOAL_DEFAULTS });
  const [isLoading, setIsLoading] = useState(true);
  // Bump to force a reload after the user changes defaults via the modal.
  // Avoids exposing a separate imperative "refetch" function to callers —
  // they can hold the returned `reload` and call it freely.
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (!api) return;
    const controller = new AbortController();
    setIsLoading(true);
    // `loadGoalDefaults` falls back to the canonical defaults on a failed read, so only the
    // change stream can fail here (a lost connection, or an API double without it): the last
    // loaded defaults stay shown.
    followConfigValue(
      api,
      controller.signal,
      (client) => loadGoalDefaults(client, workspaceId),
      (next) => {
        setDefaults(next);
        setIsLoading(false);
      }
    ).catch((error: unknown) => {
      if (controller.signal.aborted || isAbortError(error)) return;
      setIsLoading(false);
    });
    return () => controller.abort();
  }, [api, workspaceId, reloadKey]);

  const reload = () => setReloadKey((key) => key + 1);

  return { defaults, isLoading, reload };
}
