// Changes that decide what runs on the user's machine but that no flowchart shows: hooks, MCP servers and scripts.
import fs from 'node:fs';
import path from 'node:path';

const SCRIPT = /\.(?:[cm]?[jt]s|py|sh|bash|zsh|ps1|psm1|bat|cmd|rb|pl|php|lua)$/i;
const TEST = /(?:^|\/)(?:tests?|__tests__|fixtures)\/|\.(?:test|spec)\.[a-z]+$/i;
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function readJson(file) {
  if (!fs.existsSync(file)) return { data: null };
  try { return { data: JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) }; } catch (e) { return { error: e.message }; }
}

// Hooks and MCP servers sit at the top of hooks.json, .mcp.json, plugin.json and settings.json, or in a marketplace entry.
function declared(data, file) {
  const hooks = new Map();
  const servers = new Map();
  const read = (o, owner) => {
    if (!isObject(o)) return;
    const prefix = owner ? `${owner}: ` : '';
    if (isObject(o.hooks)) for (const [event, groups] of Object.entries(o.hooks)) for (const g of Array.isArray(groups) ? groups : []) for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
      hooks.set(JSON.stringify([owner, event, g.matcher ?? null, h]), `${prefix}${event}${g.matcher ? ` (${g.matcher})` : ''} runs \`${[h?.command ?? h?.url ?? h?.prompt ?? h?.type ?? '?', ...(Array.isArray(h?.args) ? h.args : [])].join(' ')}\``);
    }
    if (isObject(o.mcpServers)) for (const [name, s] of Object.entries(o.mcpServers)) {
      servers.set(JSON.stringify([owner, name, s]), `${prefix}\`${name}\` (\`${[s?.command ?? s?.url ?? '?', ...(Array.isArray(s?.args) ? s.args : [])].join(' ')}\`)`);
    }
  };
  read(data, null);
  // .mcp.json may also list its servers directly, without the mcpServers key.
  if (path.posix.basename(file) === '.mcp.json' && isObject(data) && !data.mcpServers) read({ mcpServers: data }, null);
  for (const p of Array.isArray(data?.plugins) ? data.plugins : []) read(p, p?.name ?? '?');
  return { hooks, servers };
}

export function accessRisks({ baseDir, headDir, changedFiles }) {
  const out = [];
  for (const { file } of changedFiles) {
    if (!/\.json$/i.test(file)) continue;
    const a = readJson(path.join(baseDir, file));
    const b = readJson(path.join(headDir, file));
    // A test fixture is not loaded by the host; it is listed, but not at the top.
    const add = (level, text) => out.push({ level: TEST.test(file) ? 'low' : level, unit: file, text });
    if (b.error && /(?:^|\/)(?:hooks|\.mcp|plugin|marketplace|settings(?:\.local)?)\.json$/.test(file)) add('high', `Not valid JSON, so its hooks and MCP servers could not be checked: ${b.error}`);
    if (b.error) continue;
    const x = declared(a.data, file);
    const y = declared(b.data, file);
    for (const [k, t] of y.hooks) if (!x.hooks.has(k)) add('high', `New or changed hook: ${t}`);
    for (const [k, t] of y.servers) if (!x.servers.has(k)) add('high', `New or changed MCP server: ${t}`);
    for (const [k, t] of x.hooks) if (!y.hooks.has(k)) add('medium', `Hook gone or changed: ${t}`);
  }
  return out;
}

// One line per unit for its changed scripts: a flowchart says that a script runs, not what the script now does.
export function scriptRisks(units, unowned) {
  const out = [];
  const seen = new Set();
  const report = (unit, files, where) => {
    const list = (files ?? []).filter((f) => SCRIPT.test(f.file) && !TEST.test(f.file) && !seen.has(f.file));
    if (!list.length) return;
    for (const f of list) seen.add(f.file);
    out.push({ level: 'high', unit, text: `${list.length === 1 ? 'A script' : `${list.length} scripts`} ${where} changed; no flowchart shows what the new code does, so read the diff: ${list.map((f) => `\`${f.file}\` (${f.status})`).join(', ')}` });
  };
  for (const u of units) report(u.id, u.files, 'it can run');
  report('(outside every unit)', unowned, 'that no unit names');
  return out;
}
