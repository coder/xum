import { useState } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/browser/components/SelectPrimitive/SelectPrimitive";
import { Input } from "@/browser/components/Input/Input";
import { useLiveAPI } from "@/browser/contexts/API";
import { useProjectContext } from "@/browser/contexts/ProjectContext";
import { useIdleCleanupHours } from "@/browser/hooks/useIdleCleanupHours";
import { getProjectDisplayName, getTopLevelProjectEntries } from "@/common/utils/subProjects";
import type { WorktreeCleanupMode } from "@/common/config/worktreeCleanupMode";
import { SETTING_SELECT_TRIGGER_CLASS, SettingsGroup } from "../Components/SettingsLayout";
import { parseWholeNumberDraft } from "./wholeNumberDraft";

const WORKTREE_CLEANUP_HOURS_MAX = 24 * 30;
const INVALID_HOURS_MESSAGE = `Enter a whole number of hours up to ${WORKTREE_CLEANUP_HOURS_MAX}, or leave the field empty to keep the idle trigger off.`;

const WORKTREE_CLEANUP_MODE_OPTIONS: Array<{
  value: WorktreeCleanupMode;
  label: string;
}> = [
  { value: "manual", label: "Manual only" },
  { value: "on-archive", label: "When archiving" },
  { value: "idle", label: "After idle hours" },
];

function formatHours(hours: number | null): string {
  return hours == null ? "" : String(hours);
}

/** Hours of idle time before the sweep; commits on blur or Enter, like the other numeric fields. */
function CleanupHoursInput(props: {
  saved: number | null;
  disabled: boolean;
  onCommit: (hours: number | null) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? formatHours(props.saved);
  const parsed = parseWholeNumberDraft(text, {
    max: WORKTREE_CLEANUP_HOURS_MAX,
    empty: null,
    error: INVALID_HOURS_MESSAGE,
  });

  const commit = () => {
    setDraft(null);
    if ("error" in parsed || parsed.value === props.saved) return;
    props.onCommit(parsed.value);
  };

  return (
    <>
      <Input
        id="worktree-cleanup-hours"
        type="text"
        inputMode="numeric"
        placeholder="Off"
        value={text}
        disabled={props.disabled}
        aria-label="Idle hours before cleanup"
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
        className="border-border-medium bg-background-secondary h-9 w-20 text-right"
      />
      <span className="text-content-secondary w-12 text-sm">hours</span>
      {"error" in parsed && (
        <div role="alert" className="text-error w-full text-xs">
          {parsed.error}
        </div>
      )}
    </>
  );
}

/** The per-project trigger policy of a kept archived worktree's `.xum/cleanup` hook. */
export function WorktreeCleanupSettings() {
  const offline = useLiveAPI() == null;
  const { userProjects } = useProjectContext();
  const projects = getTopLevelProjectEntries(userProjects).map(([path, config]) => ({
    path,
    name: getProjectDisplayName(path, config),
  }));
  const [picked, setPicked] = useState<string | null>(null);
  const project = projects.find((candidate) => candidate.path === picked) ?? projects[0];
  const { hours, mode, loaded, setPolicy } = useIdleCleanupHours({
    projectPath: project?.path ?? null,
  });
  if (project === undefined) return null;

  const disabled = offline || !loaded;
  const description =
    "Runs the project's .xum/cleanup hook on archived kept worktrees to remove its declared generated outputs. The hook executes project code, so only enable it for projects you trust.";

  return (
    <SettingsGroup title="Kept-checkout cleanup" description={description}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3">
        <div className="min-w-48 flex-1">
          <div className="text-content-primary text-sm">Project</div>
          <div className="text-content-secondary mt-0.5 text-xs">
            The policy applies to this project's archived kept worktrees.
          </div>
        </div>
        <div className="flex max-w-full min-w-0 shrink-0 items-center gap-2">
          <Select
            aria-label="Kept-checkout cleanup project"
            value={project.path}
            onValueChange={setPicked}
            disabled={disabled}
          >
            <SelectTrigger
              className={SETTING_SELECT_TRIGGER_CLASS}
              aria-label="Kept-checkout cleanup project"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {projects.map((candidate) => (
                <SelectItem key={candidate.path} value={candidate.path}>
                  {candidate.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            aria-label="Kept-checkout cleanup trigger"
            value={mode}
            onValueChange={(value) => setPolicy(hours, value as WorktreeCleanupMode)}
            disabled={disabled}
          >
            <SelectTrigger
              className={SETTING_SELECT_TRIGGER_CLASS}
              aria-label="Kept-checkout cleanup trigger"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {WORKTREE_CLEANUP_MODE_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      {mode === "idle" && (
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t px-4 py-3">
          <div className="min-w-48 flex-1">
            <div className="text-content-primary text-sm">Idle hours before the sweep</div>
            <div className="text-content-secondary mt-0.5 text-xs">
              Empty keeps the idle trigger off; the checkout then only cleans on archive or from the
              archived-rows action.
            </div>
          </div>
          <div className="flex max-w-full min-w-0 shrink-0 items-center gap-2">
            <CleanupHoursInput
              saved={hours}
              disabled={disabled}
              onCommit={(nextHours) => setPolicy(nextHours, mode)}
            />
          </div>
        </div>
      )}
    </SettingsGroup>
  );
}
