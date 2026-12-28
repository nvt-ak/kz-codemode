import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { authorized, managedPolicyPath, PolicyFailure, policyRuntime, policyViewSchema, readPolicyRequest, registeredScopes, sendJson, type PolicyRequest } from "./managed-policy.js";
import { managerHtml, managerScript, managerStyles } from "./manager-page.js";
import { openAuthorization } from "./oauth-login.js";

async function gatewayPolicy(dir: string, port: number, policy?: PolicyRequest) {
  const runtime = await policyRuntime(dir, port);
  const base = `http://127.0.0.1:${port}/_managed`;
  const authorization = `Bearer ${runtime.token}`;
  const response = await fetch(`http://127.0.0.1:${port}${managedPolicyPath}`, {
    method: policy ? "PUT" : "GET", redirect: "error",
    headers: { authorization, ...(policy && { "Content-Type": "application/json" }) },
    body: policy ? JSON.stringify(policy) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  if (response.status === 404) {
    await response.body?.cancel();
    const health = await fetch(`${base}/health`, {
      headers: { authorization }, redirect: "error", signal: AbortSignal.timeout(3000),
    });
    throw new PolicyFailure(503, health.status === 204 ? "update_needed" : "offline");
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const known = { migration_changed: true, runtime_changed: true, disk_changed: true, verification_failed: true, stale_policy: true, catalog_changed: true, managed_busy: true };
    if (typeof body?.code === "string" && Object.hasOwn(known, body.code) && [409, 422, 503].includes(response.status))
      throw new PolicyFailure(response.status, body.code);
    throw new PolicyFailure(503, "verification_failed");
  }
  const view = policyViewSchema.parse(await response.json());
  if (policy) {
    const expected = (values: unknown[]) => [...new Set(values.map((item) => JSON.stringify(item)))].sort();
    if (view.version === policy.version || JSON.stringify(expected(view.allow)) !== JSON.stringify(expected(policy.allow)) ||
        JSON.stringify(expected(view.paused)) !== JSON.stringify(expected(policy.paused)))
      throw new PolicyFailure(503, "verification_failed");
  }
  return view;
}

export async function startManager(root: string) {
  root = resolve(root);
  const token = randomBytes(32).toString("hex");
  let origin: string;
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5000, maxHeaderSize: 8192 }, async (req, res) => {
    const address = server.address();
    if (!address || typeof address === "string" || req.headers.host !== `127.0.0.1:${address.port}` ||
        (req.headers.origin !== undefined && req.headers.origin !== origin) ||
        req.headers["sec-fetch-site"] === "cross-site") {
      sendJson(res, 403, { code: "forbidden" });
      return;
    }
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const path = req.url ?? "/";
    if (req.method === "GET" && ["/", "/manager.js", "/manager.css"].includes(path)) {
      const [type, content] = path === "/" ? ["text/html", managerHtml]
        : path === "/manager.js" ? ["text/javascript", managerScript] : ["text/css", managerStyles];
      res.writeHead(200, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(content);
      return;
    }
    const selected = /^\/api\/scopes\/(0|[1-9]\d*)$/.exec(path);
    if (path !== "/api/scopes" && !selected) {
      sendJson(res, 404, { code: "not_found" });
      return;
    }
    const mutation = req.method === "PUT" && !!selected;
    if (!authorized(req, token) || (mutation && req.headers.origin !== origin)) {
      sendJson(res, 403, { code: "forbidden" });
      return;
    }
    if (req.method !== "GET" && !mutation) {
      sendJson(res, 405, { code: "invalid_request" });
      return;
    }
    try {
      const policy = mutation ? await readPolicyRequest(req) : undefined;
      const scopes = await registeredScopes(root);
      if (!selected) {
        sendJson(res, 200, scopes.map(({ id, label }) => ({ id, label })));
        return;
      }
      const scope = scopes[Number(selected[1])];
      if (!scope) throw new PolicyFailure(404, "not_found");
      sendJson(res, 200, await gatewayPolicy(scope.dir, scope.port, policy));
    } catch (error) {
      if (error instanceof PolicyFailure) sendJson(res, error.status, { code: error.code });
      else sendJson(res, 503, { code: mutation ? "verification_failed" : "offline" });
    }
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Manager requires a TCP listener");
  origin = `http://127.0.0.1:${address.port}`;
  return { server, origin, url: new URL(`${origin}/#${token}`) };
}

export async function launchManager(dir: string) {
  const { server, url } = await startManager(dir);
  const close = () => { server.close(); server.closeAllConnections(); };
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, close);
  try {
    await openAuthorization(url);
    console.log("MCP Manager opened. Press Ctrl+C to close it.");
  } catch {
    console.log(`Open this private, temporary manager link: ${url.href}\nPress Ctrl+C to close it.`);
  }
}
