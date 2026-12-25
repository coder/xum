import type { Dispatcher } from "undici";
import { CREDENTIAL_PLACEHOLDER } from "@/node/config/credentialRefs";
import { providerDispatcher } from "@/node/utils/network/providerDispatcher";
import { EXCHANGE_HEADER } from "./credentialBroker";

function basicLogin(authorization: string): string {
  const encoded = /^Basic (.+)$/i.exec(authorization)?.[1];
  return encoded === undefined ? "" : Buffer.from(encoded, "base64").toString("utf-8");
}

/**
 * fetch for MCP servers and their sign-ins, whose credentials can be placeholders. Only a form body
 * is an OAuth request here: a tool call is JSON, and its text is not a place for a credential.
 */
export async function credentialFetch(
  input: string | URL | Request,
  init?: RequestInit
): Promise<Response> {
  const authorization = new Headers(init?.headers).get("authorization") ?? "";
  const form = init?.body instanceof URLSearchParams ? init.body.toString() : "";
  const exchange = [form, basicLogin(authorization)].some((text) =>
    CREDENTIAL_PLACEHOLDER.test(text)
  );
  return fetch(
    input,
    brokeredInit(init ?? {}, exchange ? [form, basicLogin(authorization)] : [authorization], {
      exchange,
    })
  );
}

type BrokeredInit = Omit<RequestInit, "dispatcher"> & { dispatcher?: Dispatcher };

/**
 * The fetch options of a request that carries `secrets`. With a placeholder among them it goes
 * through the credential broker; otherwise it is sent as before. `exchange` is for OAuth requests:
 * the secrets are in the body, and the answer can hold new tokens.
 */
export function brokeredInit(
  init: Omit<RequestInit, "dispatcher">,
  secrets: Array<string | undefined>,
  options: { exchange?: boolean } = {}
): BrokeredInit {
  if (!secrets.some((secret) => secret !== undefined && CREDENTIAL_PLACEHOLDER.test(secret))) {
    return init;
  }
  const headers = new Headers(init.headers);
  if (options.exchange === true) headers.set(EXCHANGE_HEADER, "1");
  return { ...init, headers, dispatcher: providerDispatcher };
}
