import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { managerHtml, managerScript, managerStyles } from "./manager-page.js";

test("browser editor never retargets duplicate names across reload on desktop and mobile", async t => {
  const chrome = process.env.MANAGER_TEST_CHROME;
  if (!chrome) { t.skip("Set MANAGER_TEST_CHROME to an installed Chrome binary"); return; }
  await access(chrome);
  const profile = await mkdtemp(join(tmpdir(), "manager-browser-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const previews: { path: string; body: { version: string; name: string } }[] = [];
  let revision = 1;
  const server = createServer(async (req, res) => {
    if (req.url === "/") { res.setHeader("Content-Type", "text/html"); res.end(managerHtml); }
    else if (req.url === "/manager.js") { res.setHeader("Content-Type", "text/javascript"); res.end(managerScript); }
    else if (req.url === "/manager.css") { res.setHeader("Content-Type", "text/css"); res.end(managerStyles); }
    else {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/inventory") res.end(JSON.stringify([0, 1].map(id => ({ id: String(id), label: "Fixture scope " + id, version: `scope-${id}-revision-${revision}`, health: "verified", servers: [{ name: "duplicate", transport: "http", endpoint: "https://fixture.invalid", paused: false, grants: 0 }] }))));
      else if (req.url?.startsWith("/api/scopes/")) res.end(JSON.stringify({ version: "policy", allow: [], paused: [], servers: [{ name: "duplicate", tools: [] }] }));
      else if (req.url?.endsWith("/preview")) {
        let body = ""; for await (const chunk of req) body += chunk;
        previews.push({ path: req.url, body: JSON.parse(body) });
        res.end(JSON.stringify({ preview: "fixture-preview", operation: "edit", name: "duplicate", scope: "Fixture scope 1", fields: ["url"] }));
      } else { res.writeHead(404); res.end("{}"); }
    }
  });
  const listening = once(server, "listening"); server.listen(0, "127.0.0.1"); await listening;
  t.after(async () => { const closed = once(server, "close"); server.closeAllConnections(); server.close(); await closed; });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const child = spawn(chrome, ["--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  t.after(async () => { if (child.exitCode === null) { const exited = once(child, "exit"); child.kill(); await exited; } });
  let stderr = "";
  for await (const chunk of child.stderr) { stderr += String(chunk); if (/DevTools listening on (ws:\/\/\S+)/.test(stderr)) break; }
  const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr); assert.ok(match);
  const browser = new URL(match[1]);
  const tabs = z.array(z.object({ webSocketDebuggerUrl: z.string() })).parse(await (await fetch(`http://${browser.host}/json`)).json());
  const ws = new WebSocket(tabs[0].webSocketDebuggerUrl); await once(ws, "open");
  t.after(() => ws.close());
  let id = 0;
  const responseSchema = z.object({ id: z.number().optional(), error: z.unknown().optional(), result: z.record(z.string(), z.unknown()).optional() });
  type Response = z.infer<typeof responseSchema>;
  const waiting = new Map<number, (result: Response) => void>();
  ws.addEventListener("message", event => { const data = responseSchema.parse(JSON.parse(String(event.data))); if (data.id) { waiting.get(data.id)?.(data); waiting.delete(data.id); } });
  function call(method: string, params: object = {}) {
    let resolve!: (value: Response) => void;
    const result = new Promise<Response>(done => { resolve = done; });
    const next = ++id; waiting.set(next, resolve); ws.send(JSON.stringify({ id: next, method, params }));
    return result.then(value => { assert.equal(value.error, undefined); assert.ok(value.result); return value.result; });
  }
  async function evaluate(expression: string) {
    const result = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails)); return z.object({ value: z.unknown().optional() }).parse(result.result).value;
  }
  await call("Page.enable");
  for (const width of [1440, 390]) {
    await call("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 500 });
    await call("Page.navigate", { url: `http://127.0.0.1:${address.port}/#${"a".repeat(64)}` });
    await evaluate(`new Promise(resolve=>{const check=()=>document.querySelectorAll('.row').length===2?resolve(true):requestAnimationFrame(check);check()})`);
    await evaluate(`document.querySelectorAll('.row')[1].click()`);
    await evaluate(`new Promise(resolve=>{const check=()=>!document.getElementById('edit').disabled?resolve(true):requestAnimationFrame(check);check()})`);
    await evaluate(`document.getElementById('edit').click();document.getElementById('url').value='https://fixture.invalid/edit'`);
    assert.equal(await evaluate(`document.getElementById('scope').value`), "1");
    const originalRevision = revision;
    // Even a corrupted disabled selector cannot override the captured scope/revision.
    await evaluate(`document.getElementById('scope').value='0';document.getElementById('connection-form').requestSubmit()`);
    await evaluate(`new Promise(resolve=>{const check=()=>!document.getElementById('confirmation').hidden?resolve(true):requestAnimationFrame(check);check()})`);
    assert.deepEqual(previews.at(-1), { path: "/api/connections/1/preview", body: { version: `scope-1-revision-${originalRevision}`, operation: "edit", name: "duplicate", transport: "http", url: "https://fixture.invalid/edit" } });
    const count = previews.length;
    revision++;
    await evaluate(`document.getElementById('reload').click()`);
    await evaluate(`new Promise(resolve=>{const check=()=>!document.getElementById('reload').disabled?resolve(true):requestAnimationFrame(check);check()})`);
    assert.equal(await evaluate(`document.getElementById('editor').hidden&&document.getElementById('confirmation').hidden`), true);
    await evaluate(`document.getElementById('connection-form').dispatchEvent(new Event('submit',{cancelable:true}))`);
    assert.equal(previews.length, count);
    await evaluate(`document.getElementById('edit').click();document.getElementById('url').value='https://fixture.invalid/reopened';document.getElementById('connection-form').requestSubmit()`);
    await evaluate(`new Promise(resolve=>{const check=()=>!document.getElementById('confirmation').hidden?resolve(true):requestAnimationFrame(check);check()})`);
    assert.equal(previews.at(-1)?.path, "/api/connections/1/preview");
    assert.equal(previews.at(-1)?.body.version, `scope-1-revision-${revision}`);
    assert.equal(await evaluate(`document.documentElement.scrollWidth<=innerWidth`), true);
    if (process.env.MANAGER_TEST_SHOTS) {
      const shot = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
      await writeFile(join(process.env.MANAGER_TEST_SHOTS, `${width}-scope-reload.png`), Buffer.from(z.string().parse(shot.data), "base64"));
    }
  }
});
