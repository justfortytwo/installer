// Tests for the `codex app-server` client against the fake in test/fixtures.
// Nothing here starts the real codex or touches the real ~/.codex.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CodexUnavailableError,
  backupUserConfig,
  codexUserConfigPath,
  listHooks,
  readEffectiveConfig,
  withCodex,
  writeConfigValue,
} from '../src/codex-app-server.js';

const FIXTURE = resolve(__dirname, 'fixtures', 'codex-app-server.mjs');

let dir: string;
let root: string;
let bin: string;
let state: string;

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, CODEX_HOME: join(dir, 'codex-home'), FAKE_CODEX_STATE: state, ...extra };
}

function fixturePids(): string[] {
  try {
    return execFileSync('pgrep', ['-f', '--', `--tag=${dir}`], { encoding: 'utf8' })
      .split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'codex-client-')));
  root = join(dir, 'project');
  mkdirSync(join(root, '.codex'), { recursive: true });
  mkdirSync(join(dir, 'codex-home'));
  state = join(dir, 'state.json');
  bin = join(dir, 'fake-codex');
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@" --tag=${dir}\n`);
  chmodSync(bin, 0o755);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('withCodex round trip', () => {
  it('reads config, lists hooks and writes trust entries', async () => {
    writeFileSync(
      join(root, '.codex', 'hooks.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } }),
    );
    const hooksFile = join(root, '.codex', 'hooks.json');
    const out = await withCodex(
      root,
      async (s) => {
        const before = await listHooks(s, root);
        const w1 = await writeConfigValue(s, `projects."${root}"`, { trust_level: 'trusted' });
        const trustedList = await listHooks(s, root);
        const hook = trustedList.hooks[0]!;
        await writeConfigValue(s, `hooks.state."${hook.key}"`, { trusted_hash: hook.currentHash });
        const after = await listHooks(s, root);
        const cfg = await readEffectiveConfig(s, root);
        return { before, w1, trustedList, after, cfg };
      },
      { bin, env: env() },
    );
    expect(out.before.hooks).toEqual([]);
    expect(typeof out.w1.filePath).toBe('string');
    expect(out.trustedList.hooks).toHaveLength(1);
    expect(out.trustedList.hooks[0]).toMatchObject({
      key: `${hooksFile}:pre_tool_use:0:0`,
      eventName: 'pre_tool_use',
      command: 'echo hi',
      enabled: true,
      trustStatus: 'untrusted',
      sourcePath: hooksFile,
    });
    expect(out.after.hooks[0]?.trustStatus).toBe('trusted');
    expect(out.cfg).toHaveProperty('projects');
    expect(out.cfg).toHaveProperty('mcp_servers');
  });

  it('turns error items into strings', async () => {
    writeFileSync(state, JSON.stringify({ projects: { [root]: { trust_level: 'trusted' } } }));
    writeFileSync(join(root, '.codex', 'hooks.json'), '{ nope');
    const res = await withCodex(root, (s) => listHooks(s, root), { bin, env: env() });
    expect(res.hooks).toEqual([]);
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0]).toContain('hooks.json: ');
  });
});

describe('withCodex failures', () => {
  it('rejects with CodexUnavailableError on hang within the timeout and leaves no child', async () => {
    const t0 = Date.now();
    await expect(
      withCodex(root, async () => 1, { bin, env: env({ FAKE_CODEX_MODE: 'hang' }), timeoutMs: 400 }),
    ).rejects.toBeInstanceOf(CodexUnavailableError);
    expect(Date.now() - t0).toBeLessThan(3000);
    await new Promise((r) => setTimeout(r, 300));
    expect(fixturePids()).toEqual([]);
  });

  it('rejects when the child exits early', async () => {
    await expect(
      withCodex(root, async () => 1, { bin, env: env({ FAKE_CODEX_MODE: 'exit' }), timeoutMs: 5000 }),
    ).rejects.toBeInstanceOf(CodexUnavailableError);
  });

  it('rejects on an error reply, naming the method', async () => {
    const p = withCodex(root, (s) => listHooks(s, root), { bin, env: env({ FAKE_CODEX_MODE: 'error' }) });
    await expect(p).rejects.toBeInstanceOf(CodexUnavailableError);
    await expect(
      withCodex(root, (s) => readEffectiveConfig(s, root), { bin, env: env({ FAKE_CODEX_MODE: 'error' }) }),
    ).rejects.toThrow(/config\/read/);
  });

  it('rejects when the binary is missing', async () => {
    await expect(
      withCodex(root, async () => 1, { bin: join(dir, 'nope'), env: env(), timeoutMs: 5000 }),
    ).rejects.toBeInstanceOf(CodexUnavailableError);
  });

  it('treats a reply carrying error: null as an error reply', async () => {
    await expect(
      withCodex(root, (s) => listHooks(s, root), { bin, env: env({ FAKE_CODEX_MODE: 'nullerror' }) }),
    ).rejects.toThrow(CodexUnavailableError);
  });

  it('treats a blank CODEX_BIN as unset (falls back to codex on PATH)', async () => {
    const pathDir = join(dir, 'path-bin');
    mkdirSync(pathDir);
    writeFileSync(join(pathDir, 'codex'), readFileSync(bin));
    chmodSync(join(pathDir, 'codex'), 0o755);
    const res = await withCodex(root, (s) => listHooks(s, root), {
      env: env({ CODEX_BIN: '', PATH: `${pathDir}:/usr/bin:/bin` }),
    });
    expect(res.hooks).toEqual([]);
  });

  it('turns a synchronous spawn failure into CodexUnavailableError', async () => {
    await expect(withCodex(root, async () => 1, { bin: 'a\0b', env: env() })).rejects.toBeInstanceOf(CodexUnavailableError);
  });

  it('kills a child that ignores SIGTERM and stdin close (SIGKILL path)', async () => {
    const t0 = Date.now();
    await expect(
      withCodex(root, async () => 1, { bin, env: env({ FAKE_CODEX_MODE: 'stubborn' }), timeoutMs: 300 }),
    ).rejects.toBeInstanceOf(CodexUnavailableError);
    expect(Date.now() - t0).toBeLessThan(1500);
    const deadline = Date.now() + 4000;
    while (fixturePids().length > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    expect(fixturePids()).toEqual([]);
  });

  it('rejects malformed result shapes', async () => {
    await expect(
      withCodex(root, () => listHooks({ request: async () => ({}) as never }, root), { bin, env: env() }),
    ).rejects.toBeInstanceOf(CodexUnavailableError);
    await expect(readEffectiveConfig({ request: async () => ({ config: 1 }) as never }, root)).rejects.toBeInstanceOf(CodexUnavailableError);
    await expect(writeConfigValue({ request: async () => ({ status: 'no', filePath: 'x' }) as never }, 'a', 1)).rejects.toBeInstanceOf(CodexUnavailableError);
    await expect(writeConfigValue({ request: async () => ({ status: 'ok' }) as never }, 'a', 1)).rejects.toBeInstanceOf(CodexUnavailableError);
  });

  it('propagates an error thrown by fn and still kills the child', async () => {
    await expect(
      withCodex(root, async () => { throw new Error('boom'); }, { bin, env: env() }),
    ).rejects.toThrow('boom');
    await new Promise((r) => setTimeout(r, 300));
    expect(fixturePids()).toEqual([]);
  });
});

describe('user config', () => {
  it('codexUserConfigPath honours CODEX_HOME', () => {
    expect(codexUserConfigPath({ CODEX_HOME: '/x/y' })).toBe('/x/y/config.toml');
    expect(codexUserConfigPath({ HOME: '/h' })).toBe('/h/.codex/config.toml');
    expect(codexUserConfigPath({ HOME: '/h', CODEX_HOME: '' })).toBe('/h/.codex/config.toml');
  });

  it('backupUserConfig copies once and returns null without a file', () => {
    const e = { CODEX_HOME: join(dir, 'codex-home') };
    expect(backupUserConfig(e)).toBeNull();
    const cfg = join(dir, 'codex-home', 'config.toml');
    writeFileSync(cfg, 'model = "x"\n');
    const now = new Date('2026-01-02T03:04:05Z');
    const first = backupUserConfig(e, now);
    expect(first).not.toBeNull();
    expect(readFileSync(first!, 'utf8')).toBe('model = "x"\n');
    writeFileSync(cfg, 'model = "y"\n');
    const second = backupUserConfig(e, new Date('2026-02-02T03:04:05Z'));
    expect(second).toBe(first);
    expect(readFileSync(first!, 'utf8')).toBe('model = "x"\n');
    expect(existsSync(cfg)).toBe(true);
  });
});
