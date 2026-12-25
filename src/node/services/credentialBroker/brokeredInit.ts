import type { Dispatcher } from "undici";
import { CREDENTIAL_PLACEHOLDER } from "@/node/config/credentialRefs";
import { providerDispatcher } from "@/node/utils/network/providerDispatcher";
import { EXCHANGE_HEADER } from "./credentialBroker";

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
