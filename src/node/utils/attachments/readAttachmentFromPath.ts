import * as path from "path";
import assert from "@/common/utils/assert";
import { MAX_SVG_TEXT_CHARS, SVG_MEDIA_TYPE } from "@/common/constants/imageAttachments";
import { getErrorMessage } from "@/common/utils/errors";
import {
  getSupportedAttachmentMediaType,
  MARKDOWN_MEDIA_TYPE,
  normalizeAttachmentMediaType,
} from "@/common/utils/attachments/supportedAttachmentMediaTypes";
import { isRuntimePathAbsentError, type FileStat, type Runtime } from "@/node/runtime/Runtime";
import type { FileToolSandboxContext } from "@/node/services/agentSandbox/fileToolSandbox";
import { shescape } from "@/node/runtime/streamUtils";
import { resolvePathWithinCwd } from "@/node/services/tools/fileCommon";
import {
  isRasterAttachmentMediaType,
  resizeRasterImageAttachmentBufferIfNeeded,
} from "@/node/utils/attachments/resizeRasterImageAttachment";
import { MAX_ATTACH_FILE_SIZE_BYTES } from "@/node/utils/attachments/attachmentLimits";
import { execBuffered } from "@/node/utils/runtime/helpers";

export { MAX_ATTACH_FILE_SIZE_BYTES };

export interface ReadAttachmentFromPathArgs {
  path: string;
  mediaType?: string | null;
  filename?: string | null;
  cwd: string;
  runtime: Runtime;
  abortSignal?: AbortSignal;
  /** The workspace's additions to the agent sandbox policy (attach_file). */
  sandbox?: FileToolSandboxContext;
  /**
   * The workspace's $XUM_SCRATCH_DIR, the value its bash exports (attach_file). A path may name
   * it as `$XUM_SCRATCH_DIR` or `${XUM_SCRATCH_DIR}`, and a missing file's error names it.
   */
  scratchDir?: string;
}

export interface LoadedFileFromPath {
  data: string;
  mediaType: string;
  filename?: string;
  resolvedPath: string;
  size: number;
}

export type AttachFileFromPathResult =
  | { type: "attachment"; attachment: LoadedFileFromPath }
  | { type: "display"; file: LoadedFileFromPath };

const EXTENSION_TO_DISPLAY_MEDIA_TYPE: Record<string, string> = {
  webm: "video/webm",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  md: MARKDOWN_MEDIA_TYPE,
  markdown: MARKDOWN_MEDIA_TYPE,
  mdown: MARKDOWN_MEDIA_TYPE,
};

function normalizeOptionalString(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed != null && trimmed.length > 0 ? trimmed : undefined;
}

async function readStreamToBuffer(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks);
}

function formatBytesAsMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}

function buildTooLargeMessage(bytes: number): string {
  return `Attachment is too large (${formatBytesAsMegabytes(bytes)}). The maximum supported size is ${formatBytesAsMegabytes(MAX_ATTACH_FILE_SIZE_BYTES)}.`;
}

/** Why a path opened no file, when it is the path's fault: it names none, or none readable. */
function missingFileReason(error: unknown): "File not found" | "Permission denied" | null {
  // Exec-backed runtimes (SSH, Docker, Coder) carry ENOENT on the error's cause, not its message.
  if (isRuntimePathAbsentError(error)) return "File not found";
  const message = getErrorMessage(error);
  if (message.includes("ENOENT") || message.toLowerCase().includes("not found")) {
    return "File not found";
  }
  if (message.includes("EACCES") || message.toLowerCase().includes("permission denied")) {
    return "Permission denied";
  }
  return null;
}

function buildMissingFileError(resolvedPath: string, error: unknown): Error {
  const reason = missingFileReason(error);
  return new Error(reason == null ? getErrorMessage(error) : `${reason}: ${resolvedPath}`);
}

// A model writes a file with bash and then attaches it, but a direct tool expands no shell
// variable: models passed `$XUM_SCRATCH_DIR/x.png` as written, or guessed the dir. Only this one
// variable expands, as bash would; a longer name such as `$XUM_SCRATCH_DIR_OLD` stays literal.
const SCRATCH_DIR_REFERENCE = /\$\{XUM_SCRATCH_DIR\}|\$XUM_SCRATCH_DIR(?![A-Za-z0-9_])/g;

function expandScratchDir(filePath: string, scratchDir: string | undefined): string {
  return scratchDir == null ? filePath : filePath.replace(SCRATCH_DIR_REFERENCE, () => scratchDir);
}

// The scratch files a model renders sit at most a few folders deep (`f/sheet0.jpg` in run 3).
const SCRATCH_MATCH_DEPTH = 4;
const MAX_SCRATCH_MATCHES = 5;
// The hint is optional and the call waits for it: a huge scratch tree on a slow remote disk must not
// hold a missing file's answer for long.
const SCRATCH_MATCH_TIMEOUT_SECONDS = 1;

/**
 * Files under the scratch dir with the missing file's name. A failed search finds none: the hint
 * never replaces the path's own error.
 */
async function findScratchFilesNamed(
  args: ReadAttachmentFromPathArgs,
  scratchDir: string,
  name: string
): Promise<string[]> {
  // `-name` reads a glob, so the name's glob characters are escaped to match only themselves.
  const pattern = name.replace(/[\\*?[]/g, "\\$&");
  try {
    const result = await execBuffered(
      args.runtime,
      `find -H ${shescape.quote(scratchDir)} -maxdepth ${SCRATCH_MATCH_DEPTH} -type f -name ${shescape.quote(pattern)} 2>/dev/null | head -n ${MAX_SCRATCH_MATCHES}`,
      {
        cwd: args.cwd,
        timeout: SCRATCH_MATCH_TIMEOUT_SECONDS,
        abortSignal: args.abortSignal,
        sandbox: "internal",
      }
    );
    // A login shell on an SSH host can print a banner first: keep only paths in the dir.
    return result.stdout
      .split("\n")
      .filter((line) => line.startsWith(`${scratchDir}/`))
      .sort();
  } catch {
    return [];
  }
}

/** Where the scratch dir really is, and the file to pass when it holds one by the path's name. */
async function describeScratchDirFor(
  args: ReadAttachmentFromPathArgs,
  scratchDir: string,
  resolvedPath: string
): Promise<string> {
  const matches = await findScratchFilesNamed(args, scratchDir, path.basename(resolvedPath));
  const where = `$XUM_SCRATCH_DIR is ${scratchDir}`;
  if (matches.length === 1) return `${where}, and it holds a file of that name: pass ${matches[0]}`;
  if (matches.length > 1) return `${where}, and it holds files of that name: ${matches.join(", ")}`;
  return `${where}; a path may start with $XUM_SCRATCH_DIR.`;
}

async function statRegularFile(
  args: ReadAttachmentFromPathArgs,
  resolvedPath: string
): Promise<FileStat> {
  let fileStat: FileStat;
  try {
    fileStat = await args.runtime.stat(resolvedPath, args.abortSignal);
  } catch (error) {
    const failure = buildMissingFileError(resolvedPath, error);
    // A guessed dir names no file, or (as another user's home) none readable.
    if (args.scratchDir == null || missingFileReason(error) == null) throw failure;
    const scratch = await describeScratchDirFor(args, args.scratchDir, resolvedPath);
    throw new Error(`${failure.message}. ${scratch}`);
  }

  if (fileStat.isDirectory) {
    throw new Error(`Path is a directory, not a file: ${resolvedPath}`);
  }

  return fileStat;
}

async function readRegularFileBytes(
  args: ReadAttachmentFromPathArgs,
  resolvedPath: string,
  expectedSize: number
): Promise<Buffer> {
  if (expectedSize > MAX_ATTACH_FILE_SIZE_BYTES) {
    throw new Error(buildTooLargeMessage(expectedSize));
  }

  let bytes: Buffer;
  try {
    bytes = await readStreamToBuffer(args.runtime.readFile(resolvedPath, args.abortSignal));
  } catch (error) {
    throw buildMissingFileError(resolvedPath, error);
  }

  assert(
    bytes.length === expectedSize,
    `Expected to read ${expectedSize} bytes from '${resolvedPath}', got ${bytes.length}`
  );

  return bytes;
}

function createUnsupportedAttachmentError(
  args: ReadAttachmentFromPathArgs,
  resolvedPath: string
): Error {
  return new Error(`Unsupported attachment type: ${args.mediaType ?? resolvedPath}`);
}

function getFallbackFilename(
  resolvedPath: string,
  filename: string | null | undefined
): string | undefined {
  return normalizeOptionalString(filename) ?? normalizeOptionalString(path.basename(resolvedPath));
}

// Pick the media type for a display-only file. Images/SVG/PDF never reach here
// (they become real model attachments); everything else is shown to the user for
// preview/download. A caller override wins, then known audio/video/markdown
// extensions keep their specific type, and anything else is classified as text or
// binary by sniffing the bytes so the download and inline preview behave sensibly.
function resolveDisplayMediaType(
  args: ReadAttachmentFromPathArgs,
  resolvedPath: string,
  bytes: Buffer
): string {
  const override = normalizeOptionalString(args.mediaType);
  if (override != null) {
    return normalizeAttachmentMediaType(override);
  }

  const extension = path.extname(resolvedPath).slice(1).toLowerCase();
  const mapped = EXTENSION_TO_DISPLAY_MEDIA_TYPE[extension];
  if (mapped != null) {
    return normalizeAttachmentMediaType(mapped);
  }

  return isLikelyTextFile(bytes) ? "text/plain" : "application/octet-stream";
}

function isLikelyTextFile(bytes: Buffer): boolean {
  if (bytes.length === 0) {
    return true;
  }
  if (bytes.includes(0)) {
    return false;
  }

  const text = bytes.toString("utf8");
  if (text.includes("\uFFFD")) {
    return false;
  }

  let controlCharacterCount = 0;
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code < 32 && char !== "\n" && char !== "\r" && char !== "\t") {
      controlCharacterCount++;
    }
  }

  return controlCharacterCount / text.length < 0.05;
}

function createLoadedFile(args: {
  data: Buffer;
  mediaType: string;
  filename?: string;
  resolvedPath: string;
}): LoadedFileFromPath {
  return {
    data: args.data.toString("base64"),
    mediaType: args.mediaType,
    filename: args.filename,
    resolvedPath: args.resolvedPath,
    size: args.data.length,
  };
}

export async function readAttachFileFromPath(
  args: ReadAttachmentFromPathArgs
): Promise<AttachFileFromPathResult> {
  assert(
    typeof args.path === "string" && args.path.trim().length > 0,
    "attach_file requires a path"
  );

  const { resolvedPath } = await resolvePathWithinCwd(
    expandScratchDir(args.path, args.scratchDir),
    args.cwd,
    args.runtime,
    "read",
    args.sandbox
  );
  const fileStat = await statRegularFile(args, resolvedPath);
  const filename = getFallbackFilename(resolvedPath, args.filename);
  const mediaType = getSupportedAttachmentMediaType({
    mediaType: args.mediaType,
    // Infer the attachment type from the source path, not the display filename override.
    // Callers may intentionally rename the attachment to a presentation-only label.
    filename: resolvedPath,
  });

  if (mediaType == null) {
    // Not an image/SVG/PDF, so it can't be a real model attachment. Show it to the
    // user for preview/download instead of rejecting it; the size cap still applies.
    if (fileStat.size > MAX_ATTACH_FILE_SIZE_BYTES) {
      throw new Error(buildTooLargeMessage(fileStat.size));
    }

    const bytes = await readRegularFileBytes(args, resolvedPath, fileStat.size);
    return {
      type: "display",
      file: createLoadedFile({
        data: bytes,
        mediaType: resolveDisplayMediaType(args, resolvedPath, bytes),
        filename,
        resolvedPath,
      }),
    };
  }

  const bytes = await readRegularFileBytes(args, resolvedPath, fileStat.size);

  if (mediaType === SVG_MEDIA_TYPE) {
    const svgText = bytes.toString("utf8");
    if (svgText.length > MAX_SVG_TEXT_CHARS) {
      throw new Error(
        `SVG attachments must be ${MAX_SVG_TEXT_CHARS.toLocaleString()} characters or less (this one is ${svgText.length.toLocaleString()}).`
      );
    }
  }

  let attachmentBytes = bytes;
  let attachmentMediaType = mediaType;
  if (isRasterAttachmentMediaType(mediaType)) {
    // Keep attach_file aligned with chat drag/drop attachments so oversized screenshots
    // don't get persisted into history as impossible-to-send provider inputs.
    const resizedAttachment = await resizeRasterImageAttachmentBufferIfNeeded(bytes, mediaType);
    attachmentBytes = resizedAttachment.data;
    attachmentMediaType = resizedAttachment.mediaType;
  }

  return {
    type: "attachment",
    attachment: createLoadedFile({
      data: attachmentBytes,
      mediaType: attachmentMediaType,
      filename,
      resolvedPath,
    }),
  };
}

export async function readAttachmentFromPath(
  args: ReadAttachmentFromPathArgs
): Promise<LoadedFileFromPath> {
  const result = await readAttachFileFromPath(args);
  if (result.type === "attachment") {
    return result.attachment;
  }

  throw createUnsupportedAttachmentError(args, result.file.resolvedPath);
}
