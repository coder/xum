import type { APIClient } from "@/browser/contexts/API";
import type { FilePart } from "@/common/orpc/types";
import { MAX_SVG_TEXT_CHARS, SVG_MEDIA_TYPE } from "@/common/constants/imageAttachments";
import {
  MAX_INLINE_STAGED_ATTACHMENT_SIZE_BYTES,
  MAX_STAGED_ATTACHMENT_SIZE_BYTES,
  STAGED_ATTACHMENT_CHUNK_BYTES,
} from "@/common/constants/stagedAttachments";
import {
  getSupportedAttachmentMediaType,
  getSupportedStagedAttachmentMediaType,
} from "@/common/utils/attachments/supportedAttachmentMediaTypes";
import type {
  ChatAttachment,
  PendingFileChatAttachment,
} from "@/browser/features/ChatInput/ChatAttachments";
import { resizeImageIfNeeded } from "@/browser/utils/imageResize";

/**
 * Generates a unique ID for a chat attachment.
 */
export function generateAttachmentId(): string {
  return `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
}

export interface StageAttachmentResult {
  filename: string;
  mediaType: string;
  sizeBytes: number;
  stagedPath: string;
}

/** A file's bytes, or the id of its upload when it is too large for one message. */
export type StagedFileContent = { dataBase64: string } | { uploadId: string };

export interface ProcessAttachmentOptions {
  stageAttachment?: (file: File, content: StagedFileContent) => Promise<StageAttachmentResult>;
  /** Uploads a large file and returns its upload id. */
  uploadFile?: (file: File) => Promise<string>;
  /**
   * Creation composers have no workspace to stage into until the first send;
   * hold non-provider files as pending-file attachments instead.
   */
  holdNonProviderFiles?: boolean;
}

function getSupportedMediaType(file: File): string | null {
  return getSupportedAttachmentMediaType({
    mediaType: file.type !== "" ? file.type : null,
    filename: file.name,
  });
}

/**
 * Convert ChatAttachment[] → FilePart[] for API calls.
 */
export function chatAttachmentsToFileParts(
  attachments: ChatAttachment[],
  options?: { validate?: boolean }
): FilePart[] {
  const validate = options?.validate ?? false;

  return attachments.flatMap((attachment, index) => {
    if (attachment.kind === "staged" || attachment.kind === "pending-file") {
      // Staged and pending files belong in the workspace filesystem and must never
      // be sent as provider file parts.
      return [];
    }

    if (validate) {
      if (!attachment.url || typeof attachment.url !== "string") {
        console.error(
          `Attachment [${index}] has invalid url:`,
          typeof attachment.url,
          (attachment as { url?: unknown }).url
        );
      }
      if (typeof attachment.url === "string" && !attachment.url.startsWith("data:")) {
        console.error(`Attachment [${index}] url is not a data URL:`, attachment.url.slice(0, 100));
      }
      if (!attachment.mediaType || typeof attachment.mediaType !== "string") {
        console.error(
          `Attachment [${index}] has invalid mediaType:`,
          typeof attachment.mediaType,
          (attachment as { mediaType?: unknown }).mediaType
        );
      }
    }

    return [
      {
        url: attachment.url,
        mediaType: attachment.mediaType,
        filename: attachment.filename,
      },
    ];
  });
}

function fileBytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

async function readFileForStaging(
  file: File,
  uploadFile: ProcessAttachmentOptions["uploadFile"]
): Promise<StagedFileContent> {
  if (file.size > MAX_STAGED_ATTACHMENT_SIZE_BYTES) {
    throw new Error(
      `Attachments larger than ${MAX_STAGED_ATTACHMENT_SIZE_BYTES.toLocaleString()} bytes cannot be staged.`
    );
  }

  if (file.size > MAX_INLINE_STAGED_ATTACHMENT_SIZE_BYTES && uploadFile) {
    return { uploadId: await uploadFile(file) };
  }
  return { dataBase64: fileBytesToBase64(new Uint8Array(await file.arrayBuffer())) };
}

export async function uploadAttachmentInChunks(
  api: { workspace: Pick<APIClient["workspace"], "uploadAttachmentChunk"> } | null,
  file: Blob
): Promise<string> {
  if (!api) throw new Error("Not connected to server");
  let uploadId: string | null = null;
  let offset = 0;
  do {
    const chunk = file.slice(offset, offset + STAGED_ATTACHMENT_CHUNK_BYTES);
    const result = await api.workspace.uploadAttachmentChunk({
      uploadId,
      offset,
      dataBase64: fileBytesToBase64(new Uint8Array(await chunk.arrayBuffer())),
    });
    if (!result.success) throw new Error(result.error);
    uploadId = result.data.uploadId;
    offset += STAGED_ATTACHMENT_CHUNK_BYTES;
  } while (offset < file.size);
  return uploadId;
}

function base64ToBytes(dataBase64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

type StagedDownloadEvent =
  Awaited<ReturnType<APIClient["workspace"]["downloadStagedAttachment"]>> extends AsyncIterable<
    infer Event
  >
    ? Event
    : never;

/** Null when the server refuses the download or it ends early. */
export async function collectStagedDownload(
  events: AsyncIterable<StagedDownloadEvent>
): Promise<{ blob: Blob; filename: string } | null> {
  let file: { filename: string; mediaType: string; sizeBytes: number } | null = null;
  const chunks: Array<Uint8Array<ArrayBuffer>> = [];
  for await (const event of events) {
    if (event.type === "error") {
      console.error("Failed to download staged attachment:", event.error);
      return null;
    }
    if (event.type === "start") file = event;
    else chunks.push(base64ToBytes(event.dataBase64));
  }
  const blob = new Blob(chunks, { type: file?.mediaType });
  if (file?.sizeBytes !== blob.size) {
    console.error("Failed to download staged attachment: the download is incomplete");
    return null;
  }
  return { blob, filename: file.filename };
}

async function fileToStagedChatAttachment(
  file: File,
  stageAttachment: NonNullable<ProcessAttachmentOptions["stageAttachment"]>,
  uploadFile: ProcessAttachmentOptions["uploadFile"]
): Promise<ChatAttachment> {
  const staged = await stageAttachment(file, await readFileForStaging(file, uploadFile));
  return {
    kind: "staged",
    id: generateAttachmentId(),
    filename: staged.filename,
    mediaType: staged.mediaType,
    sizeBytes: staged.sizeBytes,
    stagedPath: staged.stagedPath,
  };
}

/**
 * Converts a File to a ChatAttachment (data URL).
 */
export async function fileToChatAttachment(file: File): Promise<ChatAttachment> {
  const mediaType = getSupportedMediaType(file);
  if (!mediaType) {
    throw new Error(`Unsupported attachment type: ${file.type || file.name}`);
  }

  // For SVGs we inline as text in provider requests. Large SVGs can error during send,
  // so fail fast here with a clear message.
  if (mediaType === SVG_MEDIA_TYPE) {
    const svgText = await file.text();
    if (svgText.length > MAX_SVG_TEXT_CHARS) {
      throw new Error(
        `SVG attachments must be ${MAX_SVG_TEXT_CHARS.toLocaleString()} characters or less (this one is ${svgText.length.toLocaleString()}).`
      );
    }

    return {
      kind: "provider",
      id: generateAttachmentId(),
      url: `data:${SVG_MEDIA_TYPE},${encodeURIComponent(svgText)}`,
      mediaType,
      filename: file.name.trim() ? file.name : undefined,
    };
  }

  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (event) => {
      const result = event.target?.result as string;
      if (result) {
        resolve(result);
      } else {
        reject(new Error("Failed to read file"));
      }
    };
    reader.onerror = () => reject(new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });

  const isRasterImage = mediaType.startsWith("image/") && mediaType !== SVG_MEDIA_TYPE;
  if (isRasterImage) {
    // Auto-resize large images before sending so providers don't reject oversized inputs.
    const resizeResult = await resizeImageIfNeeded(dataUrl, mediaType);

    return {
      kind: "provider",
      id: generateAttachmentId(),
      url: resizeResult.dataUrl,
      mediaType: resizeResult.mediaType,
      filename: file.name.trim() ? file.name : undefined,
      ...(resizeResult.resized
        ? {
            resizeInfo: {
              originalWidth: resizeResult.originalWidth,
              originalHeight: resizeResult.originalHeight,
              newWidth: resizeResult.width,
              newHeight: resizeResult.height,
            },
          }
        : {}),
    };
  }

  return {
    kind: "provider",
    id: generateAttachmentId(),
    url: dataUrl,
    mediaType,
    filename: file.name.trim() ? file.name : undefined,
  };
}

/**
 * Extract attachment files from clipboard items.
 */
export function extractAttachmentsFromClipboard(items: DataTransferItemList): File[] {
  return Array.from(items).flatMap((item) => {
    const file = item.kind === "file" ? item.getAsFile() : null;
    return file == null ? [] : [file];
  });
}

/**
 * Extract attachment files from drag and drop DataTransfer.
 */
export function extractAttachmentsFromDrop(dataTransfer: DataTransfer): File[] {
  return Array.from(dataTransfer.files);
}

async function fileToPendingFileChatAttachment(
  file: File,
  uploadFile: ProcessAttachmentOptions["uploadFile"]
): Promise<PendingFileChatAttachment> {
  const content = await readFileForStaging(file, uploadFile);
  return {
    kind: "pending-file",
    id: generateAttachmentId(),
    filename: file.name,
    // Resolve the media type the same way the backend does at staging time, so the
    // chip shows what the staged file will report.
    mediaType: getSupportedStagedAttachmentMediaType({
      mediaType: file.type !== "" ? file.type : null,
      filename: file.name,
    }),
    sizeBytes: file.size,
    ...content,
  };
}

export async function processAttachmentFiles(
  files: File[],
  options: ProcessAttachmentOptions = {}
): Promise<ChatAttachment[]> {
  return await Promise.all(
    files.map((file) => {
      // Prefer provider-native formats before the workspace staging fallbacks.
      if (getSupportedMediaType(file) != null) {
        return fileToChatAttachment(file);
      }
      if (options.stageAttachment) {
        return fileToStagedChatAttachment(file, options.stageAttachment, options.uploadFile);
      }
      if (options.holdNonProviderFiles) {
        return fileToPendingFileChatAttachment(file, options.uploadFile);
      }
      throw new Error("Files can be staged after opening a workspace.");
    })
  );
}
