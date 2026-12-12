// Proves the test guard (test/setup-codex-guard.ts) is active: without deps,
// the Codex client cannot reach the real codex binary or the real ~/.codex.
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodexUnavailableError, codexUserConfigPath, withCodex } from '../src/codex-app-server.js';

describe.skipIf(!!process.env.FORTYTWO_REAL_CODEX)('codex test guard', () => {
  const guardDir = process.env.FORTYTWO_CODEX_GUARD_DIR ?? '';

  it('a bare withCodex(root, fn) with no deps rejects with CodexUnavailableError', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ft-guard-root-'));
    try {
      let ran = false;
      const p = withCodex(root, async () => { ran = true; return 1; });
      await expect(p).rejects.toBeInstanceOf(CodexUnavailableError);
      expect(ran).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('CODEX_BIN and codexUserConfigPath() point inside the guard temp dir', () => {
    expect(guardDir).not.toBe('');
    expect(guardDir.startsWith(tmpdir())).toBe(true);
    expect(process.env.CODEX_BIN?.startsWith(guardDir + '/')).toBe(true);
    expect(codexUserConfigPath().startsWith(guardDir + '/')).toBe(true);
    expect(codexUserConfigPath().startsWith(join(homedir(), '.codex'))).toBe(false);
  });
});
