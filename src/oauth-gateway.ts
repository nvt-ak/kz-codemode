import { auth, extractWWWAuthenticateParams } from "@modelcontextprotocol/client";
import type { AuthProvider } from "@modelcontextprotocol/client";
import { withOAuthFileLock } from "./oauth-lock.js";
import { OAuthStore, StoredOAuthProvider } from "./oauth.js";
import { oauthFetch } from "./oauth-network.js";

export async function gatewayOAuth(store: OAuthStore, resource: string, options: { refreshTimeoutMs?: number; trustedOrigins?: string[] } = {}): Promise<{ authProvider: AuthProvider; fetch: typeof fetch }> {
  const origin = new URL(resource).origin;
  const failedTokens = new WeakMap<Response, string | undefined>();
  const provider = await StoredOAuthProvider.create(store, {
    redirectUrl: "http://127.0.0.1/callback",
    onAuthorization: () => { throw new Error("reauth_required"); },
  });
  const fetchResource: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).origin !== origin) throw new Error("OAuth resource origin mismatch");
    const response = await fetch(request, { redirect: "error" });
    if (response.status === 401) failedTokens.set(response, request.headers.get("authorization")?.replace(/^Bearer\s+/i, ""));
    return response;
  };
  const authProvider: AuthProvider = {
    token: async () => {
      let token: string | undefined;
      try { token = (await provider.tokens())?.access_token; }
      catch { throw new Error("reauth_required"); }
      if (!token) throw new Error("reauth_required");
      return token;
    },
    onUnauthorized: async ctx => {
      const failed = failedTokens.get(ctx.response);
      if (!failed) throw new Error("reauth_required");
      await withOAuthFileLock(store.directory, `${store.key}.refresh.lock`, async () => {
        const current = await provider.tokens();
        if (!current?.access_token) throw new Error("reauth_required");
        if (current.access_token !== failed) return;
        if (!current.refresh_token) throw new Error("reauth_required");
        const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(ctx.response);
        const deadline = AbortSignal.timeout(options.refreshTimeoutMs ?? 10_000);
        const safeFetch = oauthFetch(resource, options.trustedOrigins ?? [], deadline);
        try {
          if (await auth(provider, { serverUrl: resource, resourceMetadataUrl, scope, fetchFn: safeFetch }) !== "AUTHORIZED") throw new Error("reauth_required");
        } catch {
          throw new Error("reauth_required");
        }
      });
    },
  };
  return { authProvider, fetch: fetchResource };
}
