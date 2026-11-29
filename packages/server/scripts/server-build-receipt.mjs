import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
export const packageRoot = path.resolve(scriptDir, '..');
export const repoRoot = path.resolve(packageRoot, '../..');
export const defaultReceiptPath = path.join(packageRoot, 'dist', '.source-revision.json');

const require = createRequire(import.meta.url);
const ts = require('typescript');

function resolveLocalImport(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.js$/, '.tsx'),
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()) ?? null;
}

export function discoverServerGraph(entry = path.join(packageRoot, 'src', 'index.ts')) {
  const pending = [path.resolve(entry)];
  const found = new Set();
  while (pending.length > 0) {
    const file = pending.pop();
    if (!file || found.has(file)) continue;
    found.add(file);
    const source = fs.readFileSync(file, 'utf8');
    const imports = ts.preProcessFile(source, true, true).importedFiles;
    for (const imported of imports) {
      const resolved = resolveLocalImport(file, imported.fileName);
      if (resolved && !found.has(resolved)) pending.push(resolved);
    }
  }
  return [...found].sort();
}

export function hashServerGraph(files, root = repoRoot) {
  const hash = crypto.createHash('sha256');
  for (const file of [...files].sort()) {
    hash.update(path.relative(root, file));
    hash.update('\0');
    hash.update(fs.readFileSync(file));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function currentServerGraph(entry) {
  const files = discoverServerGraph(entry);
  return { files, digest: hashServerGraph(files) };
}

export function writeBuildReceipt({
  receiptPath = defaultReceiptPath,
  entry = path.join(packageRoot, 'src', 'index.ts'),
  revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim(),
} = {}) {
  const graph = currentServerGraph(entry);
  const receipt = {
    schema_version: 1,
    source_scope: 'relative imports rooted at packages/server/src/index.ts; linked workspace package dist not covered',
    source_revision: revision,
    server_graph_sha256: graph.digest,
    server_graph_files: graph.files.map((file) => path.relative(repoRoot, file)),
    written_at: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  const temporary = `${receiptPath}.tmp.${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(receipt)}\n`, { flag: 'wx' });
  fs.renameSync(temporary, receiptPath);
  return receipt;
}

export function verifyBuildReceipt({
  receiptPath = defaultReceiptPath,
  entry = path.join(packageRoot, 'src', 'index.ts'),
} = {}) {
  if (!fs.existsSync(receiptPath)) {
    return { state: 'missing', warning: `server build receipt missing at ${receiptPath}` };
  }
  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  } catch (error) {
    return { state: 'mismatch', warning: `server build receipt unreadable: ${error.message}` };
  }
  const current = currentServerGraph(entry);
  if (receipt.schema_version !== 1 || receipt.server_graph_sha256 !== current.digest) {
    return {
      state: 'mismatch',
      warning: 'server source graph differs from the successfully emitted dist receipt',
      receipt,
      current_digest: current.digest,
    };
  }
  return { state: 'match', receipt };
}
