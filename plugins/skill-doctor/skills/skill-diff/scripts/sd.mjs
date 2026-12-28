#!/usr/bin/env node
// skill-diff: what a change to a skill or plugin does to its behaviour. Uses schem-it for the analysis of each version.
const [major] = process.versions.node.split('.').map(Number);
if (major < 22) {
  console.error(`skill-diff needs Node.js 22 or newer (found ${process.versions.node}).`);
  process.exit(1);
}

const fs = await import('node:fs');
const path = await import('node:path');
const { parseArgs } = await import('node:util');
const { fileURLToPath } = await import('node:url');
const { gitTop, resolveRef, extractRef, copyDir, fileChanges, posix } = await import('./lib/materialize.mjs');
const { compareSides } = await import('./lib/compare.mjs');
const { accessRisks } = await import('./lib/access.mjs');
const { renderDiff } = await import('./lib/report.mjs');
const { scan } = await import('../../schem-it/scripts/lib/scan.mjs');
const { inventoryAll } = await import('../../schem-it/scripts/lib/inventory.mjs');

const SI = posix(fileURLToPath(new URL('../../schem-it/scripts/si.mjs', import.meta.url)));
const OPTIONS = {
  repo: { type: 'string' }, path: { type: 'string' }, base: { type: 'string' }, head: { type: 'string' },
  'base-dir': { type: 'string' }, 'head-dir': { type: 'string' }, out: { type: 'string' },
  run: { type: 'string' }, quick: { type: 'boolean' }, drop: { type: 'string' },
};

const readJson = (f, fallback) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : fallback);
const writeJson = (f, d) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `${JSON.stringify(d, null, 2)}\n`); };

function refuseLink(p) {
  try { if (fs.lstatSync(p).isSymbolicLink()) throw new Error(`Refusing to write through a symbolic link: ${posix(p)}`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return p;
}

function outRoot(v) {
  return refuseLink(path.resolve(v.out ?? path.join(process.cwd(), '.skill-diff')));
}

function newRun(out) {
  const base = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
  let id = base;
  for (let n = 2; fs.existsSync(path.join(out, id)); n++) id = `${base}-${n}`;
  return id;
}

function runDir(out, run) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(run))) throw new Error(`Invalid run id: ${run}`);
  return refuseLink(path.join(out, run));
}

function latestRun(out) {
  const f = path.join(out, 'latest.json');
  if (!fs.existsSync(f)) throw new Error(`No runs in ${posix(out)}; run "sd prepare" first`);
  return readJson(f).run;
}

// The analysis of one side: schem-it's latest run there when there is one, and always a fresh scan and inventory so that
// units outside the run's --only are listed too.
function loadSide(dir, { quick }) {
  const scanRes = scan(dir, {});
  const inventory = { units: inventoryAll(scanRes) };
  let model = null;
  let run = null;
  const latest = path.join(dir, '.schem-it', 'latest.json');
  if (!quick && fs.existsSync(latest)) {
    run = readJson(latest).run;
    model = readJson(path.join(dir, '.schem-it', run, 'model.json'), null);
  }
  return { scan: scanRes, inventory, model, run };
}

const COMMANDS = {
  async prepare(v) {
    const out = outRoot(v);
    const run = newRun(out);
    const dir = runDir(out, run);
    const baseDir = path.join(dir, 'base');
    const headDir = path.join(dir, 'head');
    let labels;
    if (v['base-dir'] || v['head-dir']) {
      if (!v['base-dir'] || !v['head-dir']) throw new Error('Give both --base-dir and --head-dir, or neither');
      const a = path.resolve(v['base-dir']);
      const b = path.resolve(v['head-dir']);
      for (const p of [a, b]) if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw new Error(`Not a folder: ${posix(p)}`);
      copyDir(a, baseDir);
      copyDir(b, headDir);
      labels = { base: path.basename(a), head: path.basename(b), target: `${posix(a)} vs ${posix(b)}` };
    } else {
      // --path alone may be in another repository than the current folder: look for the repository from the path.
      const repo = path.resolve(v.repo ?? v.path ?? process.cwd());
      const top = gitTop(fs.existsSync(repo) ? repo : path.dirname(repo));
      const target = v.repo ? path.resolve(repo, v.path ?? '.') : repo;
      const prefix = posix(path.relative(top, target)) || '.';
      if (prefix.startsWith('..')) throw new Error(`--path ${posix(target)} is outside the repository ${posix(top)}`);
      const baseRef = v.base ?? 'HEAD';
      const baseSha = resolveRef(top, baseRef);
      if (!baseSha) throw new Error(`Unknown git ref: ${baseRef}`);
      if (!extractRef(top, baseSha, prefix, baseDir)) fs.mkdirSync(baseDir, { recursive: true });
      if (v.head) {
        const headSha = resolveRef(top, v.head);
        if (!headSha) throw new Error(`Unknown git ref: ${v.head}`);
        if (!extractRef(top, headSha, prefix, headDir)) fs.mkdirSync(headDir, { recursive: true });
      } else {
        if (!fs.existsSync(target)) fs.mkdirSync(headDir, { recursive: true });
        else copyDir(target, headDir);
      }
      labels = { base: `${baseRef} (${baseSha.slice(0, 7)})`, head: v.head ? `${v.head} (${resolveRef(top, v.head).slice(0, 7)})` : 'working tree', target: prefix === '.' ? posix(top) : prefix };
    }
    fs.mkdirSync(out, { recursive: true });
    if (!fs.existsSync(path.join(out, '.gitignore'))) fs.writeFileSync(path.join(out, '.gitignore'), '*\n');
    writeJson(path.join(out, 'latest.json'), { run });
    const changes = fileChanges(baseDir, headDir);
    fs.writeFileSync(path.join(dir, 'text.diff'), changes.map((c) => c.patch ?? `--- ${c.file} (${c.binary ? 'binary' : c.status})\n`).join('\n'));
    writeJson(path.join(dir, 'files.json'), changes.map(({ patch: _p, ...c }) => c));
    const meta = { run, labels, created: new Date().toISOString() };
    writeJson(path.join(dir, 'meta.json'), meta);
    if (!changes.length) return { ok: true, run, dir: posix(dir), labels, changedFiles: 0, message: 'The two versions are identical.' };
    let units = [];
    let level = null;
    try {
      const base = loadSide(baseDir, { quick: true });
      const head = loadSide(headDir, { quick: true });
      level = head.scan.level ?? base.scan.level;
      units = compareSides({ base, head, changedFiles: changes }).units;
    } catch (e) {
      return { ok: false, run, dir: posix(dir), labels, changedFiles: changes.length, error: `schem-it could not read one of the versions: ${e.message}` };
    }
    const changed = units.filter((u) => u.status === 'changed' && u.kind !== 'script').map((u) => u.id);
    const only = changed.join(',');
    return {
      ok: true,
      run,
      dir: posix(dir),
      level,
      labels,
      changedFiles: changes.length,
      units: Object.fromEntries(['changed', 'added', 'removed', 'same'].map((s) => [s, units.filter((u) => u.status === s).map((u) => u.id)])),
      analyse: changed.length ? {
        si: SI,
        only,
        roots: { base: posix(baseDir), head: posix(headDir) },
      } : null,
      textDiff: posix(path.join(dir, 'text.diff')),
    };
  },

  async compare(v) {
    const out = outRoot(v);
    const run = v.run ?? latestRun(out);
    const dir = runDir(out, run);
    if (!fs.existsSync(path.join(dir, 'meta.json'))) throw new Error(`Run not found: ${run}`);
    const meta = readJson(path.join(dir, 'meta.json'));
    const quick = Boolean(v.quick);
    const base = loadSide(path.join(dir, 'base'), { quick });
    const head = loadSide(path.join(dir, 'head'), { quick });
    const sides = { baseDir: path.join(dir, 'base'), headDir: path.join(dir, 'head') };
    const changes = fileChanges(sides.baseDir, sides.headDir);
    const dropped = new Set((v.drop ?? '').split(',').map((s) => s.trim()).filter(Boolean));
    const result = compareSides({ base, head, changedFiles: changes, dropped, access: accessRisks({ ...sides, changedFiles: changes }) });
    const analysed = Boolean(base.model && head.model);
    result.mode = quick || !analysed ? 'quick' : 'full';
    result.dropped = dropped.size;
    const notAnalysed = result.units.filter((u) => u.status === 'changed' && u.kind !== 'script' && !u.analysed).map((u) => u.id);
    const md = renderDiff(result, { base, head, labels: meta.labels });
    writeJson(path.join(dir, 'diff.json'), { run, labels: meta.labels, mode: result.mode, counts: result.counts, units: result.units, fileRisks: result.fileRisks, unowned: result.unowned });
    fs.writeFileSync(path.join(dir, 'diff.md'), md);
    return {
      ok: true,
      run,
      mode: result.mode,
      counts: result.counts,
      ...(result.mode === 'full' && notAnalysed.length ? { notAnalysed } : {}),
      ...(!quick && !analysed ? { note: 'No schem-it model on one or both sides: compared in quick mode.' } : {}),
      changes: result.units.flatMap((u) => (u.flow ?? []).map((c) => ({ id: c.id, unit: u.id, text: c.text, base: c.baseSource ?? null, head: c.headSource ?? null }))),
      risks: [...result.units.flatMap((u) => u.risks ?? []), ...result.fileRisks].map((r) => `${r.level}: ${r.unit}: ${r.text}`),
      files: [posix(path.join(dir, 'diff.md')), posix(path.join(dir, 'diff.json'))],
      textDiff: posix(path.join(dir, 'text.diff')),
    };
  },
};

const [command, ...rest] = process.argv.slice(2);
const fn = COMMANDS[command];
if (!fn) {
  console.error('Usage: sd prepare [--repo <dir>] [--path <sub>] [--base <ref>] [--head <ref>] | [--base-dir <a> --head-dir <b>] [--out <dir>]\n       sd compare [--run <id>] [--quick] [--drop c1,c2] [--out <dir>]');
  process.exit(2);
}
try {
  const { values } = parseArgs({ args: rest, options: OPTIONS, strict: true });
  const res = await fn(values);
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  if (res.ok === false) process.exitCode = 1;
} catch (e) {
  console.error(`skill-diff: ${e.message}`);
  process.exitCode = 1;
}
