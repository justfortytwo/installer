// Shared launcher for the fake `codex` in test/fixtures/codex-app-server.mjs.
// Writes a tiny shell wrapper that runs the fixture with node and tags the
// process with the sandbox dir, so tests can find (and assert there are no)
// leftover fixture processes. Nothing here starts the real codex.
import { chmodSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

export const CODEX_FIXTURE = resolve(__dirname, '..', 'fixtures', 'codex-app-server.mjs');

/** Writes `<dir>/fake-codex` and returns its path. */
export function makeFakeCodex(dir: string): string {
  const bin = join(dir, 'fake-codex');
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${CODEX_FIXTURE}" "$@" --tag=${dir}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

/** Pids of fixture processes started through `makeFakeCodex(dir)` that are still alive. */
export function fakeCodexPids(dir: string): string[] {
  try {
    return execFileSync('pgrep', ['-f', '--', `--tag=${dir}`], { encoding: 'utf8' })
      .split('\n').filter(Boolean);
  } catch {
    return [];
  }
}
