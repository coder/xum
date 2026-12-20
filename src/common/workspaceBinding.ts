export const WORKSPACE_BINDINGS_DIR = "workspace-bindings";
export const WORKSPACE_OWNER_LOCK = "owner.lock";

// Every `xum tool` invocation reads this file before it can reach the server.
// Keep the same field list for the writer and the lightweight, Zod-free reader.
const fields = [
  "baseUrl",
  "root",
  "workspaceId",
  "generation",
  "token",
  "instanceId",
  "installationId",
] as const;
export type WorkspaceBinding = Record<(typeof fields)[number], string>;

function isBinding(value: unknown): value is WorkspaceBinding {
  return (
    value != null &&
    typeof value === "object" &&
    fields.every((field) => {
      const item: unknown = Reflect.get(value, field);
      return typeof item === "string" && item.length > 0;
    })
  );
}

export function parseWorkspaceBinding(text: string): WorkspaceBinding {
  const value: unknown = JSON.parse(text);
  if (!isBinding(value)) throw new Error("Malformed workspace binding");
  return value;
}
