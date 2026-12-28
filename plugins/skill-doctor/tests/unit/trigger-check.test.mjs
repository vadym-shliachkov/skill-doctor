import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lintDescription, overlaps, installedSkills } from '../../skills/trigger-check/scripts/lib/catalog.mjs';
import { validatePrompts, deal, score } from '../../skills/trigger-check/scripts/lib/score.mjs';
import { tmpDir } from '../helpers.mjs';

const TC = fileURLToPath(new URL('../../skills/trigger-check/scripts/tc.mjs', import.meta.url));
const tc = (args) => {
  const r = spawnSync(process.execPath, [TC, ...args], { encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { code: r.status, stderr: r.stderr, json };
};
const write = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };

function plugin() {
  const root = tmpDir('trigger check ~');
  write(root, '.claude-plugin/plugin.json', JSON.stringify({ name: 'docs' }));
  write(root, 'skills/release-notes/SKILL.md', '---\nname: release-notes\ndescription: Write release notes from merged pull requests and commits. Use when asked for release notes, a changelog entry or "what shipped".\n---\nbody\n');
  write(root, 'skills/changelog/SKILL.md', '---\nname: changelog\ndescription: Keep CHANGELOG.md up to date from commits and pull requests. Use when asked to update the changelog.\n---\nbody\n');
  write(root, 'skills/manual/SKILL.md', '---\nname: manual\ndescription: Only by hand.\ndisable-model-invocation: true\n---\nbody\n');
  return root;
}

const catalog = (skills) => ({ skills: skills.map((s) => ({ origin: 'target', manualOnly: false, ...s })) });

test('description lint flags a missing "use when" and length problems', () => {
  const short = lintDescription({ id: 'a', description: 'Makes charts.' }).map((x) => x.text);
  assert.ok(short.some((t) => /too little/.test(t)));
  assert.ok(short.some((t) => /not when to use it/.test(t)));
  assert.deepEqual(lintDescription({ id: 'b', description: 'Draws charts from CSV files with labelled axes and a legend. Use when the user asks for a chart or a plot of their data.' }), []);
  assert.equal(lintDescription({ id: 'c', description: '' })[0].level, 'error');
});

test('overlapping descriptions are paired, and pairs of two other skills are left out', () => {
  const skills = [
    { id: 'p:release-notes', name: 'release-notes', description: 'Write release notes from merged pull requests and commits.', origin: 'target' },
    { id: 'p:changelog', name: 'changelog', description: 'Keep the changelog up to date from commits and pull requests.', origin: 'target' },
    { id: 'x:pdf', name: 'pdf', description: 'Merge, split and fill PDF forms.', origin: 'plugin' },
    { id: 'x:pdf2', name: 'pdf-tools', description: 'Merge, split and fill PDF files.', origin: 'plugin' },
  ];
  const pairs = overlaps(skills, { threshold: 0.1 });
  assert.equal(pairs[0].a, 'p:release-notes');
  assert.equal(pairs[0].b, 'p:changelog');
  assert.ok(pairs[0].shared.includes('commit'));
  assert.ok(!pairs.some((p) => p.a === 'x:pdf' && p.b === 'x:pdf2'));
});

test('prompt sets are checked: kinds, expected skills and one of each per target', () => {
  const cat = catalog([{ id: 'p:a' }, { id: 'p:b' }]);
  const bad = validatePrompts({ prompts: [{ skill: 'p:a', kind: 'should', expect: 'p:b', prompt: 'make the thing please' }] }, cat);
  assert.equal(bad.ok, false);
  const msgs = bad.errors.map((e) => e.message).join('\n');
  assert.match(msgs, /A "should" prompt expects the skill it was written for/);
  assert.match(msgs, /No "should" prompt for p:b/);
  assert.match(msgs, /No "near-miss" or "boundary" prompt for p:a/);
  const good = validatePrompts({ prompts: [
    { skill: 'p:a', kind: 'should', expect: 'p:a', prompt: 'make the thing please' },
    { skill: 'p:a', kind: 'near-miss', expect: 'none', prompt: 'what is a thing, quickly?' },
    { skill: 'p:b', kind: 'should', expect: 'p:b', prompt: 'do the other job now' },
    { skill: 'p:b', kind: 'boundary', expect: 'p:a', prompt: 'make the other thing' },
  ] }, cat);
  assert.equal(good.ok, true, JSON.stringify(good.errors));
});

test('batches are shuffled the same way for a run and carry no expected answer', () => {
  const prompts = Array.from({ length: 30 }, (_, i) => ({ skill: 'p:a', kind: 'should', expect: 'p:a', prompt: `request number ${i}` }));
  const a = deal(prompts, { seed: 'r1', size: 20 });
  const b = deal(prompts, { seed: 'r1', size: 20 });
  assert.deepEqual(a, b);
  assert.equal(a.batches.length, 2);
  assert.deepEqual(Object.keys(a.batches[0].prompts[0]).sort(), ['pid', 'prompt']);
  assert.equal(Object.keys(a.key).length, 30);
});

test('scoring counts hits, false triggers and what each skill lost to', () => {
  const cat = catalog([{ id: 'p:a' }, { id: 'p:b' }]);
  const key = {
    p1: { skill: 'p:a', kind: 'should', expect: 'p:a', prompt: '1' },
    p2: { skill: 'p:a', kind: 'should', expect: 'p:a', prompt: '2' },
    p3: { skill: 'p:a', kind: 'near-miss', expect: 'none', prompt: '3' },
    p4: { skill: 'p:b', kind: 'should', expect: 'p:b', prompt: '4' },
  };
  const answers = new Map([['p1', { pick: 'p:a' }], ['p2', { pick: 'p:b' }], ['p3', { pick: 'p:a' }], ['p4', { pick: 'p:b' }]]);
  const s = score(cat, key, answers);
  const a = s.perSkill.find((x) => x.skill === 'p:a');
  assert.equal(a.hits, 1);
  assert.equal(a.expected, 2);
  assert.equal(a.falseTriggers, 1);
  assert.deepEqual(a.lostTo, { 'p:b': 1 });
  assert.equal(a.verdict, 'at risk');
  const b = s.perSkill.find((x) => x.skill === 'p:b');
  assert.equal(b.falseTriggers, 1, 'p2 was stolen by p:b');
  assert.equal(s.accuracy, 0.5);
});

test('installed skills come from the user folders and the plugin registry, minus the plugin under test', () => {
  const home = tmpDir('home ~');
  write(home, '.claude/skills/mine/SKILL.md', '---\nname: mine\ndescription: My own skill.\n---\n');
  const inst = path.join(home, 'cache', 'docs');
  write(inst, 'skills/release-notes/SKILL.md', '---\nname: release-notes\ndescription: Old copy.\n---\n');
  const other = path.join(home, 'cache', 'charts');
  write(other, 'skills/plot/SKILL.md', '---\nname: plot\ndescription: Plots.\n---\n');
  write(home, '.claude/plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins: { 'docs@m': [{ installPath: inst }], 'charts@m': [{ installPath: other }] } }));
  const ids = installedSkills({ home, configDir: path.join(home, '.claude'), cwd: tmpDir(), excludePlugins: new Set(['docs']) }).map((s) => s.id).sort();
  assert.deepEqual(ids, ['charts:plot', 'mine']);
});

test('the CLI runs collect, save-prompts, batches, check-answers and score end to end', () => {
  const root = plugin();
  const c = tc(['collect', '--root', root]);
  assert.equal(c.code, 0, c.stderr);
  assert.deepEqual(c.json.targets.map((t) => t.id).sort(), ['docs:changelog', 'docs:manual', 'docs:release-notes']);
  assert.equal(c.json.targets.find((t) => t.id === 'docs:manual').manualOnly, true);
  const dir = c.json.dir;
  fs.writeFileSync(path.join(dir, 'prompts.json'), '```json\n' + JSON.stringify({ prompts: [
    { skill: 'docs:release-notes', kind: 'should', expect: 'docs:release-notes', prompt: 'write up what shipped in v2.3 for customers' },
    { skill: 'docs:release-notes', kind: 'boundary', expect: 'docs:changelog', prompt: 'add the v2.3 entry to CHANGELOG.md' },
    { skill: 'docs:changelog', kind: 'should', expect: 'docs:changelog', prompt: 'update the changelog with the last 5 commits' },
    { skill: 'docs:changelog', kind: 'near-miss', expect: 'none', prompt: 'what format do changelogs usually use?' },
  ] }) + '\n```\n');
  const sp = tc(['save-prompts', '--root', root]);
  assert.equal(sp.code, 0, JSON.stringify(sp.json));
  const b = tc(['batches', '--root', root, '--size', '5']);
  assert.equal(b.code, 0, b.stderr);
  const catalogText = fs.readFileSync(b.json.catalog, 'utf8');
  assert.ok(!catalogText.includes('docs:manual'), 'manual-only skills are not offered to the router');
  const batch = JSON.parse(fs.readFileSync(b.json.batches[0].file, 'utf8'));
  const pick = (p) => (/CHANGELOG\.md|changelog with/.test(p) ? 'docs:changelog' : /shipped/.test(p) ? 'docs:release-notes' : 'docs:changelog');
  fs.writeFileSync(b.json.batches[0].answers, JSON.stringify({ answers: batch.prompts.map((p) => ({ pid: p.pid, pick: pick(p.prompt), runnerUp: null, sure: true })) }));
  assert.equal(tc(['check-answers', '--root', root, '--batch', 'b1']).code, 0);
  const s = tc(['score', '--root', root]);
  assert.equal(s.code, 0, s.stderr);
  assert.equal(s.json.accuracy, 0.75);
  const report = fs.readFileSync(s.json.report, 'utf8');
  assert.match(report, /\| `docs:changelog` \| 2\/2 \(100%\) \| 1 \(from no-skill prompts\) \|/);
  assert.match(report, /## Prompts that went to the wrong place/);
  const again = tc(['collect', '--root', root, '--reuse', c.json.run]);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.json.reusedPrompts, 4);
});

test('installed skills follow CLAUDE_CONFIG_DIR, the paths a plugin declares, and which plugins are on', () => {
  const home = tmpDir('home ~');
  const config = tmpDir('config ~');
  const project = tmpDir('project ~');
  const skill = (dir, name) => write(dir, 'SKILL.md', `---\nname: ${name}\ndescription: ${name}.\n---\n`);
  skill(path.join(home, '.claude/skills/wrong'), 'wrong');
  skill(path.join(config, 'skills/right'), 'right');
  const kit = path.join(config, 'cache/kit');
  skill(path.join(kit, 'audit/skills/audit'), 'audit');
  skill(path.join(kit, 'more/build'), 'build');
  skill(path.join(config, 'cache/outside'), 'outside');
  const off = path.join(config, 'cache/off');
  skill(path.join(off, 'skills/off'), 'off');
  const on = path.join(config, 'cache/on');
  skill(path.join(on, 'skills/on'), 'on');
  write(kit, '.claude-plugin/plugin.json', JSON.stringify({ name: 'kit', skills: './more/' }));
  write(config, 'plugins/installed_plugins.json', JSON.stringify({ plugins: {
    'kit@m': [{ installPath: kit, entryDeclarations: { skills: ['./audit/skills/audit', '../outside'] } }],
    'off@m': [{ installPath: off }],
    'on@m': [{ installPath: on }],
  } }));
  write(config, 'settings.json', JSON.stringify({ enabledPlugins: { 'off@m': false, 'on@m': false } }));
  write(project, '.claude/settings.json', JSON.stringify({ enabledPlugins: { 'on@m': true } }));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  try {
    assert.deepEqual(installedSkills({ home, cwd: project }).map((s) => s.id).sort(), ['kit:audit', 'kit:build', 'on:on', 'right']);
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
  }
});
