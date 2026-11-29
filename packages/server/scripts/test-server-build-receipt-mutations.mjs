#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourcePath = path.join(packageRoot, 'scripts', 'server-build-receipt.mjs');
const testPath = path.join(packageRoot, 'src', 'server-build-receipt.test.ts');
const source = fs.readFileSync(sourcePath, 'utf8');
const mutations = [
  ['match', "return { state: 'match', receipt };", "return { state: 'mismatch', receipt };", 'reports match'],
  ['mismatch', "if (receipt.schema_version !== 1 || receipt.server_graph_sha256 !== current.digest) {", 'if (false) {', 'reports mismatch'],
  ['missing', 'if (!fs.existsSync(receiptPath)) {', 'if (false) {', 'reports missing'],
  [
    'unrelated-over-inclusion',
    '  return [...found].sort();',
    "  return [...new Set([...found, ...fs.readdirSync(path.dirname(entry)).filter((name) => name.endsWith('.ts')).map((name) => path.join(path.dirname(entry), name))])].sort();",
    'does not warn',
  ],
];

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'server-receipt-mutations-'));
let survivors = 0;
try {
  for (const [name, anchor, replacement, testName] of mutations) {
    if (source.split(anchor).length !== 2) {
      console.log(`${name}: ANCHOR MISS`);
      survivors += 1;
      continue;
    }
    const mutant = path.join(packageRoot, 'scripts', `server-build-receipt-mutant-${process.pid}.mjs`);
    fs.writeFileSync(mutant, source.replace(anchor, replacement));
    const test = fs.readFileSync(testPath, 'utf8').replace(
      "../scripts/server-build-receipt.mjs",
      `../scripts/${path.basename(mutant)}`,
    );
    const mutantTest = path.join(packageRoot, 'src', `server-build-receipt-mutant-${process.pid}.test.ts`);
    fs.writeFileSync(mutantTest, test);
    const result = spawnSync(
      path.join(packageRoot, '../../node_modules/.bin/vitest'),
      ['run', mutantTest, '-t', testName],
      { cwd: packageRoot, stdio: 'ignore' },
    );
    fs.rmSync(mutant, { force: true });
    fs.rmSync(mutantTest, { force: true });
    if (result.status === 0) {
      console.log(`${name}: SURVIVED`);
      survivors += 1;
    } else {
      console.log(`${name}: RED`);
    }
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
if (survivors) process.exit(1);
console.log(`${mutations.length}/${mutations.length} RED; no survivors`);
