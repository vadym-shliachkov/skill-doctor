import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkTarget } from '../../skills/port-check/scripts/lib/checks.mjs';
import { copyFixture, tmpDir } from '../helpers.mjs';

const PC = fileURLToPath(new URL('../../skills/port-check/scripts/pc.mjs', import.meta.url));
const write = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const ids = (r) => r.findings.map((f) => f.id);

function dualPlugin() {
  const root = tmpDir('port check ~');
  write(root, '.claude-plugin/plugin.json', JSON.stringify({ name: 'demo', version: '1.0.0', description: 'A' }));
  write(root, '.codex-plugin/plugin.json', JSON.stringify({ name: 'demo', version: '1.1.0', description: 'A', skills: './skills/' }));
  return root;
}

test('a plugin with both manifests is checked for both hosts and its version drift is reported', () => {
  const root = dualPlugin();
  write(root, 'skills/one/SKILL.md', '---\nname: one\ndescription: Does one thing. Use when asked for one.\n---\n\nRead `references/style.md`.\n');
  write(root, 'skills/one/references/style.md', 'x');
  const r = checkTarget(root);
  assert.deepEqual(r.hosts, ['claude', 'codex']);
  const sync = r.findings.find((f) => f.id === 'PLG-SYNC');
  assert.ok(sync, 'version drift found');
  assert.match(sync.message, /version/);
  assert.ok(!ids(r).includes('SKL-REF'), 'an existing reference is fine');
});

test('host-only features need a fallback sentence on Codex, and the sentence silences the finding', () => {
  const root = dualPlugin();
  write(root, 'skills/bare/SKILL.md', '---\nname: bare\ndescription: Bare. Use when needed.\n---\n\nRun `node "${CLAUDE_SKILL_DIR}/scripts/go.mjs"` with $ARGUMENTS.\nStart one subagent with `subagent_type: demo:x`.\n');
  write(root, 'skills/bare/scripts/go.mjs', '');
  write(root, 'skills/kind/SKILL.md', '---\nname: kind\ndescription: Kind. Use when needed.\n---\n\nSKILL_DIR is `${CLAUDE_SKILL_DIR}`. If that text still starts with `${`, it is the folder that contains this SKILL.md.\nArguments: $ARGUMENTS. On other hosts, read them from the user\'s message.\nUse the Agent tool; on Codex use spawn_agent.\n');
  const r = checkTarget(root);
  const bare = r.findings.filter((f) => f.file === 'skills/bare/SKILL.md').map((f) => f.id);
  const kind = r.findings.filter((f) => f.file === 'skills/kind/SKILL.md').map((f) => f.id);
  for (const id of ['SKL-VAR', 'SKL-ARGS', 'SKL-AGENT']) assert.ok(bare.includes(id), `${id} reported for the skill without a fallback`);
  for (const id of ['SKL-VAR', 'SKL-ARGS', 'SKL-AGENT']) assert.ok(!kind.includes(id), `${id} not reported once a fallback is written`);
  const v = r.findings.find((f) => f.id === 'SKL-VAR' && f.file === 'skills/bare/SKILL.md');
  assert.equal(v.line, 6);
});

test('a Claude-only plugin is not held to Codex unless asked', () => {
  const root = copyFixture('plugin');
  assert.deepEqual(checkTarget(root).hosts, ['claude']);
  assert.ok(!ids(checkTarget(root)).includes('SKL-AGENT'));
  const both = checkTarget(root, { hosts: ['claude', 'codex'] });
  assert.ok(ids(both).includes('PLG-HOST'));
  assert.ok(ids(both).includes('SKL-AGENT'));
});

test('missing references are errors, but example paths are not', () => {
  const root = copyFixture('single-skill');
  fs.appendFileSync(path.join(root, 'SKILL.md'), '\nA command such as `node scripts/x.mjs collect` is drawn too. Also read `references/gone.md`.\n');
  fs.mkdirSync(path.join(root, 'references'), { recursive: true });
  fs.writeFileSync(path.join(root, 'references', 'style.md'), 'x');
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', 'build.mjs'), '');
  const refs = checkTarget(root).findings.filter((f) => f.id === 'SKL-REF').map((f) => f.message);
  assert.equal(refs.length, 1);
  assert.match(refs[0], /references\/gone\.md/);
});

test('marketplace files are checked against each other and against the plugins', () => {
  const root = tmpDir('port check ~');
  write(root, '.claude-plugin/marketplace.json', JSON.stringify({ name: 'm', plugins: [{ name: 'a', source: './plugins/a' }, { name: 'b', source: './plugins/b' }] }));
  write(root, '.agents/plugins/marketplace.json', JSON.stringify({ name: 'm', plugins: [{ name: 'a', source: { source: 'local', path: './plugins/a' } }] }));
  write(root, 'plugins/a/.claude-plugin/plugin.json', JSON.stringify({ name: 'a-renamed' }));
  write(root, 'plugins/a/.codex-plugin/plugin.json', JSON.stringify({ name: 'a-renamed', skills: './skills/' }));
  const r = checkTarget(root);
  const msgs = r.findings.map((f) => `${f.id}: ${f.message}`);
  assert.ok(msgs.some((m) => /^MKT-SRC: .*"b" points at \.\/plugins\/b/.test(m)), 'missing source folder');
  assert.ok(msgs.some((m) => /^MKT-SYNC: "b" is in the Claude Code marketplace but not in the Codex one/.test(m)));
  assert.ok(msgs.some((m) => /^MKT-NAME: .*"a" .*"a-renamed"/.test(m)));
  assert.ok(msgs.some((m) => /^PLG-PATH: .*does not exist/.test(m)), 'Codex skills path that leads nowhere');
});

test('the CLI writes report.md and findings.json only inside .port-check', () => {
  const root = copyFixture('plugin');
  const r = spawnSync(process.execPath, [PC, 'check', '--root', root, '--hosts', 'claude,codex'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.ok(out.counts.error >= 1);
  const report = fs.readFileSync(path.join(root, '.port-check', 'report.md'), 'utf8');
  assert.match(report, /^# Port check/);
  assert.match(report, /\| \d+ \| `skills\/beta\/SKILL\.md:8` \|/);
  assert.equal(fs.readFileSync(path.join(root, '.port-check', '.gitignore'), 'utf8'), '*\n');
  const bad = spawnSync(process.execPath, [PC, 'check', '--root', tmpDir()], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /is not a skill, plugin, marketplace or project/);
});
