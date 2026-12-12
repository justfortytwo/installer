// Runs before every test file (vitest.config.ts setupFiles). Unless
// FORTYTWO_REAL_CODEX is set, CODEX_BIN is a path that does not exist and
// CODEX_HOME is a fresh temp dir, so a call that forgets its `deps` fails with
// CodexUnavailableError instead of starting the real codex against the owner's
// ~/.codex/config.toml. HOME is left alone (other tests rely on it).
// Tests that change CODEX_BIN/CODEX_HOME must restore the previous value, never delete it.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

if (!process.env.FORTYTWO_REAL_CODEX) {
  // Inside the run's parent dir (test/global-codex-guard.ts), removed when the run ends.
  const guardDir = mkdtempSync(join(process.env.FORTYTWO_CODEX_GUARD_ROOT || tmpdir(), 'ft-codex-guard-'));
  const codexHome = join(guardDir, 'codex-home');
  mkdirSync(codexHome);
  process.env.CODEX_BIN = join(guardDir, 'no-such-codex');
  process.env.CODEX_HOME = codexHome;
  process.env.FORTYTWO_CODEX_GUARD_DIR = guardDir;
  afterAll(() => {
    rmSync(guardDir, { recursive: true, force: true });
  });
}
