// codex-real — opt-in check of the Codex surface against the REAL `codex` binary.
//
// Skipped unless FORTYTWO_REAL_CODEX is set:
//
//   FORTYTWO_REAL_CODEX=1 npx vitest run test/codex-real.test.ts
//
// Needs `codex` on PATH. It does not need a login. Everything happens in a temp
// project with a temp CODEX_HOME passed through `deps.env`, so the real
// ~/.codex/config.toml is never written; the test asserts that it is
// byte-identical before and after. The process-wide env is not changed.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listHooks, readEffectiveConfig, withCodex, type CodexDeps } from '../src/codex-app-server.js';
import { syncCodexConfig } from '../src/codex-config.js';
import { trustCodexProject } from '../src/codex-trust.js';
import { enableGate, expectedCodexGateHook } from '../src/gate.js';
import { linkEngineInto } from './helpers/engine.js';

describe.skipIf(!process.env.FORTYTWO_REAL_CODEX)('real codex', () => {
  let tmp: string;
  let root: string;
  let codexHome: string;
  let cwd: string;
  const realConfig = join(homedir(), '.codex', 'config.toml');

  const snapshot = (): string | null => (existsSync(realConfig) ? readFileSync(realConfig, 'utf8') : null);

  beforeEach(() => {
    cwd = process.cwd();
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ft-real-codex-')));
    root = join(tmp, 'project');
    codexHome = join(tmp, 'codex-home');
    mkdirSync(root);
    mkdirSync(codexHome);
    linkEngineInto(root);
  });

  afterEach(() => {
    process.chdir(cwd);
    rmSync(tmp, { recursive: true, force: true });
  });

  it('trusts the project and the exact gate hook, and leaves the real user config alone', async () => {
    const before = snapshot();
    const deps: CodexDeps = { env: { ...process.env, CODEX_HOME: codexHome }, timeoutMs: 30000 };

    writeFileSync(join(root, '.mcp.json'), JSON.stringify({
      mcpServers: { 'fortytwo-memory': { command: 'npx', args: ['-y', '@justfortytwo/memory'], env: { DB_PATH: 'db/fortytwo.db' } } },
    }));
    expect(syncCodexConfig(root).changed).toBe(true);

    // The gate package must resolve from the project, as it does after `init`.
    process.chdir(root);
    enableGate(root, 'codex');
    const expected = expectedCodexGateHook(root);
    expect(expected).not.toBeNull();

    const first = await trustCodexProject(root, expected, deps, { writeProjectTrust: true });
    expect(first.projectTrusted).toBe(true);
    expect(first.wroteProject).toBe(true);
    expect(first.hooksTrusted).toHaveLength(1);

    await withCodex(root, async (s) => {
      const config = await readEffectiveConfig(s, root);
      const projects = config['projects'] as Record<string, { trust_level?: string }>;
      expect(projects[root]?.trust_level).toBe('trusted');
      const servers = config['mcp_servers'] as Record<string, unknown>;
      expect(servers['fortytwo-memory']).toBeDefined();

      const { hooks, errors } = await listHooks(s, root);
      expect(errors).toEqual([]);
      const gate = hooks.filter((h) => h.command === expected!.command);
      expect(gate).toHaveLength(1);
      expect(gate[0]!.trustStatus).toBe('trusted');
      expect(gate[0]!.enabled).toBe(true);
    }, deps);

    const second = await trustCodexProject(root, expected, deps, { writeProjectTrust: true });
    expect(second.wroteProject).toBe(false);
    expect(second.hooksTrusted).toEqual([]);

    expect(snapshot()).toBe(before);
  }, 60000);
});
