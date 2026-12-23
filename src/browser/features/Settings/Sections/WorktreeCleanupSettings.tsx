import { useState } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/browser/components/SelectPrimitive/SelectPrimitive";
import { Input } from "@/browser/components/Input/Input";
import { useProjectContext } from "@/browser/contexts/ProjectContext";
import { useIdleCleanupHours } from "@/browser/hooks/useIdleCleanupHours";
import { getProjectDisplayName, getTopLevelProjectEntries } from "@/common/utils/subProjects";
import {
  MAX_IDLE_CLEANUP_HOURS,
  isWorktreeCleanupMode,
  type WorktreeCleanupMode,
} from "@/common/config/worktreeCleanupMode";
import { SETTING_SELECT_TRIGGER_CLASS, SettingsGroup } from "../Components/SettingsLayout";
import { parseWholeNumberDraft } from "./wholeNumberDraft";

const INVALID_HOURS_MESSAGE = `Enter a whole number of hours from 1 to ${MAX_IDLE_CLEANUP_HOURS}, or leave the field empty to keep the idle trigger off.`;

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
    max: MAX_IDLE_CLEANUP_HOURS,
    empty: null,
    error: INVALID_HOURS_MESSAGE,
  });

  const invalid = "error" in parsed || parsed.value === 0;
  const commit = () => {
    if (invalid) return;
    setDraft(null);
    if (parsed.value === props.saved) return;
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
        aria-invalid={invalid}
        aria-describedby={invalid ? "worktree-cleanup-hours-error" : undefined}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
        className="border-border-medium bg-background-secondary h-9 w-20 text-right"
      />
      <span className="text-content-secondary w-12 text-sm">hours</span>
      {invalid && (
        <div role="alert" id="worktree-cleanup-hours-error" className="text-error w-full text-xs">
          {INVALID_HOURS_MESSAGE}
        </div>
      )}
    </>
  );
}

/** The per-project trigger policy of a kept archived worktree's `.xum/cleanup` hook. */
export function WorktreeCleanupSettings() {
  const { userProjects } = useProjectContext();
  const projects = getTopLevelProjectEntries(userProjects).map(([path, config]) => ({
    path,
    name: getProjectDisplayName(path, config),
  }));
  const [picked, setPicked] = useState<string | null>(null);
  const project = projects.find((candidate) => candidate.path === picked) ?? projects[0];
  if (!project) return null;

  return (
    <ProjectCleanupPolicy
      key={project.path}
      projectPath={project.path}
      projects={projects}
      onPick={setPicked}
    />
  );
}

function ProjectCleanupPolicy(props: {
  projectPath: string;
  projects: Array<{ path: string; name: string }>;
  onPick: (path: string) => void;
}) {
  const { hours, mode, disabled, saving, error, retry, setPolicy } = useIdleCleanupHours(
    props.projectPath
  );
  const description =
    "Manual only by default. The .xum/cleanup hook runs project code in a kept checkout to remove generated files. Enable automatic cleanup only for projects you trust.";

  return (
    <SettingsGroup title="Kept-checkout cleanup" description={description}>
      <div className="flex flex-wrap items-end gap-3 px-4 py-3">
        <div className="min-w-0 flex-auto space-y-1">
          <div className="text-content-primary text-sm">Project</div>
          <Select
            aria-label="Kept-checkout cleanup project"
            value={props.projectPath}
            onValueChange={props.onPick}
            disabled={saving}
          >
            <SelectTrigger
              className={`${SETTING_SELECT_TRIGGER_CLASS} max-w-full [&>span]:truncate`}
              aria-label="Kept-checkout cleanup project"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {props.projects.map((candidate) => (
                <SelectItem key={candidate.path} value={candidate.path}>
                  {candidate.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="min-w-0 space-y-1">
          <div className="text-content-primary text-sm">Run cleanup</div>
          <Select
            aria-label="Kept-checkout cleanup trigger"
            value={mode}
            onValueChange={(value) => {
              if (isWorktreeCleanupMode(value)) void setPolicy({ hours, mode: value });
            }}
            disabled={disabled}
          >
            <SelectTrigger
              className={`${SETTING_SELECT_TRIGGER_CLASS} max-w-full`}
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
          <div className="min-w-0 flex-auto">
            <div className="text-content-primary text-sm">Idle hours before cleanup</div>
            <div className="text-content-secondary mt-0.5 text-xs">
              Enter 1 to {MAX_IDLE_CLEANUP_HOURS} hours. Leave blank for manual cleanup only.
            </div>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <CleanupHoursInput
              saved={hours}
              disabled={disabled}
              onCommit={(nextHours) => void setPolicy({ hours: nextHours, mode })}
            />
          </div>
        </div>
      )}
      {error && (
        <div role="alert" className="text-error px-4 pb-3 text-xs wrap-anywhere">
          {error}
          {retry && (
            <button
              type="button"
              onClick={retry}
              className="focus-visible:ring-accent ml-2 underline focus-visible:ring-1"
            >
              Retry
            </button>
          )}
        </div>
      )}
    </SettingsGroup>
  );
}
