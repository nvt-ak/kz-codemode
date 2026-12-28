export function normalizeTrustedOrigin(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.hash || url.search || url.pathname !== "/" || (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) throw new Error("Invalid trusted OAuth origin");
  return url.origin;
}

export function validateOAuthDestination(value: string | URL, resource: string, trustedOrigins: readonly string[]): URL {
  const url = new URL(value);
  const allowed = new Set([new URL(resource).origin, ...trustedOrigins.map(normalizeTrustedOrigin)]);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !allowed.has(url.origin)) throw new Error("Untrusted OAuth endpoint origin");
  return url;
}

export function oauthFetch(resource: string, trustedOrigins: readonly string[], signal?: AbortSignal): typeof fetch {
  return (input, init) => {
    const request = new Request(input, init);
    validateOAuthDestination(request.url, resource, trustedOrigins);
    return fetch(request, { redirect: "error", signal: signal ? (request.signal ? AbortSignal.any([signal, request.signal]) : signal) : request.signal });
  };
}
