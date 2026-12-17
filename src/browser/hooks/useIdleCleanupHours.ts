import { useEffect, useState } from "react";
import { useLiveAPI, type APIClient } from "@/browser/contexts/API";
import { DEFAULT_WORKTREE_CLEANUP_MODE } from "@/common/config/worktreeCleanupMode";
import { getErrorMessage } from "@/common/utils/errors";

type Policy = Awaited<ReturnType<APIClient["projects"]["idleCleanup"]["get"]>>;
type PolicyState =
  | { status: "loading" }
  | { status: "failed"; error: string }
  | { status: "ready"; policy: Policy; error?: string }
  | { status: "saving"; policy: Policy };

async function savePolicy(
  api: APIClient,
  projectPath: string,
  policy: Policy,
  previous: Policy
): Promise<PolicyState> {
  try {
    const result = await api.projects.idleCleanup.set({ projectPath, ...policy });
    if (result.success) return { status: "ready", policy };
    return { status: "ready", policy: previous, error: result.error };
  } catch (error) {
    return { status: "ready", policy: previous, error: getErrorMessage(error) };
  }
}

function policyControls(state: PolicyState, online: boolean, retry: () => void) {
  const policy =
    "policy" in state ? state.policy : { mode: DEFAULT_WORKTREE_CLEANUP_MODE, hours: null };
  return {
    ...policy,
    disabled: !online || state.status !== "ready",
    saving: state.status === "saving",
    error: !online ? "Connect to change cleanup settings." : "error" in state ? state.error : null,
    retry: online && state.status === "failed" ? retry : null,
  };
}

export function useIdleCleanupHours(projectPath: string) {
  const api = useLiveAPI();
  const [state, setState] = useState<PolicyState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    setState({ status: "loading" });
    api.projects.idleCleanup.get({ projectPath }).then(
      (policy) => {
        if (!cancelled) setState({ status: "ready", policy });
      },
      (error: unknown) => {
        if (!cancelled) setState({ status: "failed", error: getErrorMessage(error) });
      }
    );
    return () => {
      cancelled = true;
    };
  }, [api, projectPath, attempt]);

  async function setPolicy(policy: Policy) {
    if (!api || state.status !== "ready") return;
    const saving = { status: "saving" as const, policy };
    setState(saving);
    const next = await savePolicy(api, projectPath, policy, state.policy);
    // A reconnect may already have replaced this write with a fresh read.
    setState((current) => (current === saving ? next : current));
  }

  return {
    ...policyControls(state, api !== null, () => setAttempt((n) => n + 1)),
    setPolicy,
  };
}
