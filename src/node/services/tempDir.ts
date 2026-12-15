import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { log } from "@/node/services/log";

/**
 * Disposable temporary directory that auto-cleans when disposed
 * Use with `using` statement for automatic cleanup
 */
export class DisposableTempDir implements Disposable {
  public readonly path: string;

  constructor(prefix = "xum-temp") {
    // mkdtemp (mode 0o700), never a name from Math.random(): a seeded Math.random (the oracle
    // gap check seeds it per test) repeats the name, and a recursive mkdir would share the path.
    this.path = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  }

  [Symbol.dispose](): void {
    // Clean up temp directory
    if (fs.existsSync(this.path)) {
      try {
        fs.rmSync(this.path, { recursive: true, force: true });
      } catch (error) {
        log.warn(`Failed to cleanup temp dir ${this.path}:`, error);
        // Don't throw - cleanup is best-effort
      }
    }
  }
}
