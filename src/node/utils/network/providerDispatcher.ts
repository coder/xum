// Real undici under Bun too (the bare specifier is Bun's shim), so the tests run this code.
import { EnvHttpProxyAgent, type Dispatcher } from "undici/index.js";
import { appCredentialBroker } from "@/node/services/credentialBroker/appCredentialBroker";
import { guardAgainstBrotliResponses } from "./brotliResponseGuard";

// How long an idle connection stays in the pool when the server names no limit in a `Keep-Alive`
// header. Provider endpoints send none, and undici's default of 4 s made about one request in five
// (the first of a turn, or one after a longer tool call) open a new connection: a TCP and TLS
// handshake, then an upload through a cold congestion window. The value stays under the 400 s after
// which Cloudflare, in front of Anthropic and OpenAI, closes an idle connection. A server with a
// shorter limit closes first, and undici opens a new connection for the next request.
const PROVIDER_KEEP_ALIVE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * The one undici agent for requests to AI providers: chat requests and the bash AI proxy share its
 * connection pool. EnvHttpProxyAgent honors HTTP_PROXY, HTTPS_PROXY and NO_PROXY, for debugging and
 * corporate networks.
 */
export const providerDispatcher: Dispatcher = guardAgainstBrotliResponses(
  new EnvHttpProxyAgent({
    // No timeouts: a model can pause for a long time before and within a stream, and the user
    // cancels through the AbortSignal instead.
    bodyTimeout: 0,
    headersTimeout: 0,
    keepAliveTimeout: PROVIDER_KEEP_ALIVE_TIMEOUT_MS,
  }).compose(appCredentialBroker.interceptor)
);
