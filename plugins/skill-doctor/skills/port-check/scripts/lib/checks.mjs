import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter } from '../../../schem-it/scripts/lib/frontmatter.mjs';

const posix = (p) => String(p).replace(/\\/g, '/');
const SEVERITY_ORDER = { error: 0, warn: 1, info: 2 };

function readText(file) {
  return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function listDir(p) {
  try { return fs.readdirSync(p, { withFileTypes: true }); } catch { return []; }
}

function readJsonFile(file) {
  try { return { data: JSON.parse(readText(file)) }; } catch (e) { return { error: e.message }; }
}

// 1-based number of the first line matching re, or null.
function lineOf(text, re) {
  const lines = text.split(/\r\n|\r|\n/);
  const i = lines.findIndex((l) => re.test(l));
  return i === -1 ? null : i + 1;
}

// Text with fenced code blocks kept (instructions often live there) but with HTML comments removed.
function body(text, endLine) {
  return text.split(/\r\n|\r|\n/).map((l, i) => (i < endLine ? '' : l)).join('\n').replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ''));
}

// ---------------------------------------------------------------- discovery

const SKIP_DIRS = new Set(['.git', 'node_modules', '.port-check', '.schem-it', '.skill-qa', '.skill-diff', '.trigger-check']);

function skillDirsIn(dir) {
  const out = [];
  for (const e of listDir(dir)) {
    if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue;
    const d = path.join(dir, e.name);
    if (isFile(path.join(d, 'SKILL.md'))) out.push(d);
  }
  return out.sort();
}

function mdFilesIn(dir) {
  return listDir(dir).filter((e) => e.isFile() && /\.md$/i.test(e.name) && !/^readme\.md$/i.test(e.name)).map((e) => path.join(dir, e.name)).sort();
}

function pluginAt(dir) {
  const claude = path.join(dir, '.claude-plugin', 'plugin.json');
  const codex = path.join(dir, '.codex-plugin', 'plugin.json');
  return {
    dir,
    claudeManifest: isFile(claude) ? claude : null,
    codexManifest: isFile(codex) ? codex : null,
    skills: skillDirsIn(path.join(dir, 'skills')),
    commands: mdFilesIn(path.join(dir, 'commands')),
    agents: mdFilesIn(path.join(dir, 'agents')),
    hooks: isFile(path.join(dir, 'hooks', 'hooks.json')) ? path.join(dir, 'hooks', 'hooks.json') : null,
    mcp: isFile(path.join(dir, '.mcp.json')) ? path.join(dir, '.mcp.json') : null,
  };
}

function marketplaceSources(file, host) {
  const { data, error } = readJsonFile(file);
  if (error) return { error, entries: [] };
  const entries = [];
  for (const p of Array.isArray(data?.plugins) ? data.plugins : []) {
    let src = p?.source;
    if (src && typeof src === 'object') src = src.path ?? (src.source === 'local' ? src.path : null);
    entries.push({ name: p?.name, source: typeof src === 'string' ? src : null, remote: p?.source && typeof p.source === 'object' && !p.source.path, host });
  }
  return { data, entries };
}

export function discover(root) {
  const claudeMkt = path.join(root, '.claude-plugin', 'marketplace.json');
  const codexMkt = path.join(root, '.agents', 'plugins', 'marketplace.json');
  const markets = [];
  if (isFile(claudeMkt)) markets.push({ host: 'claude', file: claudeMkt, ...marketplaceSources(claudeMkt, 'claude') });
  if (isFile(codexMkt)) markets.push({ host: 'codex', file: codexMkt, ...marketplaceSources(codexMkt, 'codex') });
  // The Codex marketplace sits two folders down (.agents/plugins/), but its paths are relative to the repository root.
  const plugins = new Map();
  for (const m of markets) {
    for (const e of m.entries) {
      if (!e.source || /^[a-z]+:\/\//i.test(e.source)) continue;
      const dir = path.resolve(root, e.source);
      if (isDir(dir) && !plugins.has(dir)) plugins.set(dir, pluginAt(dir));
    }
  }
  const self = pluginAt(root);
  if ((self.claudeManifest || self.codexManifest) && !plugins.has(root)) plugins.set(root, self);
  let level;
  if (markets.length) level = 'marketplace';
  else if (plugins.size) level = 'plugin';
  else if (isFile(path.join(root, 'SKILL.md'))) level = 'skill';
  else if (self.skills.length) level = 'skills-folder';
  else if (isDir(path.join(root, '.claude'))) level = 'project';
  else level = null;
  const looseSkills = [];
  if (level === 'skill') looseSkills.push(root);
  if (level === 'skills-folder') looseSkills.push(...self.skills);
  if (level === 'project') {
    looseSkills.push(...skillDirsIn(path.join(root, '.claude', 'skills')));
    plugins.set(root, { ...pluginAt(path.join(root, '.claude')), dir: root, project: true });
  }
  return { root, level, markets, plugins: [...plugins.values()], looseSkills };
}

function detectHosts(d) {
  const hosts = new Set();
  const root = d.root;
  if (d.markets.some((m) => m.host === 'claude') || d.plugins.some((p) => p.claudeManifest) || isDir(path.join(root, '.claude'))) hosts.add('claude');
  if (d.markets.some((m) => m.host === 'codex') || d.plugins.some((p) => p.codexManifest) || isDir(path.join(root, '.codex')) || isFile(path.join(root, 'AGENTS.md'))) hosts.add('codex');
  // A bare skill folder says nothing about its host; mentions of Codex in the text show intent.
  for (const s of allSkillDirs(d)) {
    const t = readText(path.join(s, 'SKILL.md'));
    if (/\bcodex\b|spawn_agent/i.test(t)) hosts.add('codex');
    if (/CLAUDE_SKILL_DIR|CLAUDE_PLUGIN_ROOT|\$ARGUMENTS|subagent_type|Claude Code/.test(t)) hosts.add('claude');
  }
  if (!hosts.size) hosts.add('claude');
  return [...hosts].sort();
}

function allSkillDirs(d) {
  return [...new Set([...d.plugins.flatMap((p) => p.skills), ...d.looseSkills])];
}

// ---------------------------------------------------------------- checks

// What a skill text has to say for another host when it uses a host-only feature. `fallback` is searched in the whole
// file: one sentence anywhere ("On other hosts, read them from the user's message") covers every use.
const HOST_FEATURES = [
  {
    id: 'SKL-VAR',
    needs: 'codex',
    use: /\$\{CLAUDE_(SKILL_DIR|PLUGIN_ROOT|PROJECT_DIR|PLUGIN_DATA)\}/,
    fallback: /does(?: not|n't) substitute|not substituted|still starts with `?\$\{|is not replaced|codex|other hosts?\b|folder that contains this SKILL\.md/i,
    what: (m) => `\`${m[0]}\` is filled in by Claude Code only; on Codex the text stays as written`,
    fix: 'Add one line saying what to use when the text still starts with `${`, for example "the folder that contains this SKILL.md".',
  },
  {
    id: 'SKL-ARGS',
    needs: 'codex',
    use: /\$ARGUMENTS\b|\$\{?ARGUMENTS\}?|(?<![\w$])\$[1-9]\b/,
    fallback: /other hosts?\b|codex|from the user'?s message|in the user'?s (request|message)/i,
    what: (m) => `\`${m[0]}\` is filled in by Claude Code slash commands only`,
    fix: 'Add "On other hosts, read the arguments from the user\'s message."',
  },
  {
    id: 'SKL-AGENT',
    needs: 'codex',
    use: /subagent_type|\bTask tool\b|\bAgent tool\b|the Agent tool/,
    fallback: /spawn_agent|codex|subagents? (?:are|is) not available|without subagents|no subagents|other hosts?\b/i,
    what: (m) => `starts subagents with Claude Code's ${m[0].includes('subagent_type') ? '`subagent_type`' : m[0]} and gives no other route`,
    fix: 'Say what to do on Codex (`spawn_agent`, which cannot use plugin agent definitions) and when no subagents are available (do the work in sequence).',
  },
  {
    id: 'SKL-ASK',
    needs: 'codex',
    use: /\bAskUserQuestion\b/,
    fallback: /codex|other hosts?\b|otherwise,? ask|ask (?:the user )?in (?:chat|plain text|your reply)|is not available/i,
    what: () => '`AskUserQuestion` exists only in Claude Code',
    fix: 'Add "If that tool is not available, ask in your reply and wait for the answer."',
  },
  {
    id: 'SKL-TODO',
    needs: 'codex',
    use: /\bTodoWrite\b|\bTaskCreate\b/,
    fallback: /update_plan|codex|other hosts?\b|is not available/i,
    what: (m) => `\`${m[0]}\` exists only in Claude Code`,
    fix: 'Name the Codex equivalent (`update_plan`) or make the task list optional.',
  },
  {
    id: 'SKL-HOMEPATH',
    needs: 'codex',
    use: /~\/\.claude\/|%USERPROFILE%\\\.claude|\.claude\/settings\.json/,
    fallback: /codex|~\/\.codex|other hosts?\b/i,
    what: (m) => `reads or writes \`${m[0]}\`, which is Claude Code's settings folder`,
    fix: 'Say where the same thing lives on Codex (`~/.codex/`), or that the step is Claude Code only.',
  },
];

const OS_PATTERNS = [
  { re: /(?<![\w.])\/tmp\//, what: 'hard-codes `/tmp/`, which does not exist on Windows', fix: 'Use the host\'s scratch folder, or a folder inside the run\'s output.' },
  { re: /\b[A-Z]:\\(?:Users|Program Files|Windows)\\/, what: 'hard-codes a Windows path', fix: 'Use a path relative to the skill or the project.' },
  { re: /(?<![\w.])\/(?:Users|home)\/[a-z][\w.-]*\//, what: 'hard-codes a home folder path', fix: 'Use `~` or a path relative to the project.' },
  { re: /\bsed -i\b(?! ?'')/, what: 'uses `sed -i`, which takes different arguments on macOS (BSD) and Linux (GNU)', fix: 'Use the host\'s file-editing tool, or a small Node/Python script.' },
  { re: /\breadlink -f\b|\bgrep -P\b|\bdate -d\b/, what: 'uses a GNU-only command option that macOS lacks', fix: 'Use a portable alternative or a script.' },
];

const CLAUDE_ONLY_FRONTMATTER = ['allowed-tools', 'argument-hint', 'disable-model-invocation', 'user-invocable', 'model', 'context', 'agent', 'hooks'];
const PLACEHOLDER = /^(?:[a-z]|foo|bar|baz|example|sample|name|file|thing|your[-_].*|my[-_].*)$/i;
const REF_RE =/(?:`|\]\(|\s|^)((?:\.\/)?(?:references|scripts|agents|templates|assets|examples)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)/g;

function finding(list, f) {
  list.push(f);
}

function checkSkill(dir, { hosts, root, plugin }) {
  const out = [];
  const file = path.join(dir, 'SKILL.md');
  const rel = posix(path.relative(root, file)) || 'SKILL.md';
  const text = readText(file);
  const fm = parseFrontmatter(text);
  const data = fm.data ?? {};
  const unit = plugin ? `${path.basename(plugin)}/${path.basename(dir)}` : path.basename(dir);
  if (fm.error || !text.startsWith('---')) {
    finding(out, { id: 'SKL-FM', severity: 'error', unit, file: rel, line: 1, hosts: ['claude', 'codex'], message: fm.error ? `Frontmatter cannot be read: ${fm.error}` : 'SKILL.md has no frontmatter, so neither host can list the skill', fix: 'Start the file with a `---` block holding `name` and `description`.' });
    return out;
  }
  for (const key of ['name', 'description']) {
    if (typeof data[key] !== 'string' || !data[key].trim()) finding(out, { id: 'SKL-FM', severity: 'error', unit, file: rel, line: 1, hosts: ['claude', 'codex'], message: `Frontmatter has no \`${key}\``, fix: `Add \`${key}:\` to the frontmatter.` });
  }
  if (typeof data.name === 'string') {
    if (data.name !== path.basename(dir)) finding(out, { id: 'SKL-NAME', severity: 'warn', unit, file: rel, line: lineOf(text, /^name\s*:/) ?? 1, hosts: ['claude', 'codex'], message: `\`name: ${data.name}\` differs from its folder \`${path.basename(dir)}\`; hosts disagree on which one they show and invoke`, fix: 'Make the folder and `name` the same.' });
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(data.name)) finding(out, { id: 'SKL-NAME', severity: 'warn', unit, file: rel, line: lineOf(text, /^name\s*:/) ?? 1, hosts: ['claude', 'codex'], message: `\`name: ${data.name}\` is not lower-case letters, digits and hyphens (64 at most)`, fix: 'Use a name such as `my-skill`.' });
  }
  if (typeof data.description === 'string' && data.description.length > 1024) finding(out, { id: 'SKL-DESC', severity: 'warn', unit, file: rel, line: lineOf(text, /^description\s*:/) ?? 1, hosts: ['claude', 'codex'], message: `Description is ${data.description.length} characters; hosts cut or reject descriptions over 1024`, fix: 'Shorten it to what the skill does and when to use it.' });
  const b = body(text, fm.endLine);
  if (hosts.includes('codex')) {
    for (const feat of HOST_FEATURES) {
      const m = feat.use.exec(b);
      if (!m || feat.fallback.test(b)) continue;
      finding(out, { id: feat.id, severity: 'warn', unit, file: rel, line: lineOf(text, feat.use), hosts: ['codex'], message: `${feat.what(m)}.`, fix: feat.fix });
    }
    const claudeKeys = CLAUDE_ONLY_FRONTMATTER.filter((k) => k in data);
    if (claudeKeys.includes('allowed-tools')) finding(out, { id: 'SKL-ALLOWED', severity: 'info', unit, file: rel, line: lineOf(text, /^allowed-tools\s*:/), hosts: ['codex'], message: 'Codex ignores `allowed-tools`, so it does not limit what the skill can run there', fix: 'If the limit matters for safety, state it in the body as a rule too.' });
    const slash = /(?<![\w/])\/[a-z0-9-]+:[a-z0-9-]+\b/.exec(b);
    if (slash && !/\$[a-z0-9-]+\b|codex|other hosts?\b/i.test(b)) finding(out, { id: 'SKL-SLASH', severity: 'info', unit, file: rel, line: lineOf(text, /(?<![\w/])\/[a-z0-9-]+:[a-z0-9-]+\b/), hosts: ['codex'], message: `Names a skill as the slash command \`${slash[0]}\`; Codex users mention skills as \`$name\``, fix: 'Name the skill in words, or give both forms.' });
  }
  for (const p of OS_PATTERNS) {
    const m = p.re.exec(b);
    if (m) finding(out, { id: 'SKL-OS', severity: 'warn', unit, file: rel, line: lineOf(text, p.re), hosts: ['claude', 'codex'], message: `${p.what}.`, fix: p.fix });
  }
  const seen = new Set();
  for (const m of b.matchAll(REF_RE)) {
    const ref = m[1].replace(/^\.\//, '').replace(/[.,;:)]+$/, '');
    if (seen.has(ref)) continue;
    seen.add(ref);
    // `scripts/x.mjs` or `agents/foo.md` in a sentence is an example, not a file the skill needs.
    if (PLACEHOLDER.test(path.posix.basename(ref).replace(/\.[^.]+$/, ''))) continue;
    if (isFile(path.join(dir, ref)) || (plugin && isFile(path.join(plugin, ref)))) continue;
    const line = lineOf(text, new RegExp(ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    finding(out, { id: 'SKL-REF', severity: 'error', unit, file: rel, line, hosts: ['claude', 'codex'], message: `References \`${ref}\`, which is not in the skill folder`, fix: 'Fix the path or add the file.' });
  }
  const lines = text.split(/\r\n|\r|\n/).length;
  if (lines > 500) finding(out, { id: 'SKL-SIZE', severity: 'info', unit, file: rel, line: 1, hosts: ['claude', 'codex'], message: `SKILL.md is ${lines} lines; both hosts load all of it when the skill starts`, fix: 'Move detail that only some runs need into references/ files the text names.' });
  return out;
}

function checkAgent(file, { root, plugin }) {
  const out = [];
  const rel = posix(path.relative(root, file));
  const text = readText(file);
  const fm = parseFrontmatter(text);
  const unit = `${path.basename(plugin)}/agent-${path.basename(file, '.md')}`;
  if (fm.error || !text.startsWith('---')) {
    finding(out, { id: 'AGT-FM', severity: 'error', unit, file: rel, line: 1, hosts: ['claude'], message: fm.error ? `Agent frontmatter cannot be read: ${fm.error}` : 'Agent definition has no frontmatter', fix: 'Start it with `---`, `name`, `description` and `tools`.' });
    return out;
  }
  for (const key of ['name', 'description']) {
    if (typeof fm.data[key] !== 'string' || !fm.data[key].trim()) finding(out, { id: 'AGT-FM', severity: 'error', unit, file: rel, line: 1, hosts: ['claude'], message: `Agent frontmatter has no \`${key}\``, fix: `Add \`${key}:\`.` });
  }
  return out;
}

function manifestFindings(plugin, { root, hosts, inMarkets }) {
  const out = [];
  const name = path.basename(plugin.dir);
  const unit = plugin.project ? '(project)' : name;
  if (plugin.project) return out;
  const rel = (p) => posix(path.relative(root, p));
  const claude = plugin.claudeManifest ? readJsonFile(plugin.claudeManifest) : null;
  const codex = plugin.codexManifest ? readJsonFile(plugin.codexManifest) : null;
  if (claude?.error) finding(out, { id: 'PLG-JSON', severity: 'error', unit, file: rel(plugin.claudeManifest), line: 1, hosts: ['claude'], message: `plugin.json is not valid JSON: ${claude.error}`, fix: 'Fix the JSON.' });
  if (codex?.error) finding(out, { id: 'PLG-JSON', severity: 'error', unit, file: rel(plugin.codexManifest), line: 1, hosts: ['codex'], message: `plugin.json is not valid JSON: ${codex.error}`, fix: 'Fix the JSON.' });
  if (hosts.includes('claude') && hosts.includes('codex')) {
    if (plugin.claudeManifest && !plugin.codexManifest) finding(out, { id: 'PLG-HOST', severity: 'warn', unit, file: rel(plugin.claudeManifest), line: 1, hosts: ['codex'], message: 'Has a Claude Code manifest but no `.codex-plugin/plugin.json`, so Codex cannot install it', fix: 'Add `.codex-plugin/plugin.json` with the same name, version and description and `"skills": "./skills/"`.' });
    if (plugin.codexManifest && !plugin.claudeManifest) finding(out, { id: 'PLG-HOST', severity: 'warn', unit, file: rel(plugin.codexManifest), line: 1, hosts: ['claude'], message: 'Has a Codex manifest but no `.claude-plugin/plugin.json`, so Claude Code cannot install it', fix: 'Add `.claude-plugin/plugin.json`.' });
  }
  if (claude?.data && codex?.data) {
    for (const key of ['name', 'version', 'description']) {
      const a = claude.data[key];
      const b = codex.data[key];
      if (a === b || (a === undefined && b === undefined)) continue;
      finding(out, { id: 'PLG-SYNC', severity: key === 'name' ? 'error' : 'warn', unit, file: rel(plugin.codexManifest), line: lineOf(readText(plugin.codexManifest), new RegExp(`"${key}"`)) ?? 1, hosts: ['claude', 'codex'], message: `\`${key}\` differs between the two manifests (${JSON.stringify(a ?? null).slice(0, 60)} vs ${JSON.stringify(b ?? null).slice(0, 60)})`, fix: `Use the same \`${key}\` in .claude-plugin/plugin.json and .codex-plugin/plugin.json.` });
    }
  }
  if (codex?.data) {
    const skillsPath = codex.data.skills;
    if (typeof skillsPath === 'string' && !isDir(path.resolve(plugin.dir, skillsPath))) finding(out, { id: 'PLG-PATH', severity: 'error', unit, file: rel(plugin.codexManifest), line: lineOf(readText(plugin.codexManifest), /"skills"/) ?? 1, hosts: ['codex'], message: `\`"skills": "${skillsPath}"\` points at a folder that does not exist`, fix: 'Point it at the skills folder, usually `./skills/`.' });
    if (skillsPath === undefined && plugin.skills.length) finding(out, { id: 'PLG-PATH', severity: 'warn', unit, file: rel(plugin.codexManifest), line: 1, hosts: ['codex'], message: 'The Codex manifest has no `"skills"` entry although the plugin has skills/', fix: 'Add `"skills": "./skills/"`.' });
    const extra = [];
    if (plugin.commands.length && !('commands' in codex.data)) extra.push(`commands/ (${plugin.commands.length})`);
    if (plugin.agents.length && !('agents' in codex.data)) extra.push(`agents/ (${plugin.agents.length})`);
    if (plugin.hooks && !('hooks' in codex.data)) extra.push('hooks/hooks.json');
    if (plugin.mcp && !('mcpServers' in codex.data) && !('mcp' in codex.data)) extra.push('.mcp.json');
    if (extra.length) finding(out, { id: 'PLG-PARTS', severity: 'info', unit, file: rel(plugin.codexManifest), line: 1, hosts: ['codex'], message: `The Codex manifest does not list ${extra.join(', ')}; on Codex the skills must work without them`, fix: 'Check that every skill that uses these parts has a fallback (see the SKL-AGENT findings).' });
  }
  const pkg = path.join(plugin.dir, 'package.json');
  const version = claude?.data?.version ?? codex?.data?.version;
  if (version && isFile(pkg)) {
    const p = readJsonFile(pkg);
    if (p.data?.version && p.data.version !== version) finding(out, { id: 'PLG-SYNC', severity: 'info', unit, file: rel(pkg), line: lineOf(readText(pkg), /"version"/) ?? 1, hosts: ['claude', 'codex'], message: `package.json version ${p.data.version} differs from the plugin version ${version}`, fix: 'Bump them together.' });
  }
  const declaredName = claude?.data?.name ?? codex?.data?.name;
  for (const m of inMarkets) {
    if (m.entry.name && declaredName && m.entry.name !== declaredName) finding(out, { id: 'MKT-NAME', severity: 'error', unit, file: rel(m.file), line: lineOf(readText(m.file), new RegExp(`"${m.entry.name}"`)) ?? 1, hosts: [m.host], message: `Marketplace lists it as "${m.entry.name}" but its manifest says "${declaredName}"`, fix: 'Use one name in both places.' });
    if (m.host === 'claude' && !plugin.claudeManifest) finding(out, { id: 'MKT-MANIFEST', severity: 'error', unit, file: rel(m.file), line: 1, hosts: ['claude'], message: `Listed in the Claude Code marketplace, but ${rel(plugin.dir)} has no .claude-plugin/plugin.json`, fix: 'Add the manifest or remove the entry.' });
    if (m.host === 'codex' && !plugin.codexManifest) finding(out, { id: 'MKT-MANIFEST', severity: 'error', unit, file: rel(m.file), line: 1, hosts: ['codex'], message: `Listed in the Codex marketplace, but ${rel(plugin.dir)} has no .codex-plugin/plugin.json`, fix: 'Add the manifest or remove the entry.' });
  }
  return out;
}

function marketFindings(d, hosts) {
  const out = [];
  const rel = (p) => posix(path.relative(d.root, p));
  for (const m of d.markets) {
    if (m.error) { finding(out, { id: 'MKT-JSON', severity: 'error', unit: '(marketplace)', file: rel(m.file), line: 1, hosts: [m.host], message: `marketplace.json is not valid JSON: ${m.error}`, fix: 'Fix the JSON.' }); continue; }
    for (const e of m.entries) {
      if (e.remote || (e.source && /^[a-z]+:\/\//i.test(e.source))) continue;
      if (!e.source) { finding(out, { id: 'MKT-SRC', severity: 'error', unit: '(marketplace)', file: rel(m.file), line: lineOf(readText(m.file), new RegExp(`"${e.name}"`)) ?? 1, hosts: [m.host], message: `Entry "${e.name}" has no local source path`, fix: 'Give it a `source` path.' }); continue; }
      if (!isDir(path.resolve(d.root, e.source))) finding(out, { id: 'MKT-SRC', severity: 'error', unit: '(marketplace)', file: rel(m.file), line: lineOf(readText(m.file), new RegExp(e.source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))) ?? 1, hosts: [m.host], message: `Entry "${e.name}" points at ${e.source}, which does not exist`, fix: 'Fix the path; Codex paths are relative to the repository root, not to .agents/plugins/.' });
    }
  }
  if (hosts.includes('claude') && hosts.includes('codex')) {
    const claude = d.markets.find((m) => m.host === 'claude');
    const codex = d.markets.find((m) => m.host === 'codex');
    if (claude && !codex) finding(out, { id: 'MKT-HOST', severity: 'warn', unit: '(marketplace)', file: rel(claude.file), line: 1, hosts: ['codex'], message: 'There is a Claude Code marketplace but no `.agents/plugins/marketplace.json`, so Codex cannot add this repository as a marketplace', fix: 'Add `.agents/plugins/marketplace.json` listing the same plugins.' });
    if (codex && !claude) finding(out, { id: 'MKT-HOST', severity: 'warn', unit: '(marketplace)', file: rel(codex.file), line: 1, hosts: ['claude'], message: 'There is a Codex marketplace but no `.claude-plugin/marketplace.json`', fix: 'Add `.claude-plugin/marketplace.json` listing the same plugins.' });
    if (claude && codex && !claude.error && !codex.error) {
      const key = (e) => (e.source ? posix(path.resolve(d.root, e.source)).toLowerCase() : `name:${e.name}`);
      const inCodex = new Set(codex.entries.map(key));
      const inClaude = new Set(claude.entries.map(key));
      for (const e of claude.entries) if (!inCodex.has(key(e))) finding(out, { id: 'MKT-SYNC', severity: 'warn', unit: e.name ?? '(marketplace)', file: rel(codex.file), line: 1, hosts: ['codex'], message: `"${e.name}" is in the Claude Code marketplace but not in the Codex one`, fix: 'List it in both, or say in the README that it is Claude Code only.' });
      for (const e of codex.entries) if (!inClaude.has(key(e))) finding(out, { id: 'MKT-SYNC', severity: 'warn', unit: e.name ?? '(marketplace)', file: rel(claude.file), line: 1, hosts: ['claude'], message: `"${e.name}" is in the Codex marketplace but not in the Claude Code one`, fix: 'List it in both, or say in the README that it is Codex only.' });
    }
  }
  return out;
}

export function checkTarget(rootIn, { hosts: forced } = {}) {
  const root = path.resolve(rootIn);
  if (!isDir(root)) throw new Error(`Not a folder: ${posix(root)}`);
  const d = discover(root);
  if (!d.level) throw new Error(`${posix(root)} is not a skill, plugin, marketplace or project: found no SKILL.md, skills/ folder, plugin manifest, marketplace.json or .claude/ folder`);
  const hostsDetected = detectHosts(d);
  const hosts = forced?.length ? [...new Set(forced)].sort() : hostsDetected;
  const findings = [...marketFindings(d, hosts)];
  for (const p of d.plugins) {
    const inMarkets = [];
    for (const m of d.markets) for (const e of m.entries) if (e.source && path.resolve(root, e.source) === p.dir) inMarkets.push({ host: m.host, file: m.file, entry: e });
    findings.push(...manifestFindings(p, { root, hosts, inMarkets }));
    for (const s of p.skills) findings.push(...checkSkill(s, { hosts, root, plugin: p.dir }));
    for (const c of p.commands) findings.push(...checkCommandText(c, { hosts, root, plugin: p.dir }));
    for (const a of p.agents) findings.push(...checkAgent(a, { root, plugin: p.dir }));
  }
  for (const s of d.looseSkills) findings.push(...checkSkill(s, { hosts, root, plugin: null }));
  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
  findings.forEach((f, i) => { f.n = i + 1; });
  const counts = { error: 0, warn: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return {
    root: posix(root),
    level: d.level,
    hosts,
    hostsDetected,
    counts,
    checked: {
      marketplaces: d.markets.map((m) => posix(path.relative(root, m.file))),
      plugins: d.plugins.filter((p) => !p.project).map((p) => posix(path.relative(root, p.dir)) || '.'),
      skills: allSkillDirs(d).length,
      commands: d.plugins.reduce((s, p) => s + p.commands.length, 0),
      agents: d.plugins.reduce((s, p) => s + p.agents.length, 0),
    },
    findings,
  };
}

// Slash commands are Claude Code only, but the same host-feature rules apply to their text when Codex is a target.
function checkCommandText(file, { hosts, root, plugin }) {
  if (!hosts.includes('codex')) return [];
  const out = [];
  const text = readText(file);
  const fm = parseFrontmatter(text);
  const b = body(text, fm.endLine ?? 0);
  const rel = posix(path.relative(root, file));
  const unit = `${path.basename(plugin)}/${path.basename(file, '.md')}`;
  for (const feat of HOST_FEATURES.filter((f) => f.id !== 'SKL-ARGS')) {
    const m = feat.use.exec(b);
    if (!m || feat.fallback.test(b)) continue;
    finding(out, { id: feat.id.replace('SKL', 'CMD'), severity: 'info', unit, file: rel, line: lineOf(text, feat.use), hosts: ['codex'], message: `Command ${feat.what(m)}; it only matters if the command's workflow is also reachable from a skill on Codex.`, fix: feat.fix });
  }
  return out;
}

// ---------------------------------------------------------------- report

const ICON = { error: 'Error', warn: 'Warning', info: 'Info' };

export function renderReport(r) {
  const lines = [];
  lines.push('# Port check');
  lines.push('');
  lines.push(`Target: \`${r.root}\` (${r.level}). Hosts checked: ${r.hosts.join(' and ')}${r.hosts.join() !== r.hostsDetected.join() ? ` (detected: ${r.hostsDetected.join(', ')})` : ''}.`);
  lines.push(`Checked ${r.checked.plugins.length} plugin(s), ${r.checked.skills} skill(s), ${r.checked.commands} command(s), ${r.checked.agents} agent(s)${r.checked.marketplaces.length ? ` and ${r.checked.marketplaces.join(', ')}` : ''}.`);
  lines.push('');
  lines.push(`**${r.counts.error} errors, ${r.counts.warn} warnings, ${r.counts.info} notes.**`);
  if (!r.findings.length) {
    lines.push('');
    lines.push('Nothing found. These are static checks: they do not prove the skills behave the same on both hosts, only that nothing known to break is there.');
    return `${lines.join('\n')}\n`;
  }
  for (const sev of ['error', 'warn', 'info']) {
    const fs_ = r.findings.filter((f) => f.severity === sev);
    if (!fs_.length) continue;
    lines.push('');
    lines.push(`## ${ICON[sev]}s`);
    lines.push('');
    lines.push('| # | Where | Host | Problem | Fix |');
    lines.push('|---|---|---|---|---|');
    for (const f of fs_) {
      const where = `\`${f.file}${f.line ? `:${f.line}` : ''}\``;
      const esc = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
      lines.push(`| ${f.n} | ${where} | ${f.hosts.join(', ')} | ${esc(f.message)} | ${esc(f.fix)} |`);
    }
  }
  lines.push('');
  lines.push('Static checks only: a pattern found in the text, not a run on each host. A finding can be a false alarm when the fallback is worded in a way the check does not recognise.');
  return `${lines.join('\n')}\n`;
}
