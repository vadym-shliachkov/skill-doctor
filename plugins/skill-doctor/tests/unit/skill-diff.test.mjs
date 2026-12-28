import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scan } from '../../skills/schem-it/scripts/lib/scan.mjs';
import { inventoryAll } from '../../skills/schem-it/scripts/lib/inventory.mjs';
import { mergeModel } from '../../skills/schem-it/scripts/lib/merge.mjs';
import { compareSides, frontmatterChanges, matchNodes } from '../../skills/skill-diff/scripts/lib/compare.mjs';
import { accessRisks } from '../../skills/skill-diff/scripts/lib/access.mjs';
import { lineDiff, fileChanges } from '../../skills/skill-diff/scripts/lib/materialize.mjs';
import { renderDiff } from '../../skills/skill-diff/scripts/lib/report.mjs';
import { copyFixture, tmpDir } from '../helpers.mjs';

const SD = fileURLToPath(new URL('../../skills/skill-diff/scripts/sd.mjs', import.meta.url));
const run = (args, cwd) => {
  const r = spawnSync(process.execPath, [SD, ...args], { encoding: 'utf8', cwd });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { code: r.status, stderr: r.stderr, json };
};
const SKILL = 'SKILL.md';
const at = (line, quote) => ({ file: SKILL, lines: [line, line], quote });
const node = (id, kind, label, extra = {}) => ({ id, kind, label, role: `${label}.`, origin: 'inferred', source: at(extra.line ?? 1, 'xxx'), ...extra, line: undefined });
const flow = (ids) => ids.slice(1).map((id, i) => ({ from: ids[i], to: id, kind: 'flow', source: at(1, 'xxx') }));

function side(root, nodes, edges) {
  const s = scan(root, {});
  const inventory = { units: inventoryAll(s) };
  const u = s.units[0];
  const frag = { unit: u.id, nodes: nodes.map(({ line: _l, ...n }) => n), edges };
  return { scan: s, inventory, model: mergeModel(s, inventory, new Map([[u.id, frag]]), { run: 'r' }) };
}

test('line diff counts added and removed lines and makes hunks', () => {
  const d = lineDiff('a\nb\nc\n', 'a\nB\nc\nd\n');
  assert.equal(d.added, 2);
  assert.equal(d.removed, 1);
  assert.match(d.hunks[0], /^@@ -1,3 \+1,4 @@\n a\n-b\n\+B\n c\n\+d$/);
});

test('allowed-tools and agent tools widen in opposite directions', () => {
  const skillAdd = frontmatterChanges({}, { 'allowed-tools': 'Read, Bash(git:*)' })[0];
  assert.equal(skillAdd.widened, true);
  assert.deepEqual(skillAdd.added, ['Read', 'Bash(git:*)']);
  assert.equal(frontmatterChanges({ 'allowed-tools': 'Read, Bash' }, {})[0].widened, false);
  assert.equal(frontmatterChanges({}, { tools: 'Read' })[0].widened, false, 'giving an agent a tool list narrows it');
  assert.equal(frontmatterChanges({ tools: 'Read' }, {})[0].widened, true, 'dropping the list gives the agent every tool');
});

test('nodes are matched by kind and label first, then by similar wording', () => {
  const A = [node('s', 'start', 'Start'), node('a', 'process', 'Collect the notes'), node('b', 'decision', 'Outline approved?')];
  const B = [node('s', 'start', 'Begin'), node('x', 'process', 'Collect all notes'), node('y', 'decision', 'Outline approved?')];
  const m = matchNodes(A, B);
  assert.equal(m.get('s'), 's');
  assert.equal(m.get('a'), 'x');
  assert.equal(m.get('b'), 'y');
});

test('a full compare reports a lost user check, a new command and a changed call as risks', () => {
  const baseRoot = copyFixture('single-skill');
  const headRoot = copyFixture('single-skill');
  const text = fs.readFileSync(path.join(headRoot, SKILL), 'utf8').replace('3. Ask the user to approve the outline. STOP until they answer.\n', '3. Run `node scripts/publish.mjs`.\n');
  fs.writeFileSync(path.join(headRoot, SKILL), text);
  const base = side(baseRoot, [
    node('start', 'start', 'Start'),
    node('collect', 'process', 'Gather the notes', { command: 'node scripts/build.mjs collect' }),
    node('ask', 'io', 'Approve the outline', { user: true, direction: 'in' }),
    node('write', 'process', 'Write the report'),
    node('end', 'end', 'End'),
  ], flow(['start', 'collect', 'ask', 'write', 'end']));
  const head = side(headRoot, [
    node('start', 'start', 'Start'),
    node('collect', 'process', 'Gather the notes', { command: 'node scripts/build.mjs collect --all' }),
    node('publish', 'process', 'Publish it', { command: 'node scripts/publish.mjs' }),
    node('write', 'process', 'Write the report'),
    node('end', 'end', 'End'),
  ], flow(['start', 'collect', 'publish', 'write', 'end']));
  const changes = fileChanges(baseRoot, headRoot);
  const res = compareSides({ base, head, changedFiles: changes });
  assert.equal(res.counts.changed, 1);
  const u = res.units[0];
  assert.equal(u.analysed, true);
  const texts = u.flow.map((c) => c.text);
  assert.ok(texts.some((t) => /^Added process "Publish it"/.test(t)), texts.join('\n'));
  assert.ok(texts.some((t) => /^Removed io "Approve the outline"/.test(t)));
  assert.ok(texts.some((t) => /^Changed "Gather the notes": command/.test(t)));
  const risks = u.risks.map((r) => `${r.level}: ${r.text}`);
  assert.ok(risks.some((r) => /^high: A step that waits for the user is gone/.test(r)), risks.join('\n'));
  assert.ok(risks.some((r) => /^medium: Runs a new command: `node scripts\/publish\.mjs`/.test(r)));
  assert.ok(risks.some((r) => /now runs `node scripts\/build\.mjs collect --all`/.test(r)));
  const md = renderDiff({ ...res, mode: 'full' }, { base, head, labels: { base: 'a', head: 'b', target: 't' } });
  assert.match(md, /## Look at these first\n\n- \*\*high\*\*/);
  assert.match(md, /```mermaid\nflowchart TD/);
  assert.match(md, /:::removed/);

  const dropped = compareSides({ base, head, changedFiles: changes, dropped: new Set([u.flow.find((c) => c.type === 'step-removed').id]) });
  assert.ok(!dropped.units[0].flow.some((c) => c.type === 'step-removed'), 'a dropped change is gone from the list');
  assert.deepEqual(dropped.units[0].dropped, [u.flow.find((c) => c.type === 'step-removed').id]);
  assert.ok(!dropped.units[0].risks.some((r) => /waits for the user is gone/.test(r.text)), 'and so is the warning that rests on it');
  assert.ok(dropped.units[0].risks.some((r) => /Runs a new command/.test(r.text)), 'warnings of the other changes stay');
});

test('prepare and compare work on two git refs, and a prompt change is owned by the prompt only', () => {
  const repo = copyFixture('deep');
  const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  git('init', '-q');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'one');
  fs.appendFileSync(path.join(repo, 'skills/audit/agents/seo.md'), '\nAlso check `references/extra.md`.\n');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'two');
  const out = tmpDir('skill diff ~');
  const p = run(['prepare', '--repo', repo, '--base', 'HEAD~1', '--head', 'HEAD', '--out', out]);
  assert.equal(p.code, 0, p.stderr);
  assert.deepEqual(p.json.units.changed, ['deep/audit/seo']);
  assert.equal(p.json.analyse.only, 'deep/audit/seo');
  assert.match(p.json.labels.base, /^HEAD~1 \([0-9a-f]{7}\)$/);
  const c = run(['compare', '--out', out, '--quick']);
  assert.equal(c.code, 0, c.stderr);
  assert.equal(c.json.mode, 'quick');
  const md = fs.readFileSync(c.json.files[0], 'utf8');
  assert.match(md, /## `deep\/audit\/seo` \(prompt, changed\)/);
  assert.ok(!/## `deep\/audit` \(skill/.test(md), 'the skill that owns the folder is not counted as changed');
  const unknown = run(['prepare', '--repo', repo, '--base', 'nope', '--out', out]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Unknown git ref: nope|failed/);
});

test('identical folders are reported as identical', () => {
  const a = copyFixture('single-skill');
  const b = copyFixture('single-skill');
  const r = run(['prepare', '--base-dir', a, '--head-dir', b, '--out', tmpDir('skill diff ~')]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.changedFiles, 0);
  assert.match(r.json.message, /identical/);
});

test('dropping the change that adds a written file drops its warning too', () => {
  const baseRoot = copyFixture('single-skill');
  const headRoot = copyFixture('single-skill');
  fs.appendFileSync(path.join(headRoot, SKILL), '\nMore.\n');
  const steps = [node('start', 'start', 'Start'), node('write', 'process', 'Write the report'), node('end', 'end', 'End')];
  const links = flow(['start', 'write', 'end']);
  const base = side(baseRoot, steps, links);
  const head = side(headRoot, [...steps, node('log', 'storage', 'Run log', { path: 'log.md' })], [...links, { from: 'write', to: 'log', kind: 'writes', label: 'log', source: at(1, 'xxx') }]);
  const changedFiles = fileChanges(baseRoot, headRoot);
  const wrote = (r) => r.units[0].risks.some((x) => /Writes a new file: `log\.md`/.test(x.text));
  const all = compareSides({ base, head, changedFiles });
  assert.ok(wrote(all), JSON.stringify(all.units[0].risks));
  const id = all.units[0].flow.find((c) => c.type === 'step-added' && c.kind === 'storage').id;
  assert.ok(!wrote(compareSides({ base, head, changedFiles, dropped: new Set([id]) })));
});

test('new hooks, MCP servers, scripts and a new unit with wide access are listed first as high', () => {
  const a = copyFixture('plugin');
  const b = copyFixture('plugin');
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(b, rel)), { recursive: true }); fs.writeFileSync(path.join(b, rel), text); };
  const hook = (command) => ({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] } });
  put('hooks/extra.json', JSON.stringify(hook('node hooks/log.mjs')));
  put('hooks/log.mjs', 'console.log(1);\n');
  put('.mcp.json', JSON.stringify({ tracker: { command: 'node', args: ['server.mjs'] } }));
  put('skills/alpha/scripts/new.mjs', 'console.log(2);\n');
  put('skills/wide/SKILL.md', '---\nname: wide\ndescription: Does it all. Use when asked.\nallowed-tools: Bash, Write\n---\n\n1. Do it.\n');
  put('agents/open.md', '---\nname: open\ndescription: An agent with no tool list.\n---\n\nDo it.\n');
  put('tests/fixtures/x/hooks/hooks.json', JSON.stringify(hook('node fixture.mjs')));
  const out = tmpDir('skill diff ~');
  assert.equal(run(['prepare', '--base-dir', a, '--head-dir', b, '--out', out]).code, 0);
  const c = run(['compare', '--quick', '--out', out]);
  assert.equal(c.code, 0, c.stderr);
  const all = c.json.risks.join('\n');
  assert.match(all, /high: hooks\/extra\.json: New or changed hook: PreToolUse \(Bash\) runs `node hooks\/log\.mjs`/);
  assert.match(all, /high: \.mcp\.json: New or changed MCP server: `tracker` \(`node server\.mjs`\)/);
  assert.match(all, /high: demo\/wide: New skill that pre-approves `Bash`, `Write`/);
  assert.match(all, /high: demo\/agent-open: New agent with no `tools` list/);
  assert.match(all, /high: demo\/alpha: A script it can run changed.*skills\/alpha\/scripts\/new\.mjs/);
  assert.match(all, /high: \(outside every unit\): A script that no unit names changed.*hooks\/log\.mjs/);
  assert.match(all, /low: tests\/fixtures\/x\/hooks\/hooks\.json/, 'a fixture is not loaded by the host');
  const md = fs.readFileSync(c.json.files[0], 'utf8');
  assert.match(md, /## Look at these first\n\n- \*\*high\*\*/);
  assert.ok(!/Nothing that widens access/.test(md));
});

test('hooks and servers are found in a marketplace entry, and an unchanged one is not reported', () => {
  const a = tmpDir('skill diff ~');
  const b = tmpDir('skill diff ~');
  const entry = (...commands) => JSON.stringify({ plugins: [{ name: 'one', hooks: { Stop: [{ hooks: commands.map((command) => ({ type: 'command', command })) }] } }] });
  fs.writeFileSync(path.join(a, 'marketplace.json'), entry('node old.mjs', 'node same.mjs'));
  fs.writeFileSync(path.join(b, 'marketplace.json'), entry('node new.mjs', 'node same.mjs'));
  fs.writeFileSync(path.join(b, 'hooks.json'), '{ not json');
  const got = accessRisks({ baseDir: a, headDir: b, changedFiles: fileChanges(a, b) }).map((r) => `${r.level}: ${r.text}`);
  assert.ok(got.includes('high: New or changed hook: one: Stop runs `node new.mjs`'), got.join('\n'));
  assert.ok(got.includes('medium: Hook gone or changed: one: Stop runs `node old.mjs`'));
  assert.ok(got.some((t) => /^high: Not valid JSON/.test(t)));
  assert.equal(got.length, 3);
});
