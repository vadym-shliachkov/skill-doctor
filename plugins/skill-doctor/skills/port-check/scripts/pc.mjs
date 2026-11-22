#!/usr/bin/env node
// port-check: static checks that a skill, plugin or marketplace works on Claude Code and on Codex.
// It only reads the target, and writes report.md and findings.json into <target>/.port-check/.
const [major] = process.versions.node.split('.').map(Number);
if (major < 22) {
  console.error(`port-check needs Node.js 22 or newer (found ${process.versions.node}).`);
  process.exit(1);
}

const { parseArgs } = await import('node:util');
const { checkTarget, renderReport } = await import('./lib/checks.mjs');
const fs = await import('node:fs');
const path = await import('node:path');

const USAGE = 'Usage: pc check [--root <dir>] [--hosts claude,codex] [--no-write]';
const [command, ...rest] = process.argv.slice(2);
if (command !== 'check') {
  console.error(USAGE);
  process.exit(2);
}

try {
  const { values } = parseArgs({
    args: rest,
    options: { root: { type: 'string' }, hosts: { type: 'string' }, 'no-write': { type: 'boolean' } },
    strict: true,
  });
  const root = path.resolve(values.root ?? process.cwd());
  const hosts = values.hosts ? values.hosts.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean) : null;
  for (const h of hosts ?? []) if (!['claude', 'codex'].includes(h)) throw new Error(`Unknown host "${h}"; use claude, codex or both`);
  const result = checkTarget(root, { hosts });
  const summary = {
    ok: true,
    root: result.root,
    level: result.level,
    hosts: result.hosts,
    hostsDetected: result.hostsDetected,
    counts: result.counts,
    checked: result.checked,
    findings: result.findings,
  };
  if (!values['no-write']) {
    const out = path.join(root, '.port-check');
    for (const p of [out, path.join(out, 'report.md'), path.join(out, 'findings.json')]) {
      try { if (fs.lstatSync(p).isSymbolicLink()) throw new Error(`Refusing to write through a symbolic link: ${p}`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    fs.mkdirSync(out, { recursive: true });
    if (!fs.existsSync(path.join(out, '.gitignore'))) fs.writeFileSync(path.join(out, '.gitignore'), '*\n');
    fs.writeFileSync(path.join(out, 'findings.json'), `${JSON.stringify(summary, null, 2)}\n`);
    fs.writeFileSync(path.join(out, 'report.md'), renderReport(result));
    summary.files = [path.join(out, 'report.md'), path.join(out, 'findings.json')].map((p) => p.replace(/\\/g, '/'));
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
} catch (e) {
  console.error(`port-check: ${e.message}`);
  process.exitCode = 1;
}
