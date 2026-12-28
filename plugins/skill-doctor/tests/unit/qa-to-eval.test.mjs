import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateCases, caseYaml, evalDirOf } from '../../skills/qa-to-eval/scripts/lib/suite.mjs';
import { parseYaml } from '../../skills/schem-it/scripts/lib/frontmatter.mjs';
import { copyFixture, tmpDir } from '../helpers.mjs';

const QE = fileURLToPath(new URL('../../skills/qa-to-eval/scripts/qe.mjs', import.meta.url));
const qe = (args) => {
  const r = spawnSync(process.execPath, [QE, ...args], { encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { code: r.status, stderr: r.stderr, json };
};

const main = (extra = {}) => ({
  name: '01-main',
  from: 'M1',
  prompt: 'Summarise the notes in notes/ for my manager.',
  allowed_tools: ['Skill', 'Read', 'Glob', 'Grep', 'Write'],
  graders: [
    { type: 'file_exists', name: 'writes-summary', path: 'summary.md' },
    { type: 'llm', name: 'fit', criteria: '1. Names the budget freeze. 2. Under 400 words.', focus: { source: 'file', path: 'summary.md' } },
  ],
  ...extra,
});
const neg = {
  name: '02-neg',
  kind: 'near-miss',
  prompt: 'What should a summary contain?',
  allowed_tools: ['Skill', 'Read'],
  graders: [
    { type: 'tool_used', name: 'no-skill', tool: 'Skill', input_match: 'summar', min: 0, max: 0, arm: 'both' },
    { type: 'llm', name: 'answers', criteria: '1. Answers in a few sentences without writing files.' },
  ],
};
const errs = (doc, opts) => validateCases(doc, opts).errors.map((e) => `${e.path}: ${e.message}`);

test('a valid suite passes', () => {
  const r = validateCases({ cases: [main(), neg] });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
});

test('the floor rules from the eval tool are enforced', () => {
  assert.ok(errs({ cases: [main()] }).some((e) => /No should-not-fire case/.test(e)));
  assert.ok(errs({ cases: [main({ runs: 1 }), neg] }).some((e) => /runs: At least 3 runs/.test(e)));
  assert.ok(errs({ cases: [main({ graders: [{ type: 'tool_used', name: 'fired', tool: 'Skill' }] }), neg] }).some((e) => /At least one outcome grader/.test(e)));
  assert.ok(errs({ cases: [main({ allowed_tools: ['Skill', 'Read'] }), neg] }).some((e) => /allows no tool that writes files/.test(e)), 'tools follow graders');
  assert.ok(errs({ cases: [main({ allowed_tools: ['Read', 'Write'] }), neg] }).some((e) => /Include "Skill"/.test(e)));
  const n = { ...neg, graders: [{ ...neg.graders[0], arm: undefined }, neg.graders[1]] };
  assert.ok(errs({ cases: [main(), n] }).some((e) => /needs arm: both/.test(e)));
});

test('prompts, names, grader fields and patterns are checked', () => {
  const e = errs({ cases: [
    main({ name: 'Bad Name', prompt: 'Read ~/notes and /Users/me/x' }),
    { ...neg, graders: [...neg.graders, { type: 'regex', name: 'r', pattern: '(', rubric: 'x' }] },
  ] });
  assert.ok(e.some((x) => /name: Use a slug/.test(x)));
  assert.ok(e.some((x) => /No absolute paths or ~\//.test(x)));
  assert.ok(e.some((x) => /rubric: Not a field of a regex grader/.test(x)));
  assert.ok(e.some((x) => /Not a valid JavaScript regular expression/.test(x)));
  assert.ok(errs({ cases: [main(), neg] }, { existing: new Set(['01-main']) }).some((x) => /already exists/.test(x)));
});

test('case.yaml has the shape the eval tool reads', () => {
  const y = caseYaml(main({ prompt: 'Line one.\nLine "two".' }), { hasFixtures: true });
  const lines = y.split('\n').filter((l) => !l.startsWith('#'));
  const doc = parseYaml(lines);
  assert.equal(doc.schema_version, '1.0');
  assert.equal(doc.name, '01-main');
  assert.equal(doc.context.scaffold_script, 'scaffold.sh');
  assert.equal(doc.execution.prompt, 'Line one.\nLine "two".');
  assert.equal(doc.runs, 3);
  assert.deepEqual(doc.tags, ['from-skill-qa', 'm1']);
  assert.equal(doc.graders.length, 2);
  assert.equal(doc.graders[1].focus.source, 'file');
  assert.ok(!/ $/m.test(y), 'no trailing spaces');
});

test('the eval folder follows the manifest', () => {
  const root = tmpDir('qa to eval ~');
  fs.mkdirSync(path.join(root, '.claude-plugin'));
  fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'x', experimental: { evals: './tests/evals/' } }));
  assert.equal(evalDirOf(root), 'tests/evals');
  fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'x', experimental: { evals: '../out' } }));
  assert.equal(evalDirOf(root), 'evals');
});

test('write copies fixtures, adds scaffold.sh, never overwrites, and prints the run commands', () => {
  const plugin = copyFixture('plugin');
  const qa = tmpDir('qa run ~');
  fs.mkdirSync(path.join(qa, 'fixtures', 'notes'), { recursive: true });
  fs.writeFileSync(path.join(qa, 'fixtures', 'notes', 'a.md'), 'budget freeze');
  fs.writeFileSync(path.join(qa, 'plan.md'), '# plan');
  const file = path.join(qa, 'eval-cases.json');
  fs.writeFileSync(file, JSON.stringify({ cases: [main({ fixtures: ['notes'] }), neg] }));
  const r = qe(['write', '--plugin', plugin, '--qa', qa, '--file', file]);
  assert.equal(r.code, 0, JSON.stringify(r.json ?? r.stderr));
  assert.equal(r.json.needsScaffold, true);
  assert.match(r.json.pilot, /--scaffold --allow-tools "Write" --runs 1 --no-publish$/);
  assert.ok(fs.existsSync(path.join(plugin, 'evals', '01-main', 'fixtures', 'notes', 'a.md')));
  assert.match(fs.readFileSync(path.join(plugin, 'evals', '01-main', 'scaffold.sh'), 'utf8'), /cp -R "\$here\/fixtures\/\." \./);
  assert.ok(!fs.existsSync(path.join(plugin, 'evals', '02-neg', 'scaffold.sh')));
  const again = qe(['write', '--plugin', plugin, '--qa', qa, '--file', file]);
  assert.equal(again.code, 1);
  assert.ok(again.json.errors.some((e) => /already exists/.test(e.message)));
  const insp = qe(['inspect', '--qa', qa, '--plugin', plugin]);
  assert.deepEqual(insp.json.plugin.existingCases.sort(), ['01-main', '02-neg']);
  assert.deepEqual(insp.json.qa.fixtures, [{ path: 'notes/a.md', bytes: 13 }]);
  const noPlugin = qe(['inspect', '--qa', qa, '--plugin', tmpDir()]);
  assert.equal(noPlugin.code, 1);
  assert.match(noPlugin.stderr, /is not a Claude Code plugin/);
});

test('inspect reads every round of a --fix run, so a case that was not re-tested is kept', () => {
  const qa = tmpDir('qa run ~');
  const put = (rel, text = 'x') => { fs.mkdirSync(path.dirname(path.join(qa, rel)), { recursive: true }); fs.writeFileSync(path.join(qa, rel), text); };
  for (const id of ['M1', 'E1', 'E2']) put(`round-1/runs/${id}/run-log.md`);
  for (const id of ['M1', 'E2', 'E9']) put(`round-2/runs/${id}/run-log.md`);
  for (const r of [1, 2]) for (const f of ['plan.md', 'report.md', 'context.md']) put(`round-${r}/${f}`);
  put('round-1/inventory.md');
  put('round-1/fixtures/a.txt');
  put('round-3/runs/M1/run-log.md');
  const r = qe(['inspect', '--qa', qa]);
  assert.equal(r.code, 0, r.stderr);
  const q = r.json.qa;
  const rel = (p) => path.relative(qa, p).replace(/\\/g, '/');
  assert.deepEqual(q.plans.map(rel), ['round-1/plan.md', 'round-2/plan.md']);
  assert.deepEqual(q.reports.map(rel), ['round-1/report.md', 'round-2/report.md']);
  assert.equal(rel(q.context), 'round-1/context.md');
  assert.equal(rel(q.inventory), 'round-1/inventory.md');
  assert.deepEqual(Object.fromEntries(q.runs.map((x) => [x.id, rel(x.dir)])), {
    M1: 'round-2/runs/M1', E1: 'round-1/runs/E1', E2: 'round-2/runs/E2', E9: 'round-2/runs/E9',
  }, 'the newest finished round wins; round 3 has no report');
  assert.deepEqual(q.runs.find((x) => x.id === 'E2').earlier.map(rel), ['round-1/runs/E2']);
  assert.deepEqual(q.fixtures.map((f) => f.path), ['a.txt']);
});
