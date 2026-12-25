import type { CredentialStatus } from "@/common/orpc/schemas/credentials";
import type { BaseProviderConfig } from "@/common/config/schemas/providersConfig";
import type { Result } from "@/common/types/result";
import { Err, Ok } from "@/common/types/result";
import { getErrorMessage } from "@/common/utils/errors";
import type { Config } from "@/node/config";
import {
  isCredentialPlaceholder,
  listSecretSlots,
  withSecretAt,
} from "@/node/config/credentialRefs";
import type { FileLeaseManager } from "@/node/config/fileLeaseManager";
import type { ProvidersConfigStore } from "@/node/config/providersConfigStore";
import { log } from "@/node/services/log";
import type { CodexOauthService } from "@/node/services/codexOauthService";
import type { McpOauthService } from "@/node/services/mcpOauthService";
import type { CredentialBroker } from "./credentialBroker";
import { CredentialSealer } from "./credentialSealer";
import { findLeftoverCredentialFiles } from "./leftoverCredentialFiles";
import { sealProviderCredentials, type SealResult } from "./sealProviderCredentials";

const PLATFORMS: Partial<Record<NodeJS.Platform, CredentialStatus["platform"]>> = {
  darwin: "macos",
  linux: "linux",
  win32: "windows",
};

interface CredentialProtectionDeps {
  broker: CredentialBroker;
  config: Pick<Config, "rootDir" | "loadConfigOrDefault" | "updateCredentialStorage">;
  store: ProvidersConfigStore;
  leases: FileLeaseManager;
  codexOauthService: Pick<CodexOauthService, "withoutRefreshes">;
  mcpOauthService: Pick<McpOauthService, "sealCredentials" | "mapSecrets" | "withoutRenewals">;
}

/** Keeps the credentials of this Xum home in the broker, or in the files when the user says so. */
export class CredentialProtection {
  private readonly sealer = new CredentialSealer(() => this.seal());

  constructor(private readonly deps: CredentialProtectionDeps) {}

  /** Moves new credentials into the broker. Never rejects. */
  protect(): Promise<void> {
    return this.sealer.run();
  }

  /** The startup run, which also removes the credentials that nothing refers to any more. */
  async start(): Promise<void> {
    await this.protect();
    if (this.sealer.last?.status.state !== "protected") return;
    try {
      await this.deps.broker.prune(await this.references());
    } catch (error) {
      log.warn("[credential-broker] could not remove unused credentials", {
        error: getErrorMessage(error),
      });
    }
  }

  async status(): Promise<CredentialStatus> {
    await this.protect();
    const last = this.sealer.last;
    return {
      platform: PLATFORMS[process.platform] ?? "other",
      storage: this.keepsFiles() ? "file" : "protected",
      protection: last?.status ?? { state: "unprotected", reason: "the import failed" },
      kept: last?.kept ?? [],
      leftovers: await findLeftoverCredentialFiles(this.deps.config.rootDir),
    };
  }

  async setStorage(storage: "protected" | "file"): Promise<Result<CredentialStatus, string>> {
    const before = this.keepsFiles();
    try {
      // First, so that no import moves a credential back while it is written to the file.
      await this.deps.config.updateCredentialStorage(storage);
      await this.protect();
      if (storage === "file") await this.moveToFiles();
      return Ok(await this.status());
    } catch (error) {
      await this.deps.config.updateCredentialStorage(before ? "file" : "protected");
      await this.protect();
      return Err(getErrorMessage(error));
    }
  }

  private keepsFiles(): boolean {
    return this.deps.config.loadConfigOrDefault().credentialStorage === "file";
  }

  private async seal(): Promise<SealResult> {
    if (this.keepsFiles()) {
      return {
        status: { state: "unprotected", reason: "the protection is turned off in Settings" },
        sealed: 0,
        kept: [],
      };
    }
    const result = await sealProviderCredentials(this.deps);
    if (result.status.state !== "protected") return result;
    const mcp = await this.deps.mcpOauthService.sealCredentials(this.deps.broker);
    const kept = mcp.kept.map(({ serverUrl, reason }) => ({
      provider: serverUrl,
      field: "MCP sign-in",
      reason,
    }));
    return { ...result, sealed: result.sealed + mcp.sealed, kept: [...result.kept, ...kept] };
  }

  /** Throws when providers.jsonc cannot be read: no reference would then look unused. */
  private async references(): Promise<string[]> {
    const ids = Object.values(this.deps.store.readProvidersConfig() ?? {}).flatMap((section) =>
      listSecretSlots(section).map(({ value }) => value)
    );
    await this.deps.mcpOauthService.mapSecrets((value) => {
      ids.push(value);
      return value;
    });
    return [...new Set(ids.filter(isCredentialPlaceholder))];
  }

  /** The broker keeps its copies until they are unused for a while, so a failure loses nothing. */
  private async moveToFiles(): Promise<void> {
    const { broker, leases, codexOauthService, mcpOauthService } = this.deps;
    const ids = await this.references();
    if (ids.length === 0) return;
    // Outside the locks, which end before a user has to answer.
    await broker.allowReveal(ids);
    // A refresh replaces a token in the broker, and the one in the file would be dead.
    await codexOauthService.withoutRefreshes(() =>
      leases.withCoderOauthRefreshLock(() =>
        mcpOauthService.withoutRenewals(async () => {
          const values = await broker.reveal(ids);
          await this.replaceSecrets((value) => values[value] ?? value);
        })
      )
    );
  }

  private async replaceSecrets(map: (value: string) => string): Promise<void> {
    const { leases, store, mcpOauthService } = this.deps;
    await leases.withProvidersFileLock(() => {
      const next: Record<string, BaseProviderConfig> = { ...store.readProvidersConfig() };
      for (const [provider, section] of Object.entries(next)) {
        next[provider] = listSecretSlots(section).reduce<BaseProviderConfig>(
          (rest, { path, value }) => withSecretAt(rest, path, map(value)),
          section
        );
      }
      store.saveProvidersConfig(next);
    });
    await mcpOauthService.mapSecrets(map);
  }
}
