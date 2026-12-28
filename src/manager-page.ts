export const managerHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>MCP Manager</title><link rel="stylesheet" href="/manager.css"><script defer src="/manager.js"></script></head>
<body><main><h1>MCP Manager</h1><p>Manage exact tool permissions for an existing scope.</p>
<div class="controls"><label for="scope">Scope</label><select id="scope" disabled><option>Loading scopes…</option></select><button id="reload" type="button">Reload</button></div>
<p id="status" role="status" aria-live="polite"></p>
<section aria-label="Server and tool permissions" id="catalog"></section>
<section id="pending" hidden aria-labelledby="pending-title"><h2 id="pending-title">Pending changes</h2><ul id="changes"></ul>
<button id="apply" type="button" disabled>Save / Apply</button> <button id="discard" type="button">Discard changes</button></section>
</main></body></html>`;

export const managerStyles = `:root { color-scheme: light dark; font: 100%/1.5 system-ui, sans-serif; }
body { margin: 0; }
main { max-width: 60rem; margin: auto; padding: 1.5rem; }
h1 { margin: 0; } h2 { margin: 0 0 .5rem; font-size: 1.12rem; }
.controls { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; }
select, button, input { font: inherit; } select { min-width: 10rem; max-width: 100%; }
button, select { min-height: 2rem; } #status { min-height: 1.5em; }
fieldset { min-width: 0; margin: 0 0 1rem; padding: .6rem 1rem 1rem; border: 1px solid GrayText; }
legend { font-weight: 650; overflow-wrap: anywhere; }
fieldset label { display: flex; align-items: baseline; gap: .5rem; min-height: 1.9rem; overflow-wrap: anywhere; }
fieldset p { margin: .3rem 0; } .tools { margin: .5rem 0 0; padding: 0; list-style: none; }
#pending { border-top: 1px solid GrayText; padding-top: 1rem; }
#changes { overflow-wrap: anywhere; }
`;

export const managerScript = String.raw`
'use strict';
const token = location.hash.slice(1);
history.replaceState(null, '', '/');
const scope = document.getElementById('scope');
const reload = document.getElementById('reload');
const catalog = document.getElementById('catalog');
const status = document.getElementById('status');
const pending = document.getElementById('pending');
const changes = document.getElementById('changes');
const apply = document.getElementById('apply');
const discard = document.getElementById('discard');
let baseline, selected, paused, scopeId, busy = false, blocked = false, scopesLoaded = false;
const errors = {
  forbidden: 'Session unavailable. Open a new manager from the CLI.',
  update_needed: 'This gateway needs an update. Run kz-codemode update separately, then reload here.',
  offline: 'Gateway or managed scope is offline.',
  migration_changed: 'Migration is inactive or provider files changed. Run kz-codemode doctor.',
  runtime_changed: 'Gateway changed or is restarting.',
  disk_changed: 'Stored policy or gateway configuration changed outside this session.',
  stale_policy: 'A different session saved a newer policy.',
  catalog_changed: 'The tool catalog changed. Reload and review your selections.',
  managed_busy: 'Another managed operation is in progress.',
  verification_failed: 'Could not verify the live and saved policy.',
};
async function api(path, policy) {
  const res = await fetch('/api/scopes' + path, {
    method: policy ? 'PUT' : 'GET',
    headers: { Authorization: 'Bearer ' + token, ...(policy && { 'Content-Type': 'application/json' }) },
    body: policy ? JSON.stringify(policy) : undefined,
  });
  const value = await res.json();
  if (!res.ok) throw new Error(errors[value.code] || 'Request failed.');
  return value;
}
const keyOf = (server, tool) => JSON.stringify([server, tool]);
function resetDraft() {
  selected = new Set(baseline.allow.map(({server, tool}) => keyOf(server, tool)));
  paused = new Set(baseline.paused);
}
function preview() {
  const result = [];
  if (!baseline) return result;
  const original = new Set(baseline.allow.map(({server, tool}) => keyOf(server, tool)));
  for (const key of new Set([...original, ...selected])) {
    if (original.has(key) === selected.has(key)) continue;
    const [server, tool] = JSON.parse(key);
    result.push((selected.has(key) ? 'Allow ' : 'Revoke ') + server + ' / ' + tool);
  }
  for (const name of new Set([...baseline.paused, ...paused])) {
    if (baseline.paused.includes(name) === paused.has(name)) continue;
    result.push((paused.has(name) ? 'Pause ' : 'Resume ') + name);
  }
  return result;
}
function syncControls() {
  const delta = preview();
  changes.replaceChildren(...delta.map((text) => {
    const li = document.createElement('li');
    li.textContent = text;
    return li;
  }));
  pending.hidden = !delta.length;
  apply.disabled = busy || blocked || !delta.length;
  discard.disabled = busy;
  reload.disabled = busy;
  scope.disabled = busy || !scopesLoaded || !scope.options.length;
  for (const field of catalog.querySelectorAll('fieldset')) field.disabled = busy || blocked;
}
function checkbox(parent, text, value, disabled, change) {
  const label = document.createElement('label');
  const input = document.createElement('input');
  input.type = 'checkbox'; input.checked = value; input.disabled = disabled;
  label.append(input, document.createTextNode(text));
  parent.append(label);
  input.addEventListener('change', () => { change(input.checked); syncControls(); });
}
function renderCatalog() {
  catalog.replaceChildren();
  if (!baseline) return;
  const groups = new Map(baseline.servers.map((server) => [server.name, { available: true, tools: [...server.tools] }]));
  for (const name of baseline.paused) if (!groups.has(name)) groups.set(name, { available: false, tools: [] });
  for (const {server, tool} of baseline.allow) {
    if (!groups.has(server)) groups.set(server, { available: false, tools: [] });
    const { tools } = groups.get(server);
    if (!tools.some(({name}) => name === tool)) tools.push({name: tool, unavailable: true});
  }
  for (const [name, { available, tools }] of groups) {
    const field = document.createElement('fieldset');
    const legend = document.createElement('legend');
    legend.textContent = name;
    field.append(legend);
    checkbox(field, 'Pause server (keep selections)', paused.has(name), (!available && !paused.has(name)) || name.includes('*'), (checked) => {
      if (checked) paused.add(name); else paused.delete(name);
    });
    const list = document.createElement('ul'); list.className = 'tools';
    for (const tool of tools) {
      const li = document.createElement('li');
      const key = keyOf(name, tool.name);
      checkbox(li, tool.name + (tool.unavailable ? ' (not in live catalog)' : tool.grantable ? '' : ' (cannot grant)'), selected.has(key), !tool.unavailable && !tool.grantable, (checked) => {
        if (checked) selected.add(key); else selected.delete(key);
      });
      list.append(li);
    }
    if (tools.length) field.append(list);
    else { const p = document.createElement('p'); p.textContent = 'No tools in the live catalog.'; field.append(p); }
    catalog.append(field);
  }
}
async function load() {
  busy = true; blocked = false; baseline = undefined; renderCatalog(); syncControls();
  status.textContent = 'Loading saved permissions…';
  try {
    const scopes = await api('');
    scopesLoaded = true;
    scope.replaceChildren(...scopes.map((entry) => new Option(entry.label, entry.id)));
    if (scopes.some(({id}) => id === scopeId)) scope.value = scopeId;
    scopeId = scope.value;
    if (!scopeId) { status.textContent = 'No managed scopes found.'; return; }
    baseline = await api('/' + scopeId);
    resetDraft(); renderCatalog(); status.textContent = 'Saved policy verified by the live gateway.';
  } catch (err) { status.textContent = err.message; }
  finally { busy = false; syncControls(); }
}
scope.addEventListener('change', () => {
  if (preview().length && !confirm('Discard unsaved changes and switch scopes?')) { scope.value = scopeId; return; }
  scopeId = scope.value; void load();
});
reload.addEventListener('click', () => { if (!preview().length || confirm('Discard the draft and reload saved policy?')) void load(); });
discard.addEventListener('click', () => { resetDraft(); renderCatalog(); syncControls(); reload.focus(); });
apply.addEventListener('click', async () => {
  if (busy || blocked || !preview().length) return;
  const allow = [...selected].map((key) => { const [server, tool] = JSON.parse(key); return {server, tool}; });
  busy = true; syncControls(); status.textContent = 'Saving and verifying policy…';
  try {
    baseline = await api('/' + scopeId, {version: baseline.version, allow, paused: [...paused]});
    resetDraft(); renderCatalog(); status.textContent = 'Applied. The live gateway confirmed the saved policy.';
    reload.focus();
  } catch (err) {
    blocked = true;
    status.textContent = err.message + ' Apply not confirmed; reload before retrying.';
  } finally { busy = false; syncControls(); }
});
if (/^[a-f0-9]{64}$/.test(token)) void load();
else { reload.disabled = true; status.textContent = errors.forbidden; }
`;
