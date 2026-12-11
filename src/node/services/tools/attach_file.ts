import { tool } from "ai";
import assert from "@/common/utils/assert";
import { getErrorMessage } from "@/common/utils/errors";
import { createDisplayOnlyFilePart } from "@/common/utils/attachments/displayOnlyFileParts";
import type { AttachFileToolResult } from "@/common/types/tools";
import { TOOL_DEFINITIONS, attachFileDescription } from "@/common/utils/tools/toolDefinitions";
import type { ToolConfiguration, ToolFactory } from "@/common/utils/tools/tools";
import { fileToolSandboxContext } from "@/node/services/agentSandbox/fileToolSandbox";
import { readAttachFileFromPath } from "@/node/utils/attachments/readAttachmentFromPath";

function formatDisplayOnlyFileLabel(file: { filename?: string; mediaType: string }): string {
  return file.filename != null ? `${file.filename} (${file.mediaType})` : file.mediaType;
}

export const createAttachFileTool: ToolFactory = (config: ToolConfiguration) => {
  return tool({
    // A bash-only chat calls file_read as `xum tool file_read`.
    description: attachFileDescription(config.bashVariant === "bashOnly"),
    inputSchema: TOOL_DEFINITIONS.attach_file.schema,
    execute: async (
      { path, mediaType, filename },
      { abortSignal }
    ): Promise<AttachFileToolResult> => {
      assert(typeof path === "string" && path.trim().length > 0, "attach_file requires a path");

      try {
        const result = await readAttachFileFromPath({
          path,
          mediaType,
          filename,
          cwd: config.cwd,
          runtime: config.runtime,
          abortSignal,
          sandbox: fileToolSandboxContext(config),
          scratchDir: config.xumEnv?.XUM_SCRATCH_DIR,
        });

        if (result.type === "display") {
          const label = formatDisplayOnlyFileLabel(result.file);
          return {
            type: "content",
            value: [
              {
                type: "text",
                text:
                  `[File shown to user: ${label}. ` +
                  // One text in flat and bash-only chats, as their call lists must match: it names
                  // no tool, since bash-only calls file_read as `xum tool file_read`.
                  "Only images, SVG, and PDF can be sent to the model as attachments; this file was shown to the user for preview/download but its contents were NOT sent to you. Read the file with another tool if you need its contents.]",
              },
              createDisplayOnlyFilePart(result.file),
            ],
          };
        }

        const attachment = result.attachment;
        assert(attachment.data.length > 0, "attach_file produced empty attachment data");

        return {
          type: "content",
          value: [
            {
              type: "text",
              text: `[Attachment prepared: ${attachment.filename ?? attachment.mediaType}]`,
            },
            {
              type: "media",
              data: attachment.data,
              mediaType: attachment.mediaType,
              ...(attachment.filename ? { filename: attachment.filename } : {}),
            },
          ],
        };
      } catch (error) {
        return {
          success: false,
          error: getErrorMessage(error),
        };
      }
    },
  });
};
