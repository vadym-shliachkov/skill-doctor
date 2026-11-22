// Puts the two versions being compared side by side as plain folders: from git refs, the working tree or two folders.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const posix = (p) => String(p).replace(/\\/g, '/');
const SKIP = new Set(['.git', 'node_modules', '.schem-it', '.skill-qa', '.skill-diff', '.port-check', '.trigger-check', '.playwright-mcp']);

function git(cwd, args, { binary = false } = {}) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: binary ? 'buffer' : 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw new Error(`git could not be started: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${String(r.stderr).trim()}`);
  return r.stdout;
}

export function gitTop(dir) {
  return path.resolve(git(dir, ['rev-parse', '--show-toplevel']).trim());
}

export function resolveRef(top, ref) {
  return git(top, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();
}

// Every file of <prefix> at <ref>, written under dest with <prefix> removed from the path.
export function extractRef(top, ref, prefix, dest) {
  const spec = prefix && prefix !== '.' ? [`${prefix.replace(/\/+$/, '')}/`] : [];
  const out = git(top, ['ls-tree', '-r', '-z', '--full-tree', ref, '--', ...spec]);
  let count = 0;
  for (const entry of out.split('\0')) {
    if (!entry) continue;
    const m = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/s.exec(entry);
    if (!m || m[2] !== 'blob' || m[1] === '120000') continue;
    const relFromPrefix = prefix && prefix !== '.' ? path.posix.relative(prefix, m[4]) : m[4];
    if (relFromPrefix.startsWith('..') || relFromPrefix.split('/').some((s) => SKIP.has(s))) continue;
    const target = path.join(dest, relFromPrefix);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, git(top, ['cat-file', 'blob', m[3]], { binary: true }));
    count++;
  }
  return count;
}

// A folder as it is on disk (the working tree), without VCS folders, dependencies, run output or symbolic links.
export function copyDir(src, dest) {
  let count = 0;
  const walk = (from, to) => {
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      if (SKIP.has(e.name) || e.isSymbolicLink()) continue;
      const a = path.join(from, e.name);
      const b = path.join(to, e.name);
      if (e.isDirectory()) walk(a, b);
      else if (e.isFile()) { fs.mkdirSync(to, { recursive: true }); fs.copyFileSync(a, b); count++; }
    }
  };
  walk(src, dest);
  return count;
}

export function listFiles(dir) {
  const out = new Map();
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.set(posix(path.relative(dir, p)), crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex'));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

const isText = (buf) => !buf.subarray(0, 8000).includes(0);
const lines = (s) => s.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');

// Line diff by longest common subsequence; for very long files a cheaper count of lines that only one side has.
export function lineDiff(a, b) {
  const A = lines(a);
  const B = lines(b);
  if (A.length * B.length > 4_000_000) {
    const count = (xs) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map());
    const ca = count(A);
    const cb = count(B);
    let added = 0;
    let removed = 0;
    for (const [k, v] of cb) added += Math.max(0, v - (ca.get(k) ?? 0));
    for (const [k, v] of ca) removed += Math.max(0, v - (cb.get(k) ?? 0));
    return { added, removed, hunks: null };
  }
  const n = A.length;
  const m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { ops.push([' ', A[i], i, j]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(['-', A[i], i, j]); i++; }
    else { ops.push(['+', B[j], i, j]); j++; }
  }
  while (i < n) { ops.push(['-', A[i], i, j]); i++; }
  while (j < m) { ops.push(['+', B[j], i, j]); j++; }
  return { added: ops.filter((o) => o[0] === '+').length, removed: ops.filter((o) => o[0] === '-').length, hunks: hunks(ops) };
}

function hunks(ops, ctx = 3) {
  const out = [];
  let k = 0;
  while (k < ops.length) {
    if (ops[k][0] === ' ') { k++; continue; }
    let start = Math.max(0, k - ctx);
    let end = k;
    while (end < ops.length) {
      if (ops[end][0] !== ' ') { end++; continue; }
      let run = 0;
      while (end + run < ops.length && ops[end + run][0] === ' ') run++;
      if (end + run >= ops.length || run > ctx * 2) { end = Math.min(ops.length, end + ctx); break; }
      end += run;
    }
    const slice = ops.slice(start, end);
    const aStart = slice[0][2] + 1;
    const bStart = slice[0][3] + 1;
    const aLen = slice.filter((o) => o[0] !== '+').length;
    const bLen = slice.filter((o) => o[0] !== '-').length;
    out.push(`@@ -${aStart},${aLen} +${bStart},${bLen} @@\n${slice.map((o) => `${o[0]}${o[1]}`).join('\n')}`);
    k = end;
    start = end;
  }
  return out;
}

export function fileChanges(baseDir, headDir) {
  const a = listFiles(baseDir);
  const b = listFiles(headDir);
  const out = [];
  for (const f of new Set([...a.keys(), ...b.keys()])) {
    const status = !a.has(f) ? 'added' : !b.has(f) ? 'removed' : a.get(f) === b.get(f) ? null : 'modified';
    if (!status) continue;
    const ra = a.has(f) ? fs.readFileSync(path.join(baseDir, f)) : Buffer.alloc(0);
    const rb = b.has(f) ? fs.readFileSync(path.join(headDir, f)) : Buffer.alloc(0);
    if (!isText(ra) || !isText(rb)) { out.push({ file: f, status, binary: true }); continue; }
    const d = lineDiff(ra.toString('utf8'), rb.toString('utf8'));
    out.push({ file: f, status, added: d.added, removed: d.removed, patch: d.hunks ? `--- base/${f}\n+++ head/${f}\n${d.hunks.join('\n')}\n` : null });
  }
  return out.sort((x, y) => x.file.localeCompare(y.file));
}
