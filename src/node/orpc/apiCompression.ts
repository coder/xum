import type { Request, RequestHandler, Response } from "express";
import * as zlib from "node:zlib";
import { attachStreamErrorHandler } from "@/node/utils/streamErrors";

/** Below this a gzip header and its flush cost about what they save. */
const MIN_BYTES = 1024;

function shouldGzip(req: Request, res: Response): boolean {
  const type = String(res.getHeader("Content-Type") ?? "");
  const length = Number(res.getHeader("Content-Length") ?? Infinity);
  return (
    /^(application\/json|text\/event-stream)/.test(type) &&
    length >= MIN_BYTES &&
    !res.hasHeader("Content-Encoding") &&
    req.acceptsEncodings("gzip") === "gzip"
  );
}

/**
 * A gzip stream whose output goes to `res` through the given raw methods. Each write is flushed:
 * an event stream's next write can be minutes away, and the client must see this event now.
 */
function gzipInto(res: Response, write: (chunk: Buffer) => boolean, end: () => void): zlib.Gzip {
  const gzip = zlib.createGzip({ flush: zlib.constants.Z_SYNC_FLUSH });
  attachStreamErrorHandler(gzip, "api-gzip");
  gzip.on("data", (chunk: Buffer) => {
    if (!write(chunk)) gzip.pause();
  });
  gzip.on("end", end);
  res.on("drain", () => gzip.resume());
  // The writer (oRPC pipes its body into `res`) waits for `drain` there.
  gzip.on("drain", () => res.emit("drain"));
  res.on("close", () => gzip.destroy());
  return gzip;
}

/** `end` takes a last chunk, or only a callback, or nothing. */
function endWith(gzip: zlib.Gzip, chunk: unknown): void {
  if (typeof chunk === "string" || chunk instanceof Uint8Array) gzip.end(chunk);
  else gzip.end();
}

/**
 * Gzip for the REST API's JSON and event streams, which a phone reads over slow links. The
 * WebSocket that the web app uses does not pass here.
 */
export const compressApiResponses: RequestHandler = (req, res, next) => {
  const raw = {
    writeHead: res.writeHead.bind(res) as (status: number) => Response,
    write: res.write.bind(res) as (...args: unknown[]) => boolean,
    end: res.end.bind(res) as (...args: unknown[]) => Response,
  };
  let gzip: zlib.Gzip | undefined;

  res.writeHead = ((status: number, headers: Record<string, string | string[]> = {}) => {
    res.setHeaders(new Map(Object.entries(headers)));
    res.vary("Accept-Encoding");
    if (shouldGzip(req, res)) {
      res.removeHeader("Content-Length");
      res.setHeader("Content-Encoding", "gzip");
      gzip = gzipInto(res, raw.write, () => void raw.end());
    }
    return raw.writeHead(status);
  }) as Response["writeHead"];

  // Express sends the headers from inside write and end: decide on them before the first byte.
  const sendHead = () => {
    if (!res.headersSent) res.writeHead(res.statusCode);
  };
  res.write = ((...args: unknown[]) => {
    sendHead();
    return gzip ? gzip.write(args[0] as string | Uint8Array) : raw.write(...args);
  }) as Response["write"];
  res.end = ((...args: unknown[]) => {
    sendHead();
    if (!gzip) return raw.end(...args);
    endWith(gzip, args[0]);
    return res;
  }) as Response["end"];
  next();
};
