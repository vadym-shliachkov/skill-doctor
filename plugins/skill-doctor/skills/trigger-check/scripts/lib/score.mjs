// Checks the prompt set, deals it into blind batches, and scores the router's picks against what was expected.
const KINDS = new Set(['should', 'near-miss', 'boundary']);

export function validatePrompts(doc, catalog) {
  const errors = [];
  const ids = new Set(catalog.skills.map((s) => s.id));
  const targets = new Set(catalog.skills.filter((s) => s.origin === 'target' && !s.manualOnly).map((s) => s.id));
  const list = Array.isArray(doc?.prompts) ? doc.prompts : null;
  if (!list) return { ok: false, errors: [{ path: '$.prompts', message: 'Expected {"prompts": [...]}' }] };
  const seen = new Set();
  list.forEach((p, i) => {
    const at = `$.prompts[${i}]`;
    if (!p || typeof p !== 'object') { errors.push({ path: at, message: 'Not an object' }); return; }
    if (!targets.has(p.skill)) errors.push({ path: `${at}.skill`, message: `"${p.skill}" is not one of the skills being checked: ${[...targets].join(', ')}` });
    if (!KINDS.has(p.kind)) errors.push({ path: `${at}.kind`, message: 'Use "should", "near-miss" or "boundary"' });
    if (p.expect !== 'none' && !ids.has(p.expect)) errors.push({ path: `${at}.expect`, message: `"${p.expect}" is not in the catalog; use a skill id from catalog.json or "none"` });
    if (p.kind === 'should' && p.expect !== p.skill) errors.push({ path: `${at}.expect`, message: 'A "should" prompt expects the skill it was written for' });
    if (p.kind === 'near-miss' && p.expect === p.skill) errors.push({ path: `${at}.expect`, message: 'A "near-miss" prompt must expect another skill or "none"' });
    if (typeof p.prompt !== 'string' || p.prompt.trim().length < 8) errors.push({ path: `${at}.prompt`, message: 'Write the request as the user would type it (8 characters or more)' });
    else if (p.prompt.length > 1500) errors.push({ path: `${at}.prompt`, message: 'Keep a prompt under 1500 characters' });
    const key = String(p.prompt ?? '').trim().toLowerCase();
    if (seen.has(key)) errors.push({ path: `${at}.prompt`, message: 'Duplicate prompt' });
    seen.add(key);
  });
  for (const t of targets) {
    if (!list.some((p) => p.skill === t && p.kind === 'should')) errors.push({ path: '$.prompts', message: `No "should" prompt for ${t}` });
    if (!list.some((p) => p.skill === t && p.kind !== 'should')) errors.push({ path: '$.prompts', message: `No "near-miss" or "boundary" prompt for ${t}` });
  }
  return { ok: errors.length === 0, errors: errors.slice(0, 40) };
}

function rng(seedText) {
  let h = 2166136261;
  for (const c of seedText) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => { h = Math.imul(h ^ (h >>> 15), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909); h ^= h >>> 16; return (h >>> 0) / 4294967296; };
}

export function deal(prompts, { seed, size = 20 }) {
  const rand = rng(seed);
  const items = prompts.map((p, i) => ({ pid: `p${i + 1}`, ...p }));
  for (let i = items.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [items[i], items[j]] = [items[j], items[i]]; }
  const batches = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return {
    batches: batches.map((b, i) => ({ batch: `b${i + 1}`, prompts: b.map(({ pid, prompt }) => ({ pid, prompt })) })),
    key: Object.fromEntries(items.map(({ pid, skill, kind, expect, prompt, why }) => [pid, { skill, kind, expect, prompt, ...(why ? { why } : {}) }])),
  };
}

export function catalogMarkdown(catalog) {
  const lines = ['# Skills available', '', 'Each line is a skill the assistant can load: its id, then its description. These are the only skills there are.', ''];
  for (const s of catalog.skills.filter((x) => !x.manualOnly)) lines.push(`- \`${s.id}\`: ${s.description || '(no description)'}`);
  return `${lines.join('\n')}\n`;
}

export function validateAnswers(doc, batch, catalog) {
  const errors = [];
  const ids = new Set(catalog.skills.filter((s) => !s.manualOnly).map((s) => s.id));
  const list = Array.isArray(doc?.answers) ? doc.answers : null;
  if (!list) return { ok: false, errors: [{ path: '$.answers', message: 'Expected {"answers": [...]}' }] };
  const want = new Set(batch.prompts.map((p) => p.pid));
  const got = new Set();
  list.forEach((a, i) => {
    if (!want.has(a?.pid)) errors.push({ path: `$.answers[${i}].pid`, message: `"${a?.pid}" is not in this batch` });
    if (a?.pick !== 'none' && !ids.has(a?.pick)) errors.push({ path: `$.answers[${i}].pick`, message: `"${a?.pick}" is not a skill id from the catalog or "none"` });
    if (a?.runnerUp != null && a.runnerUp !== 'none' && !ids.has(a.runnerUp)) errors.push({ path: `$.answers[${i}].runnerUp`, message: `"${a.runnerUp}" is not a skill id` });
    got.add(a?.pid);
  });
  for (const p of want) if (!got.has(p)) errors.push({ path: '$.answers', message: `No answer for ${p}` });
  return { ok: errors.length === 0, errors: errors.slice(0, 40) };
}

export function score(catalog, key, answers) {
  const targets = catalog.skills.filter((s) => s.origin === 'target' && !s.manualOnly).map((s) => s.id);
  const rows = Object.entries(key).map(([pid, k]) => {
    const a = answers.get(pid);
    return { pid, ...k, pick: a?.pick ?? null, runnerUp: a?.runnerUp ?? null, sure: a?.sure ?? null, answered: Boolean(a), correct: Boolean(a) && a.pick === k.expect };
  });
  const per = targets.map((id) => {
    const mine = rows.filter((r) => r.expect === id && r.answered);
    const hits = mine.filter((r) => r.pick === id).length;
    const stolen = rows.filter((r) => r.answered && r.expect !== id && r.pick === id);
    const lostTo = {};
    for (const r of mine) if (r.pick !== id) lostTo[r.pick] = (lostTo[r.pick] ?? 0) + 1;
    const recall = mine.length ? hits / mine.length : null;
    const atRisk = (recall !== null && recall < 0.75) || stolen.length > 0;
    return { skill: id, expected: mine.length, hits, recall, falseTriggers: stolen.length, falseFrom: [...new Set(stolen.map((r) => r.expect))], lostTo, verdict: recall === null ? 'untested' : atRisk ? 'at risk' : 'ok' };
  });
  const confusion = {};
  for (const r of rows) if (r.answered && !r.correct) { const k = `${r.expect} → ${r.pick}`; confusion[k] = (confusion[k] ?? 0) + 1; }
  const answered = rows.filter((r) => r.answered);
  return {
    total: rows.length,
    answered: answered.length,
    accuracy: answered.length ? Math.round((answered.filter((r) => r.correct).length / answered.length) * 100) / 100 : null,
    perSkill: per,
    confusion: Object.entries(confusion).sort((a, b) => b[1] - a[1]).map(([pair, n]) => ({ pair, n })),
    misses: rows.filter((r) => r.answered && !r.correct),
    unanswered: rows.filter((r) => !r.answered).map((r) => r.pid),
  };
}

const pct = (x) => (x === null ? '—' : `${Math.round(x * 100)}%`);
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

export function renderReport({ catalog, s, lint, pairs, labels }) {
  const L = [];
  L.push('# Trigger check');
  L.push('');
  L.push(`Target: \`${labels.target}\`. ${catalog.skills.filter((x) => x.origin === 'target').length} skill(s) checked against a catalog of ${catalog.skills.filter((x) => !x.manualOnly).length}${catalog.installed ? ' (with the skills installed on this machine)' : ''}. ${s.answered} of ${s.total} prompts routed; **${pct(s.accuracy)} went where they should**.`);
  L.push('');
  L.push('A blind router saw only the skills\' names and descriptions, as the model does when it decides which skill to load, and picked one skill (or none) for each prompt. This estimates triggering from the descriptions; it is not a run of the host.');
  L.push('');
  L.push('| Skill | Picked when it should be | Picked when it should not | Lost to | Verdict |');
  L.push('|---|---|---|---|---|');
  for (const p of s.perSkill) {
    const lost = Object.entries(p.lostTo).map(([k, n]) => `${k === 'none' ? 'no skill' : `\`${k}\``} ×${n}`).join(', ') || '—';
    L.push(`| \`${p.skill}\` | ${p.hits}/${p.expected} (${pct(p.recall)}) | ${p.falseTriggers}${p.falseFrom.length ? ` (from ${p.falseFrom.map((x) => (x === 'none' ? 'no-skill prompts' : `\`${x}\``)).join(', ')})` : ''} | ${lost} | ${p.verdict === 'at risk' ? '**at risk**' : p.verdict} |`);
  }
  if (s.misses.length) {
    L.push('');
    L.push('## Prompts that went to the wrong place');
    L.push('');
    L.push('| Prompt | Kind | Should go to | Went to | Runner-up |');
    L.push('|---|---|---|---|---|');
    for (const m of s.misses) L.push(`| ${cell(m.prompt)} | ${m.kind} | ${m.expect === 'none' ? 'no skill' : `\`${m.expect}\``} | ${m.pick === 'none' ? 'no skill' : `\`${m.pick}\``} | ${m.runnerUp ? (m.runnerUp === 'none' ? 'no skill' : `\`${m.runnerUp}\``) : '—'} |`);
  }
  if (pairs.length) {
    L.push('');
    L.push('## Descriptions that overlap');
    L.push('');
    L.push('Pairs whose descriptions share the most distinctive words. A high score is not a problem by itself; it is where to look when prompts go to the wrong skill.');
    L.push('');
    L.push('| Pair | Overlap | Shared words |');
    L.push('|---|---|---|');
    for (const p of pairs.slice(0, 15)) L.push(`| \`${p.a}\` · \`${p.b}\` | ${p.score} | ${p.shared.join(', ')} |`);
  }
  if (lint.length) {
    L.push('');
    L.push('## Description notes');
    L.push('');
    for (const x of lint) L.push(`- **${x.level}** · \`${x.skill}\` · ${x.text}`);
  }
  const manual = catalog.skills.filter((x) => x.manualOnly && x.origin === 'target');
  if (manual.length) {
    L.push('');
    L.push(`Left out of the catalog because they set \`disable-model-invocation\` (only the user can start them): ${manual.map((x) => `\`${x.id}\``).join(', ')}.`);
  }
  return `${L.join('\n')}\n`;
}
