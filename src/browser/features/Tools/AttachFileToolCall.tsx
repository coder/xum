import type React from "react";
import { isToolContentResult } from "@/common/utils/tools/toolContentResult";
import {
  isDisplayOnlyFilePart,
  type DisplayOnlyFilePart,
} from "@/common/utils/attachments/displayOnlyFileParts";
import { DisplayOnlyFile, MediaAttachmentDownloadCard } from "./Shared/AttachmentCards";
import {
  ToolContainer,
  ToolHeader,
  ExpandIcon,
  ToolIcon,
  ToolName,
  StatusIndicator,
  ToolDetails,
  DetailSection,
  DetailLabel,
  DetailContent,
  LoadingDots,
} from "./Shared/ToolPrimitives";
import { useToolExpansion, getStatusDisplay, type ToolStatus } from "./Shared/toolUtils";
import { JsonHighlight } from "./Shared/HighlightedCode";
import { redactToolResultAttachmentsForDisplay } from "./Shared/toolResultDisplay";
import { DISPLAY_DATA_STUB, MEDIA_DATA_STUB } from "@/common/utils/attachments/toolAttachmentParts";
import {
  ToolResultImages,
  extractImagesFromToolResult,
  sanitizeImageData,
} from "./Shared/ToolResultImages";

interface AttachFileToolCallProps {
  toolName: string;
  args?: unknown;
  result?: unknown;
  status?: ToolStatus;
}

function extractDisplayFilesFromToolResult(result: unknown): DisplayOnlyFilePart[] {
  if (!isToolContentResult(result)) {
    return [];
  }

  return result.value.filter(isDisplayOnlyFilePart);
}

/**
 * Nested-in-carrier results hold stub markers instead of bytes: the parent
 * code_execution card renders the real attachment from its carrier, so a
 * stub card here would duplicate it as a broken preview/download. Budget-
 * exceeded stubs are NOT carried and must stay visible as evidence.
 */
function isCarriedStubData(data: string): boolean {
  return data === MEDIA_DATA_STUB || data === DISPLAY_DATA_STUB;
}

/** What an attach_file result shows the user: images, download cards and display-only files. */
function attachedFilesOf(result: unknown) {
  const displayFiles = extractDisplayFilesFromToolResult(result).filter(
    (file) => !isCarriedStubData(file.data)
  );
  const images = extractImagesFromToolResult(result).filter(
    (image) => !isCarriedStubData(image.data)
  );
  // Media attachments the image gallery refuses to render (PDF, SVG) would
  // otherwise be invisible in the tool card; surface them as download cards.
  const downloadOnlyMedia = images.filter(
    (image) => sanitizeImageData(image.mediaType, image.data) === null
  );
  return { displayFiles, hasImages: images.length > 0, downloadOnlyMedia };
}

/**
 * The files an attach_file result shows the user. A bash card renders them for the
 * `xum tool attach_file` calls it made (bash-only), which get no card of their own.
 */
export function AttachedFiles(props: { result: unknown }) {
  const { displayFiles, hasImages, downloadOnlyMedia } = attachedFilesOf(props.result);
  return (
    <>
      {hasImages && <ToolResultImages result={props.result} />}
      {downloadOnlyMedia.length > 0 && (
        <div className="space-y-2">
          {downloadOnlyMedia.map((media, index) => (
            <MediaAttachmentDownloadCard
              key={`${media.filename ?? media.mediaType}-${index}`}
              media={media}
            />
          ))}
        </div>
      )}
      {displayFiles.length > 0 && (
        <div className="space-y-2">
          {displayFiles.map((file, index) => (
            <DisplayOnlyFile key={`${file.filename ?? file.mediaType}-${index}`} file={file} />
          ))}
        </div>
      )}
    </>
  );
}

export const AttachFileToolCall: React.FC<AttachFileToolCallProps> = (props) => {
  const { expanded, toggleExpanded } = useToolExpansion();
  const { displayFiles, hasImages } = attachedFilesOf(props.result);
  const hasDetails = props.args !== undefined || props.result !== undefined;
  const shouldShowDetails = expanded || hasImages || displayFiles.length > 0;

  return (
    <ToolContainer expanded={shouldShowDetails}>
      <ToolHeader onClick={() => hasDetails && toggleExpanded()}>
        {hasDetails && <ExpandIcon expanded={expanded}>▶</ExpandIcon>}
        <ToolIcon toolName={props.toolName} />
        <ToolName>{props.toolName}</ToolName>
        <StatusIndicator status={props.status ?? "pending"}>
          {getStatusDisplay(props.status ?? "pending")}
        </StatusIndicator>
      </ToolHeader>

      <AttachedFiles result={props.result} />

      {expanded && hasDetails && (
        <ToolDetails>
          {props.args !== undefined && (
            <DetailSection>
              <DetailLabel>Arguments</DetailLabel>
              <DetailContent>
                <JsonHighlight value={props.args} />
              </DetailContent>
            </DetailSection>
          )}

          {props.result !== undefined && (
            <DetailSection>
              <DetailLabel>Result</DetailLabel>
              <DetailContent>
                <JsonHighlight value={redactToolResultAttachmentsForDisplay(props.result)} />
              </DetailContent>
            </DetailSection>
          )}

          {props.status === "executing" && props.result === undefined && (
            <DetailSection>
              <DetailContent>
                Waiting for result
                <LoadingDots />
              </DetailContent>
            </DetailSection>
          )}
          {props.status === "redacted" && (
            <DetailSection>
              <DetailContent className="text-muted italic">
                Output excluded from shared transcript
              </DetailContent>
            </DetailSection>
          )}
        </ToolDetails>
      )}
    </ToolContainer>
  );
};
