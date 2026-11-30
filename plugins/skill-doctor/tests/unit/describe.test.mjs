import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scan } from '../../skills/schem-it/scripts/lib/scan.mjs';
import { inventoryAll } from '../../skills/schem-it/scripts/lib/inventory.mjs';
import { mergeModel } from '../../skills/schem-it/scripts/lib/merge.mjs';
import { buildViews } from '../../skills/schem-it/scripts/lib/views.mjs';
import { validateDescription } from '../../skills/schem-it/scripts/lib/validate.mjs';
import { renderMarkdown } from '../../skills/schem-it/scripts/lib/render-mermaid.mjs';
import { renderHtml } from '../../skills/schem-it/scripts/lib/render-html.mjs';
import { copyFixture, runSi, FIXTURES } from '../helpers.mjs';

const SKILL = fileURLToPath(new URL('../../skills/schem-it/', import.meta.url));
const frag = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, 'fragments', 'plugin', `${name}.json`), 'utf8'));
const messages = (r) => r.errors.map((e) => e.message).join('\n');

function example() {
  const text = fs.readFileSync(path.join(SKILL, 'agents/describe.md'), 'utf8');
  return JSON.parse(/```json\n([\s\S]*?)\n```/.exec(text)[1]);
}

const description = (parts = ['demo/alpha', 'demo/agent-checker']) => ({
  purpose: 'Checks a folder of files and writes a short report about them for the user.',
  howItWorks: [
    'The user names a folder. The skill reads every file in it and hands each one to an AI agent.',
    'The AI agents check the files at the same time; the skill then writes the report from what they found.',
  ],
  parts: parts.map((unit) => ({ unit, what: `What ${unit} does, in a sentence or two for a newcomer.` })),
  produces: ['A report on the files'],
});

test('the example in the describe instructions is a valid description of the units it names', () => {
  const r = validateDescription(example(), { expected: ['demo/notes', 'demo/agent-checker'] });
  assert.deepEqual(r.errors, []);
});

test('a description covers every expected unit once and names no other', () => {
  const d = description(['demo/alpha', 'demo/alpha', 'demo/ghost']);
  const m = messages(validateDescription(d, { expected: ['demo/alpha', 'demo/agent-checker'], known: ['demo/alpha', 'demo/agent-checker', 'demo/script'] }));
  assert.match(m, /"demo\/alpha" is described twice/);
  assert.match(m, /"demo\/ghost" is not a unit of this run/);
  assert.match(m, /missing: demo\/agent-checker/);
  // A script may be named, but need not be.
  const ok = validateDescription(description(['demo/alpha', 'demo/agent-checker', 'demo/script']), { expected: ['demo/alpha', 'demo/agent-checker'], known: ['demo/alpha', 'demo/agent-checker', 'demo/script'] });
  assert.deepEqual(ok.errors, []);
  assert.match(messages(validateDescription({ ...description(), howItWorks: ['too short'] }, { expected: [] })), /at least/);
});

test('merge puts the description in the model; Markdown and HTML show it first', () => {
  const s = scan(copyFixture('plugin'));
  const fragments = new Map(['demo__alpha', 'demo__agent-checker'].map((n) => { const f = frag(n); return [f.unit, f]; }));
  const model = mergeModel(s, { units: inventoryAll(s) }, fragments, { run: 'r1', description: description() });
  assert.equal(model.description.purpose, description().purpose);
  const alphaNode = s.units.find((u) => u.id === 'demo/alpha').skillNode;
  assert.deepEqual(model.description.parts.map((p) => p.node), [alphaNode, s.units.find((u) => u.id === 'demo/agent-checker').skillNode]);
  const views = buildViews(model);
  const md = renderMarkdown(model, views);
  const how = md.indexOf('## How it works');
  assert.ok(how > 0 && how < md.indexOf('```mermaid'), 'How it works comes before the charts');
  assert.match(md, /### Parts\n\n- \*\*\[alpha\]\(#[^)]+\)\*\* \(skill\): What demo\/alpha does/);
  assert.match(md, /### What you get\n\n- A report on the files/);
  const html = renderHtml(model, views);
  assert.ok(html.includes(description().howItWorks[0]));
  for (const t of ['id="to-about"', 'function renderAbout(', "ABOUT ? ABOUT_ID : model.rootId"]) assert.ok(html.includes(t), t);
  assert.equal(mergeModel(s, { units: inventoryAll(s) }, fragments, { run: 'r1' }).description, undefined);
});

test('commands: context --describe lists the units, save and validate check it, merge reports it', () => {
  const root = copyFixture('plugin');
  runSi(['scan', '--root', root]);
  runSi(['inventory', '--root', root]);
  assert.match(runSi(['context', '--root', root, '--describe']).stderr, /nothing to describe/);
  for (const n of ['demo__alpha', 'demo__agent-checker']) {
    const f = frag(n);
    assert.equal(runSi(['save-unit', '--root', root, '--unit', f.unit], { input: JSON.stringify(f) }).json.ok, true);
  }
  const ctx = runSi(['context', '--root', root, '--describe', '--save']);
  assert.equal(ctx.code, 0, ctx.stderr);
  assert.match(ctx.stdout, /# schem-it description task:/);
  assert.match(ctx.stdout, /### demo\/alpha\n/);
  assert.match(ctx.stdout, /### demo\/agent-checker\n/);
  assert.match(ctx.stdout, /Steps \(detailed chart, no overview\):/);
  assert.match(ctx.stdout, /save-unit --describe --root '.*' --run '\S+' --file '[^']*\/drafts\/description\.json'/);

  const bad = runSi(['save-unit', '--describe', '--root', root], { input: JSON.stringify(description(['demo/alpha'])) });
  assert.equal(bad.json.ok, false);
  assert.match(messages(bad.json), /missing: demo\/agent-checker/);
  assert.equal(runSi(['validate', '--describe', '--root', root]).json.ok, false);
  assert.equal(runSi(['merge', '--root', root]).json.description, false);

  const draft = /--file '([^']+)'/.exec(ctx.stdout)[1];
  fs.writeFileSync(draft, JSON.stringify(description()));
  assert.equal(runSi(['save-unit', '--describe', '--root', root, '--file', draft]).json.ok, true);
  assert.equal(runSi(['validate', '--describe', '--root', root]).json.ok, true);
  assert.equal(runSi(['merge', '--root', root]).json.description, true);
  const out = runSi(['render', '--root', root, '--format', 'html,mermaid']).json;
  assert.equal(out.ok, true);
  const md = fs.readFileSync(out.files.find((f) => f.endsWith('schem.md')), 'utf8');
  assert.match(md, /## How it works\n\nChecks a folder of files/);
});
