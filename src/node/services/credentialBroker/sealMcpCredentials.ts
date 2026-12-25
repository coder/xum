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

/** Stores the secrets of one MCP sign-in in the broker: all of them, or it throws and none. */
export async function sealMcpCredentials(
  credentials: MCPOAuthStoredCredentials,
  broker: Pick<CredentialBroker, "store" | "remove">
): Promise<SealedMcpCredentials> {
  const { serverUrl, tokens, clientInformation: client } = credentials;
  const endpoint = tokens?.token_endpoint ?? client?.token_endpoint;
  const ids: string[] = [];
  const store = async (value: string, name: string, use: CredentialUse): Promise<string> => {
    const id = await broker.store({ value, label: `MCP ${name} for ${serverUrl}`, ...use });
    ids.push(id);
    return id;
  };
  const exchange = () => {
    if (endpoint === undefined) throw new Error("Xum does not know the token endpoint");
    return [endpoint];
  };
  try {
    const next: MCPOAuthStoredCredentials = { ...credentials };
    if (tokens) {
      const access = isPlain(tokens.access_token)
        ? await store(tokens.access_token, "access token", {
            origins: [new URL(serverUrl).origin],
            headers: ["authorization"],
          })
        : tokens.access_token;
      const refresh = isPlain(tokens.refresh_token)
        ? await store(tokens.refresh_token, "refresh token", {
            exchange: exchange(),
            grants: { access_token: access, refresh_token: "self" },
          })
        : tokens.refresh_token;
      // Nothing reads the ID token, and it names the user.
      const { id_token: _unused, ...rest } = tokens;
      next.tokens = { ...rest, access_token: access, refresh_token: refresh };
    }
    if (client && isPlain(client.client_secret)) {
      const secret = await store(client.client_secret, "client secret", { exchange: exchange() });
      next.clientInformation = { ...client, client_secret: secret };
    }
    return { credentials: next, ids };
  } catch (error) {
    await Promise.allSettled(ids.map((id) => broker.remove(id)));
    throw error;
  }
}
