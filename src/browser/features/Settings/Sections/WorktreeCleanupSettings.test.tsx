import { installDom } from "../../../../../tests/ui/dom";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { APIProvider, type APIClient } from "@/browser/contexts/API";
import * as ProjectContextModule from "@/browser/contexts/ProjectContext";
import * as SelectPrimitiveModule from "@/browser/components/SelectPrimitive/SelectPrimitive";
import { createTestApiClient, type TestApiOverrides } from "@/browser/testUtils";
import type { WorktreeCleanupMode } from "@/common/config/worktreeCleanupMode";
import { restoreModulesAfterSuite } from "../../../../../tests/ui/moduleMocks";
import { WorktreeCleanupSettings } from "./WorktreeCleanupSettings";

// Radix Select renders its options in a portal, which happy-dom does not show: use a native select.
restoreModulesAfterSuite([
  ["@/browser/components/SelectPrimitive/SelectPrimitive", { ...SelectPrimitiveModule }],
]);
void mock.module("@/browser/components/SelectPrimitive/SelectPrimitive", () => ({
  Select: (props: {
    value: string;
    onValueChange: (value: string) => void;
    disabled?: boolean;
    "aria-label"?: string;
    children: React.ReactNode;
  }) => (
    <select
      aria-label={typeof props["aria-label"] === "string" ? props["aria-label"] : undefined}
      value={props.value}
      disabled={props.disabled}
      onChange={(event) => props.onValueChange(event.currentTarget.value)}
    >
      {props.children}
    </select>
  ),
  SelectContent: (props: { children: React.ReactNode }) => <>{props.children}</>,
  SelectItem: (props: { value: string; children: React.ReactNode }) => (
    <option value={props.value}>{props.children}</option>
  ),
  SelectTrigger: (props: { "aria-label"?: string; children: React.ReactNode }) => (
    <>{props.children}</>
  ),
  SelectValue: () => null,
}));

const PHAROS = "/home/user/src/pharos";
const LAB = "/home/user/src/lab";

interface SavedPolicy {
  hours: number | null;
  mode: WorktreeCleanupMode;
}

/** The server's saved policies per project and the saves it receives; it applies each save. */
function createServer(initial: Record<string, SavedPolicy>) {
  const saved = { ...initial };
  let loadError: Error | null = null;
  const set = mock(
    ({
      projectPath,
      hours,
      mode,
    }: {
      projectPath: string;
      hours: number | null;
      mode: WorktreeCleanupMode;
    }) => {
      saved[projectPath] = { hours, mode };
      return Promise.resolve({ success: true as const, data: undefined });
    }
  );
  const get = mock(({ projectPath }: { projectPath: string }) => {
    const failure = loadError;
    loadError = null;
    const policy = saved[projectPath] ?? { hours: null, mode: "manual" as const };
    return failure == null ? Promise.resolve(policy) : Promise.reject(failure);
  });
  const overrides = (): TestApiOverrides<APIClient> => ({
    projects: { idleCleanup: { get, set } },
  });
  const failNextLoad = (error: Error) => {
    loadError = error;
  };
  return { saved, set, get, overrides, failNextLoad };
}

function renderSettings(server: ReturnType<typeof createServer>) {
  const view = render(
    <APIProvider client={createTestApiClient(server.overrides())}>
      <WorktreeCleanupSettings />
    </APIProvider>
  );
  const modeSelect = () =>
    view.getByRole("combobox", { name: "Kept-checkout cleanup trigger" }) as HTMLSelectElement;
  return { ...view, ...server, modeSelect };
}

// happy-dom does not deliver React's synthetic onChange for controlled fields, so call the
// field's React onChange prop directly (same workaround as HeartbeatSection.test.tsx).
function typeInto(field: HTMLInputElement, value: string) {
  const reactPropsKey = Object.keys(field).find((key) => key.startsWith("__reactProps"));
  const reactProps = (
    reactPropsKey ? (field as unknown as Record<string, unknown>)[reactPropsKey] : null
  ) as { onChange?: (event: { target: { value: string } }) => void } | null;
  const onChange = reactProps?.onChange;
  if (!onChange) throw new Error("Expected the field to expose its onChange handler");
  act(() => onChange({ target: { value } }));
}

let userProjects = new Map<string, { workspaces: [] }>();
let restoreDom: (() => void) | undefined;
let projectContextSpy: { mockRestore: () => void } | undefined;
beforeEach(() => {
  restoreDom = installDom();
  userProjects = new Map([
    [PHAROS, { workspaces: [] }],
    [LAB, { workspaces: [] }],
  ]);
  projectContextSpy = spyOn(ProjectContextModule, "useProjectContext").mockImplementation(
    () => ({ userProjects }) as unknown as ProjectContextModule.ProjectContext
  );
});
afterEach(() => {
  cleanup();
  projectContextSpy?.mockRestore();
  restoreDom?.();
});

describe("WorktreeCleanupSettings", () => {
  test("loads the saved policy and switching the trigger persists mode with the saved hours", async () => {
    const view = renderSettings(createServer({ [PHAROS]: { hours: 6, mode: "idle" } }));
    await waitFor(() => expect(view.modeSelect().value).toBe("idle"));
    expect(view.modeSelect().disabled).toBe(false);

    fireEvent.change(view.modeSelect(), { target: { value: "on-archive" } });
    await waitFor(() => expect(view.set).toHaveBeenCalledTimes(1));
    expect(view.set.mock.calls.map(([input]) => input)).toEqual([
      { projectPath: PHAROS, hours: 6, mode: "on-archive" },
    ]);
    expect(view.saved[PHAROS]).toEqual({ hours: 6, mode: "on-archive" });
  });

  test("the hours field saves a committed number only while the trigger is idle", async () => {
    const view = renderSettings(createServer({ [PHAROS]: { hours: null, mode: "idle" } }));
    const hoursField = () =>
      view.getByRole("textbox", { name: "Idle hours before cleanup" }) as HTMLInputElement;
    await waitFor(() => expect(hoursField().disabled).toBe(false));

    for (const invalid of ["0", "721", "1.5"]) {
      typeInto(hoursField(), invalid);
      expect(view.getByRole("alert")).toBeTruthy();
      fireEvent.blur(hoursField());
      expect(view.set).not.toHaveBeenCalled();
    }
    typeInto(hoursField(), "720");
    fireEvent.blur(hoursField());
    await waitFor(() => expect(view.set).toHaveBeenCalledTimes(1));
    expect(view.set.mock.calls.map(([input]) => input)).toEqual([
      { projectPath: PHAROS, hours: 720, mode: "idle" },
    ]);
  });

  test("switching the project reloads that project's policy and saves to it", async () => {
    const view = renderSettings(
      createServer({
        [PHAROS]: { hours: 3, mode: "idle" },
        [LAB]: { hours: null, mode: "manual" },
      })
    );
    await waitFor(() => expect(view.modeSelect().value).toBe("idle"));

    fireEvent.change(view.getByRole("combobox", { name: "Kept-checkout cleanup project" }), {
      target: { value: LAB },
    });
    await waitFor(() => expect(view.modeSelect().value).toBe("manual"));
    expect(view.get).toHaveBeenCalledTimes(2);

    fireEvent.change(view.modeSelect(), { target: { value: "on-archive" } });
    await waitFor(() => expect(view.set).toHaveBeenCalledTimes(1));
    expect(view.set.mock.calls.map(([input]) => input)).toEqual([
      { projectPath: LAB, hours: null, mode: "on-archive" },
    ]);
  });

  test("failed loads leave the trigger disabled but still allow choosing another project", async () => {
    const server = createServer({ [LAB]: { hours: 1, mode: "idle" } });
    server.failNextLoad(new Error("offline"));
    const view = renderSettings(server);
    await waitFor(() => expect(view.getByRole("alert").textContent).toContain("offline"));
    expect(view.modeSelect().disabled).toBe(true);
    const project = view.getByRole("combobox", {
      name: "Kept-checkout cleanup project",
    }) as HTMLSelectElement;
    expect(project.disabled).toBe(false);
    fireEvent.change(project, { target: { value: LAB } });
    await waitFor(() => expect(view.modeSelect().value).toBe("idle"));
    expect(view.queryByRole("alert")).toBeNull();
  });

  test("prevents overlapping writes and reports a rejected save without enabling automatic cleanup", async () => {
    const view = renderSettings(createServer({}));
    await waitFor(() => expect(view.modeSelect().disabled).toBe(false));
    expect(view.modeSelect().value).toBe("manual");
    const save = Promise.withResolvers<{ success: true; data: undefined }>();
    view.set.mockReturnValueOnce(save.promise);
    fireEvent.change(view.modeSelect(), { target: { value: "on-archive" } });
    expect(view.modeSelect().disabled).toBe(true);
    save.reject(new Error("permission denied"));
    await waitFor(() => expect(view.getByRole("alert").textContent).toContain("permission denied"));
    expect(view.modeSelect().value).toBe("manual");
    expect(view.modeSelect().disabled).toBe(false);
  });
});
