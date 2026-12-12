// doctor, status, start and planServices on the Codex runtime. Unit tests inject
// a CodexProbe; the default probe runs against the fake codex in test/fixtures.
// Nothing here starts the real codex or touches the real ~/.codex.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  runDoctorChecks, type CodexProbe, type CodexProject, type DoctorDeps,
} from '../src/commands/doctor.js';
import { probeCodex } from '../src/codex-probe.js';
import { statusLines } from '../src/commands/status.js';
import { runStart } from '../src/commands/start.js';
import { planServices, SERVICES } from '../src/runtime.js';
import { fakeCodexPids, makeFakeCodex } from './helpers/codex.js';

const CMD = "CLAUDE_PROJECT_DIR= FORTYTWO_ROOT='/p' node '/p/node_modules/@justfortytwo/gate/dist/gate-hook.js' --runtime codex";
const goodProbe = (over: Partial<CodexProbe> = {}): CodexProbe => ({
  version: 'codex-cli 0.172.0', loggedIn: true, projectTrusted: true, mcpServers: ['fortytwo-memory'],
  gateHooks: [{ command: CMD, eventName: 'pre_tool_use', trustStatus: 'trusted', enabled: true }],
  hookErrors: [], ...over,
});
const goodProject = (over: Partial<CodexProject> = {}): CodexProject => ({
  bootFile: 'ok', schedulerWired: false, oneirosCheckpoint: false, gateCommand: CMD, ...over,
});
const wiredGate = (over: Record<string, unknown> = {}) => ({
  hook: CMD, installed: true, manifest: true, allowlist: true, stale: false, patchTier: true, ...over,
});

const deps = (over: Partial<DoctorDeps> = {}): DoctorDeps => ({
  loadGate: async () => ({ POLICY_SCHEMA_VERSION: 1 }),
  loadMemory: async () => ({ MEMORY_TOOL_CONTRACT_VERSION: 1 }),
  installedVersion: () => null,
  compatRanges: {},
  ollamaModels: async () => ['m'],
  embedModel: 'm',
  migrationState: async () => 'ok',
  schedulerHeartbeat: () => null,
  now: () => '2026-06-30T12:00:00.000Z',
  agentRuntime: () => 'codex',
  codex: async () => goodProbe(),
  codexProject: () => goodProject(),
  gate: () => wiredGate(),
  ...over,
});

const run = async (over: Partial<DoctorDeps> = {}) => {
  const { results, ok } = await runDoctorChecks(deps(over));
  return { ok, by: Object.fromEntries(results.map((r) => [r.name, r])), names: results.map((r) => r.name) };
};

describe('doctor on Codex: one test per check', () => {
  it('all green: healthy, with the Codex rows', async () => {
    const r = await run();
    expect(r.ok).toBe(true);
    expect(r.names).toEqual(expect.arrayContaining([
      'codex', 'codex login', 'codex project trust', 'codex mcp servers', 'boot file', 'safety gate', 'oneiros', 'web search',
    ]));
    expect(r.by['web search']).toMatchObject({ ok: true, required: false });
    expect(r.by['web search']!.detail).toBe('disabled in fortytwo runs; a Codex session you open by hand can still search, and the gate does not see it');
  });

  it('codex: version null fails (required)', async () => {
    const r = await run({ codex: async () => goodProbe({ version: null }) });
    expect(r.by['codex']).toMatchObject({ ok: false, required: true });
    expect(r.ok).toBe(false);
  });

  it('codex login: not true fails with `codex login`', async () => {
    for (const loggedIn of [false, null]) {
      const r = await run({ codex: async () => goodProbe({ loggedIn }) });
      expect(r.by['codex login']).toMatchObject({ ok: false, required: true });
      expect(r.by['codex login']!.detail).toMatch(/run `codex login`/);
      expect(r.ok).toBe(false);
    }
  });

  it('codex project trust: not true fails with `fortytwo runtime codex`', async () => {
    for (const projectTrusted of [false, null]) {
      const r = await run({ codex: async () => goodProbe({ projectTrusted }) });
      expect(r.by['codex project trust']).toMatchObject({ ok: false, required: true });
      expect(r.by['codex project trust']!.detail).toMatch(/run `fortytwo runtime codex`/);
      expect(r.ok).toBe(false);
    }
  });

  it('codex mcp servers: fortytwo-memory missing fails; the scheduler is required only when .mcp.json has it', async () => {
    let r = await run({ codex: async () => goodProbe({ mcpServers: [] }) });
    expect(r.by['codex mcp servers']).toMatchObject({ ok: false, required: true });
    expect(r.by['codex mcp servers']!.detail).toMatch(/fortytwo-memory.*run `fortytwo runtime codex`/);
    expect(r.ok).toBe(false);

    r = await run();
    expect(r.by['codex mcp servers']!.ok).toBe(true);

    r = await run({ codexProject: () => goodProject({ schedulerWired: true }) });
    expect(r.by['codex mcp servers']).toMatchObject({ ok: false, required: true });
    expect(r.by['codex mcp servers']!.detail).toMatch(/fortytwo-scheduler/);

    r = await run({ codex: async () => goodProbe({ mcpServers: ['fortytwo-memory', 'fortytwo-scheduler'] }), codexProject: () => goodProject({ schedulerWired: true }) });
    expect(r.by['codex mcp servers']!.ok).toBe(true);
  });

  it('boot file: AGENTS.md missing or without the marker fails', async () => {
    for (const bootFile of ['missing', 'unmarked'] as const) {
      const r = await run({ codexProject: () => goodProject({ bootFile }) });
      expect(r.by['boot file']).toMatchObject({ ok: false, required: true });
      expect(r.ok).toBe(false);
    }
  });

  describe('safety gate', () => {
    const gateFail = async (over: Partial<DoctorDeps>) => {
      const r = await run(over);
      const g = r.by['safety gate']!;
      expect(g).toMatchObject({ ok: false, required: true });
      expect(r.ok).toBe(false);
      return g.detail;
    };
    const hook = (over: Record<string, unknown>) => ({ command: CMD, eventName: 'pre_tool_use', trustStatus: 'trusted', enabled: true, ...over });

    it('passes when wired, canonical, trusted, enabled', async () => {
      expect((await run()).by['safety gate']).toMatchObject({ ok: true, required: true });
    });
    it('untrusted hook: the gate is OFF', async () => {
      const d = await gateFail({ codex: async () => goodProbe({ gateHooks: [hook({ trustStatus: 'untrusted' })] }) });
      expect(d).toMatch(/^the gate is OFF: .*; run `fortytwo gate on`$/);
    });
    it('modified hook, disabled hook, no hook listed, two hooks, hook errors, wrong command, wrong event', async () => {
      for (const probe of [
        goodProbe({ gateHooks: [hook({ trustStatus: 'modified' })] }),
        goodProbe({ gateHooks: [hook({ enabled: false })] }),
        goodProbe({ gateHooks: [] }),
        goodProbe({ gateHooks: [hook({}), hook({})] }),
        goodProbe({ hookErrors: ['/p/.codex/hooks.json: bad'] }),
        goodProbe({ gateHooks: [hook({ command: CMD + ' --other' })] }),
        goodProbe({ gateHooks: [hook({ eventName: 'post_tool_use' })] }),
      ]) {
        expect(await gateFail({ codex: async () => probe })).toMatch(/^the gate is OFF: .*; run `fortytwo gate on`$/);
      }
    });
    it('accepts the event name in any spelling of PreToolUse', async () => {
      for (const eventName of ['PreToolUse', 'pre-tool-use', 'pre_tool_use']) {
        const r = await run({ codex: async () => goodProbe({ gateHooks: [hook({ eventName })] }) });
        expect(r.by['safety gate']!.ok).toBe(true);
      }
    });
    it('moved project (stale) fails', async () => {
      expect(await gateFail({ gate: () => wiredGate({ stale: true }) })).toMatch(/^the gate is OFF: .*; run `fortytwo gate on`$/);
    });
    it('Codex unreachable while the gate is wired: OFF or cannot be checked', async () => {
      const d = await gateFail({ codex: async () => goodProbe({ error: 'codex app-server exited (code 3)', projectTrusted: null, gateHooks: [] }) });
      expect(d).toBe('the gate is OFF or cannot be checked: codex app-server exited (code 3)');
    });
    it('wired and trusted but no apply_patch line: warn only', async () => {
      const r = await run({ gate: () => wiredGate({ patchTier: false }) });
      expect(r.by['safety gate']).toMatchObject({ ok: false, required: false });
      expect(r.by['safety gate']!.detail).toMatch(/apply_patch/);
      expect(r.ok).toBe(true);
    });
    it('gate not wired: warn-only off, never a failure', async () => {
      const r = await run({ gate: () => wiredGate({ hook: null }), codex: async () => goodProbe({ gateHooks: [] }) });
      expect(r.by['safety gate']).toMatchObject({ ok: true, required: false });
      expect(r.ok).toBe(true);
    });
  });

  describe('oneiros', () => {
    it('off on Codex, shown as warn', async () => {
      const r = await run();
      expect(r.by['oneiros']).toMatchObject({ ok: false, required: false, detail: 'off on Codex (Codex cannot run it isolated)' });
      expect(r.ok).toBe(true);
    });
    it('a checkpoint still on disk is a required failure', async () => {
      const r = await run({ codexProject: () => goodProject({ oneirosCheckpoint: true }) });
      expect(r.by['oneiros']).toMatchObject({ ok: false, required: true });
      expect(r.by['oneiros']!.detail).toBe('still registered: run `fortytwo runtime codex` to switch it off (Codex cannot run it isolated)');
      expect(r.ok).toBe(false);
    });
  });

  it('a probe that throws becomes failures, never a throw', async () => {
    const r = await run({ codex: async () => { throw new Error('boom'); } });
    expect(r.ok).toBe(false);
    expect(r.by['codex']!.ok).toBe(false);
  });
});

describe('doctor: runtime value', () => {
  it('invalid FORTYTWO_RUNTIME: required `runtime` failure, the rest runs as Claude, nothing throws', async () => {
    const r = await run({ agentRuntime: () => { throw new Error('FORTYTWO_RUNTIME must be "claude" or "codex", got "gpt"'); } });
    expect(r.by['runtime']).toMatchObject({ ok: false, required: true });
    expect(r.by['runtime']!.detail).toBe('FORTYTWO_RUNTIME in .env is not valid ("gpt"): run `fortytwo runtime claude` or `fortytwo runtime codex`');
    expect(r.ok).toBe(false);
    expect(r.names).not.toContain('codex');
    expect(r.names).toContain('gate package compatibility');
  });

  it('claude (or no runtime dep): exactly today\'s check names, no Codex rows, the probe is never called', async () => {
    let called = false;
    const probe = async () => { called = true; return goodProbe(); };
    const claude = await run({ agentRuntime: () => 'claude', codex: probe });
    const absent = await run({ agentRuntime: undefined, codex: probe });
    const TODAY = ['gate package compatibility', 'memory-mcp contract', 'fortytwo.compat', 'embedder model', 'db migrations',
      'scheduler daemon', 'mcp extensions', 'scheduler tools', 'safety gate'];
    expect(claude.names).toEqual(TODAY);
    expect(absent.names).toEqual(TODAY);
    expect(called).toBe(false);
    expect(claude.by['safety gate']!.required).toBe(false);
  });
});

describe('status', () => {
  const base = { runtime: null, schedulerHeartbeat: null, memoryConfigured: true, nowMs: Date.now() };
  it('first row is the runtime; Claude text unchanged', () => {
    const lines = statusLines({ ...base, agentRuntime: 'claude' });
    expect(lines[0]).toBe('Runtime    claude');
    expect(lines).toContain('Memory     configured via MCP (Claude Code starts it on demand)');
    expect(statusLines(base)[0]).toBe('Runtime    claude');
  });
  it('Codex says Codex starts memory and job tools on demand', () => {
    const lines = statusLines({
      ...base, agentRuntime: 'codex',
      schedulerTools: { shipsMcp: true, entry: { own: true }, gateHoldsTools: false },
    });
    expect(lines[0]).toBe('Runtime    codex');
    expect(lines).toContain('Memory     configured via MCP (Codex starts it on demand)');
    expect(lines).toContain('Job tools  configured via MCP (Codex starts it on demand)');
  });
  it('invalid value is shown, not thrown', () => {
    expect(statusLines({ ...base, agentRuntime: { invalid: 'gpt' } })[0]).toBe('Runtime    invalid ("gpt")');
  });
});

describe('planServices and fortytwo.runtimes', () => {
  let dir: string;
  beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'ft-plan-'))); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function pkg(name: string, bin: string, extra: Record<string, unknown> = {}): void {
    const d = join(dir, 'node_modules', ...name.split('/'));
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'package.json'), JSON.stringify({ name, version: '1.0.0', bin: { [bin]: 'svc.js' }, ...extra }));
  }

  it('Codex skips a service without the codex runtime, runs one that lists it', () => {
    pkg('@justfortytwo/telegram', 'fortytwo-telegram-bridge');
    pkg('@justfortytwo/scheduler', 'fortytwo-scheduler', { fortytwo: { runtimes: ['claude', 'codex'] } });
    const { run: ran, skipped } = planServices(dir, { TELEGRAM_BOT_TOKEN: 't' }, SERVICES, 'codex');
    expect(ran.map((s) => s.name)).toEqual(['scheduler']);
    expect(skipped).toEqual([{ name: 'telegram', reason: '@justfortytwo/telegram does not support the codex runtime yet (run `fortytwo update`)' }]);
  });

  it('a missing or unparseable fortytwo.runtimes counts as claude only', () => {
    pkg('@justfortytwo/telegram', 'fortytwo-telegram-bridge', { fortytwo: { runtimes: 'codex' } });
    pkg('@justfortytwo/scheduler', 'fortytwo-scheduler', { fortytwo: { runtimes: ['claude'] } });
    expect(planServices(dir, { TELEGRAM_BOT_TOKEN: 't' }, SERVICES, 'codex').run).toEqual([]);
  });

  it('Claude (explicit or default) ignores the field entirely', () => {
    pkg('@justfortytwo/telegram', 'fortytwo-telegram-bridge');
    expect(planServices(dir, { TELEGRAM_BOT_TOKEN: 't' }, SERVICES, 'claude').run.map((s) => s.name)).toEqual(['telegram']);
    expect(planServices(dir, { TELEGRAM_BOT_TOKEN: 't' }).run.map((s) => s.name)).toEqual(['telegram']);
  });
});

describe('fortytwo start', () => {
  let dir: string;
  let cwd0: string;
  let out = '';
  let err = '';
  const w0 = process.stdout.write.bind(process.stdout);
  const e0 = process.stderr.write.bind(process.stderr);
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'ft-start-')));
    cwd0 = process.cwd();
    process.chdir(dir);
    out = ''; err = '';
    (process.stdout as unknown as { write: (s: string) => boolean }).write = (s) => { out += s; return true; };
    (process.stderr as unknown as { write: (s: string) => boolean }).write = (s) => { err += s; return true; };
  });
  afterEach(() => {
    process.stdout.write = w0; process.stderr.write = e0;
    process.chdir(cwd0);
    delete process.env['FORTYTWO_RUNTIME'];
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses an invalid runtime with exit 1 and the shared message', async () => {
    writeFileSync(join(dir, '.env'), 'FORTYTWO_RUNTIME=gpt\n');
    expect(await runStart([])).toBe(1);
    expect(err).toContain('start: FORTYTWO_RUNTIME in .env is not valid ("gpt"): run `fortytwo runtime claude` or `fortytwo runtime codex`');
  });

  it('on Codex with every service skipped prints the reasons and exits 1', async () => {
    writeFileSync(join(dir, '.env'), 'FORTYTWO_RUNTIME=codex\n');
    expect(await runStart([])).toBe(1);
    expect(out).toContain('[fortytwo] scheduler: not started (@justfortytwo/scheduler not installed)');
    expect(err).toContain('start: nothing to start on the codex runtime yet');
  });
});

describe('probeCodex against the fake codex (read-only)', () => {
  let dir: string;
  let root: string;
  let home: string;
  let state: string;
  let bin: string;
  const env = (extra: Record<string, string> = {}) => ({ ...process.env, CODEX_HOME: home, FAKE_CODEX_STATE: state, ...extra });

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'codex-probe-')));
    root = join(dir, 'project');
    mkdirSync(join(root, '.codex'), { recursive: true });
    home = join(dir, 'home');
    mkdirSync(home);
    state = join(dir, 'state.json');
    bin = makeFakeCodex(dir);
  });
  afterEach(async () => {
    const deadline = Date.now() + 3000;
    while (fakeCodexPids(dir).length > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(fakeCodexPids(dir)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  const hooksJson = (command: string) => writeFileSync(join(root, '.codex', 'hooks.json'),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command }] }] } }));

  it('reads version, login, trust, MCP servers and the gate hook, and writes nothing', async () => {
    writeFileSync(state, JSON.stringify({ projects: { [root]: { trust_level: 'trusted' } } }));
    writeFileSync(join(root, '.codex', 'config.toml'),
      '[mcp_servers.fortytwo-memory]\ndefault_tools_approval_mode = "approve"\n');
    hooksJson(CMD);
    const before = JSON.stringify(JSON.parse(readFileSync(state, 'utf8')));
    const p = await probeCodex(root, { bin, env: env() });
    expect(p).toMatchObject({ version: 'codex-cli 0.172.0', loggedIn: true, projectTrusted: true, mcpServers: ['fortytwo-memory'], hookErrors: [] });
    expect(p.error).toBeUndefined();
    expect(p.gateHooks).toEqual([{ command: CMD, eventName: 'pre_tool_use', trustStatus: 'untrusted', enabled: true }]);
    expect(JSON.stringify(JSON.parse(readFileSync(state, 'utf8')))).toBe(before);
  });

  it('untrusted project and logged out', async () => {
    const p = await probeCodex(root, { bin, env: env({ FAKE_CODEX_LOGIN: '1' }) });
    expect(p).toMatchObject({ loggedIn: false, projectTrusted: false, mcpServers: [], gateHooks: [] });
  });

  it('an app-server that dies becomes `error` with nulls, never a throw', async () => {
    const p = await probeCodex(root, { bin, env: env({ FAKE_CODEX_MODE: 'exit' }) });
    expect(p.error).toMatch(/exited/);
    expect(p.projectTrusted).toBeNull();
    expect(p.version).toBe('codex-cli 0.172.0');
  });

  it('a missing binary: version and login are null, error is set', async () => {
    const p = await probeCodex(root, { bin: join(dir, 'nope'), env: env() });
    expect(p).toMatchObject({ version: null, loggedIn: null, projectTrusted: null });
    expect(p.error).toBeTruthy();
  });
});
