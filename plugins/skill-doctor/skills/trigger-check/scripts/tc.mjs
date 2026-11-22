#!/usr/bin/env node
// trigger-check: does each skill get picked for the requests it is for, and stay out of the ones it is not?
const [major] = process.versions.node.split('.').map(Number);
if (major < 22) {
  console.error(`trigger-check needs Node.js 22 or newer (found ${process.versions.node}).`);
  process.exit(1);
}

const fs = await import('node:fs');
const path = await import('node:path');
const { parseArgs } = await import('node:util');
const { targetSkills, installedSkills, lintDescription, overlaps } = await import('./lib/catalog.mjs');
const { validatePrompts, deal, catalogMarkdown, validateAnswers, score, renderReport } = await import('./lib/score.mjs');

const posix = (p) => String(p).replace(/\\/g, '/');
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));
const writeJson = (f, d) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `${JSON.stringify(d, null, 2)}\n`); };
const OPTIONS = {
  root: { type: 'string' }, run: { type: 'string' }, installed: { type: 'boolean' }, reuse: { type: 'string' },
  size: { type: 'string' }, batch: { type: 'string' }, file: { type: 'string' },
};

function refuseLink(p) {
  try { if (fs.lstatSync(p).isSymbolicLink()) throw new Error(`Refusing to write through a symbolic link: ${posix(p)}`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return p;
}
const outDir = (root) => refuseLink(path.join(root, '.trigger-check'));
function runDir(root, run) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(run))) throw new Error(`Invalid run id: ${run}`);
  return refuseLink(path.join(outDir(root), run));
}
function resolveRun(root, run) {
  if (run) { if (!fs.existsSync(runDir(root, run))) throw new Error(`Run not found: ${run}`); return run; }
  const f = path.join(outDir(root), 'latest.json');
  if (!fs.existsSync(f)) throw new Error('No runs yet; run "tc collect" first');
  return readJson(f).run;
}

// The JSON an agent wrote: plain, fenced in ```json, or with a sentence around it.
function readLoose(file) {
  if (!fs.existsSync(file)) return { error: `No file at ${posix(file)}: write your JSON there first` };
  let t = fs.readFileSync(file, 'utf8').replace(/^﻿/, '').trim();
  const fence = /```[a-z]*\s*\n([\s\S]*?)\n?```/.exec(t);
  if (fence) t = fence[1];
  try { return { data: JSON.parse(t) }; } catch { /* try the outermost object */ }
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  try { return { data: JSON.parse(t.slice(a, b + 1)) }; } catch (e) { return { error: `Not valid JSON: ${e.message}` }; }
}

const COMMANDS = {
  async collect(v) {
    const root = path.resolve(v.root ?? process.cwd());
    const t = targetSkills(root);
    if (!t.skills.length) throw new Error(`No skills found in ${posix(root)}`);
    let skills = t.skills;
    if (v.installed) {
      const exclude = new Set(t.skills.map((s) => { try { return fs.realpathSync(path.dirname(s.file)); } catch { return path.dirname(s.file); } }));
      // An installed copy of the plugin being checked would compete with itself.
      skills = [...skills, ...installedSkills({ exclude, excludePlugins: new Set(t.plugins) }).filter((s) => !t.skills.some((x) => x.id === s.id))];
    }
    const base = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
    let run = base;
    for (let n = 2; fs.existsSync(runDir(root, run)); n++) run = `${base}-${n}`;
    const dir = runDir(root, run);
    const catalog = { run, root: posix(root), level: t.level, installed: Boolean(v.installed), skills };
    writeJson(path.join(dir, 'catalog.json'), catalog);
    fs.writeFileSync(path.join(dir, 'catalog.md'), catalogMarkdown(catalog));
    writeJson(refuseLink(path.join(outDir(root), 'latest.json')), { run });
    const ignore = path.join(outDir(root), '.gitignore');
    if (!fs.existsSync(ignore)) fs.writeFileSync(refuseLink(ignore), '*\n');
    const targets = skills.filter((s) => s.origin === 'target');
    const lint = targets.flatMap(lintDescription);
    const pairs = overlaps(skills.filter((s) => !s.manualOnly));
    writeJson(path.join(dir, 'static.json'), { lint, pairs });
    let reused = null;
    if (v.reuse) {
      const from = path.join(runDir(root, v.reuse), 'prompts.json');
      if (!fs.existsSync(from)) throw new Error(`Run ${v.reuse} has no prompts.json to reuse`);
      const doc = readJson(from);
      const res = validatePrompts(doc, catalog);
      if (!res.ok) throw new Error(`The prompts of run ${v.reuse} do not fit this catalog (a skill was renamed or removed?): ${res.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`);
      writeJson(path.join(dir, 'prompts.json'), doc);
      reused = doc.prompts.length;
    }
    return {
      ok: true,
      run,
      dir: posix(dir),
      level: t.level,
      targets: targets.map((s) => ({ id: s.id, file: s.file, manualOnly: s.manualOnly, description: s.description })),
      others: skills.length - targets.length,
      lint,
      pairs: pairs.slice(0, 20),
      ...(reused ? { reusedPrompts: reused } : { promptsFile: posix(path.join(dir, 'prompts.json')) }),
    };
  },

  async 'save-prompts'(v) {
    const root = path.resolve(v.root ?? process.cwd());
    const run = resolveRun(root, v.run);
    const dir = runDir(root, run);
    const catalog = readJson(path.join(dir, 'catalog.json'));
    const r = readLoose(v.file ?? path.join(dir, 'prompts.json'));
    if (r.error) return { ok: false, errors: [{ path: '$', message: r.error }] };
    const res = validatePrompts(r.data, catalog);
    if (!res.ok) return { ok: false, errors: res.errors };
    writeJson(path.join(dir, 'prompts.json'), r.data);
    const by = {};
    for (const p of r.data.prompts) by[p.kind] = (by[p.kind] ?? 0) + 1;
    return { ok: true, run, prompts: r.data.prompts.length, byKind: by };
  },

  async batches(v) {
    const root = path.resolve(v.root ?? process.cwd());
    const run = resolveRun(root, v.run);
    const dir = runDir(root, run);
    const catalog = readJson(path.join(dir, 'catalog.json'));
    const doc = readJson(path.join(dir, 'prompts.json'));
    const res = validatePrompts(doc, catalog);
    if (!res.ok) return { ok: false, errors: res.errors };
    const size = Math.max(5, Math.min(40, Number(v.size ?? 20) || 20));
    const { batches, key } = deal(doc.prompts, { seed: run, size });
    for (const b of batches) writeJson(path.join(dir, 'batches', `${b.batch}.json`), b);
    writeJson(path.join(dir, 'key.json'), key);
    fs.mkdirSync(path.join(dir, 'answers'), { recursive: true });
    return {
      ok: true,
      run,
      catalog: posix(path.join(dir, 'catalog.md')),
      batches: batches.map((b) => ({ batch: b.batch, file: posix(path.join(dir, 'batches', `${b.batch}.json`)), answers: posix(path.join(dir, 'answers', `${b.batch}.json`)), prompts: b.prompts.length })),
    };
  },

  async 'check-answers'(v) {
    const root = path.resolve(v.root ?? process.cwd());
    const run = resolveRun(root, v.run);
    const dir = runDir(root, run);
    if (!v.batch || !/^b\d+$/.test(v.batch)) throw new Error('--batch b<N> is required');
    const catalog = readJson(path.join(dir, 'catalog.json'));
    const batch = readJson(path.join(dir, 'batches', `${v.batch}.json`));
    const r = readLoose(path.join(dir, 'answers', `${v.batch}.json`));
    if (r.error) return { ok: false, batch: v.batch, errors: [{ path: '$', message: r.error }] };
    const res = validateAnswers(r.data, batch, catalog);
    return { ok: res.ok, batch: v.batch, errors: res.errors };
  },

  async score(v) {
    const root = path.resolve(v.root ?? process.cwd());
    const run = resolveRun(root, v.run);
    const dir = runDir(root, run);
    const catalog = readJson(path.join(dir, 'catalog.json'));
    const key = readJson(path.join(dir, 'key.json'));
    const answers = new Map();
    const bad = [];
    for (const f of fs.existsSync(path.join(dir, 'batches')) ? fs.readdirSync(path.join(dir, 'batches')) : []) {
      const name = f.replace(/\.json$/, '');
      const batch = readJson(path.join(dir, 'batches', f));
      const r = readLoose(path.join(dir, 'answers', f));
      if (r.error || !validateAnswers(r.data, batch, catalog).ok) { bad.push(name); if (r.error) continue; }
      for (const a of r.data?.answers ?? []) if (batch.prompts.some((p) => p.pid === a.pid)) answers.set(a.pid, a);
    }
    const s = score(catalog, key, answers);
    const { lint, pairs } = readJson(path.join(dir, 'static.json'));
    writeJson(path.join(dir, 'score.json'), s);
    fs.writeFileSync(path.join(dir, 'report.md'), renderReport({ catalog, s, lint, pairs, labels: { target: catalog.root } }));
    return {
      ok: true,
      run,
      accuracy: s.accuracy,
      answered: s.answered,
      total: s.total,
      perSkill: s.perSkill,
      confusion: s.confusion.slice(0, 10),
      ...(bad.length ? { invalidBatches: bad } : {}),
      ...(s.unanswered.length ? { unanswered: s.unanswered.length } : {}),
      report: posix(path.join(dir, 'report.md')),
    };
  },
};

const [command, ...rest] = process.argv.slice(2);
const fn = COMMANDS[command];
if (!fn) {
  console.error(`Usage: tc <${Object.keys(COMMANDS).join('|')}> [--root <dir>] [--run <id>] [options]`);
  process.exit(2);
}
try {
  const { values } = parseArgs({ args: rest, options: OPTIONS, strict: true });
  const res = await fn(values);
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  if (res.ok === false) process.exitCode = 1;
} catch (e) {
  console.error(`trigger-check: ${e.message}`);
  process.exitCode = 1;
}
