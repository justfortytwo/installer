// Tests for the `codex app-server` client against the fake in test/fixtures.
// Nothing here starts the real codex or touches the real ~/.codex.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CodexUnavailableError,
  backupUserConfig,
  codexBin,
  codexUserConfigPath,
  listHooks,
  readEffectiveConfig,
  withCodex,
  writeConfigValue,
} from '../src/codex-app-server.js';
import { fakeCodexPids, makeFakeCodex } from './helpers/codex.js';

let dir: string;
let root: string;
let bin: string;
let state: string;

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, CODEX_HOME: join(dir, 'codex-home'), FAKE_CODEX_STATE: state, ...extra };
}

function fixturePids(): string[] {
  return fakeCodexPids(dir);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'codex-client-')));
  root = join(dir, 'project');
  mkdirSync(join(root, '.codex'), { recursive: true });
  mkdirSync(join(dir, 'codex-home'));
  state = join(dir, 'state.json');
  bin = makeFakeCodex(dir);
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

  it('treats a whitespace-only CODEX_BIN as unset too, and trims a set one (same rule as the probe)', async () => {
    const pathDir = join(dir, 'path-bin');
    mkdirSync(pathDir);
    writeFileSync(join(pathDir, 'codex'), readFileSync(bin));
    chmodSync(join(pathDir, 'codex'), 0o755);
    const res = await withCodex(root, (s) => listHooks(s, root), {
      env: env({ CODEX_BIN: '   ', PATH: `${pathDir}:/usr/bin:/bin` }),
    });
    expect(res.hooks).toEqual([]);
    const trimmed = await withCodex(root, (s) => listHooks(s, root), { env: env({ CODEX_BIN: ` ${bin} ` }) });
    expect(trimmed.hooks).toEqual([]);
    expect(codexBin({}, { CODEX_BIN: ' \t' })).toBe('codex');
    expect(codexBin({}, { CODEX_BIN: ' /x/codex ' })).toBe('/x/codex');
    expect(codexBin({ bin: '/b' }, { CODEX_BIN: '/x' })).toBe('/b');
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

  it('backupUserConfig makes a backup per run, reuses an identical newest one, never overwrites', () => {
    const e = { CODEX_HOME: join(dir, 'codex-home') };
    expect(backupUserConfig(e)).toBeNull();
    const cfg = join(dir, 'codex-home', 'config.toml');
    const backups = () => readdirSync(join(dir, 'codex-home')).filter((f) => f.includes('.fortytwo-backup-')).sort();
    writeFileSync(cfg, 'model = "x"\n');
    const now = new Date('2026-01-02T03:04:05Z');
    const first = backupUserConfig(e, now);
    expect(first).toBe(join(dir, 'codex-home', 'config.toml.fortytwo-backup-20260102T030405Z'));
    expect(readFileSync(first!, 'utf8')).toBe('model = "x"\n');
    // Unchanged file: the newest backup already holds it.
    expect(backupUserConfig(e, new Date('2026-01-03T03:04:05Z'))).toBe(first);
    expect(backups()).toHaveLength(1);
    // Changed file: a new backup, the old one untouched.
    writeFileSync(cfg, 'model = "y"\n');
    const second = backupUserConfig(e, new Date('2026-02-02T03:04:05Z'));
    expect(second).toBe(join(dir, 'codex-home', 'config.toml.fortytwo-backup-20260202T030405Z'));
    expect(readFileSync(second!, 'utf8')).toBe('model = "y"\n');
    expect(readFileSync(first!, 'utf8')).toBe('model = "x"\n');
    // Same second, different content: a suffixed name, nothing overwritten.
    writeFileSync(cfg, 'model = "z"\n');
    const third = backupUserConfig(e, new Date('2026-02-02T03:04:05Z'));
    expect(third).toBe(`${second}-1`);
    expect(readFileSync(second!, 'utf8')).toBe('model = "y"\n');
    writeFileSync(cfg, 'model = "w"\n');
    expect(backupUserConfig(e, new Date('2026-02-02T03:04:05Z'))).toBe(`${second}-2`);
    // The newest is the highest suffix, so an identical file reuses it.
    expect(backupUserConfig(e, new Date('2026-02-02T03:04:05Z'))).toBe(`${second}-2`);
    expect(backups()).toHaveLength(4);
    expect(existsSync(cfg)).toBe(true);
  });
});
