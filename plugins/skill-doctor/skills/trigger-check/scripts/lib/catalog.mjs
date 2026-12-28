// The list of skills a host shows the model (name and description), and the pairs whose descriptions overlap.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseFrontmatter } from '../../../schem-it/scripts/lib/frontmatter.mjs';
import { discover } from '../../../port-check/scripts/lib/checks.mjs';

const posix = (p) => String(p).replace(/\\/g, '/');
const readText = (f) => fs.readFileSync(f, 'utf8').replace(/^﻿/, '');
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

function pluginName(dir) {
  for (const m of ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json']) {
    try { const n = JSON.parse(readText(path.join(dir, m))).name; if (n) return n; } catch { /* next */ }
  }
  return path.basename(dir);
}

function skillEntry(skillDir, { plugin, origin }) {
  const file = path.join(skillDir, 'SKILL.md');
  const text = readText(file);
  const fm = parseFrontmatter(text).data ?? {};
  const name = typeof fm.name === 'string' && fm.name.trim() ? fm.name.trim() : path.basename(skillDir);
  const description = typeof fm.description === 'string' ? fm.description.replace(/\s+/g, ' ').trim() : '';
  return {
    id: plugin ? `${plugin}:${name}` : name,
    name,
    plugin: plugin ?? null,
    description,
    file: posix(file),
    origin,
    manualOnly: fm['disable-model-invocation'] === true || fm['disable-model-invocation'] === 'true',
  };
}

const skillDirs = (dir) => {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && isFile(path.join(dir, e.name, 'SKILL.md'))).map((e) => path.join(dir, e.name)).sort(); } catch { return []; }
};

export function targetSkills(root) {
  const d = discover(root);
  if (!d.level) throw new Error(`${posix(root)} is not a skill, plugin, marketplace or project: found no SKILL.md, skills/ folder, plugin manifest, marketplace.json or .claude/ folder`);
  const out = [];
  for (const p of d.plugins) for (const s of p.skills) out.push(skillEntry(s, { plugin: p.project ? null : pluginName(p.dir), origin: 'target' }));
  for (const s of d.looseSkills) out.push(skillEntry(s, { plugin: null, origin: 'target' }));
  return { level: d.level, skills: out, plugins: d.plugins.filter((p) => !p.project).map((p) => pluginName(p.dir)) };
}

const readJson = (f) => { try { return JSON.parse(readText(f)); } catch { return null; } };

// Plugins switched on or off in the user's settings, then the project's, then the project's local ones; the last one wins.
function enabledPlugins(configDir, cwd) {
  const files = [path.join(configDir, 'settings.json'), path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json')];
  return Object.assign({}, ...files.map((f) => readJson(f)?.enabledPlugins ?? {}));
}

// A plugin's skills/ folder, plus the paths its manifest or marketplace entry declares: a skill folder, or a folder of them.
function pluginSkillDirs(inst) {
  const root = path.resolve(inst.installPath);
  const out = new Set(skillDirs(path.join(root, 'skills')));
  const declared = [readJson(path.join(root, '.claude-plugin', 'plugin.json'))?.skills, inst.entryDeclarations?.skills].flat();
  for (const p of declared) {
    if (typeof p !== 'string') continue;
    const dir = path.resolve(root, p);
    if (dir !== root && !dir.startsWith(root + path.sep)) continue;
    if (isFile(path.join(dir, 'SKILL.md'))) out.add(dir);
    else for (const d of skillDirs(dir)) out.add(d);
  }
  return [...out];
}

// What else the model would see next to the target: the user's own skills and installed plugins, on both hosts.
export function installedSkills({ home = os.homedir(), configDir = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), cwd = process.cwd(), exclude = new Set(), excludePlugins = new Set() } = {}) {
  const out = [];
  const add = (dir, plugin, origin) => { if (!exclude.has(real(dir))) out.push(skillEntry(dir, { plugin, origin })); };
  for (const d of skillDirs(path.join(configDir, 'skills'))) add(d, null, 'user');
  for (const d of skillDirs(path.join(cwd, '.claude', 'skills'))) add(d, null, 'project');
  for (const d of skillDirs(path.join(home, '.codex', 'skills'))) add(d, null, 'codex-user');
  try {
    const reg = JSON.parse(readText(path.join(configDir, 'plugins', 'installed_plugins.json')));
    const enabled = enabledPlugins(configDir, cwd);
    for (const [key, installs] of Object.entries(reg.plugins ?? {})) {
      const name = key.split('@')[0];
      if (excludePlugins.has(name) || enabled[key] === false) continue;
      const inst = Array.isArray(installs) ? installs[0] : installs;
      if (!inst?.installPath) continue;
      for (const d of pluginSkillDirs(inst)) add(d, name, 'plugin');
    }
  } catch { /* no registry */ }
  const seen = new Set();
  return out.filter((s) => (seen.has(s.id) ? false : seen.add(s.id)));
}

// ------------------------------------------------------------ lint

export function lintDescription(s) {
  const out = [];
  const d = s.description;
  if (!d) return [{ skill: s.id, level: 'error', text: 'No description: the model has nothing to pick this skill by' }];
  if (d.length < 80) out.push({ skill: s.id, level: 'warn', text: `Description is ${d.length} characters: too little for the model to tell when to use it` });
  if (d.length > 1024) out.push({ skill: s.id, level: 'warn', text: `Description is ${d.length} characters; hosts cut or reject descriptions over 1024` });
  if (!/\b(use (it |this )?(when|whenever|for|if)|when (the user|asked|you)|trigger|whenever|even if)/i.test(d)) out.push({ skill: s.id, level: 'warn', text: 'Says what the skill does but not when to use it ("Use when …")' });
  if (/^(i|we|you) /i.test(d) || /\b(I can|I will|I'll)\b/.test(d)) out.push({ skill: s.id, level: 'info', text: 'Written in the first or second person; the description is read about the skill, so write it in the third person' });
  if (/<|>/.test(d.replace(/<[^>]{1,20}>/g, ''))) out.push({ skill: s.id, level: 'info', text: 'Contains angle brackets, which some hosts strip from descriptions' });
  return out;
}

// ------------------------------------------------------------ overlap

const STOP = new Set('a an and or the of to in for with on at by from as is are be it its this that these those use used using when whenever if then than any all each every can will may should into about your you user users asked ask asks skill skills even not no do does what which who how also only one two more most other such so like via e g eg etc just make makes new'.split(' '));
const stem = (w) => w.replace(/(?:ing|ings|ed|es|s|ly)$/, '').replace(/(.)\1$/, '$1');
export const terms = (text) => String(text).toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/[\s-]+/).filter((w) => w.length > 2 && !STOP.has(w)).map(stem);

export function overlaps(skills, { threshold = 0.18, max = 40 } = {}) {
  const docs = skills.map((s) => terms(`${s.name.replace(/-/g, ' ')} ${s.description}`));
  const df = new Map();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  const N = docs.length;
  const vecs = docs.map((d) => {
    const tf = new Map();
    for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1);
    const v = new Map();
    for (const [t, c] of tf) v.set(t, (1 + Math.log(c)) * Math.log(1 + N / (df.get(t) ?? 1)));
    const norm = Math.sqrt([...v.values()].reduce((s, x) => s + x * x, 0)) || 1;
    for (const [t, x] of v) v.set(t, x / norm);
    return v;
  });
  const pairs = [];
  for (let i = 0; i < skills.length; i++) {
    for (let j = i + 1; j < skills.length; j++) {
      // Only pairs that involve the skills being checked; two installed skills overlapping is someone else's problem.
      if (skills[i].origin !== 'target' && skills[j].origin !== 'target') continue;
      let dot = 0;
      const shared = [];
      for (const [t, x] of vecs[i]) { const y = vecs[j].get(t); if (y) { dot += x * y; shared.push([t, x * y]); } }
      if (dot < threshold) continue;
      pairs.push({ a: skills[i].id, b: skills[j].id, score: Math.round(dot * 100) / 100, shared: shared.sort((p, q) => q[1] - p[1]).slice(0, 8).map(([t]) => t) });
    }
  }
  return pairs.sort((p, q) => q.score - p.score).slice(0, max);
}
