#!/usr/bin/env node
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeBuildReceipt } from './server-build-receipt.mjs';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const emitScript = process.env.SERVER_TYPESCRIPT_SCOPE_SCRIPT
  ?? path.join(scriptsDir, 'typescript-scope.mjs');
const emit = spawnSync(process.execPath, [emitScript, '--emit'], {
  stdio: 'inherit',
});
if (emit.error) throw emit.error;
if (emit.status !== 0) process.exit(emit.status ?? 1);

const receipt = writeBuildReceipt({
  receiptPath: process.env.SERVER_BUILD_RECEIPT_PATH,
  entry: process.env.SERVER_BUILD_ENTRY,
  revision: process.env.SERVER_BUILD_REVISION,
});
process.stderr.write(`SERVER_BUILD_RECEIPT=${JSON.stringify({
  source_revision: receipt.source_revision,
  server_graph_sha256: receipt.server_graph_sha256,
  server_graph_files: receipt.server_graph_files.length,
})}\n`);
