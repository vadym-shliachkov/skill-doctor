#!/usr/bin/env node
// qa-to-eval: turns a skill-qa run (and trigger-check prompts) into a `claude plugin eval` suite.
const [major] = process.versions.node.split('.').map(Number);
if (major < 18) {
  console.error(`qa-to-eval needs Node.js 18 or newer (found ${process.versions.node}).`);
  process.exit(1);
}

const fs = await import('node:fs');
const path = await import('node:path');
const { parseArgs } = await import('node:util');
const { evalDirOf, validateCases, writeCase, posix } = await import('./lib/suite.mjs');

const OPTIONS = { qa: { type: 'string' }, plugin: { type: 'string' }, prompts: { type: 'string' }, file: { type: 'string' }, 'eval-dir': { type: 'string' } };
const readText = (f) => fs.readFileSync(f, 'utf8').replace(/^﻿/, '');

// The folders of a run that hold cases, oldest first: the run itself, or the finished rounds of a --fix run. A later round
// only re-tests what the fixes could have changed, so the cases of every round count. Fixtures always live in round 1.
function qaLayout(qa) {
  const root = path.resolve(qa);
  if (!fs.existsSync(root)) throw new Error(`No skill-qa run at ${posix(root)}`);
  const rounds = fs.readdirSync(root).filter((d) => /^round-\d+$/.test(d)).sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));
  const withReport = rounds.filter((r) => fs.existsSync(path.join(root, r, 'report.md')));
  const parts = rounds.length ? (withReport.length ? withReport : rounds).map((r) => ({ name: r, dir: path.join(root, r) })) : [{ name: null, dir: root }];
  const fixtures = rounds.length ? path.join(root, rounds[0], 'fixtures') : path.join(root, 'fixtures');
  return { root, parts, fixtures, rounds };
}

function listTree(dir, max = 200) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (out.length >= max) return;
      if (e.isSymbolicLink()) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push({ path: posix(path.relative(dir, p)), bytes: fs.statSync(p).size });
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

function pluginInfo(dirIn, evalDirOpt) {
  const dir = path.resolve(dirIn);
  if (!fs.existsSync(path.join(dir, '.claude-plugin', 'plugin.json'))) throw new Error(`${posix(dir)} is not a Claude Code plugin (no .claude-plugin/plugin.json). claude plugin eval runs against a plugin; point --plugin at the plugin folder.`);
  const name = JSON.parse(readText(path.join(dir, '.claude-plugin', 'plugin.json'))).name;
  const rel = evalDirOpt ?? evalDirOf(dir);
  if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) throw new Error('--eval-dir must be a folder name inside the plugin');
  const evalDir = path.join(dir, rel);
  try { if (fs.lstatSync(evalDir).isSymbolicLink()) throw new Error(`Refusing to write through a symbolic link: ${posix(evalDir)}`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const existing = fs.existsSync(evalDir) ? fs.readdirSync(evalDir, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'results' && e.name !== 'mocks').map((e) => e.name) : [];
  const skills = fs.existsSync(path.join(dir, 'skills')) ? fs.readdirSync(path.join(dir, 'skills')).filter((s) => fs.existsSync(path.join(dir, 'skills', s, 'SKILL.md'))) : [];
  return { dir, name, rel, evalDir, existing, skills, mcp: fs.existsSync(path.join(dir, '.mcp.json')) };
}

const COMMANDS = {
  async inspect(v) {
    const out = { ok: true };
    if (v.qa) {
      const q = qaLayout(v.qa);
      const all = (f) => q.parts.map((p) => path.join(p.dir, f)).filter((x) => fs.existsSync(x)).map(posix);
      // Each case once, from the newest round that ran it; `earlier` lists where it ran before.
      const runs = new Map();
      for (const p of q.parts) {
        const runsDir = path.join(p.dir, 'runs');
        if (!fs.existsSync(runsDir)) continue;
        for (const e of fs.readdirSync(runsDir, { withFileTypes: true })) {
          if (!e.isDirectory()) continue;
          const dir = path.join(runsDir, e.name);
          const before = runs.get(e.name);
          runs.set(e.name, { id: e.name, round: p.name, dir: posix(dir), files: listTree(dir, 30).map((f) => f.path), ...(before ? { earlier: [...(before.earlier ?? []), before.dir] } : {}) });
        }
      }
      out.qa = {
        root: posix(q.root),
        rounds: q.rounds.length || null,
        plans: all('plan.md'),
        reports: all('report.md'),
        context: all('context.md')[0] ?? null,
        inventory: all('inventory.md')[0] ?? null,
        runs: [...runs.values()],
        fixturesDir: posix(q.fixtures),
        fixtures: listTree(q.fixtures),
      };
      if (!out.qa.plans.length) out.warnings = [...(out.warnings ?? []), 'No plan.md: the cases and their expected behaviour cannot be read from this run'];
    }
    if (v.prompts) {
      const f = path.resolve(v.prompts);
      const doc = JSON.parse(readText(fs.statSync(f).isDirectory() ? path.join(f, 'prompts.json') : f));
      const list = Array.isArray(doc.prompts) ? doc.prompts : [];
      out.prompts = { file: posix(f), count: list.length, byKind: list.reduce((m, p) => ({ ...m, [p.kind]: (m[p.kind] ?? 0) + 1 }), {}) };
    }
    if (v.plugin) {
      const p = pluginInfo(v.plugin, v['eval-dir']);
      out.plugin = { dir: posix(p.dir), name: p.name, evalDir: posix(p.evalDir), existingCases: p.existing, skills: p.skills, mcp: p.mcp };
    }
    if (!v.qa && !v.prompts) throw new Error('Pass --qa <skill-qa run folder>, --prompts <trigger-check run or prompts.json>, or both');
    return out;
  },

  async write(v) {
    if (!v.plugin) throw new Error('--plugin is required');
    if (!v.file) throw new Error('--file <cases.json> is required');
    const p = pluginInfo(v.plugin, v['eval-dir']);
    const fixturesRoot = v.qa ? qaLayout(v.qa).fixtures : null;
    let doc;
    try { doc = JSON.parse(readText(v.file)); } catch (e) { return { ok: false, errors: [{ path: '$', message: `Not valid JSON: ${e.message}` }] }; }
    const res = validateCases(doc, { existing: new Set(p.existing), fixturesRoot });
    if (!res.ok) return { ok: false, errors: res.errors, warnings: res.warnings };
    fs.mkdirSync(p.evalDir, { recursive: true });
    const written = doc.cases.map((c) => writeCase(p.evalDir, c, { fixturesRoot }));
    const scaffold = written.some((w) => w.fixtures > 0);
    const tools = [...new Set(doc.cases.flatMap((c) => c.allowed_tools).filter((t) => !/^(Read|Glob|Grep|Skill)$/.test(String(t))))];
    const flags = `${v['eval-dir'] ? ` --eval-dir ${v['eval-dir']}` : ''}${scaffold ? ' --scaffold' : ''}${tools.length ? ` --allow-tools ${tools.map((t) => `"${t}"`).join(' ')}` : ''}`;
    return {
      ok: true,
      evalDir: posix(p.evalDir),
      cases: written,
      warnings: res.warnings,
      pilot: `claude plugin eval "${posix(p.dir)}"${flags} --runs 1 --no-publish`,
      full: `claude plugin eval "${posix(p.dir)}"${flags} --ablation with-without --judge-model sonnet`,
      needsScaffold: scaffold,
    };
  },
};

const [command, ...rest] = process.argv.slice(2);
const fn = COMMANDS[command];
if (!fn) {
  console.error('Usage: qe inspect [--qa <dir>] [--prompts <file|run>] [--plugin <dir>]\n       qe write --plugin <dir> --file <cases.json> [--qa <dir>] [--eval-dir <name>]');
  process.exit(2);
}
try {
  const { values } = parseArgs({ args: rest, options: OPTIONS, strict: true });
  const res = await fn(values);
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  if (res.ok === false) process.exitCode = 1;
} catch (e) {
  console.error(`qa-to-eval: ${e.message}`);
  process.exitCode = 1;
}
