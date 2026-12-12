// Vitest configuration. Its only job is the Codex guard: every test file runs
// with CODEX_BIN and CODEX_HOME pointed at temp paths (test/setup-codex-guard.ts),
// so no test can reach the real `codex` binary or the owner's ~/.codex.
// Not compiled (tsconfig includes src/ only) and not shipped (package.json files).
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['test/setup-codex-guard.ts'],
  },
});
