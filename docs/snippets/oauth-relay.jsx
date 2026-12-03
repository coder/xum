/*
 * Xum's OAuth redirect relay page, https://xum.cdr.dev/oauth/relay (docs/oauth/relay.mdx, #8220).
 *
 * An authorization server cannot fetch the client ID metadata document of a remote Xum server
 * behind a login or on a private network. Such a server signs in as Xum's relay client
 * instead (docs/oauth/relay-client-metadata.json), whose only redirect URI is this page. The
 * authorization server sends the browser here with the sign-in's query (code, state and iss,
 * or error and error_description). The state names the Xum server's origin:
 * `<flow ID>.<base64url(origin)>` (relayState in src/common/constants/mcpOauthClientMetadata.ts).
 *
 * The page never forwards by itself. It shows the origin, and the user continues only if they
 * started a sign-in there. PKCE protects only a sign-in that the user started: a code that
 * reaches another server is useless without the verifier of the Xum server that started it.
 * Anyone can start a sign-in whose state names their own origin, and then hold its verifier.
 * Two things guard against that: this page's origin and the user's click, and the relay's own
 * client ID, so a consent the user gave Xum's desktop client does not cover it.
 *
 * Mintlify evaluates only the exports that the page imports, in the page's scope, where React
 * hooks are globals. So every helper lives inside the export that uses it, the page imports every
 * export, and the file imports nothing. Keep relayTarget pure: mcpOauthClientMetadata.test.ts runs
 * it against Xum's encoder.
 */

/**
 * Where this page may send the browser that loaded `href`: the callback route of the Xum server
 * that the state names, with the page's query unchanged. Null when the state names no https
 * origin. The origin comes from the URL, so anyone can choose it: render it as text only.
 */
export function relayTarget(href) {
  // Xum's server-mode callback route (MCP_OAUTH_SERVER_CALLBACK_PATH).
  const callbackPath = "/auth/mcp-oauth/callback";

  function decodeBase64Url(text) {
    if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
    try {
      return atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    } catch {
      return null;
    }
  }

  // Exactly as a URL serializes its origin: no path, user or default port.
  function isHttpsOrigin(text) {
    try {
      const url = new URL(text);
      return url.protocol === "https:" && url.origin === text;
    } catch {
      return false;
    }
  }

  const url = new URL(href);
  const parts = (url.searchParams.get("state") ?? "").split(".");
  if (parts.length !== 2 || parts[0] === "") return null;
  const origin = decodeBase64Url(parts[1]);
  if (origin === null || !isHttpsOrigin(origin)) return null;
  return { origin, continueUrl: `${origin}${callbackPath}${url.search}` };
}

export const OAuthRelay = () => {
  // undefined until the effect has read the page URL: Mintlify can render the page on the server.
  const [target, setTarget] = useState(undefined);

  useEffect(() => {
    // The docs site mounts the page again once the URL below changes, and the new mount reads a
    // URL without the query. So the first read stays on window for this document's lifetime.
    window.xumOAuthRelayTarget ??= relayTarget(window.location.href);
    // Keeps the code out of the address bar, the history and later analytics page views. The
    // docs site's analytics (GA4) has already seen this first page view.
    window.history.replaceState(window.history.state, "", window.location.pathname);
    setTarget(window.xumOAuthRelayTarget);
  }, []);

  if (target === undefined) return null;

  // Literal class names and no <p>: the docs site rewrites only literal class names to its own
  // Tailwind classes, and it renders a <p> with its own component.
  if (target === null) {
    return (
      <div className="not-prose mx-auto max-w-xl px-6 py-16">
        <h1 className="text-2xl font-semibold text-zinc-950 dark:text-white">
          This sign-in link is not valid
        </h1>
        <div className="mt-4 text-base text-zinc-950/70 dark:text-white/70">
          It does not name the Xum server to return to. Start the sign-in again in Xum.
        </div>
      </div>
    );
  }

  return (
    <div className="not-prose mx-auto max-w-xl px-6 py-16">
      <h1 className="text-2xl font-semibold text-zinc-950 dark:text-white">
        Continue to <span className="break-all font-mono">{target.origin}</span>?
      </h1>
      <div className="mt-4 text-base text-zinc-950/70 dark:text-white/70">
        An MCP server sent your sign-in here. This page passes it on to the Xum server at{" "}
        <span className="break-all font-mono">{target.origin}</span>, which finishes the sign-in.
      </div>
      <div className="mt-4 text-base text-zinc-950/70 dark:text-white/70">
        Continue only if you just started an MCP sign-in from that Xum server. If you did not, close
        this tab.
      </div>
      {/* A button, not a link: the docs site opens every link in a new tab, which would leave
          this tab behind. The docs site's CSP blocks a form (form-action 'self'), not this. */}
      <button
        type="button"
        className="mt-8 inline-block rounded-lg bg-zinc-950 px-5 py-2.5 font-medium text-white dark:bg-white dark:text-zinc-950"
        onClick={() => window.location.assign(target.continueUrl)}
      >
        Continue
      </button>
    </div>
  );
};
