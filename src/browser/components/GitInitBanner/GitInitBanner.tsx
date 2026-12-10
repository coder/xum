import { useCallback, useState } from "react";
import { Check, GitBranch, Loader2 } from "lucide-react";
import { useAPI, useLiveAPI } from "@/browser/contexts/API";
import { useProjectContext } from "@/browser/contexts/ProjectContext";
import { ConfirmationModal } from "@/browser/components/ConfirmationModal/ConfirmationModal";
import { publishProjectTrustChanged } from "@/browser/utils/workspaceMcpMutations";

interface GitInitBannerProps {
  projectPath: string;
  onSuccess: () => void | Promise<void>;
}

/**
 * Runs git init at once in a trusted project, else asks to trust it first: the server refuses
 * git init in an untrusted project (the commit runs the hooks of a repository already in the
 * folder), as it refuses workspace creation, whose trust dialog this mirrors.
 */
function useTrustBeforeGitInit(
  projectPath: string,
  runGitInit: () => Promise<void>,
  onTrustFailed: (message: string) => void
) {
  const liveApi = useLiveAPI();
  const { getProjectConfig, refreshProjects } = useProjectContext();
  const [isConfirming, setIsConfirming] = useState(false);

  // A sub-project inherits its parent's trust, and the server checks the parent.
  const trustOwnerPath = getProjectConfig(projectPath)?.parentProjectPath ?? projectPath;

  const request = () => {
    if (getProjectConfig(trustOwnerPath)?.trusted === true) {
      void runGitInit();
    } else {
      setIsConfirming(true);
    }
  };

  const trustAndRun = async () => {
    try {
      if (!liveApi) throw new Error("API not available");
      await liveApi.projects.setTrust({ projectPath: trustOwnerPath, trusted: true });
    } catch {
      setIsConfirming(false);
      onTrustFailed("Failed to trust project. Please try again.");
      return;
    }
    publishProjectTrustChanged();
    setIsConfirming(false);
    refreshProjects().catch(() => {
      // best-effort: trust was already persisted
    });
    await runGitInit();
  };

  const dialog = isConfirming ? (
    <ConfirmationModal
      isOpen
      title="Trust this project?"
      description="Running git init commits in this folder, which runs its git hooks. Only trust projects from sources you trust."
      warning="Trusting also lets workspaces run .xum/init, .xum/tool_env, .xum/tool_pre, .xum/tool_post, and git hooks."
      confirmLabel="Trust and run git init"
      cancelLabel="Cancel"
      onConfirm={trustAndRun}
      onCancel={() => setIsConfirming(false)}
    />
  ) : null;

  return { request, dialog };
}

/**
 * Banner prompting user to run git init for non-git directories.
 * Shown on the creation screen when the project is not a git repository.
 */
export function GitInitBanner(props: GitInitBannerProps) {
  const { api } = useAPI();
  const [isLoading, setIsLoading] = useState(false);
  const [isSuccess, setIsSuccess] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleGitInit = useCallback(async () => {
    if (!api || isLoading || isSuccess) return;
    setIsLoading(true);
    setError(null);

    try {
      const result = await api.projects.gitInit({ projectPath: props.projectPath });
      if (result.success) {
        setIsSuccess(true);
        // Brief delay to show success message before reloading
        setTimeout(() => {
          void props.onSuccess();
        }, 1500);
      } else {
        setError(result.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to initialize git repository");
    } finally {
      setIsLoading(false);
    }
  }, [api, isLoading, isSuccess, props]);

  const trustGate = useTrustBeforeGitInit(props.projectPath, handleGitInit, setError);

  // Success state
  if (isSuccess) {
    return (
      <div
        className="flex items-center gap-3 rounded-lg border border-green-500/30 bg-green-500/10 px-4 py-3"
        data-testid="git-init-banner"
      >
        <Check className="text-success-text h-5 w-5 shrink-0" />
        <div className="flex flex-1 flex-col gap-0.5">
          <span className="text-success-text text-sm font-medium" data-testid="git-init-success">
            Git repository initialized
          </span>
          <span className="text-muted-foreground text-xs">
            You can now use Worktree and Remote runtimes for isolated workspaces
          </span>
        </div>
      </div>
    );
  }

  return (
    <div
      className="bg-bg-dark border-border-medium flex items-center gap-3 rounded-lg border px-4 py-3"
      data-testid="git-init-banner"
    >
      <GitBranch className="text-muted-foreground h-5 w-5 shrink-0" />
      <div className="flex flex-1 flex-col gap-0.5">
        <span className="text-foreground text-sm font-medium">
          This directory is not a git repository
        </span>
        <span className="text-muted-foreground text-xs">
          Run <code className="bg-bg-dark-hover rounded px-1 font-mono">git init</code> to enable
          Worktree and Remote runtimes
        </span>
        {error && (
          <span className="text-xs text-red-500" data-testid="git-init-error">
            {error}
          </span>
        )}
      </div>
      <button
        type="button"
        onClick={trustGate.request}
        disabled={isLoading}
        className="bg-accent hover:bg-accent-button-hover text-accent-foreground inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50"
        data-testid="git-init-button"
      >
        {isLoading ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" />
            Running...
          </>
        ) : (
          "Run git init"
        )}
      </button>
      {trustGate.dialog}
    </div>
  );
}
