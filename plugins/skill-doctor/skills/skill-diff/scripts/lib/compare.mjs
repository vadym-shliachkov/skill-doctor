// Compares two schem-it analyses of the same skill or plugin: units, frontmatter, script-found facts and flowcharts.
import { scriptRisks } from './access.mjs';

const norm = (s) => String(s ?? '').toLowerCase().replace(/[`"'“”‘’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'for', 'with', 'on', 'it', 'its', 'is', 'each', 'every', 'from', 'into', 'by', 'as', 'at']);
const tokens = (s) => new Set(norm(s).split(' ').filter((t) => t && !STOP.has(t)));
function jaccard(a, b) {
  if (!a.size && !b.size) return 1;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

const FRONTMATTER_KEYS = ['name', 'description', 'allowed-tools', 'argument-hint', 'model', 'tools', 'disable-model-invocation', 'context', 'agent'];
const NODE_FIELDS = ['target', 'calls', 'parallel', 'command', 'path', 'user', 'direction', 'count'];

const listOf = (v) => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(/,(?![^()]*\))/).map((s) => s.trim()).filter(Boolean) : []);

export function frontmatterChanges(a = {}, b = {}) {
  const out = [];
  for (const key of FRONTMATTER_KEYS) {
    const x = a[key];
    const y = b[key];
    if (JSON.stringify(x ?? null) === JSON.stringify(y ?? null)) continue;
    if (key === 'allowed-tools' || key === 'tools') {
      const xs = new Set(listOf(x));
      const ys = new Set(listOf(y));
      const added = [...ys].filter((t) => !xs.has(t));
      const removed = [...xs].filter((t) => !ys.has(t));
      // A skill's allowed-tools are pre-approved (used without asking), so each new entry widens access. An agent's
      // tools are a limit, and no list at all means every tool: a new entry, or dropping the list, widens it.
      const widened = key === 'allowed-tools' ? added.length > 0 : (x !== undefined && (added.length > 0 || y === undefined));
      out.push({ key, before: x ?? null, after: y ?? null, added, removed, widened });
    } else out.push({ key, before: x ?? null, after: y ?? null });
  }
  return out;
}

const factKey = (f) => JSON.stringify([f.kind, f.role ?? null, f.path ?? f.mention ?? f.agentType ?? f.target ?? null, Boolean(f.negated)]);
function factLabel(f) {
  const what = f.path ?? f.mention ?? f.agentType ?? f.target ?? '?';
  const kind = f.kind === 'file' ? (f.role ?? 'file') : f.kind === 'dispatch' ? 'agent' : f.kind;
  return `${f.negated ? 'not ' : ''}${kind} \`${what}\``;
}

export function factChanges(a = [], b = []) {
  const ka = new Map(a.map((f) => [factKey(f), f]));
  const kb = new Map(b.map((f) => [factKey(f), f]));
  return {
    added: [...kb].filter(([k]) => !ka.has(k)).map(([, f]) => ({ label: factLabel(f), fact: f.id, source: f.source })),
    removed: [...ka].filter(([k]) => !kb.has(k)).map(([, f]) => ({ label: factLabel(f), fact: f.id, source: f.source })),
  };
}

// ------------------------------------------------------------ flowcharts

export function unitGraph(model, skillNode) {
  if (!model) return null;
  const nodes = model.nodes.filter((n) => n.parent === skillNode && !n.layer);
  if (!nodes.length) return null;
  const ids = new Set(nodes.map((n) => n.id));
  const edges = model.edges.filter((e) => !e.layer && ids.has(e.from) && ids.has(e.to));
  const problems = (model.problems ?? []).filter((p) => p.unit === skillNode);
  return { nodes, edges, problems };
}

function similarity(x, y) {
  if (x.kind !== y.kind) return 0;
  const label = jaccard(tokens(x.label), tokens(y.label));
  const both = jaccard(tokens(`${x.label} ${x.role}`), tokens(`${y.label} ${y.role}`));
  let s = Math.max(label, 0.85 * both);
  for (const f of ['target', 'command', 'path']) if (x[f] && x[f] === y[f]) s = Math.max(s, 0.9);
  return s;
}

export function matchNodes(A, B) {
  const pairs = new Map();
  const usedB = new Set();
  const sig = (n) => `${n.kind}|${norm(n.label)}`;
  // Start and end are one each by construction.
  for (const kind of ['start']) {
    const a = A.filter((n) => n.kind === kind);
    const b = B.filter((n) => n.kind === kind);
    if (a.length === 1 && b.length === 1) { pairs.set(a[0].id, b[0].id); usedB.add(b[0].id); }
  }
  const bySig = new Map();
  for (const n of B) if (!usedB.has(n.id)) bySig.set(sig(n), [...(bySig.get(sig(n)) ?? []), n]);
  for (const n of A) {
    if (pairs.has(n.id)) continue;
    const c = (bySig.get(sig(n)) ?? []).filter((x) => !usedB.has(x.id));
    if (c.length >= 1) { pairs.set(n.id, c[0].id); usedB.add(c[0].id); }
  }
  const cands = [];
  for (const a of A) {
    if (pairs.has(a.id)) continue;
    for (const b of B) if (!usedB.has(b.id)) { const s = similarity(a, b); if (s >= 0.45) cands.push([s, a.id, b.id]); }
  }
  cands.sort((x, y) => y[0] - x[0]);
  for (const [, a, b] of cands) if (!pairs.has(a) && !usedB.has(b)) { pairs.set(a, b); usedB.add(b); }
  return pairs;
}

const show = (v) => (v === undefined || v === null ? '—' : typeof v === 'string' ? v : JSON.stringify(v));
const edgeKey = (from, to, e) => `${from}|${to}|${e.kind}|${norm(e.label)}`;

export function flowChanges(ga, gb) {
  if (!ga || !gb) return null;
  const pairs = matchNodes(ga.nodes, gb.nodes);
  const back = new Map([...pairs].map(([a, b]) => [b, a]));
  const byA = new Map(ga.nodes.map((n) => [n.id, n]));
  const byB = new Map(gb.nodes.map((n) => [n.id, n]));
  const changes = [];
  for (const n of gb.nodes) if (!back.has(n.id) && n.kind !== 'end') changes.push({ type: 'step-added', head: n.id, label: n.label, kind: n.kind, text: `Added ${n.kind} "${n.label}"`, headSource: n.source });
  for (const n of ga.nodes) if (!pairs.has(n.id) && n.kind !== 'end') changes.push({ type: 'step-removed', base: n.id, label: n.label, kind: n.kind, text: `Removed ${n.kind} "${n.label}"`, baseSource: n.source });
  for (const [ia, ib] of pairs) {
    const a = byA.get(ia);
    const b = byB.get(ib);
    const diffs = [];
    for (const f of NODE_FIELDS) if (JSON.stringify(a[f] ?? null) !== JSON.stringify(b[f] ?? null)) diffs.push({ field: f, before: a[f] ?? null, after: b[f] ?? null });
    const la = JSON.stringify([...(a.loads ?? [])].sort());
    const lb = JSON.stringify([...(b.loads ?? [])].sort());
    if (la !== lb) diffs.push({ field: 'loads', before: a.loads ?? null, after: b.loads ?? null });
    if (norm(a.label) !== norm(b.label) && jaccard(tokens(a.label), tokens(b.label)) < 0.5) diffs.push({ field: 'label', before: a.label, after: b.label });
    if (diffs.length) changes.push({ type: 'step-changed', base: ia, head: ib, label: b.label, kind: b.kind, diffs, text: `Changed "${b.label}": ${diffs.map((d) => `${d.field} ${show(d.before)} → ${show(d.after)}`).join('; ')}`, baseSource: a.source, headSource: b.source });
  }
  // Edges are compared through the node matching, so a renamed step does not count as a re-wired one.
  const mapA = (id) => pairs.get(id) ?? `base:${id}`;
  const ea = new Map(ga.edges.map((e) => [edgeKey(mapA(e.from), mapA(e.to), e), e]));
  const eb = new Map(gb.edges.map((e) => [edgeKey(e.from, e.to, e), e]));
  const endLabel = (g, id) => (g.get(id)?.label ?? id);
  for (const [k, e] of eb) {
    if (ea.has(k)) continue;
    // A link to or from a new step is part of adding that step.
    if (!back.has(e.from) || !back.has(e.to)) continue;
    changes.push({ type: e.kind === 'flow' ? 'link-added' : `${e.kind}-added`, head: e.from, to: e.to, text: `New ${e.kind === 'flow' ? 'path' : e.kind} "${endLabel(byB, e.from)}" → "${endLabel(byB, e.to)}"${e.label ? ` (${e.label})` : ''}`, headSource: e.source });
  }
  for (const [k, e] of ea) {
    if (eb.has(k)) continue;
    if (!pairs.has(e.from) || !pairs.has(e.to)) continue;
    changes.push({ type: e.kind === 'flow' ? 'link-removed' : `${e.kind}-removed`, base: e.from, text: `Removed ${e.kind === 'flow' ? 'path' : e.kind} "${endLabel(byA, e.from)}" → "${endLabel(byA, e.to)}"${e.label ? ` (${e.label})` : ''}`, baseSource: e.source });
  }
  return { pairs, changes };
}

// ------------------------------------------------------------ risks

const writesOf = (g) => (g?.edges ?? []).filter((e) => e.kind === 'writes').map((e) => ({ edge: e, path: g.nodes.find((n) => n.id === e.to)?.path })).filter((w) => w.path);

// A write is dismissed when the changes that introduced it were dropped as not real: those of the file's own block or of
// the link to it, else the new step that writes it.
function writeDropped(edge, flow) {
  const gone = flow.dropped ?? [];
  const about = (list) => {
    const own = list.filter((c) => (c.head === edge.to && c.type.startsWith('step-')) || (c.type === 'writes-added' && c.head === edge.from && c.to === edge.to));
    return own.length ? own : list.filter((c) => c.type === 'step-added' && c.head === edge.from);
  };
  const all = about([...flow.changes, ...gone]);
  return all.length > 0 && all.every((c) => gone.includes(c));
}

// A new unit has no earlier version to compare with, so what it is allowed to do is reported outright.
export function addedRisks({ unit, kind, frontmatter = {} }) {
  const tools = listOf(frontmatter['allowed-tools']);
  if (tools.length) return [{ level: 'high', unit, text: `New ${kind} that pre-approves ${tools.map((t) => `\`${t}\``).join(', ')} (\`allowed-tools\`)` }];
  if (kind === 'agent' && !listOf(frontmatter.tools).length) return [{ level: 'high', unit, text: 'New agent with no `tools` list, so it gets every tool' }];
  return [];
}

export function risks({ unit, fm, flow, ga, gb, facts }) {
  const out = [];
  const add = (level, text, ref) => out.push({ level, unit, text, ...(ref ? { ref } : {}) });
  for (const c of fm) {
    if (c.key === 'allowed-tools' && c.widened) add('high', `\`allowed-tools\` pre-approves more: adds ${c.added.map((t) => `\`${t}\``).join(', ')}`);
    if (c.key === 'tools' && c.widened) add('high', `The agent's \`tools\` widened${c.after === null ? ': the list was removed, so it gets every tool' : `: adds ${c.added.map((t) => `\`${t}\``).join(', ')}`}`);
    if (c.key === 'description') add('medium', 'The description changed, so when the skill is picked may have changed (run trigger-check)');
    if (c.key === 'model' || c.key === 'context' || c.key === 'agent') add('low', `\`${c.key}\` changed: ${show(c.before)} → ${show(c.after)}`);
  }
  if (flow) {
    const byA = new Map(ga.nodes.map((n) => [n.id, n]));
    const byB = new Map(gb.nodes.map((n) => [n.id, n]));
    const dismissed = new Set((flow.dropped ?? []).filter((c) => c.type.startsWith('step-') && c.base).map((c) => c.base));
    for (const n of ga.nodes) {
      if (!n.user || dismissed.has(n.id)) continue;
      const m = flow.pairs.get(n.id);
      if (!m || !byB.get(m)?.user) add('high', `A step that waits for the user is gone: "${n.label}"`, n.source);
    }
    for (const c of flow.changes) {
      if (c.type === 'step-added' && byB.get(c.head)?.user) add('low', `New step that waits for the user: "${c.label}"`);
      if (c.type === 'step-added' && byB.get(c.head)?.command) add('medium', `Runs a new command: \`${byB.get(c.head).command}\``, c.headSource);
      if (c.type === 'step-added' && byB.get(c.head)?.kind === 'subprocess') add('medium', `Calls something new: ${byB.get(c.head).target ?? c.label}`, c.headSource);
      if (c.type === 'step-removed' && byA.get(c.base)?.kind === 'subprocess') add('medium', `No longer calls ${byA.get(c.base).target ?? c.label}`, c.baseSource);
      if (c.type === 'step-removed' && byA.get(c.base)?.kind === 'decision') add('medium', `A decision is gone: "${c.label}"`, c.baseSource);
      if (c.type === 'step-changed') for (const d of c.diffs) if (d.field === 'command' || d.field === 'target') add('medium', `"${c.label}" now ${d.field === 'command' ? 'runs' : 'calls'} \`${show(d.after)}\` instead of \`${show(d.before)}\``, c.headSource);
    }
    const wa = new Set(writesOf(ga).map((w) => w.path));
    const wb = new Set(writesOf(gb).filter((w) => !writeDropped(w.edge, flow)).map((w) => w.path));
    for (const p of wb) if (!wa.has(p)) add('medium', `Writes a new file: \`${p}\``);
  } else if (facts) {
    for (const f of facts.added) if (/^(script|agent|skill)/.test(f.label)) add('medium', `Now names ${f.label}`, f.source);
    for (const f of facts.removed) if (/^(script|agent|skill)/.test(f.label)) add('medium', `No longer names ${f.label}`, f.source);
  }
  return out;
}

// ------------------------------------------------------------ whole run

// `access` holds what accessRisks (access.mjs) found in the changed JSON files.
export function compareSides({ base, head, changedFiles, dropped = new Set(), access = [] }) {
  const ids = [...new Set([...base.scan.units.map((u) => u.id), ...head.scan.units.map((u) => u.id)])].sort();
  const units = [];
  let n = 0;
  const entries = ids.map((id) => {
    const ua = base.scan.units.find((u) => u.id === id);
    const ub = head.scan.units.find((u) => u.id === id);
    const ia = ua && base.inventory.units?.[id];
    const ib = ub && head.inventory.units?.[id];
    return { id, ua, ub, ia, ib, unit: ub ?? ua, files: unitFiles(ub ?? ua, ib ?? ia, ia) };
  });
  const touchedBy = new Map(entries.map((e) => [e.id, []]));
  for (const f of changedFiles) for (const e of owners(f.file, entries)) touchedBy.get(e.id).push(f);
  for (const { id, ua, ub, ia, ib } of entries) {
    const touched = touchedBy.get(id);
    const status = !ua ? 'added' : !ub ? 'removed' : touched.length ? 'changed' : 'same';
    const entry = { id, kind: (ub ?? ua).kind, status, files: touched.map(({ patch: _p, ...f }) => f) };
    if (status === 'changed') {
      entry.frontmatter = frontmatterChanges(ia?.frontmatter, ib?.frontmatter);
      entry.facts = factChanges(ia?.facts, ib?.facts);
      const ga = unitGraph(base.model, ua.skillNode);
      const gb = unitGraph(head.model, ub.skillNode);
      const flow = flowChanges(ga, gb);
      entry.analysed = Boolean(flow);
      if (flow) {
        for (const c of flow.changes) c.id = `c${++n}`;
        entry.flow = flow.changes.filter((c) => !dropped.has(c.id));
        entry.dropped = flow.changes.filter((c) => dropped.has(c.id)).map((c) => c.id);
        entry.pairs = Object.fromEntries(flow.pairs);
        entry.problems = { before: count(ga.problems), after: count(gb.problems), added: newProblems(ga.problems, gb.problems) };
      }
      const kept = flow ? { ...flow, changes: entry.flow, dropped: flow.changes.filter((c) => dropped.has(c.id)) } : null;
      entry.risks = risks({ unit: id, fm: entry.frontmatter, flow: kept, ga, gb, facts: flow ? null : entry.facts });
    } else if (status === 'added' && ib) {
      entry.frontmatter = frontmatterChanges({}, ib.frontmatter);
      entry.risks = addedRisks({ unit: id, kind: ub.kind, frontmatter: ib.frontmatter });
    }
    units.push(entry);
  }
  const unowned = changedFiles.filter((f) => !units.some((u) => u.files.some((x) => x.file === f.file))).map(({ patch: _p, ...f }) => f);
  const fileRisks = [...access, ...scriptRisks(units, unowned)];
  return {
    units,
    unowned,
    fileRisks,
    counts: {
      changed: units.filter((u) => u.status === 'changed').length,
      added: units.filter((u) => u.status === 'added').length,
      removed: units.filter((u) => u.status === 'removed').length,
      same: units.filter((u) => u.status === 'same').length,
      risks: units.reduce((s, u) => s + (u.risks?.length ?? 0), 0) + fileRisks.length,
    },
  };
}

function count(problems = []) {
  const c = { error: 0, warning: 0, info: 0 };
  for (const p of problems) c[p.severity] = (c[p.severity] ?? 0) + 1;
  return c;
}

// Problems the script found are worded the same in both runs; an analyst's are not, so only theirs by count.
function newProblems(a = [], b = []) {
  const keys = new Set(a.filter((p) => p.by === 'script').map((p) => `${p.kind}|${p.message}`));
  return b.filter((p) => p.by === 'script' && !keys.has(`${p.kind}|${p.message}`)).map((p) => ({ severity: p.severity, kind: p.kind, message: p.message }));
}

// The files of a unit, relative to the analysed root: its own file plus what the inventory lists next to it.
export function unitFiles(u, inv, invOther) {
  const dir = u.file.includes('/') ? u.file.slice(0, u.file.lastIndexOf('/')) : '';
  const join = (f) => (dir ? `${dir}/${f}` : f).replace(/^\.\//, '');
  const out = new Set([u.file]);
  for (const i of [inv, invOther]) for (const f of i?.files ?? []) out.add(join(f));
  for (const i of [inv, invOther]) for (const f of i?.facts ?? []) if (f.resolved) out.add(f.resolved);
  // A skill also owns everything else in its folder (scripts, templates the text does not name).
  return { has: (f) => out.has(f) || (u.kind === 'skill' && dir !== '' && f.startsWith(`${dir}/`)) };
}

// Which units a changed file belongs to: the unit whose own file it is, else every unit that lists or contains it.
export function owners(file, entries) {
  const exact = entries.filter((e) => e.unit.file === file);
  return exact.length ? exact : entries.filter((e) => e.files.has(file));
}
