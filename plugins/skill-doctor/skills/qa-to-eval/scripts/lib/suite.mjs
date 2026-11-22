// Checks eval cases against what `claude plugin eval` accepts, and writes them as case.yaml files.
// The schema mirrors the CLI's own case.yaml validation (schema_version 1.x): graders are strict objects.
import fs from 'node:fs';
import path from 'node:path';

export const posix = (p) => String(p).replace(/\\/g, '/');
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const GRADER_KEYS = {
  regex: ['type', 'name', 'target', 'pattern', 'flags', 'match', 'weight', 'arm'],
  llm: ['type', 'name', 'criteria', 'focus', 'weight', 'arm'],
  file_exists: ['type', 'name', 'path', 'exists', 'weight', 'arm'],
  tool_used: ['type', 'name', 'tool', 'input_match', 'min', 'max', 'weight', 'arm'],
  tool_order: ['type', 'name', 'before', 'after', 'weight', 'arm'],
};
const CASE_KEYS = ['name', 'from', 'description', 'tags', 'prompt', 'max_turns', 'timeout_seconds', 'allowed_tools', 'runs', 'fixtures', 'expected_outcome', 'graders', 'kind'];
const WRITERS = /^(Write|Edit|MultiEdit|NotebookEdit|Bash)(\(|$)/;
const OUTCOME = new Set(['regex', 'llm', 'file_exists']);

const toolName = (t) => String(t).replace(/\(.*$/, '');
const isTarget = (t) => t === undefined || ['last_message', 'trace', 'files'].includes(t) || (t && typeof t === 'object' && t.source === 'file' && typeof t.path === 'string' && Object.keys(t).length === 2);
const createsFile = (g) =>
  (g.type === 'file_exists' && g.exists !== false) ||
  (g.type === 'regex' && ((typeof g.target === 'object' && g.target) || (g.target === 'files' && g.match !== 'not_contains' && g.match !== 'count:0'))) ||
  (g.type === 'llm' && typeof g.focus === 'object' && g.focus);
const isNegativeSkill = (g) => g.type === 'tool_used' && g.tool === 'Skill' && g.max === 0;

export function evalDirOf(pluginDir) {
  for (const m of ['.claude-plugin/plugin.json', 'plugin.json']) {
    const f = path.join(pluginDir, m);
    if (!fs.existsSync(f)) continue;
    try {
      const v = JSON.parse(fs.readFileSync(f, 'utf8')).experimental?.evals;
      const first = Array.isArray(v) ? v[0] : v;
      if (typeof first === 'string' && first.trim() && !path.isAbsolute(first) && !first.split(/[\\/]/).includes('..')) return first.replace(/^\.\//, '').replace(/\/+$/, '');
    } catch { /* fall back */ }
  }
  return 'evals';
}

export function validateCases(doc, { existing = new Set(), fixturesRoot = null } = {}) {
  const errors = [];
  const warnings = [];
  const err = (p, m) => errors.push({ path: p, message: m });
  const cases = Array.isArray(doc?.cases) ? doc.cases : null;
  if (!cases || !cases.length) return { ok: false, errors: [{ path: '$.cases', message: 'Expected {"cases": [ ... ]} with at least one case' }], warnings };
  const names = new Set();
  cases.forEach((c, i) => {
    const at = `$.cases[${i}]`;
    if (!c || typeof c !== 'object') { err(at, 'Not an object'); return; }
    for (const k of Object.keys(c)) if (!CASE_KEYS.includes(k)) err(`${at}.${k}`, `Unknown key; use ${CASE_KEYS.join(', ')}`);
    if (!SLUG.test(String(c.name ?? ''))) err(`${at}.name`, 'Use a slug of lower-case letters, digits and hyphens, such as "01-main-summary"');
    else if (names.has(c.name)) err(`${at}.name`, `Duplicate case name "${c.name}"`);
    else if (existing.has(c.name)) err(`${at}.name`, `A case "${c.name}" already exists in the eval folder; pick another name (existing cases are never overwritten)`);
    names.add(c.name);
    if (typeof c.prompt !== 'string' || !c.prompt.trim()) err(`${at}.prompt`, 'Write the request as the user sends it');
    else {
      if (/(^|[\s"'`(])(\/(?:Users|home|tmp|var|etc|opt)\/|[A-Za-z]:\\|~\/)/.test(c.prompt)) err(`${at}.prompt`, 'No absolute paths or ~/ in a prompt: cases run in a sandbox folder; refer to fixture files by their name');
      if (/TODO/.test(c.prompt)) err(`${at}.prompt`, 'Still holds a TODO');
    }
    if (c.runs !== undefined && (!Number.isInteger(c.runs) || c.runs < 3 || c.runs > 50)) err(`${at}.runs`, 'At least 3 runs (fewer cannot tell a flaky pass from a real one), at most 50');
    if (c.max_turns !== undefined && (!Number.isInteger(c.max_turns) || c.max_turns < 1 || c.max_turns > 200)) err(`${at}.max_turns`, 'A whole number from 1 to 200');
    if (c.timeout_seconds !== undefined && (!Number.isInteger(c.timeout_seconds) || c.timeout_seconds < 1 || c.timeout_seconds > 3600)) err(`${at}.timeout_seconds`, 'A whole number of seconds from 1 to 3600');
    const tools = Array.isArray(c.allowed_tools) ? c.allowed_tools.map(String) : null;
    if (!tools) err(`${at}.allowed_tools`, 'List the tools the case may use, at least ["Skill", "Read", "Glob", "Grep"]');
    else if (!tools.some((t) => toolName(t) === 'Skill')) err(`${at}.allowed_tools`, 'Include "Skill": without it no skill of the plugin can load, and the case measures nothing');
    if (c.tags !== undefined && (!Array.isArray(c.tags) || c.tags.some((t) => typeof t !== 'string'))) err(`${at}.tags`, 'A list of strings');
    if (c.fixtures !== undefined) {
      if (!Array.isArray(c.fixtures) || c.fixtures.some((f) => typeof f !== 'string')) err(`${at}.fixtures`, 'A list of paths relative to the QA run\'s fixtures/ folder');
      else for (const [j, f] of c.fixtures.entries()) {
        if (path.isAbsolute(f) || f.split(/[\\/]/).includes('..')) err(`${at}.fixtures[${j}]`, 'Relative to the fixtures/ folder, without ..');
        else if (!fixturesRoot) err(`${at}.fixtures[${j}]`, 'Pass --qa so fixture files can be found');
        else if (!fs.existsSync(path.join(fixturesRoot, f))) err(`${at}.fixtures[${j}]`, `Not found: ${posix(path.join(fixturesRoot, f))}`);
      }
    }
    const graders = Array.isArray(c.graders) ? c.graders : null;
    if (!graders || !graders.length) { err(`${at}.graders`, 'At least one grader'); return; }
    const gnames = new Set();
    graders.forEach((g, j) => {
      const gat = `${at}.graders[${j}]`;
      const keys = GRADER_KEYS[g?.type];
      if (!keys) { err(`${gat}.type`, `Use one of ${Object.keys(GRADER_KEYS).join(', ')}`); return; }
      for (const k of Object.keys(g)) if (!keys.includes(k)) err(`${gat}.${k}`, `Not a field of a ${g.type} grader (fields: ${keys.join(', ')})`);
      if (!SLUG.test(String(g.name ?? ''))) err(`${gat}.name`, 'A slug such as "names-the-file"');
      else if (gnames.has(g.name)) err(`${gat}.name`, `Duplicate grader name "${g.name}"`);
      gnames.add(g.name);
      if (g.weight !== undefined && !(typeof g.weight === 'number' && g.weight > 0)) err(`${gat}.weight`, 'A positive number');
      if (g.arm !== undefined && !['with-only', 'both'].includes(g.arm)) err(`${gat}.arm`, 'Use "with-only" or "both"');
      if (g.type === 'regex') {
        if (typeof g.pattern !== 'string' || !g.pattern) err(`${gat}.pattern`, 'A regular expression');
        else { try { new RegExp(g.pattern, g.flags ?? ''); } catch (e) { err(`${gat}.pattern`, `Not a valid JavaScript regular expression: ${e.message}`); } }
        if (g.flags !== undefined && !/^[dgimsuvy]*$/.test(g.flags)) err(`${gat}.flags`, 'JavaScript RegExp flags (d g i m s u v y)');
        if (g.match !== undefined && !/^(contains|not_contains|count:\d+)$/.test(g.match)) err(`${gat}.match`, 'contains, not_contains or count:N');
        if (!isTarget(g.target)) err(`${gat}.target`, 'last_message, trace, files, or {source: file, path: <relative path>}');
      }
      if (g.type === 'llm') {
        if (typeof g.criteria !== 'string' || g.criteria.trim().length < 20) err(`${gat}.criteria`, 'Write the rubric as concrete claims a judge can check');
        else if (/TODO/.test(g.criteria)) err(`${gat}.criteria`, 'Still holds a TODO');
        if (!isTarget(g.focus)) err(`${gat}.focus`, 'last_message, trace, files, or {source: file, path: <relative path>}');
      }
      if (g.type === 'file_exists' && (typeof g.path !== 'string' || !g.path || path.isAbsolute(g.path))) err(`${gat}.path`, 'A relative path or glob, such as "out/*.md"');
      if (g.type === 'tool_used') {
        if (typeof g.tool !== 'string' || !g.tool) err(`${gat}.tool`, 'A tool name, such as "Skill"');
        if (g.input_match !== undefined) { try { new RegExp(g.input_match); } catch (e) { err(`${gat}.input_match`, `A regular expression over the tool's input: ${e.message}`); } }
        for (const k of ['min', 'max']) if (g[k] !== undefined && (!Number.isInteger(g[k]) || g[k] < 0)) err(`${gat}.${k}`, 'A whole number, 0 or more');
        if (g.max === 0 && g.min === undefined) err(`${gat}.min`, 'A "must not call" check needs min: 0 as well (min defaults to 1)');
        if (g.max === 0 && g.tool === 'Skill' && g.arm !== 'both') err(`${gat}.arm`, 'A "must not call Skill" check needs arm: both, or it only shows and never counts');
        if (tools && (g.min ?? 1) >= 1 && !tools.some((t) => toolName(t) === g.tool) && !String(g.tool).startsWith('mcp__')) err(`${gat}.tool`, `The case does not allow ${g.tool}, so this grader cannot pass; add it to allowed_tools`);
      }
      if (g.type === 'tool_order') for (const k of ['before', 'after']) {
        const v = g[k];
        if (!(typeof v === 'string' && v) && !(v && typeof v === 'object' && typeof v.tool === 'string')) err(`${gat}.${k}`, 'A tool name, or {tool, input_match}');
      }
      if (tools && createsFile(g) && !tools.some((t) => WRITERS.test(t))) err(`${gat}`, 'This grader needs a file the run creates, but the case allows no tool that writes files (Write, Edit or Bash)');
    });
    if (!graders.some((g) => OUTCOME.has(g.type))) err(`${at}.graders`, 'At least one outcome grader (regex, llm or file_exists): which tools were called is not a result');
    if (graders.some((g) => g.type === 'llm') && graders.every((g) => g.type === 'llm')) warnings.push({ path: at, message: 'Only llm graders: add a regex or file_exists check where the expectation is exact' });
    if (tools?.some((t) => /^Bash$/.test(t))) warnings.push({ path: `${at}.allowed_tools`, message: 'Unscoped "Bash": scope it, for example "Bash(node:*)"' });
  });
  if (!cases.some((c) => Array.isArray(c?.graders) && c.graders.some(isNegativeSkill))) err('$.cases', 'No should-not-fire case: add at least one request the skill must stay out of, graded with {type: tool_used, tool: Skill, input_match: <skill name>, min: 0, max: 0, arm: both} plus an outcome grader');
  return { ok: errors.length === 0, errors: errors.slice(0, 60), warnings };
}

// ------------------------------------------------------------ YAML

const plain = (v) => JSON.stringify(v);
function scalar(v, indent) {
  if (typeof v === 'string' && v.includes('\n') && !/^\s/.test(v) && !/[ \t]$/m.test(v)) {
    const pad = ' '.repeat(indent + 2);
    return `|-\n${v.replace(/\r\n?/g, '\n').split('\n').map((l) => (l ? pad + l : '')).join('\n')}`;
  }
  return plain(v);
}

function yamlValue(v, indent) {
  const pad = ' '.repeat(indent);
  if (Array.isArray(v)) {
    if (!v.length) return '[]';
    if (v.every((x) => typeof x !== 'object' || x === null)) return `[${v.map(plain).join(', ')}]`;
    return `\n${v.map((x) => `${pad}- ${yamlMap(x, indent + 2).replace(/^\s+/, '')}`).join('\n')}`;
  }
  if (v && typeof v === 'object') return `\n${yamlMap(v, indent + 2)}`;
  return scalar(v, indent);
}

function yamlMap(obj, indent) {
  const pad = ' '.repeat(indent);
  return Object.entries(obj).filter(([, v]) => v !== undefined).map(([k, v]) => {
    const value = yamlValue(v, indent);
    return value.startsWith('\n') ? `${pad}${k}:${value}` : `${pad}${k}: ${value}`;
  }).join('\n');
}

export function caseYaml(c, { hasFixtures }) {
  const doc = {
    schema_version: '1.0',
    name: c.name,
    description: c.description ?? (c.from ? `From skill-qa case ${c.from}` : undefined),
    tags: [...new Set([...(c.tags ?? []), ...(c.from ? ['from-skill-qa', c.from.toLowerCase()] : []), ...(c.kind ? [c.kind] : [])])],
    ...(hasFixtures ? { context: { scaffold_script: 'scaffold.sh' } } : {}),
    execution: {
      prompt: c.prompt.trim(),
      max_turns: c.max_turns ?? 25,
      timeout_seconds: c.timeout_seconds ?? 600,
      allowed_tools: c.allowed_tools,
    },
    runs: c.runs ?? 3,
    graders: c.graders.map((g) => Object.fromEntries(GRADER_KEYS[g.type].filter((k) => g[k] !== undefined).map((k) => [k, g[k]]))),
    ...(c.expected_outcome ? { expected_outcome: c.expected_outcome } : {}),
  };
  return `# Written by qa-to-eval.${c.from ? ` Source: skill-qa case ${c.from}.` : ''}\n${yamlMap(doc, 0)}\n`;
}

export const SCAFFOLD = `#!/usr/bin/env bash
# Copies this case's fixtures into the run's working folder. Runs only with: claude plugin eval --scaffold
set -euo pipefail
here="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
cp -R "$here/fixtures/." .
`;

export function writeCase(evalDir, c, { fixturesRoot }) {
  const dir = path.join(evalDir, c.name);
  fs.mkdirSync(dir, { recursive: false });
  const fixtures = c.fixtures ?? [];
  for (const f of fixtures) {
    const src = path.join(fixturesRoot, f);
    const dest = path.join(dir, 'fixtures', f);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, dest, { recursive: true, dereference: false, filter: (s) => !fs.lstatSync(s).isSymbolicLink() });
  }
  if (fixtures.length) fs.writeFileSync(path.join(dir, 'scaffold.sh'), SCAFFOLD, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'case.yaml'), caseYaml(c, { hasFixtures: fixtures.length > 0 }));
  return { name: c.name, dir: posix(dir), fixtures: fixtures.length };
}
