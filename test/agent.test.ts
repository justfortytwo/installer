// The agent runtime choice: parsing, reading from env/.env, and init's resolution.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAgentRuntime, readAgentRuntime, resolveAgentRuntime } from '../src/agent.js';
import { parseInitArgs, runInit } from '../src/commands/init.js';

let dir: string;
let prevCwd: string;
let prevEnv: string | undefined;
let prevBin: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ft-agent-'));
  prevCwd = process.cwd();
  prevEnv = process.env.FORTYTWO_RUNTIME;
  prevBin = process.env.FORTYTWO_BIN_DIR;
  delete process.env.FORTYTWO_RUNTIME;
  process.env.FORTYTWO_BIN_DIR = join(dir, 'bin');
});
afterEach(() => {
  process.chdir(prevCwd);
  if (prevEnv === undefined) delete process.env.FORTYTWO_RUNTIME; else process.env.FORTYTWO_RUNTIME = prevEnv;
  if (prevBin === undefined) delete process.env.FORTYTWO_BIN_DIR; else process.env.FORTYTWO_BIN_DIR = prevBin;
  rmSync(dir, { recursive: true, force: true });
});

describe('parseAgentRuntime', () => {
  it('defaults to claude when absent or blank', () => {
    expect(parseAgentRuntime(undefined)).toBe('claude');
    expect(parseAgentRuntime('')).toBe('claude');
    expect(parseAgentRuntime('  ')).toBe('claude');
  });
  it('accepts the two names, ignoring surrounding spaces', () => {
    expect(parseAgentRuntime(' codex ')).toBe('codex');
    expect(parseAgentRuntime('claude')).toBe('claude');
  });
  it('rejects anything else, case included', () => {
    expect(() => parseAgentRuntime('Codex')).toThrow('FORTYTWO_RUNTIME must be "claude" or "codex", got "Codex"');
    expect(() => parseAgentRuntime('gpt')).toThrow('FORTYTWO_RUNTIME must be "claude" or "codex", got "gpt"');
  });
});

describe('readAgentRuntime', () => {
  it('reads the project .env', () => {
    writeFileSync(join(dir, '.env'), 'FORTYTWO_RUNTIME=codex\n');
    expect(readAgentRuntime(dir)).toBe('codex');
  });
  it('defaults to claude with no .env', () => {
    expect(readAgentRuntime(dir)).toBe('claude');
  });
  it('prefers the shell env over .env', () => {
    writeFileSync(join(dir, '.env'), 'FORTYTWO_RUNTIME=codex\n');
    process.env.FORTYTWO_RUNTIME = 'claude';
    expect(readAgentRuntime(dir)).toBe('claude');
  });
  it('throws on an invalid saved value', () => {
    writeFileSync(join(dir, '.env'), 'FORTYTWO_RUNTIME=gpt\n');
    expect(() => readAgentRuntime(dir)).toThrow(/must be "claude" or "codex"/);
  });
});

describe('resolveAgentRuntime', () => {
  const answers = (...a: string[]) => {
    const prompts: string[] = [];
    const ask = async (p: string) => { prompts.push(p); return a.shift() ?? ''; };
    return { ask, prompts };
  };

  it('flag > env > saved > claude, without asking when non-interactive', async () => {
    expect(await resolveAgentRuntime({})).toBe('claude');
    expect(await resolveAgentRuntime({ saved: 'codex' })).toBe('codex');
    expect(await resolveAgentRuntime({ saved: 'codex', env: 'claude' })).toBe('claude');
    expect(await resolveAgentRuntime({ saved: 'claude', env: 'claude', flag: 'codex' })).toBe('codex');
  });
  it('does not ask when a flag is given', async () => {
    const { ask, prompts } = answers('claude');
    expect(await resolveAgentRuntime({ flag: 'codex', ask })).toBe('codex');
    expect(prompts).toEqual([]);
  });
  it('asks with the current value as default; Enter keeps it', async () => {
    const { ask, prompts } = answers('');
    expect(await resolveAgentRuntime({ saved: 'codex', ask })).toBe('codex');
    expect(prompts).toEqual(['Agent runtime: claude or codex [codex]: ']);
  });
  it('takes a typed answer', async () => {
    const { ask } = answers(' codex ');
    expect(await resolveAgentRuntime({ ask })).toBe('codex');
  });
  it('re-asks an invalid answer, then keeps the current value after 3 tries', async () => {
    const { ask, prompts } = answers('x', 'y', 'z');
    expect(await resolveAgentRuntime({ saved: 'codex', ask })).toBe('codex');
    expect(prompts).toHaveLength(3);
    const second = answers('x', 'claude');
    expect(await resolveAgentRuntime({ saved: 'codex', ask: second.ask })).toBe('claude');
  });
  it('throws on an invalid flag, env or saved value', async () => {
    await expect(resolveAgentRuntime({ flag: 'x' })).rejects.toThrow(/must be/);
    await expect(resolveAgentRuntime({ env: 'x' })).rejects.toThrow(/must be/);
    await expect(resolveAgentRuntime({ saved: 'x' })).rejects.toThrow(/must be/);
  });
});

describe('init --runtime', () => {
  it('parses the flag', () => {
    expect(parseInitArgs(['--runtime', 'codex']).runtime).toBe('codex');
    expect(parseInitArgs([]).runtime).toBeUndefined();
  });

  const quiet = async <T>(f: () => Promise<T>): Promise<{ result: T; stderr: string }> => {
    const orig = process.stderr.write.bind(process.stderr);
    let stderr = '';
    process.stderr.write = ((s: string | Uint8Array) => { stderr += String(s); return true; }) as typeof process.stderr.write;
    try { return { result: await f(), stderr }; } finally { process.stderr.write = orig; }
  };

  it('exits 2 on an invalid --runtime and writes nothing', async () => {
    process.chdir(dir);
    const { result, stderr } = await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'x']));
    expect(result).toBe(2);
    expect(stderr).toContain('must be "claude" or "codex", got "x"');
    expect(existsSync(join(dir, '.env'))).toBe(false);
    expect(existsSync(join(dir, '.fortytwo'))).toBe(false);
  });
  it('exits 2 on an invalid FORTYTWO_RUNTIME in the env', async () => {
    process.chdir(dir);
    process.env.FORTYTWO_RUNTIME = 'gpt';
    const { result } = await quiet(() => runInit(['--yes', '--no-install']));
    expect(result).toBe(2);
    expect(existsSync(join(dir, '.env'))).toBe(false);
  });
  it('exits 2 on an invalid FORTYTWO_RUNTIME saved in .env, leaving it untouched', async () => {
    process.chdir(dir);
    writeFileSync(join(dir, '.env'), 'FORTYTWO_RUNTIME=gpt\n');
    const { result } = await quiet(() => runInit(['--yes', '--no-install']));
    expect(result).toBe(2);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('FORTYTWO_RUNTIME=gpt\n');
  });

  it('exits 2 on a blank --runtime (value missing or empty), leaving .env alone', async () => {
    process.chdir(dir);
    writeFileSync(join(dir, '.env'), 'FORTYTWO_RUNTIME=codex\n');
    for (const argv of [['--runtime', ''], ['--runtime'], ['--runtime', '  ']]) {
      const { result, stderr } = await quiet(() => runInit(['--yes', '--no-install', ...argv]));
      expect(result).toBe(2);
      expect(stderr).toContain('init: --runtime needs a value: claude or codex');
      expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('FORTYTWO_RUNTIME=codex\n');
      expect(existsSync(join(dir, '.fortytwo'))).toBe(false);
    }
  });

  it('an invalid --runtime fails before the engine install starts (nothing installed, no network)', async () => {
    process.chdir(dir);
    const prevReg = process.env.npm_config_registry;
    process.env.npm_config_registry = 'http://127.0.0.1:9';
    try {
      const t0 = Date.now();
      const { result } = await quiet(() => runInit(['--yes', '--runtime', 'x']));
      expect(result).toBe(2);
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(existsSync(join(dir, 'node_modules'))).toBe(false);
      expect(existsSync(join(dir, 'package.json'))).toBe(false);
    } finally {
      if (prevReg === undefined) delete process.env.npm_config_registry; else process.env.npm_config_registry = prevReg;
    }
  });

  it('ignores an invalid saved .env value when it would not be used (valid flag or shell env)', async () => {
    process.chdir(dir);
    writeFileSync(join(dir, '.env'), 'FORTYTWO_RUNTIME=gpt\n');
    // Validation passes, so init goes on and stops later (no engine in this sandbox), not on the runtime.
    await expect(runInit(['--yes', '--no-install', '--runtime', 'codex'])).rejects.toThrow(/engine packages are not installed/);
    process.env.FORTYTWO_RUNTIME = 'claude';
    await expect(runInit(['--yes', '--no-install'])).rejects.toThrow(/engine packages are not installed/);
  });

  it('an invalid saved .env value with no flag and no shell env is an exit-2 error', async () => {
    process.chdir(dir);
    writeFileSync(join(dir, '.env'), 'FORTYTWO_RUNTIME=gpt\n');
    const { result, stderr } = await quiet(() => runInit(['--yes', '--no-install']));
    expect(result).toBe(2);
    expect(stderr).toContain('got "gpt"');
  });
});
