import os from 'os';
import path from 'path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // A failed save in a test must never end up in the real folder.
    env: { UNSAVED_MEMORIES_DIR: path.join(os.tmpdir(), 'mcc-tmux-test-unsaved') },
    include: ['src/**/*.test.{ts,tsx}'],
    exclude: ['dist/**', 'node_modules/**'],
  },
});
