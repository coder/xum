import type { MCPOAuthStoredCredentials } from "@/common/types/mcpOauth";
import { isCredentialPlaceholder } from "@/node/config/credentialRefs";
import type { CredentialBroker, CredentialUse } from "./credentialBroker";

export interface SealedMcpCredentials {
  /** A copy with placeholders. An older Xum sends one, is refused, and asks for a new sign-in. */
  credentials: MCPOAuthStoredCredentials;
  /** The credentials that this call stored, for the caller to remove when it cannot save. */
  ids: string[];
}

function isPlain(value: string | undefined): value is string {
  return value !== undefined && value !== "" && !isCredentialPlaceholder(value);
}

export function hasPlainMcpSecret({ tokens, clientInformation }: MCPOAuthStoredCredentials) {
  return [tokens?.access_token, tokens?.refresh_token, clientInformation?.client_secret].some(
    isPlain
  );
}

interface SealBatch {
  broker: Pick<CredentialBroker, "store" | "remove">;
  serverUrl: string;
  ids: string[];
}

/** Stores a plain value and returns its placeholder. Any other value stays as it is. */
async function sealValue<T extends string | undefined>(
  { broker, serverUrl, ids }: SealBatch,
  name: string,
  value: T,
  placesOf: () => CredentialUse
): Promise<T | string> {
  if (!isPlain(value)) return value;
  const id = await broker.store({ value, label: `MCP ${name} for ${serverUrl}`, ...placesOf() });
  ids.push(id);
  return id;
}

function exchangeAt(endpoint: string | undefined): string[] {
  if (endpoint === undefined) throw new Error("Xum does not know the token endpoint");
  return [endpoint];
}

/** What the HTTP and SSE transports send to the address of a server. */
function mcpRoutes(serverUrl: string): string[] {
  // The store holds the address without a slash at the end, and a request can have one.
  const path = new URL(serverUrl).pathname.replace(/\/$/, "");
  return ["GET", "POST", "DELETE"].flatMap((method) => [`${method} ${path}/`, `${method} ${path}`]);
}

/** Stores the secrets of one MCP sign-in in the broker: all of them, or it throws and none. */
export async function sealMcpCredentials(
  credentials: MCPOAuthStoredCredentials,
  broker: SealBatch["broker"]
): Promise<SealedMcpCredentials> {
  const { serverUrl, tokens, clientInformation: client } = credentials;
  const batch: SealBatch = { broker, serverUrl, ids: [] };
  const exchange = () => exchangeAt(tokens?.token_endpoint ?? client?.token_endpoint);
  try {
    const next: MCPOAuthStoredCredentials = { ...credentials };
    if (tokens) {
      const access = await sealValue(batch, "access token", tokens.access_token, () => ({
        origins: [new URL(serverUrl).origin],
        routes: mcpRoutes(serverUrl),
        follow: true,
        headers: ["authorization"],
      }));
      const refresh = await sealValue(batch, "refresh token", tokens.refresh_token, () => ({
        exchange: exchange(),
        grants: { access_token: access, refresh_token: "self" },
      }));
      // Nothing reads the ID token, and it names the user.
      const { id_token: _unused, ...rest } = tokens;
      next.tokens = { ...rest, access_token: access, refresh_token: refresh };
    }
    if (client) {
      const secret = await sealValue(batch, "client secret", client.client_secret, () => ({
        exchange: exchange(),
      }));
      next.clientInformation = { ...client, client_secret: secret };
    }
    return { credentials: next, ids: batch.ids };
  } catch (error) {
    await Promise.allSettled(batch.ids.map((id) => broker.remove(id)));
    throw error;
  }
}
