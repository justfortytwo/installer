// End-to-end integration: the install path actually composes.
//   1. `fortytwo init` scaffolds a project (persona + .env + .mcp.json) and
//      migrates the memory DB against the REAL engine siblings.
//   2. `fortytwo doctor` reports the required checks healthy.
//   3. The migrated DB round-trips a memory: store -> recall returns it.
//
// Deterministic + hermetic: recall uses memory's FakeEmbedder, so no Ollama is
// required. (init's provision attempts `ollama pull`, but that is warn-only and
// does not affect these assertions.) Real fs + real sqlite — this is the proof
// that the packages work together, not just in isolation.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInit } from '../src/commands/init.js';
import { runRuntime as runRuntimeCmd } from '../src/commands/runtime.js';
import { runGate } from '../src/commands/gate.js';
import { reconcileProject } from '../src/commands/update.js';
import { fakeCodexPids, makeFakeCodex } from './helpers/codex.js';
import { runDoctorChecks, defaultDoctorDeps } from '../src/commands/doctor.js';
import { loadSibling } from '../src/engine.js';
import { linkEngineInto } from './helpers/engine.js';
import { startFakeOllama } from './helpers/ollama.js';

// Required manifest fields with no default — must be supplied or init refuses.
const REQUIRED_ANSWERS: Record<string, string> = {
  AGENT_NAME: 'Aria',
  OWNER_NAME: 'Alex Doe',
  OWNER_ROLE: 'Engineer',
  OWNER_POSITIONING: 'a builder',
  OWNER_IDENTITY_SUMMARY: 'An engineer who ships.',
  OWNER_VALUES: 'rigor\ncandor',
  OWNER_EXPERTISE: 'systems',
  OWNER_BOUNDARIES: 'no spam',
  OWNER_VOICE_TONE: 'dry, precise',
};

let dir: string;
let cwd0: string;
const setEnv: string[] = [];
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ft-e2e-'));
  linkEngineInto(dir); // the engine lives in the project, as after a real `init` install
  process.env.FORTYTWO_BIN_DIR = join(dir, 'user-bin'); // never touch the real user's PATH dirs
  setEnv.push('FORTYTWO_BIN_DIR');
  // Codex is never the real one: a missing binary and a private CODEX_HOME unless a test installs the fake.
  // FORTYTWO_RUNTIME is saved too: tests delete it, afterEach restores the previous value.
  for (const k of ['CODEX_BIN', 'CODEX_HOME', 'FAKE_CODEX_STATE', 'FAKE_CODEX_MODE', 'FAKE_CODEX_HOOKS_DISABLED', 'FORTYTWO_RUNTIME']) savedEnv.set(k, process.env[k]);
  process.env.CODEX_BIN = join(dir, 'no-such-codex');
  process.env.CODEX_HOME = join(dir, 'codex-home');
  cwd0 = process.cwd();
  process.chdir(dir);
  for (const [k, v] of Object.entries(REQUIRED_ANSWERS)) {
    const key = `FORTYTWO_${k}`;
    process.env[key] = v;
    setEnv.push(key);
  }
});
afterEach(() => {
  process.chdir(cwd0);
  for (const k of setEnv.splice(0)) delete process.env[k];
  for (const [k, v] of savedEnv) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  savedEnv.clear();
  rmSync(dir, { recursive: true, force: true });
});

describe('e2e: init -> doctor -> store/recall', () => {
  it('init scaffolds the project and migrates the memory DB', async () => {
    const write = process.stdout.write.bind(process.stdout);
    let printed = '';
    (process.stdout as unknown as { write: (s: string) => boolean }).write = (s: string) => { printed += s; return true; };
    let code: number;
    try {
      code = await runInit(['--yes', '--allowed-chat-ids', '555']);
    } finally {
      (process.stdout as unknown as { write: typeof write }).write = write;
    }
    expect(code).toBe(0);
    const checkpoint = JSON.parse(readFileSync(join(dir, '.fortytwo/oneiros/checkpoint.json'), 'utf8'));
    expect(checkpoint.position).toBe(0);
    const memory: any = await loadSibling('@justfortytwo/memory', dir);
    const scheduler: any = await loadSibling('@justfortytwo/scheduler', dir);
    const h = memory.openDb(join(dir, 'db/fortytwo.db'));
    try {
      const jobs = scheduler.listActive(h).filter((j: any) => j.kind === 'persona.oneiros');
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ recurrence: '17 3 * * *', payload: null, status: 'pending' });
    } finally { await h.k.destroy(); h.raw.close(); }

    // onboarding points at the user-facing lifecycle, not the internal service bins
    expect(printed).toContain('Fortytwo is ready.');
    expect(printed).toContain('  fortytwo start');
    expect(printed).toContain('  fortytwo pair');
    expect(printed).not.toMatch(/fortytwo-telegram-bridge|fortytwo-scheduler/);
    // the project already has this exact CLI version, so nothing is re-installed …
    expect(printed).not.toContain('Adding the fortytwo CLI');
    // … and the user-level launcher is in place, generic (no project path inside)
    const shim = readFileSync(join(dir, 'user-bin', 'fortytwo'), 'utf8');
    expect(shim).toContain('fortytwo-shim');
    expect(shim).not.toContain(dir);
    expect(printed).toContain(`✓ fortytwo command: ${join(dir, 'user-bin', 'fortytwo')}`);
    for (const f of ['CLAUDE.md', '.env', '.mcp.json', '.fortytwo/identity.json', '.fortytwo/state.json', 'context/OWNER.md', 'db/fortytwo.db', '.fortytwo/oneiros/checkpoint.json']) {
      expect(existsSync(join(dir, f)), `expected ${f} to exist`).toBe(true);
    }
  });

  it('saves the agent runtime in .env: claude by default, --runtime codex when asked, kept on a re-run', async () => {
    delete process.env.FORTYTWO_RUNTIME;
    expect(await runInit(['--yes', '--no-install'])).toBe(0);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('FORTYTWO_RUNTIME=claude\n');
    expect(await runInit(['--yes', '--no-install', '--runtime', 'codex'])).toBe(0);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('FORTYTWO_RUNTIME=codex\n');
    expect(await runInit(['--yes', '--no-install'])).toBe(0);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('FORTYTWO_RUNTIME=codex\n');
  });

  it('a valid --runtime repairs an invalid FORTYTWO_RUNTIME saved in .env', async () => {
    delete process.env.FORTYTWO_RUNTIME;
    writeFileSync(join(dir, '.env'), 'FORTYTWO_RUNTIME=gpt\n');
    expect(await runInit(['--yes', '--no-install', '--runtime', 'codex'])).toBe(0);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('FORTYTWO_RUNTIME=codex\n');
    expect(readFileSync(join(dir, '.env'), 'utf8')).not.toContain('gpt');
  });

  it('writes the chosen Ollama URL to .env AND .mcp.json and checks the model there', async () => {
    const ollama = await startFakeOllama({ models: ['qwen3-embedding:0.6b'] });
    const prev = process.env.OLLAMA_BASE_URL;
    process.env.OLLAMA_BASE_URL = ollama.url; // non-interactive: env is the value used
    try {
      expect(await runInit(['--yes'])).toBe(0);
      const env = readFileSync(join(dir, '.env'), 'utf8');
      const mcp = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8'));
      expect(env).toContain(`OLLAMA_BASE_URL=${ollama.url}\n`);
      expect(mcp.mcpServers['fortytwo-memory'].env.OLLAMA_BASE_URL).toBe(ollama.url);
      // the linked scheduler ships its job tools: wired on the same database
      expect(mcp.mcpServers['fortytwo-scheduler']).toEqual({
        command: 'npx', args: ['-y', '-p', '@justfortytwo/scheduler', 'fortytwo-scheduler-mcp'],
        env: { DB_PATH: mcp.mcpServers['fortytwo-memory'].env.DB_PATH },
      });
      // the availability check went to that server; model present -> no pull
      expect(ollama.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /api/tags']);
    } finally {
      if (prev === undefined) delete process.env.OLLAMA_BASE_URL; else process.env.OLLAMA_BASE_URL = prev;
      await ollama.close();
    }
  });

  it('re-running init keeps the custom Ollama URL saved in .env', async () => {
    const ollama = await startFakeOllama({ models: ['qwen3-embedding:0.6b'] });
    const prev = process.env.OLLAMA_BASE_URL;
    try {
      process.env.OLLAMA_BASE_URL = ollama.url;
      expect(await runInit(['--yes'])).toBe(0); // first init saves the custom URL
      delete process.env.OLLAMA_BASE_URL;        // a later shell without the env var
      expect(await runInit(['--yes'])).toBe(0);
      const env = readFileSync(join(dir, '.env'), 'utf8');
      const mcp = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8'));
      expect(env).toContain(`OLLAMA_BASE_URL=${ollama.url}\n`);
      expect(env).not.toContain('localhost:11434');
      expect(mcp.mcpServers['fortytwo-memory'].env.OLLAMA_BASE_URL).toBe(ollama.url);
      expect(ollama.requests.filter((r) => r.path === '/api/tags')).toHaveLength(2); // both runs checked it
    } finally {
      if (prev === undefined) delete process.env.OLLAMA_BASE_URL; else process.env.OLLAMA_BASE_URL = prev;
      await ollama.close();
    }
  });

  it('re-running init keeps a custom DB_PATH saved in .env', async () => {
    const prev = process.env.DB_PATH;
    delete process.env.DB_PATH;
    try {
      expect(await runInit(['--yes', '--db-path', 'data/custom.db'])).toBe(0);
      expect(await runInit(['--yes'])).toBe(0); // no flag, no env: the saved path must win over the default
      const env = readFileSync(join(dir, '.env'), 'utf8');
      const mcp = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8'));
      expect(env).toContain('DB_PATH=data/custom.db\n');
      expect(mcp.mcpServers['fortytwo-memory'].env.DB_PATH).toBe('data/custom.db');
      expect(existsSync(join(dir, 'db', 'fortytwo.db'))).toBe(false); // no stray default DB created
    } finally {
      if (prev === undefined) delete process.env.DB_PATH; else process.env.DB_PATH = prev;
    }
  });

  it('doctor reports every required check healthy after init', async () => {
    await runInit(['--yes', '--allowed-chat-ids', '555']);
    const { results, ok } = await runDoctorChecks(defaultDoctorDeps());
    // Required checks must pass; the embedder check is warn-only (Ollama optional).
    const required = results.filter((r) => r.required);
    expect(required.every((r) => r.ok), `failed: ${required.filter((r) => !r.ok).map((r) => r.name + ': ' + r.detail).join('; ')}`).toBe(true);
    expect(ok).toBe(true);
  });

  it('the migrated DB round-trips a memory (store -> recall)', async () => {
    await runInit(['--yes', '--allowed-chat-ids', '555']);
    const mem = (await import('@justfortytwo/memory')) as unknown as {
      openDb: (p: string) => { raw: unknown; k: { destroy?: () => Promise<void> }; close?: () => void };
      store: (h: unknown, e: unknown, m: { content: string; source?: string; tags?: string[] }) => Promise<number>;
      recall: (h: unknown, e: unknown, text: string, k?: number) => Promise<{ content: string; distance: number }[]>;
      FakeEmbedder: new () => unknown;
    };
    const h = mem.openDb(resolve(dir, 'db/fortytwo.db'));
    try {
      const embedder = new mem.FakeEmbedder();
      const id = await mem.store(h, embedder, { content: 'the launch ships on Friday', source: 'telegram:owner', tags: ['telegram', 'inbound'] });
      expect(id).toBeGreaterThan(0);
      const hits = await mem.recall(h, embedder, 'when does the launch ship', 5);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.some((r) => r.content === 'the launch ships on Friday')).toBe(true);
    } finally {
      try { await h.k.destroy?.(); } catch { /* ignore */ }
      try { h.close?.(); } catch { /* ignore */ }
    }
  });
});

describe('e2e: init re-run safety', () => {
  const capture = async (fn: () => Promise<number>) => {
    const write = process.stdout.write.bind(process.stdout);
    let printed = '';
    (process.stdout as unknown as { write: (s: string) => boolean }).write = (s: string) => { printed += s; return true; };
    try { return { code: await fn(), printed }; } finally {
      (process.stdout as unknown as { write: typeof write }).write = write;
    }
  };

  it('re-running init keeps a hand-edited remote embedder config in .mcp.json', async () => {
    expect((await capture(() => runInit(['--yes']))).code).toBe(0);
    const path = join(dir, '.mcp.json');
    const cfg = JSON.parse(readFileSync(path, 'utf8'));
    Object.assign(cfg.mcpServers['fortytwo-memory'].env, { EMBED_PROVIDER: 'openai', EMBED_API_KEY: 'sk-test', EMBED_MODEL: 'text-embedding-3-large', EXTRA: 'kept' });
    writeFileSync(path, JSON.stringify(cfg));
    expect((await capture(() => runInit(['--yes']))).code).toBe(0);
    const env = JSON.parse(readFileSync(path, 'utf8')).mcpServers['fortytwo-memory'].env;
    expect(env).toMatchObject({ EMBED_PROVIDER: 'openai', EMBED_API_KEY: 'sk-test', EMBED_MODEL: 'text-embedding-3-large', EXTRA: 'kept' });
  });

  it('a failing chat migration (malformed legacy row) is reported; init still records state and the launcher', async () => {
    expect((await capture(() => runInit(['--yes']))).code).toBe(0);
    const memory: any = await loadSibling('@justfortytwo/memory', dir);
    const h = memory.openDb(join(dir, 'db/fortytwo.db'));
    try {
      const id = await memory.store(h, new memory.FakeEmbedder(), { content: 'legacy chat', source: 'telegram:owner' });
      h.raw.prepare("UPDATE memories SET meta = '{broken' WHERE id = ?").run(id);
    } finally { await h.k.destroy(); h.raw.close(); }
    rmSync(join(dir, '.fortytwo/state.json'));
    rmSync(join(dir, 'user-bin'), { recursive: true, force: true });
    const { code, printed } = await capture(() => runInit(['--yes']));
    expect(code).toBe(0);
    expect(printed).toMatch(/chat migration skipped: .*meta is not valid JSON/);
    expect(existsSync(join(dir, '.fortytwo/state.json'))).toBe(true);
    expect(existsSync(join(dir, 'user-bin', 'fortytwo'))).toBe(true);
    const h2 = memory.openDb(join(dir, 'db/fortytwo.db'));
    try { expect(h2.raw.prepare("SELECT COUNT(*) AS n FROM memories WHERE content = 'legacy chat'").get().n).toBe(1); }
    finally { await h2.k.destroy(); h2.raw.close(); }
  });

  it('refuses a malformed .mcp.json before writing anything', async () => {
    writeFileSync(join(dir, '.mcp.json'), '{ nope');
    await expect(runInit(['--yes'])).rejects.toThrow(/\.mcp\.json.*not valid JSON/);
    expect(readFileSync(join(dir, '.mcp.json'), 'utf8')).toBe('{ nope');
    expect(existsSync(join(dir, '.fortytwo/identity.json'))).toBe(false);
    expect(existsSync(join(dir, '.env'))).toBe(false);
  });
});

describe('e2e: built-in schedules and shipped skills', () => {
  const quiet = async (fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> => {
    const o = process.stdout.write.bind(process.stdout);
    const e = process.stderr.write.bind(process.stderr);
    let out = ''; let err = '';
    (process.stdout as unknown as { write: (s: string) => boolean }).write = (s: string) => { out += s; return true; };
    (process.stderr as unknown as { write: (s: string) => boolean }).write = (s: string) => { err += s; return true; };
    try { return { code: await fn(), out, err }; } finally {
      (process.stdout as unknown as { write: typeof o }).write = o;
      (process.stderr as unknown as { write: typeof e }).write = e;
    }
  };
  const SKILLS = ['.claude/skills/daily-briefing/SKILL.md', '.claude/skills/learn-review/SKILL.md'];
  const SCHEDULES = '.fortytwo/schedules.json';

  it('init installs the skills the built-in schedules call', async () => {
    const { code, out } = await quiet(() => runInit(['--yes']));
    expect(code).toBe(0);
    for (const f of SKILLS) expect(existsSync(join(dir, f)), f).toBe(true);
    // Plus the owner-invoked onboarding interview.
    expect(existsSync(join(dir, '.claude/skills/onboarding/SKILL.md'))).toBe(true);
    expect(out).toContain('✓ installed 3 skill file(s) in .claude/skills');
  });

  it('non-interactive init without --schedules writes no choice, so every built-in job stays on', async () => {
    expect((await quiet(() => runInit(['--yes']))).code).toBe(0);
    expect(existsSync(join(dir, SCHEDULES))).toBe(false);
  });

  it('init saves the owner\'s time zone for the built-in times, and never replaces a saved one', async () => {
    const first = await quiet(() => runInit(['--yes', '--owner-timezone', 'Europe/Rome']));
    expect(first.code).toBe(0);
    expect(first.out).toContain('built-in schedule times are in Europe/Rome');
    expect(JSON.parse(readFileSync(join(dir, SCHEDULES), 'utf8'))).toEqual({ version: 1, timezone: 'Europe/Rome', schedules: {} });

    const again = await quiet(() => runInit(['--yes', '--owner-timezone', 'Asia/Tokyo', '--schedules', 'sweep']));
    expect(again.code).toBe(0);
    expect(again.out).not.toContain('built-in schedule times are in');
    const saved = JSON.parse(readFileSync(join(dir, SCHEDULES), 'utf8'));
    expect(saved.timezone).toBe('Europe/Rome');
    expect(saved.schedules.sweep).toEqual({ enabled: true });
  });

  it('--schedules saves the choice and the scheduler seeds only those jobs', async () => {
    const { code, out } = await quiet(() => runInit(['--yes', '--schedules', 'sweep']));
    expect(code).toBe(0);
    expect(out).toContain('built-in schedules: daily_briefing off, sweep on, learn_review off');

    const scheduler: any = await loadSibling('@justfortytwo/scheduler', dir);
    const memory: any = await loadSibling('@justfortytwo/memory', dir);
    const dbPath = join(dir, 'db/fortytwo.db');
    (await scheduler.startDaemon({ dbPath, root: dir, registry: scheduler.createRegistry([]) }))();
    const h = memory.openDb(dbPath);
    try {
      const builtin = scheduler.listActive(h).map((j: any) => j.kind).filter((k: string) => k !== 'persona.oneiros');
      expect(builtin).toEqual(['sweep']);
    } finally { await h.k.destroy(); h.raw.close(); }
  });

  it('a later non-interactive init keeps the saved choice', async () => {
    await quiet(() => runInit(['--yes', '--schedules', 'none']));
    const saved = readFileSync(join(dir, SCHEDULES), 'utf8');
    await quiet(() => runInit(['--yes']));
    expect(readFileSync(join(dir, SCHEDULES), 'utf8')).toBe(saved);
  });

  it('rejects an unknown schedule before writing anything', async () => {
    const { code, err } = await quiet(() => runInit(['--yes', '--schedules', 'briefing']));
    expect(code).toBe(2);
    expect(err).toMatch(/unknown schedule\(s\) briefing/);
    expect(existsSync(join(dir, '.fortytwo/identity.json'))).toBe(false);
    expect(existsSync(join(dir, SCHEDULES))).toBe(false);
  });

  it("re-running init leaves the owner's own skill of the same name alone", async () => {
    mkdirSync(join(dir, '.claude/skills/learn-review'), { recursive: true });
    writeFileSync(join(dir, SKILLS[1]!), '---\nname: learn-review\n---\nmine\n');
    const { out } = await quiet(() => runInit(['--yes']));
    expect(readFileSync(join(dir, SKILLS[1]!), 'utf8')).toContain('mine');
    expect(out).toContain(`left ${SKILLS[1]} alone`);
  });
});

describe('e2e: codex runtime surface', () => {
  let aux: string; // fake codex + its state, outside the project
  const quiet = async (fn: () => Promise<number>): Promise<{ code: number; out: string }> => {
    const o = process.stdout.write.bind(process.stdout);
    let out = '';
    (process.stdout as unknown as { write: (s: string) => boolean }).write = (s: string) => { out += s; return true; };
    try { return { code: await fn(), out }; } finally {
      (process.stdout as unknown as { write: typeof o }).write = o;
    }
  };
  const capture2 = () => {
    const rec = { out: '', err: '', io: { out: (t: string) => { rec.out += t; }, err: (t: string) => { rec.err += t; } } };
    return rec;
  };
  const fakeState = () => JSON.parse(readFileSync(join(aux, 'state.json'), 'utf8')) as { projects?: Record<string, { trust_level?: string }> };

  beforeEach(() => {
    aux = realpathSync(mkdtempSync(join(tmpdir(), 'ft-codex-aux-')));
    process.env.CODEX_BIN = makeFakeCodex(aux);
    process.env.FAKE_CODEX_STATE = join(aux, 'state.json');
    delete process.env.FORTYTWO_RUNTIME;
  });
  afterEach(async () => {
    const deadline = Date.now() + 3000;
    while (fakeCodexPids(aux).length > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(fakeCodexPids(aux)).toEqual([]);
    rmSync(aux, { recursive: true, force: true });
  });

  it('init --runtime codex writes the codex surface and no Oneiros job', async () => {
    const { code, out } = await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'codex']));
    expect(code).toBe(0);
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toContain('Managed by fortytwo');
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(dir, '.agents/skills/daily-briefing/SKILL.md'))).toBe(true);
    expect(existsSync(join(dir, '.claude/skills'))).toBe(false);
    expect(existsSync(join(dir, '.mcp.json'))).toBe(true);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('FORTYTWO_RUNTIME=codex\n');
    const toml = readFileSync(join(dir, '.codex/config.toml'), 'utf8');
    expect(toml).toContain('[mcp_servers.fortytwo-memory]');
    expect(fakeState().projects?.[realpathSync(dir)]?.trust_level).toBe('trusted');
    expect(existsSync(join(dir, '.fortytwo/oneiros/checkpoint.json'))).toBe(false);
    expect(out).toContain('✓ wrote .env + .mcp.json (memory MCP wired)');
    expect(out).toContain('✓ wrote .codex/config.toml (fortytwo MCP servers)');
    expect(out).toContain('✓ Codex trusts this project');
    expect(out).toContain('! Oneiros (nightly memory consolidation) is off on Codex: Codex cannot run it isolated.');
    expect(out).toContain('Fortytwo is ready for Codex: open Codex in this folder. `fortytwo start` has nothing to run on Codex in this release (Telegram and the scheduler need a later Fortytwo release).\n');
    expect(out).not.toContain('Start it with:');
  });

  it('runtime codex ends with what is true on Codex, not "Restart Fortytwo to apply"', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'claude']));
    const { code, out } = await quiet(() => runRuntimeCmd(['codex']));
    expect(code).toBe(0);
    expect(out).toContain('✓ runtime set to codex\nOpen Codex in this folder. `fortytwo start` has nothing to run on Codex in this release (Telegram and the scheduler need a later Fortytwo release).\n');
    expect(out).not.toContain('Restart Fortytwo to apply.');
  });

  it('init on Codex still exits 0 and prints the trust problem when codex is missing', async () => {
    process.env.CODEX_BIN = join(aux, 'missing');
    const { code, out } = await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'codex']));
    expect(code).toBe(0);
    expect(out).toContain('! Codex does not trust this project yet:');
    expect(existsSync(join(dir, '.codex/config.toml'))).toBe(true);
  });

  it('init keeps an owner AGENTS.md and says so', async () => {
    writeFileSync(join(dir, 'AGENTS.md'), '# mine\n');
    const { code, out } = await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'codex']));
    expect(code).toBe(0);
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toBe('# mine\n');
    expect(out).toContain('! left AGENTS.md alone (not written by Fortytwo): Codex will not load the Fortytwo boot file. Move it aside and run `fortytwo runtime codex`.');
  });

  it('init on claude prints no codex lines and writes no .codex', async () => {
    const { code, out } = await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'claude']));
    expect(code).toBe(0);
    expect(existsSync(join(dir, '.codex'))).toBe(false);
    expect(out).not.toMatch(/Codex|Oneiros \(nightly/);
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(true);
  });

  it('codex -> claude -> codex keeps both file sets and leaves context/* untouched', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'codex']));
    const contextFiles = (): Map<string, string> => {
      const m = new Map<string, string>();
      const walk = (d: string): void => {
        for (const e of readdirSync(join(dir, d), { withFileTypes: true })) {
          const rel = join(d, e.name);
          if (e.isDirectory()) walk(rel); else m.set(rel, readFileSync(join(dir, rel), 'utf8'));
        }
      };
      walk('context');
      return m;
    };
    const contextBefore = contextFiles();
    expect(contextBefore.size).toBeGreaterThan(0);
    const toClaude = await quiet(() => runRuntimeCmd(['claude']));
    expect(toClaude.code).toBe(0);
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(true);
    expect(existsSync(join(dir, '.claude/skills/daily-briefing/SKILL.md'))).toBe(true);
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(true);
    expect(existsSync(join(dir, '.codex/config.toml'))).toBe(true);
    const back = await quiet(() => runRuntimeCmd(['codex']));
    expect(back.code).toBe(0);
    expect(back.out).toContain('✓ runtime set to codex');
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('FORTYTWO_RUNTIME=codex\n');
    expect(contextFiles()).toEqual(contextBefore);
  });

  it('the update reconcile re-syncs the block, copies only the installer\'s servers and uses the update: prefix', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'codex']));
    const mcpPath = join(dir, '.mcp.json');
    const mcp = JSON.parse(readFileSync(mcpPath, 'utf8'));
    mcp.mcpServers['fortytwo-extra'] = { command: 'node', args: ['x.js'] };
    writeFileSync(mcpPath, JSON.stringify(mcp));
    rmSync(join(dir, '.codex/config.toml'));
    const io = capture2();
    expect(await reconcileProject(dir, io.io)).toBe(true);
    expect(existsSync(join(dir, '.fortytwo/oneiros/checkpoint.json'))).toBe(false);
    expect(io.out).toContain('update: ✓ wrote .codex/config.toml (fortytwo MCP servers)');
    const toml = readFileSync(join(dir, '.codex/config.toml'), 'utf8');
    expect(toml).toContain('[mcp_servers.fortytwo-memory]');
    expect(toml).not.toContain('fortytwo-extra');
  });

  const gateRow = async () => (await runDoctorChecks(defaultDoctorDeps())).results.find((r) => r.name === 'safety gate')!;

  it('a Claude gate that is on is carried over by `runtime codex`: hook in .codex/hooks.json, trusted, doctor ok', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'claude']));
    expect((await quiet(() => runGate(['on']))).code).toBe(0);
    const claudeSettings = readFileSync(join(dir, '.claude/settings.json'), 'utf8');
    const sw = await quiet(() => runRuntimeCmd(['codex']));
    expect(sw.code).toBe(0);
    expect(sw.out).toContain('✓ Codex trusts this project and the gate hook');
    expect(sw.out).toContain('✓ safety gate carried over to Codex\n');
    const hooks = JSON.parse(readFileSync(join(dir, '.codex/hooks.json'), 'utf8')) as { hooks: { PreToolUse: { hooks: { command: string }[] }[] } };
    expect(hooks.hooks.PreToolUse[0]!.hooks[0]!.command).toMatch(/gate-hook\.js' --runtime codex$/);
    expect(readFileSync(join(dir, '.claude/settings.json'), 'utf8')).toBe(claudeSettings); // the old hook file is left as it is
    expect(await gateRow()).toMatchObject({ ok: true, required: true, detail: 'on and trusted by Codex' });
  });

  it('a Codex gate that is on is carried over by `runtime claude`: hook in .claude/settings.json, doctor ok', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'codex']));
    expect((await quiet(() => runGate(['on']))).code).toBe(0);
    const codexHooks = readFileSync(join(dir, '.codex/hooks.json'), 'utf8');
    const sw = await quiet(() => runRuntimeCmd(['claude']));
    expect(sw.code).toBe(0);
    expect(sw.out).toContain('✓ safety gate carried over to Claude Code\n');
    expect(readFileSync(join(dir, '.claude/settings.json'), 'utf8')).toContain('gate-hook.js');
    expect(readFileSync(join(dir, '.codex/hooks.json'), 'utf8')).toBe(codexHooks);
    expect(await gateRow()).toMatchObject({ ok: true, detail: 'on' });
  });

  it('`init --runtime codex` over a Claude install with the gate on carries the gate over too', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'claude']));
    expect((await quiet(() => runGate(['on']))).code).toBe(0);
    const again = await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'codex']));
    expect(again.code).toBe(0);
    expect(again.out).toContain('✓ safety gate carried over to Codex\n');
    expect(await gateRow()).toMatchObject({ ok: true, required: true, detail: 'on and trusted by Codex' });
  });

  it('a gate that cannot be carried over says it is OFF on the new runtime and exits 1', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'claude']));
    expect((await quiet(() => runGate(['on']))).code).toBe(0);
    process.env.CODEX_BIN = join(aux, 'missing');
    const sw = await quiet(() => runRuntimeCmd(['codex']));
    expect(sw.code).toBe(1);
    expect(sw.out).toContain('! the safety gate was on for Claude Code; it is OFF on Codex: Codex could not be asked to trust the gate hook. Run `fortytwo gate on`.\n');
    const row = await gateRow();
    expect(row).toMatchObject({ ok: false, required: true });
  });

  const claudeGateHook = (): boolean => JSON.stringify(JSON.parse(readFileSync(join(dir, '.claude/settings.json'), 'utf8'))).includes('gate-hook.js');
  const codexGateHook = (): boolean => existsSync(join(dir, '.codex/hooks.json')) && readFileSync(join(dir, '.codex/hooks.json'), 'utf8').includes('gate-hook.js');

  it('`gate off` after a carry-over to Codex switches the gate off for both runtimes; an owner hook survives', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'claude']));
    expect((await quiet(() => runGate(['on']))).code).toBe(0);
    expect((await quiet(() => runRuntimeCmd(['codex']))).code).toBe(0);
    const settingsPath = join(dir, '.claude/settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as { hooks: { PreToolUse: unknown[] } };
    settings.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [{ type: 'command', command: 'mine.sh' }] });
    writeFileSync(settingsPath, JSON.stringify(settings));
    const off = await quiet(() => runGate(['off']));
    expect(off.code).toBe(0);
    expect(off.out).toContain('✓ safety gate off (hook removed from .codex/hooks.json; policy files kept)\n✓ also removed the gate hook for Claude Code\n');
    expect(codexGateHook()).toBe(false);
    expect(claudeGateHook()).toBe(false);
    expect(readFileSync(settingsPath, 'utf8')).toContain('mine.sh');
    expect(await gateRow()).toMatchObject({ ok: false, required: false, detail: 'off: nothing checks Codex tool calls before they run (optional; `fortytwo gate on` switches it on)' });
    expect((await quiet(() => runRuntimeCmd(['claude']))).code).toBe(0);
    expect(claudeGateHook()).toBe(false);
    expect(await gateRow()).toMatchObject({ ok: true, required: false, detail: 'off (optional; turn on with `fortytwo gate on`)' });
  });

  it('`gate off` after a carry-over to Claude Code switches the gate off for both runtimes', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'codex']));
    expect((await quiet(() => runGate(['on']))).code).toBe(0);
    expect((await quiet(() => runRuntimeCmd(['claude']))).code).toBe(0);
    const off = await quiet(() => runGate(['off']));
    expect(off.code).toBe(0);
    expect(off.out).toContain('✓ also removed the gate hook for Codex\n');
    expect(claudeGateHook()).toBe(false);
    expect(codexGateHook()).toBe(false);
    expect(await gateRow()).toMatchObject({ ok: true, required: false, detail: 'off (optional; turn on with `fortytwo gate on`)' });
    expect((await quiet(() => runRuntimeCmd(['codex']))).code).toBe(0);
    expect(codexGateHook()).toBe(false);
    expect(await gateRow()).toMatchObject({ ok: false, required: false });
  });

  it('a failed carry-over is retried when `runtime codex` runs again', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'claude']));
    expect((await quiet(() => runGate(['on']))).code).toBe(0);
    mkdirSync(join(dir, '.codex'), { recursive: true });
    writeFileSync(join(dir, '.codex/hooks.json'), '{ broken');
    const failed = await quiet(() => runRuntimeCmd(['codex']));
    expect(failed.code).toBe(1);
    expect(failed.out).toContain('! the safety gate was on for Claude Code; it is OFF on Codex: .codex/hooks.json is not valid JSON');
    rmSync(join(dir, '.codex/hooks.json'));
    const again = await quiet(() => runRuntimeCmd(['codex']));
    expect(again.code).toBe(0);
    expect(again.out).toContain('✓ safety gate carried over to Codex\nRuntime is already codex.\n');
    expect(await gateRow()).toMatchObject({ ok: true, required: true, detail: 'on and trusted by Codex' });
  });

  it('the update reconcile never grants Codex project trust', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'codex']));
    rmSync(join(aux, 'state.json'));
    const io = capture2();
    await reconcileProject(dir, io.io);
    expect(io.out).toContain('update: ! Codex does not trust this project, so it ignores the Fortytwo config and hooks here. Run `fortytwo runtime codex`.');
    expect(existsSync(join(aux, 'state.json'))).toBe(false);
    const fix = await quiet(() => runRuntimeCmd(['codex']));
    expect(fix.code).toBe(0);
    expect(fakeState().projects?.[realpathSync(dir)]?.trust_level).toBe('trusted');
  });

  it('with the gate on: runtime codex trusts the hook, update rewrites and re-trusts a stale one, an untrusted hook says the gate is OFF', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'codex']));
    const on = await quiet(() => runGate(['on']));
    expect(on.code).toBe(0);
    const hooksPath = join(dir, '.codex/hooks.json');
    const command = (): string => JSON.parse(readFileSync(hooksPath, 'utf8')).hooks.PreToolUse[0].hooks[0].command as string;
    const trustedHashes = (): string => JSON.stringify((JSON.parse(readFileSync(join(aux, 'state.json'), 'utf8')) as { hooks?: unknown }).hooks);
    const wired = command();

    const again = await quiet(() => runRuntimeCmd(['codex']));
    expect(again.code).toBe(0);
    expect(again.out).toContain('✓ Codex already trusts this project and the gate hook');
    expect(again.out).not.toContain('!');
    const hashBefore = trustedHashes();

    writeFileSync(hooksPath, readFileSync(hooksPath, 'utf8').replace("FORTYTWO_ROOT='", "FORTYTWO_ROOT='/moved"));
    expect(command()).not.toBe(wired);
    const io = capture2();
    expect(await reconcileProject(dir, io.io)).toBe(true);
    expect(command()).toBe(wired);
    expect(io.out).toContain('update: ✓ Codex already trusts this project and the gate hook');
    expect(trustedHashes()).toBe(hashBefore);

    process.env.FAKE_CODEX_HOOKS_DISABLED = '1';
    const off = await quiet(() => runRuntimeCmd(['codex']));
    expect(off.code).toBe(1);
    expect(off.out).toContain('! the gate hook is written but Codex does not trust it, so the gate is OFF. Run `fortytwo gate on`.');
  });

  it('runtime codex without .mcp.json says the Codex config was not written and exits 1', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'claude']));
    rmSync(join(dir, '.mcp.json'));
    const { code, out } = await quiet(() => runRuntimeCmd(['codex']));
    expect(code).toBe(1);
    expect(out).toContain('! no .mcp.json: the Codex config was not written. Run `fortytwo init`.');
    expect(existsSync(join(dir, '.codex/config.toml'))).toBe(false);
  });

  it('runtime codex leaves an owner AGENTS.md alone and exits 1', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'claude']));
    writeFileSync(join(dir, 'AGENTS.md'), '# mine\n');
    const { code, out } = await quiet(() => runRuntimeCmd(['codex']));
    expect(code).toBe(1);
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toBe('# mine\n');
    expect(out).toContain('! left AGENTS.md alone (not written by Fortytwo)');
  });

  it('the update reconcile with an invalid FORTYTWO_RUNTIME skips the runtime steps and reports it', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'claude']));
    rmSync(join(dir, '.claude/skills'), { recursive: true, force: true });
    rmSync(join(dir, '.fortytwo/oneiros'), { recursive: true, force: true });
    writeFileSync(join(dir, '.env'), readFileSync(join(dir, '.env'), 'utf8').replace('FORTYTWO_RUNTIME=claude', 'FORTYTWO_RUNTIME=gpt'));
    const io = capture2();
    expect(await reconcileProject(dir, io.io)).toBe(false);
    expect(io.err).toContain('update: ! FORTYTWO_RUNTIME in .env is not valid ("gpt"): run `fortytwo runtime claude` or `fortytwo runtime codex`');
    expect(existsSync(join(dir, '.claude/skills'))).toBe(false);
    expect(existsSync(join(dir, '.fortytwo/oneiros/checkpoint.json'))).toBe(false);
    expect(existsSync(join(dir, '.codex'))).toBe(false);
  });

  it('Oneiros follows the runtime: off on codex (job cancelled, checkpoint moved aside), back on for claude with the same baseline', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'claude']));
    const checkpoint = join(dir, '.fortytwo/oneiros/checkpoint.json');
    const baseline = readFileSync(checkpoint, 'utf8');
    const memory: any = await loadSibling('@justfortytwo/memory', dir);
    const scheduler: any = await loadSibling('@justfortytwo/scheduler', dir);
    const activeJobs = async (): Promise<number> => {
      const h = memory.openDb(join(dir, 'db/fortytwo.db'));
      try { return scheduler.listActive(h).filter((j: any) => j.kind === 'persona.oneiros').length; }
      finally { await h.k.destroy(); h.raw.close(); }
    };
    expect(await activeJobs()).toBe(1);

    const off = await quiet(() => runRuntimeCmd(['codex']));
    expect(off.code).toBe(0);
    expect(off.out).toContain('✓ Oneiros (the nightly memory job) is switched off on Codex');
    expect(await activeJobs()).toBe(0);
    expect(existsSync(checkpoint)).toBe(false);
    expect(readFileSync(`${checkpoint}.disabled`, 'utf8')).toBe(baseline);

    const again = await quiet(() => runRuntimeCmd(['codex']));
    expect(again.out).not.toContain('Oneiros');

    const back = await quiet(() => runRuntimeCmd(['claude']));
    expect(back.code).toBe(0);
    expect(readFileSync(checkpoint, 'utf8')).toBe(baseline);
    expect(existsSync(`${checkpoint}.disabled`)).toBe(false);
    expect(await activeJobs()).toBe(1);
  });

  it('the update reconcile on codex switches Oneiros off too', async () => {
    await quiet(() => runInit(['--yes', '--no-install', '--runtime', 'claude']));
    writeFileSync(join(dir, '.env'), readFileSync(join(dir, '.env'), 'utf8').replace('FORTYTWO_RUNTIME=claude', 'FORTYTWO_RUNTIME=codex'));
    const io = capture2();
    expect(await reconcileProject(dir, io.io)).toBe(true);
    expect(io.out).toContain('update: ✓ Oneiros (the nightly memory job) is switched off on Codex');
    expect(existsSync(join(dir, '.fortytwo/oneiros/checkpoint.json'))).toBe(false);
  });

  it('runtime codex without a saved identity says so and exits 1', async () => {
    const { code, out } = await quiet(() => runRuntimeCmd(['codex']));
    expect(code).toBe(1);
    expect(out).toContain('! no saved identity: run `fortytwo init` first');
  });
});
