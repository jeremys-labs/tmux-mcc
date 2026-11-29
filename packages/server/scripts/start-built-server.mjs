#!/usr/bin/env node
import { verifyBuildReceipt } from './server-build-receipt.mjs';

const verdict = verifyBuildReceipt();
if (verdict.state !== 'match') {
  process.stderr.write(`WARNING: ${verdict.warning}; server dist provenance is ${verdict.state}.\n`);
} else {
  process.stderr.write(
    `SERVER_BUILD_CURRENT revision=${verdict.receipt.source_revision} graph=${verdict.receipt.server_graph_sha256}\n`,
  );
}

await import('../dist/index.js');
