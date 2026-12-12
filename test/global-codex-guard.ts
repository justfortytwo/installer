// vitest globalSetup for the Codex guard (see test/setup-codex-guard.ts): one
// parent temp dir per test run, removed when the run ends. Each test file's
// guard dir is made inside it, so a file whose tests are all skipped (its
// afterAll never runs) leaves nothing behind either.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function setup(): () => void {
  if (process.env.FORTYTWO_REAL_CODEX) return () => {};
  const root = mkdtempSync(join(tmpdir(), 'ft-codex-guard-run-'));
  process.env.FORTYTWO_CODEX_GUARD_ROOT = root;
  return () => {
    rmSync(root, { recursive: true, force: true });
  };
}
