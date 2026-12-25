import { randomUUID } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";

import { MAX_STAGED_ATTACHMENT_SIZE_BYTES } from "@/common/constants/stagedAttachments";
import type { Result } from "@/common/types/result";
import { Err, Ok } from "@/common/types/result";
import { getErrorMessage } from "@/common/utils/errors";
import { log } from "@/node/services/log";
import { ensurePrivateDir, isErrnoWithCode } from "@/node/utils/fs";

/**
 * Files uploaded in chunks, before `stageAttachment` moves them into a workspace. A New chat draft
 * can refer to one for days, and nothing reports a removed chip or a closed window, so leftovers
 * go by age.
 */
const UPLOAD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const STAGED_UPLOAD_RETENTION_MS = 60 * 60 * 1000;

const UPLOAD_ID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const UPLOAD_GONE = "The uploaded file is no longer on the server. Attach it again.";

function uploadPath(uploadsDir: string, uploadId: string): string | null {
  return UPLOAD_ID_PATTERN.test(uploadId) ? path.join(uploadsDir, uploadId) : null;
}

export async function writeAttachmentUploadChunk(input: {
  uploadsDir: string;
  uploadId?: string | null;
  offset: number;
  dataBase64: string;
}): Promise<Result<{ uploadId: string }, string>> {
  try {
    const bytes = Buffer.from(input.dataBase64, "base64");
    if (input.offset + bytes.byteLength > MAX_STAGED_ATTACHMENT_SIZE_BYTES) {
      return Err(
        `Attachments larger than ${MAX_STAGED_ATTACHMENT_SIZE_BYTES.toLocaleString()} bytes cannot be staged.`
      );
    }
    if (input.uploadId != null) {
      return await continueUpload(input.uploadsDir, input.uploadId, input.offset, bytes);
    }
    if (input.offset !== 0) return Err("The first chunk of an upload must start at 0.");
    return Ok({ uploadId: await startUpload(input.uploadsDir, bytes) });
  } catch (error) {
    return Err(isErrnoWithCode(error, "ENOENT") ? UPLOAD_GONE : getErrorMessage(error));
  }
}

async function startUpload(uploadsDir: string, bytes: Buffer): Promise<string> {
  await ensurePrivateDir(uploadsDir);
  await deleteStaleUploads(uploadsDir);
  const uploadId = randomUUID();
  await fsPromises.writeFile(path.join(uploadsDir, uploadId), bytes, { flag: "wx", mode: 0o600 });
  return uploadId;
}

async function continueUpload(
  uploadsDir: string,
  uploadId: string,
  offset: number,
  bytes: Buffer
): Promise<Result<{ uploadId: string }, string>> {
  const filePath = uploadPath(uploadsDir, uploadId);
  if (filePath == null) return Err(UPLOAD_GONE);
  const handle = await fsPromises.open(filePath, "r+");
  try {
    // A gap would read back as zero bytes.
    if (offset > (await handle.stat()).size) return Err("An upload chunk is missing.");
    let written = 0;
    while (written < bytes.byteLength) {
      const { bytesWritten } = await handle.write(
        bytes,
        written,
        bytes.byteLength - written,
        offset + written
      );
      written += bytesWritten;
    }
    return Ok({ uploadId });
  } finally {
    await handle.close();
  }
}

export async function readAttachmentUpload(
  uploadsDir: string,
  uploadId: string
): Promise<Result<Buffer, string>> {
  const filePath = uploadPath(uploadsDir, uploadId);
  if (filePath == null) return Err(UPLOAD_GONE);
  try {
    return Ok(await fsPromises.readFile(filePath));
  } catch (error) {
    return Err(isErrnoWithCode(error, "ENOENT") ? UPLOAD_GONE : getErrorMessage(error));
  }
}

/**
 * Let a staged upload go at the next cleanup after a short while. Not at once: when the reply to
 * the staging call is lost, the composer still has only the upload's id and retries with it.
 */
export async function expireAttachmentUpload(uploadsDir: string, uploadId: string): Promise<void> {
  const filePath = uploadPath(uploadsDir, uploadId);
  if (filePath == null) return;
  const mtime = new Date(Date.now() - UPLOAD_RETENTION_MS + STAGED_UPLOAD_RETENTION_MS);
  try {
    await fsPromises.utimes(filePath, mtime, mtime);
  } catch (error) {
    log.debug("Could not expire an attachment upload", { uploadId, error: getErrorMessage(error) });
  }
}

async function deleteStaleUploads(uploadsDir: string): Promise<void> {
  for (const name of await fsPromises.readdir(uploadsDir)) {
    const filePath = uploadPath(uploadsDir, name);
    if (filePath == null) continue;
    try {
      const { mtimeMs } = await fsPromises.stat(filePath);
      if (Date.now() - mtimeMs > UPLOAD_RETENTION_MS)
        await fsPromises.rm(filePath, { force: true });
    } catch (error) {
      // Another upload can delete the same leftover first.
      log.debug("Could not clean up an attachment upload", { name, error: getErrorMessage(error) });
    }
  }
}
