import { getErrorMessage } from "@/common/utils/errors";
import { log } from "@/node/services/log";
import type { SealResult } from "./sealProviderCredentials";

/** Runs one import at a time; a change during a run starts one more run after it. */
export class CredentialSealer {
  private running: Promise<void> | undefined;
  private again = false;
  private result: SealResult | undefined;

  constructor(private readonly seal: () => Promise<SealResult>) {}

  /** The outcome of the last finished run. */
  get last(): SealResult | undefined {
    return this.result;
  }

  /** Never rejects: credentials that cannot move stay usable where they are. */
  run(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.drain().finally(() => (this.running = undefined));
    return this.running;
  }

  private async drain(): Promise<void> {
    do {
      this.again = false;
      try {
        this.result = await this.seal();
        const { status, sealed, kept } = this.result;
        if (sealed > 0) log.info("[credential-broker] moved credentials", { sealed });
        if (kept.length > 0) log.warn("[credential-broker] credentials stay in the file", { kept });
        if (status.state === "unprotected") {
          log.debug("[credential-broker] not in use", { reason: status.reason });
        }
      } catch (error) {
        log.warn("[credential-broker] import failed; credentials stay in the file", {
          error: getErrorMessage(error),
        });
      }
    } while (this.again);
  }
}
