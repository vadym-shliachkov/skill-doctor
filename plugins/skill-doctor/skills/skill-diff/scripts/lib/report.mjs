import { unitGraph } from './compare.mjs';

const esc = (s) => String(s ?? '').replace(/"/g, '#quot;').replace(/[<>]/g, (c) => (c === '<' ? '#lt;' : '#gt;')).replace(/\n/g, ' ');
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const short = (s, n = 160) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const ref = (src) => (src ? ` (${src.file}:${src.lines?.[0] ?? '?'})` : '');

const SHAPE = {
  start: (l) => `(["${l}"])`, end: (l) => `(["${l}"])`, decision: (l) => `{"${l}"}`, io: (l) => `[/"${l}"/]`,
  subprocess: (l) => `[["${l}"]]`, storage: (l) => `[("${l}")]`, process: (l) => `["${l}"]`,
};

// The new version's chart with added and changed steps marked, and the removed ones drawn dashed where they used to be.
export function mermaidFor(unit, base, head) {
  const ga = unitGraph(base.model, unit.skillNodeBase);
  const gb = unitGraph(head.model, unit.skillNodeHead);
  if (!ga || !gb || !unit.flow) return null;
  const pairs = new Map(Object.entries(unit.pairs ?? {}));
  const added = new Set(unit.flow.filter((c) => c.type === 'step-added').map((c) => c.head));
  const changed = new Set(unit.flow.filter((c) => c.type === 'step-changed').map((c) => c.head));
  const removed = new Set(unit.flow.filter((c) => c.type === 'step-removed').map((c) => c.base));
  const idOf = new Map();
  const nid = (key) => { if (!idOf.has(key)) idOf.set(key, `n${idOf.size + 1}`); return idOf.get(key); };
  const lines = ['flowchart TD'];
  for (const n of gb.nodes) lines.push(`  ${nid(`h:${n.id}`)}${(SHAPE[n.kind] ?? SHAPE.process)(esc(n.label))}${added.has(n.id) ? ':::added' : changed.has(n.id) ? ':::changed' : ''}`);
  for (const n of ga.nodes) if (removed.has(n.id)) lines.push(`  ${nid(`b:${n.id}`)}${(SHAPE[n.kind] ?? SHAPE.process)(esc(`${n.label} (removed)`))}:::removed`);
  for (const e of gb.edges) lines.push(`  ${nid(`h:${e.from}`)} ${e.kind === 'flow' ? '-->' : '-.->'}${e.label ? `|"${esc(e.label)}"|` : ''} ${nid(`h:${e.to}`)}`);
  const at = (id) => (removed.has(id) ? nid(`b:${id}`) : pairs.has(id) ? nid(`h:${pairs.get(id)}`) : null);
  for (const e of ga.edges) {
    if (!removed.has(e.from) && !removed.has(e.to)) continue;
    const a = at(e.from);
    const b = at(e.to);
    if (a && b) lines.push(`  ${a} -.-x ${b}`);
  }
  lines.push('  classDef added fill:#d9f2d9,stroke:#2e7d32,color:#1b3d1b');
  lines.push('  classDef changed fill:#fff1cc,stroke:#b7791f,color:#4a3300');
  lines.push('  classDef removed fill:#fde2e2,stroke:#c62828,color:#5c1111,stroke-dasharray:4 3');
  return lines.join('\n');
}

export function renderDiff(result, { base, head, labels }) {
  const L = [];
  const { counts } = result;
  L.push(`# Skill diff: ${labels.base} → ${labels.head}`);
  L.push('');
  L.push(`Target: \`${labels.target}\`. ${counts.changed} unit(s) changed, ${counts.added} added, ${counts.removed} removed, ${counts.same} unchanged.${result.mode === 'quick' ? ' Quick mode: compared the files and what the script finds in them (scripts, references, skill and agent calls), not the flowcharts.' : ''}`);
  const risks = [...result.units.flatMap((u) => u.risks ?? []), ...(result.fileRisks ?? [])];
  const cameOrWent = result.units.filter((x) => x.status === 'added' || x.status === 'removed');
  L.push('');
  L.push('## Look at these first');
  L.push('');
  if (!risks.length && !cameOrWent.length) L.push('Nothing that widens access, drops a check with the user or changes what runs or is called.');
  const order = { high: 0, medium: 1, low: 2 };
  for (const r of risks.sort((a, b) => order[a.level] - order[b.level])) L.push(`- **${r.level}** · \`${r.unit}\` · ${r.text}${ref(r.ref)}`);
  for (const u of cameOrWent) L.push(`- **medium** · \`${u.id}\` · ${u.kind} ${u.status}`);
  for (const u of result.units.filter((x) => x.status !== 'same')) {
    L.push('');
    L.push(`## \`${u.id}\` (${u.kind}, ${u.status})`);
    if (u.files?.length) {
      L.push('');
      L.push(`Files: ${u.files.map((f) => `\`${f.file}\` ${f.binary ? `(binary, ${f.status})` : f.status === 'modified' ? `+${f.added} −${f.removed}` : f.status}`).join(', ')}`);
    }
    if (u.frontmatter?.length) {
      L.push('');
      L.push('| Frontmatter | Before | After |');
      L.push('|---|---|---|');
      for (const c of u.frontmatter) L.push(`| \`${c.key}\` | ${cell(short(c.before === null ? '—' : typeof c.before === 'string' ? c.before : JSON.stringify(c.before)))} | ${cell(short(c.after === null ? '—' : typeof c.after === 'string' ? c.after : JSON.stringify(c.after)))} |`);
    }
    if (u.status !== 'changed') continue;
    if (u.analysed && u.flow) {
      L.push('');
      if (!u.flow.length) L.push('The flowchart is the same: the text changed without changing the steps, calls or files.');
      else {
        L.push('**What the flow does differently**');
        L.push('');
        for (const c of u.flow) L.push(`- ${c.text}${ref(c.headSource ?? c.baseSource)} <sub>${c.id}</sub>`);
      }
      const p = u.problems;
      if (p && (JSON.stringify(p.before) !== JSON.stringify(p.after) || p.added.length)) {
        L.push('');
        L.push(`Problems schem-it finds: ${p.before.error} errors, ${p.before.warning} warnings before; ${p.after.error} errors, ${p.after.warning} warnings after.`);
        for (const x of p.added) L.push(`- new ${x.severity}: ${short(x.message, 220)}`);
      }
      const m = mermaidFor({ ...u, skillNodeBase: base.scan.units.find((x) => x.id === u.id)?.skillNode, skillNodeHead: head.scan.units.find((x) => x.id === u.id)?.skillNode }, base, head);
      if (m && u.flow.length) {
        L.push('');
        L.push('<details><summary>New flowchart, changes marked</summary>');
        L.push('');
        L.push('```mermaid');
        L.push(m);
        L.push('```');
        L.push('');
        L.push('</details>');
      }
    } else {
      L.push('');
      if (u.facts.added.length || u.facts.removed.length) {
        L.push('**What the text names differently**');
        L.push('');
        for (const f of u.facts.added) L.push(`- now names ${f.label}${ref(f.source)}`);
        for (const f of u.facts.removed) L.push(`- no longer names ${f.label}${ref(f.source)}`);
      } else if (u.files.some((f) => /\.md$/i.test(f.file))) L.push('The scripts, references, skills and agents the text names are the same; the change is in the wording. Read the file diff for what it does.');
      else L.push('Only files the instructions use changed (scripts, data, templates); the instructions themselves did not. Read the file diff for what they now do.');
    }
  }
  if (result.unowned?.length) {
    L.push('');
    L.push('## Other changed files');
    L.push('');
    for (const f of result.unowned) L.push(`- \`${f.file}\` ${f.binary ? `(binary, ${f.status})` : f.status === 'modified' ? `+${f.added} −${f.removed}` : f.status}`);
  }
  const same = result.units.filter((u) => u.status === 'same');
  if (same.length) {
    L.push('');
    L.push(`Unchanged: ${same.map((u) => `\`${u.id}\``).join(', ')}.`);
  }
  if (result.mode !== 'quick') {
    L.push('');
    L.push(`Each version's flowchart comes from its own analysis, and every reported change was checked against the text diff${result.dropped ? `; ${result.dropped} change(s) with no basis in the text were dropped` : ''}.`);
  }
  return `${L.join('\n')}\n`;
}
