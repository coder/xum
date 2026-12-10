import { z } from "zod";
import { isMcpAppResourceUri } from "@/common/utils/mcpApps";
import { MCP_IDENTITY_LIMITS } from "@/common/constants/mcpIdentity";
import { MCP_ICON_LIMITS } from "@/common/constants/mcpIcon";
import { isPngDataUrl } from "@/common/utils/mcp/pngDataUrl";
import { isHttpsOrigin, isHttpsUrlWithoutUserinfo } from "@/common/utils/mcp/httpsUrl";
import { enforceUtf8ByteBudget } from "@/common/utils/mcp/utf8ByteBudget";

/**
 * Per-workspace MCP overrides.
 *
 * Stored per-workspace in <workspace>/.xum/mcp.local.jsonc (workspace-local, intended to be gitignored).
 * Allows workspaces to disable servers or restrict tool allowlists
 * without modifying the project-level .xum/mcp.jsonc.
 */
export const WorkspaceMCPOverridesSchema = z.object({
  /** Server names to explicitly disable for this workspace. */
  disabledServers: z.array(z.string()).optional(),
  /** Server names to explicitly enable for this workspace (overrides project-level disabled). */
  enabledServers: z.array(z.string()).optional(),

  /**
   * Per-server tool allowlist.
   * Key: server name
   * Value: raw MCP tool names (NOT namespaced)
   *
   * If omitted for a server => expose all tools from that server.
   * If present but empty => expose no tools from that server.
   */
  toolAllowlist: z.record(z.string(), z.array(z.string())).optional(),
});

export const MCPTransportSchema = z.enum(["stdio", "http", "sse", "auto"]);

export const MCPHeaderValueSchema = z.union([z.string(), z.object({ secret: z.string() })]);
export const MCPHeadersSchema = z.record(z.string(), MCPHeaderValueSchema);

/** UI-safe Agent Plugin provenance (agent-plugins experiment; read-only entries). */
export const MCPServerPluginProvenanceSchema = z.object({
  pluginName: z.string(),
  serverName: z.string(),
  sourceScope: z.enum(["project", "global"]),
  /** Installation location discriminator, e.g. ".xum/plugins/demo" (same-name plugins can sit in sibling containers). */
  sourceLocation: z.string(),
  componentPolicy: z.object({ registryPath: z.string(), name: z.string() }).optional(),
});

const MCPConfigLayerSchema = z.enum(["global", "project"]);

export const MCPServerInfoSchema = z.discriminatedUnion("transport", [
  z.object({
    transport: z.literal("stdio"),
    command: z.string(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().optional(),
    disabled: z.boolean(),
    toolAllowlist: z.array(z.string()).optional(),
    plugin: MCPServerPluginProvenanceSchema.optional(),
    configLayer: MCPConfigLayerSchema.optional(),
  }),
  z.object({
    transport: z.literal("http"),
    url: z.string(),
    headers: MCPHeadersSchema.optional(),
    disabled: z.boolean(),
    toolAllowlist: z.array(z.string()).optional(),
    plugin: MCPServerPluginProvenanceSchema.optional(),
    configLayer: MCPConfigLayerSchema.optional(),
  }),
  z.object({
    transport: z.literal("sse"),
    url: z.string(),
    headers: MCPHeadersSchema.optional(),
    disabled: z.boolean(),
    toolAllowlist: z.array(z.string()).optional(),
    plugin: MCPServerPluginProvenanceSchema.optional(),
    configLayer: MCPConfigLayerSchema.optional(),
  }),
  z.object({
    transport: z.literal("auto"),
    url: z.string(),
    headers: MCPHeadersSchema.optional(),
    disabled: z.boolean(),
    toolAllowlist: z.array(z.string()).optional(),
    plugin: MCPServerPluginProvenanceSchema.optional(),
    configLayer: MCPConfigLayerSchema.optional(),
  }),
]);

export const MCPPromptDescriptorSchema = z.object({
  commandKey: z.string(),
  /** Identity-derived alias (always hash-suffixed); stable across catalog changes. */
  stableKey: z.string(),
  serverName: z.string(),
  promptName: z.string(),
  description: z.string().optional(),
  arguments: z
    .array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
        required: z.boolean().optional(),
      })
    )
    .optional(),
});

export type MCPPromptDescriptor = z.infer<typeof MCPPromptDescriptorSchema>;

export const MCPServerMapSchema = z.record(z.string(), MCPServerInfoSchema);

export const MCPListParamsSchema = z.object({
  projectPath: z.string().optional(),
  /**
   * Workspace whose Agent Plugins MCP context should apply (agent-plugins
   * experiment): plugin servers are discovered from that workspace's active
   * checkout, and omitted entirely for off-host workspaces. Without a
   * workspaceId, plugin discovery scans under projectPath (project-level
   * flows like Settings).
   */
  workspaceId: z.string().optional(),
});

const MCPAddParamsBaseSchema = z.object({
  name: z.string(),

  // Backward-compatible: if transport omitted, interpret as stdio.
  transport: MCPTransportSchema.optional(),

  command: z.string().optional(),
  url: z.string().optional(),
  headers: MCPHeadersSchema.optional(),
});

type MCPAddParamsLike = z.infer<typeof MCPAddParamsBaseSchema>;

function refineMcpAddParams(input: MCPAddParamsLike, ctx: z.RefinementCtx): void {
  const transport = input.transport ?? "stdio";

  if (transport === "stdio") {
    if (!input.command?.trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "command is required for stdio" });
    }
    return;
  }

  if (!input.url?.trim()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "url is required for http/sse/auto" });
  }
}

/** Global MCP config mutation (no projectPath). */
export const MCPAddGlobalParamsSchema = MCPAddParamsBaseSchema.superRefine(refineMcpAddParams);

/** @deprecated Legacy project-scoped API shape (writes now apply to global config). */
export const MCPAddParamsSchema = MCPAddParamsBaseSchema.extend({
  projectPath: z.string(),
}).superRefine(refineMcpAddParams);

const MCPRemoveParamsBaseSchema = z.object({
  name: z.string(),
});

export const MCPRemoveGlobalParamsSchema = MCPRemoveParamsBaseSchema;

/** @deprecated Legacy project-scoped API shape (writes now apply to global config). */
export const MCPRemoveParamsSchema = MCPRemoveParamsBaseSchema.extend({
  projectPath: z.string(),
});

const MCPSetEnabledParamsBaseSchema = z.object({
  name: z.string(),
  enabled: z.boolean(),
});

export const MCPSetEnabledGlobalParamsSchema = MCPSetEnabledParamsBaseSchema;

/** @deprecated Legacy project-scoped API shape (writes now apply to global config). */
export const MCPSetEnabledParamsSchema = MCPSetEnabledParamsBaseSchema.extend({
  projectPath: z.string(),
});

const MCPSetToolAllowlistParamsBaseSchema = z.object({
  name: z.string(),
  /** Tool names to allow. Empty array = no tools allowed. */
  toolAllowlist: z.array(z.string()),
});

export const MCPSetToolAllowlistGlobalParamsSchema = MCPSetToolAllowlistParamsBaseSchema;

/** @deprecated Legacy project-scoped API shape (writes now apply to global config). */
export const MCPSetToolAllowlistParamsSchema = MCPSetToolAllowlistParamsBaseSchema.extend({
  projectPath: z.string(),
});

/**
 * Unified test params - provide either:
 * - name (to test a configured server), OR
 * - command (to test arbitrary stdio command), OR
 * - url+transport (to test arbitrary http/sse/auto endpoint)
 *
 * For pending-server tests (e.g. add-server form), callers may also provide
 * name+url+transport so the backend can attach stored OAuth credentials.
 */
const MCPTestParamsBaseSchema = z.object({
  name: z.string().optional(),

  transport: MCPTransportSchema.optional(),
  command: z.string().optional(),
  url: z.string().optional(),
  headers: MCPHeadersSchema.optional(),
  /** Workspace whose Agent Plugins MCP context should apply; see MCPListParamsSchema. */
  workspaceId: z.string().optional(),
});

type MCPTestParamsLike = z.infer<typeof MCPTestParamsBaseSchema>;

function refineMcpTestParams(input: MCPTestParamsLike, ctx: z.RefinementCtx): void {
  const hasName = Boolean(input.name?.trim());
  const hasCommand = Boolean(input.command?.trim());
  const hasUrl = Boolean(input.url?.trim());

  if (!hasName && !hasCommand && !hasUrl) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Either name, command, or url is required",
    });
    return;
  }

  if (hasUrl) {
    const transport = input.transport;
    if (transport !== "http" && transport !== "sse" && transport !== "auto") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "transport must be http|sse|auto when testing by url",
      });
    }
  }
}

/** Test endpoint input with optional projectPath (global-only secrets when omitted). */
export const MCPTestGlobalParamsSchema = MCPTestParamsBaseSchema.extend({
  projectPath: z.string().optional(),
}).superRefine(refineMcpTestParams);

/** @deprecated Legacy project-scoped API shape. */
export const MCPTestParamsSchema = MCPTestParamsBaseSchema.extend({
  projectPath: z.string(),
}).superRefine(refineMcpTestParams);

export const BearerChallengeSchema = z.object({
  scope: z.string().optional(),
  resourceMetadataUrl: z.url().optional(),
});

/** Credential-free `https:` URL suitable for display and for opening externally. */
export const HttpsUrlSchema = z
  .string()
  .max(MCP_IDENTITY_LIMITS.websiteUrlMaxChars)
  .refine(isHttpsUrlWithoutUserinfo, { message: "must be an https URL without credentials" });

/** Exactly serialized https origin (`https://host[:port]`), ASCII only. */
export const HttpsOriginSchema = z
  .string()
  .max(MCP_IDENTITY_LIMITS.originMaxBytes)
  .refine(isHttpsOrigin, { message: "must be an https origin" });

/**
 * Server-reported identity (MCP `Implementation`), display-only and never a
 * verified identity: it must not drive namespacing, enablement, trust, or
 * OAuth decisions. Required fields fail the whole value; optional fields that
 * are malformed or over budget are dropped individually via `.catch`.
 * Empty optional strings are dropped too, so `title ?? name` is always a
 * usable display name.
 */
export const MCPServerIdentitySchema = z.object({
  name: z.string().min(1).max(MCP_IDENTITY_LIMITS.nameMaxChars),
  version: z.string().min(1).max(MCP_IDENTITY_LIMITS.versionMaxChars),
  title: z.string().min(1).max(MCP_IDENTITY_LIMITS.titleMaxChars).optional().catch(undefined),
  description: z
    .string()
    .min(1)
    .max(MCP_IDENTITY_LIMITS.descriptionMaxChars)
    .optional()
    .catch(undefined),
  websiteUrl: HttpsUrlSchema.optional().catch(undefined),
});

/**
 * The configured connection an identity was observed on. Deliberately carries
 * no command, args, path, query, headers, or userinfo — those can hold
 * credentials and this value is persisted into chat history.
 */
export const MCPConnectionRefSchema = z.object({
  /** Server key from mcp.jsonc. */
  key: z.string().min(1).max(MCP_IDENTITY_LIMITS.connectionKeyMaxChars),
  /** Actual transport in use (`auto` is resolved before a snapshot is taken). */
  transport: z.enum(["stdio", "http", "sse"]),
  /** http/sse only: origin of the configured URL when it is https. */
  origin: HttpsOriginSchema.optional().catch(undefined),
});

export const MCPIconRefSchema = z.string().regex(/^[a-f0-9]{32}$/);
export const PngDataUrlSchema = z
  .string()
  .max(MCP_ICON_LIMITS.pngDataUrlMaxChars)
  .refine(isPngDataUrl);

/**
 * Per-tool-call identity snapshot authored by the host and frozen on the
 * tool part. `source` records whether the identity came from this result's
 * `_meta` or from the connection handshake. One aggregate byte budget bounds
 * what every MCP tool call persists.
 *
 * Every MCP call carries one, with or without an identity: it is also what marks the part as
 * an MCP call, so the next request replays its result as the in-turn step converted it
 * (prepareMcpReplay).
 */
export const MCPToolCallDisplaySchema = z
  .object({
    connection: MCPConnectionRefSchema,
    /** Absent when neither the result nor the handshake named the server (no badge). */
    identity: MCPServerIdentitySchema.optional().catch(undefined),
    source: z.enum(["response", "connection"]),
    /** Immutable session-local ref, never an icon URL or persisted image bytes. */
    iconRef: MCPIconRefSchema.optional().catch(undefined),
    /**
     * MCP Apps (mcp-apps experiment): the tool declares a ui:// view. The server is
     * `connection.key`; the card offers "Open in Artifacts".
     */
    app: z
      .object({ resourceUri: z.string().refine(isMcpAppResourceUri) })
      .optional()
      .catch(undefined),
  })
  .superRefine(enforceUtf8ByteBudget(MCP_IDENTITY_LIMITS.displaySnapshotMaxBytes));

/**
 * Something in the global mcp.jsonc that Xum could not use (#2060): a JSONC syntax error or an
 * entry that is not a server. Xum skips the broken entry and keeps the valid ones.
 */
export const MCPConfigProblemSchema = z.object({
  /** 1-based position in the file; null when the problem has no position (an unreadable file). */
  line: z.number().int().positive().nullable(),
  column: z.number().int().positive().nullable(),
  /** The server entry Xum skipped; null for a problem outside any entry. */
  server: z.string().nullable(),
  message: z.string(),
});

export const MCPTestResultSchema = z.discriminatedUnion("success", [
  z.object({
    success: z.literal(true),
    tools: z.array(z.string()),
    protocolVersion: z.string().optional(),
    /** Handshake identity; optional so cached results from older builds still parse. */
    serverInfo: MCPServerIdentitySchema.optional().catch(undefined),
    icon: PngDataUrlSchema.optional().catch(undefined),
  }),
  z.object({
    success: z.literal(false),
    error: z.string(),
    oauthChallenge: BearerChallengeSchema.optional(),
  }),
]);

/**
 * OpenAI structured settings (validated by common/utils/mcpSettings before it crosses IPC).
 * These schemas are the one source of the snapshot types: common/utils/mcpSettings derives
 * its types from them, so the IPC schema and the parser cannot drift apart.
 */
export const MCPSettingValueSchema = z.union([z.string(), z.number(), z.boolean()]);
const MCPSettingSchemaBase = z.object({ title: z.string(), description: z.string().optional() });
export const MCPSettingSchemaSchema = z.discriminatedUnion("type", [
  MCPSettingSchemaBase.extend({ type: z.literal("boolean") }),
  // No `pattern`: Xum never runs a server's regex (see parseSchema in mcpSettings).
  MCPSettingSchemaBase.extend({
    type: z.literal("string"),
    enum: z.array(z.string()).optional(),
    minLength: z.number().optional(),
    maxLength: z.number().optional(),
  }),
  MCPSettingSchemaBase.extend({
    type: z.enum(["number", "integer"]),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    multipleOf: z.number().optional(),
  }),
]);
/**
 * What a layout tool item runs, resolved by Xum from the server's tools/list: the settings read
 * names only the tool. The item has no action when the tool cannot run from settings (the
 * server does not list it, or the tool allowlist excludes it).
 */
export const MCPSettingsToolActionSchema = z.object({
  /** The spec's display name: `title`, then `annotations.title`, then `name` (cleaned). */
  title: z.string(),
  /** `annotations.readOnlyHint: true`. Any other tool asks the user before it runs. */
  readOnly: z.boolean(),
  /** An MCP App tool (a `ui://` view): the spec opens it in a modal (openSettingsApp). */
  opensApp: z.boolean(),
});
export const MCPSettingsLayoutItemSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("property"), property: z.string() }),
  z.object({
    kind: z.literal("tool"),
    tool: z.string(),
    description: z.string().optional(),
    /** Resolved by Xum from tools/list (MCPSettingsToolAction); none when it cannot run. */
    action: MCPSettingsToolActionSchema.optional(),
  }),
]);
export const MCPSettingsGroupSchema = z.object({
  title: z.string(),
  items: z.array(MCPSettingsLayoutItemSchema),
});
export const MCPSettingsSnapshotSchema = z.object({
  properties: z.record(z.string(), MCPSettingSchemaSchema),
  values: z.record(z.string(), MCPSettingValueSchema),
  /** Layout groups in order; properties no group lists go last, in "Other settings". */
  layout: z.array(MCPSettingsGroupSchema),
  warnings: z.array(z.string()),
  /** Schema properties dropped (unsupported schema, no valid value, or over a budget); the UI notes them. */
  droppedSettingCount: z.number().int().nonnegative(),
});
/** A snapshot plus its server instance's token (MCPSettingsReadSnapshot). */
export const MCPSettingsReadSnapshotSchema = MCPSettingsSnapshotSchema.extend({
  instanceToken: z.string(),
  /** This read's ID: a tool action names it, and only this read's layout tools may run. */
  readId: z.string(),
});
export const MCPSettingsReadParamsSchema = z.object({
  workspaceId: z.string(),
  serverName: z.string(),
});
/** One call for every server the dialog shows (bulk data in one IPC call). */
export const MCPSettingsReadInputSchema = z.object({
  workspaceId: z.string(),
  // No count limit: the dialog sends every enabled server, and each read has its own timeout.
  serverNames: z.array(z.string()),
  /**
   * Read only servers the workspace already runs; never start or restart one
   * (the workspace MCP dialog reads on open). Otherwise `{ notConnected: true }`.
   */
  ifConnected: z.boolean().optional(),
});
export const MCPSettingsUpdateParamsSchema = MCPSettingsReadParamsSchema.extend({
  /** Changed values only. */
  set: z.record(z.string(), MCPSettingValueSchema),
  /** The read's instanceToken: a replaced or restarted server refuses the update. */
  instanceToken: z.string(),
});
/** A settings layout tool action: the spec calls the tool with `{}`. */
export const MCPSettingsRunToolParamsSchema = MCPSettingsReadParamsSchema.extend({
  toolName: z.string(),
  /** The read's instanceToken: the tool must belong to the server instance the user saw. */
  instanceToken: z.string(),
  /** The read's readId: that read's layout must offer the tool (#6611). */
  readId: z.string(),
  /** The user confirmed the run; required for a tool without `readOnlyHint: true`. */
  confirmed: z.boolean(),
});
/** A settings layout tool action that opens an MCP App: the view to show in a modal. */
export const MCPSettingsOpenAppResultSchema = z.object({
  /** The view record's key (McpAppViewRef.toolCallId). */
  viewKey: z.string().min(1),
  serverName: z.string().min(1),
  /** What the user sees for the server (a plugin server's key is internal). */
  serverLabel: z.string(),
  toolName: z.string().min(1),
  title: z.string(),
  resourceUri: z.string().refine(isMcpAppResourceUri),
});
/** The text parts of the tool result (bounded); `isError` when the tool reported an error. */
export const MCPSettingsRunToolResultSchema = z.object({
  text: z.string(),
  isError: z.boolean(),
});
