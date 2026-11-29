import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  verifyBuildReceipt,
  writeBuildReceipt,
} from '../scripts/server-build-receipt.mjs';

describe('server build receipt', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'server-build-receipt-'));
    roots.push(root);
    const entry = path.join(root, 'index.ts');
    const dependency = path.join(root, 'dependency.ts');
    const unrelated = path.join(root, 'tsx-only.ts');
    const receiptPath = path.join(root, 'dist', '.source-revision.json');
    fs.writeFileSync(entry, "import { value } from './dependency.js'; console.log(value);\n");
    fs.writeFileSync(dependency, "export const value = 1;\n");
    fs.writeFileSync(unrelated, "export const commandOnly = true;\n");
    writeBuildReceipt({ receiptPath, entry, revision: 'a'.repeat(40) });
    return { entry, dependency, unrelated, receiptPath };
  }

  it('reports match for the exact emitted server graph', () => {
    const f = fixture();
    expect(verifyBuildReceipt(f)).toMatchObject({ state: 'match' });
  });

  it('reports mismatch when a server-graph input changes', () => {
    const f = fixture();
    fs.writeFileSync(f.dependency, "export const value = 2;\n");
    expect(verifyBuildReceipt(f)).toMatchObject({ state: 'mismatch' });
  });

  it('reports missing instead of inferring provenance', () => {
    const f = fixture();
    fs.unlinkSync(f.receiptPath);
    expect(verifyBuildReceipt(f)).toMatchObject({ state: 'missing' });
  });

  it('does not warn for a change outside the server import graph', () => {
    const f = fixture();
    fs.writeFileSync(f.unrelated, "export const commandOnly = false;\n");
    expect(verifyBuildReceipt(f)).toMatchObject({ state: 'match' });
  });

  it('writes no receipt when emit fails, and writes one only after emit succeeds', () => {
    const f = fixture();
    fs.unlinkSync(f.receiptPath);
    const emitter = path.join(path.dirname(f.entry), 'emitter.mjs');
    const build = path.resolve(import.meta.dirname, '../scripts/build-server.mjs');
    const run = (exitCode: number) => {
      fs.writeFileSync(emitter, `process.exit(${exitCode});\n`);
      return spawnSync(process.execPath, [build], {
        encoding: 'utf8',
        env: {
          ...process.env,
          SERVER_TYPESCRIPT_SCOPE_SCRIPT: emitter,
          SERVER_BUILD_RECEIPT_PATH: f.receiptPath,
          SERVER_BUILD_ENTRY: f.entry,
          SERVER_BUILD_REVISION: 'b'.repeat(40),
        },
      });
    };
    expect(run(3).status).toBe(3);
    expect(fs.existsSync(f.receiptPath)).toBe(false);
    expect(run(0).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(f.receiptPath, 'utf8'))).toMatchObject({
      source_scope: 'relative imports rooted at packages/server/src/index.ts; linked workspace package dist not covered',
      source_revision: 'b'.repeat(40),
    });
  });
});
