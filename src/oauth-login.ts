import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { auth } from "@modelcontextprotocol/client";
import { OAuthStore, StoredOAuthProvider } from "./oauth.js";
import { oauthFetch, validateOAuthDestination } from "./oauth-network.js";

export async function loginOAuth(store: OAuthStore, resource: string, options: { timeoutMs?: number; signal?: AbortSignal; trustedOrigins?: string[]; authorize: (url: URL) => Promise<void> | void }): Promise<void> {
  const state = randomBytes(32).toString("base64url");
  let resolveCallback!: (value: { code: string; iss?: string }) => void;
  let rejectCallback!: (error: Error) => void;
  const callback = new Promise<{ code: string; iss?: string }>((resolve, reject) => { resolveCallback = resolve; rejectCallback = reject; });
  // Avoid an unhandled rejection if discovery fails before the callback is awaited.
  void callback.catch(() => {});
  let port = 0;
  const server = createServer((req, res) => {
    const host = req.headers.host;
    const origin = req.headers.origin;
    if (req.method !== "GET" || host !== `127.0.0.1:${port}` || (origin !== undefined && origin !== `http://127.0.0.1:${port}`)) { res.writeHead(400).end("Invalid callback"); return; }
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    if (url.pathname !== "/callback" || url.searchParams.getAll("state").length !== 1) { res.writeHead(400).end("Invalid callback"); return; }
    const supplied = Buffer.from(url.searchParams.get("state") ?? "");
    const expected = Buffer.from(state);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { res.writeHead(400).end("Invalid callback"); return; }
    if (url.searchParams.getAll("error").length === 1 && !url.searchParams.has("code")) {
      res.writeHead(400, { "cache-control": "no-store", "referrer-policy": "no-referrer" }).end("Authorization declined. You may close this window.");
      rejectCallback(new Error("OAuth authorization declined"));
      return;
    }
    const code = url.searchParams.get("code");
    if (!code || url.searchParams.getAll("code").length !== 1 || url.searchParams.getAll("iss").length > 1 || url.searchParams.has("error")) { res.writeHead(400).end("Invalid callback"); return; }
    res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store", "referrer-policy": "no-referrer" }).end("Authorization received. You may close this window.");
    resolveCallback({ code, iss: url.searchParams.get("iss") ?? undefined });
  });
  const controller = new AbortController();
  let rejectInterrupted!: (error: Error) => void;
  const interrupted = new Promise<never>((_, reject) => { rejectInterrupted = reject; });
  void interrupted.catch(() => {});
  const abort = () => { controller.abort(); const error = new Error("OAuth login cancelled"); rejectCallback(error); rejectInterrupted(error); };
  let timer: NodeJS.Timeout | undefined;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("OAuth callback unavailable");
    port = address.port;
    timer = setTimeout(() => { controller.abort(); const error = new Error("OAuth login timed out"); rejectCallback(error); rejectInterrupted(error); }, options.timeoutMs ?? 120_000);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const provider = await StoredOAuthProvider.create(store, { redirectUrl: `http://127.0.0.1:${port}/callback`, state: () => state, onAuthorization: async url => {
      validateOAuthDestination(url, resource, options.trustedOrigins ?? []);
      if (url.searchParams.has("access_token") || url.searchParams.has("refresh_token") || url.searchParams.has("code_verifier")) throw new Error("Unsafe authorization URL");
      await options.authorize(url);
    } });
    controller.signal.addEventListener("abort", () => provider.cancel(), { once: true });
    if (controller.signal.aborted) provider.cancel();
    const fetchFn = oauthFetch(resource, options.trustedOrigins ?? [], controller.signal);
    const result = await Promise.race([auth(provider, { serverUrl: resource, forceReauthorization: true, fetchFn }), interrupted]);
    if (result === "REDIRECT") {
      const { code, iss } = await callback;
      if (await Promise.race([auth(provider, { serverUrl: resource, authorizationCode: code, iss, fetchFn }), interrupted]) !== "AUTHORIZED") throw new Error("OAuth authorization failed");
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
    options.signal?.removeEventListener("abort", abort);
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

export function openAuthorization(url: URL): Promise<void> {
  const command = process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : undefined;
  if (!command) throw new Error("Browser launch is unsupported on this platform");
  return new Promise((resolve, reject) => {
    const child = spawn(command, [url.href], { stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error("Browser launch failed")));
  });
}
