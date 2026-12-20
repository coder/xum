import type { ApiServerStatus } from "@/common/orpc/types";

/** Same link as `xum server` and ios/Xum/Kit/ServerAddressInput.swift, including proxy paths. */
export function buildConnectionLink(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/$/, "")}/?token=${encodeURIComponent(token)}`;
}

/** A phone cannot use the server's own loopback address or a wildcard bind. */
export function pairingBaseUrls(
  status: Pick<ApiServerStatus, "baseUrl" | "networkBaseUrls">
): string[] {
  const urls = new Set(status.networkBaseUrls);
  if (status.baseUrl) urls.add(status.baseUrl);
  return [...urls].filter((url) => {
    if (!URL.canParse(url)) return false;
    const { hostname, protocol, username, password, search, hash } = new URL(url);
    if (!["http:", "https:"].includes(protocol) || username || password || search || hash)
      return false;
    return !isLocalOnly(hostname);
  });
}

function isLocalOnly(hostname: string): boolean {
  const host = hostname.replace(/\.$/, "");
  return (
    ["localhost", "[::1]", "[::]", "0.0.0.0"].includes(host) ||
    host.endsWith(".localhost") ||
    /^127\.\d+\.\d+\.\d+$/.test(host)
  );
}
