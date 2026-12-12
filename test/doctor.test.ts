import { describe, it, expect } from 'vitest';
import { runDoctorChecks, HEARTBEAT_STALE_MS, type DoctorDeps } from '../src/commands/doctor.js';
import { satisfiesRange } from '../src/engine.js';

const FRESH_ISO = '2026-06-30T12:00:00.000Z';
// A "now" that is 10 seconds after FRESH_ISO — heartbeat is well within 90s.
const NOW_FRESH = '2026-06-30T12:00:10.000Z';
// A "now" that is 2× HEARTBEAT_STALE_MS after FRESH_ISO — heartbeat is stale.
const NOW_STALE = new Date(new Date(FRESH_ISO).getTime() + HEARTBEAT_STALE_MS * 2).toISOString();

// All-green deps; each test overrides one facet to drive a single check red.
const goodDeps = (over: Partial<DoctorDeps> = {}): DoctorDeps => ({
  loadGate: async () => ({ POLICY_SCHEMA_VERSION: 1 }),
  loadMemory: async () => ({ MEMORY_TOOL_CONTRACT_VERSION: 1 }),
  installedVersion: (spec) =>
    ({ '@justfortytwo/gate': '0.1.0', '@justfortytwo/memory': '0.1.3' } as Record<string, string>)[spec] ?? null,
  compatRanges: { '@justfortytwo/gate': '^0.1.0', '@justfortytwo/memory': '^0.1.0' },
  ollamaModels: async () => ['qwen3-embedding:0.6b', 'llama3'],
  embedModel: 'qwen3-embedding:0.6b',
  migrationState: async () => 'ok',
  schedulerHeartbeat: () => ({ pid: 42, ts: FRESH_ISO }),
  now: () => NOW_FRESH,
  ...over,
});

const byName = (rs: { name: string; ok: boolean; required: boolean; detail: string }[]) =>
  Object.fromEntries(rs.map((r) => [r.name, r]));

describe('satisfiesRange (pre-releases, npm semantics)', () => {
  it('an exact pre-release pin matches only that pre-release', () => {
    expect(satisfiesRange('1.0.0-0', '1.0.0-0')).toBe(true);
    expect(satisfiesRange('1.0.0-1', '1.0.0-0')).toBe(false);
    expect(satisfiesRange('1.0.0', '1.0.0-0')).toBe(false);
    expect(satisfiesRange('0.1.5', '1.0.0-0')).toBe(false);
  });
  it('a plain caret range rejects pre-release versions', () => {
    expect(satisfiesRange('0.1.6-0', '^0.1.0')).toBe(false);
    expect(satisfiesRange('1.0.0-0', '^0.1.5')).toBe(false);
  });
  it('a pre-release caret admits pre-releases only on its own major.minor.patch', () => {
    expect(satisfiesRange('1.0.0-1', '^1.0.0-0')).toBe(true);
    expect(satisfiesRange('1.0.0', '^1.0.0-0')).toBe(true);
    expect(satisfiesRange('1.1.0-0', '^1.0.0-0')).toBe(false);
  });
  it('rejects malformed versions', () => {
    expect(satisfiesRange('not-a-version', '^0.1.0')).toBe(false);
  });
});

describe('satisfiesRange (caret/exact)', () => {
  it('matches caret ranges including 0.x semantics', () => {
    expect(satisfiesRange('0.1.3', '^0.1.0')).toBe(true);
    expect(satisfiesRange('0.2.0', '^0.1.0')).toBe(false); // 0.x caret locks the minor
    expect(satisfiesRange('1.4.0', '^1.2.0')).toBe(true);
    expect(satisfiesRange('2.0.0', '^1.2.0')).toBe(false);
    expect(satisfiesRange('0.1.0', '0.1.0')).toBe(true);   // exact
  });
});

describe('runDoctorChecks', () => {
  it('all healthy → ok, with a check per dimension', async () => {
    const { results, ok } = await runDoctorChecks(goodDeps());
    expect(ok).toBe(true);
    expect(byName(results)['gate package compatibility'].detail).toBe('Gate package present; policySchema v1 compatible.');
    const names = results.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining(['gate package compatibility', 'memory-mcp contract', 'fortytwo.compat', 'embedder model', 'db migrations']),
    );
  });

  it('fails (required) when the gate is not installed', async () => {
    const { results, ok } = await runDoctorChecks(goodDeps({ loadGate: async () => null }));
    expect(ok).toBe(false);
    expect(byName(results)['gate package compatibility'].ok).toBe(false);
  });

  it('fails when the gate POLICY_SCHEMA_VERSION mismatches what the CLI expects', async () => {
    const { results, ok } = await runDoctorChecks(goodDeps({ loadGate: async () => ({ POLICY_SCHEMA_VERSION: 2 }) }));
    expect(ok).toBe(false);
    expect(byName(results)['gate package compatibility'].detail).toMatch(/schema|version|expect/i);
  });

  it('fails when the memory contract version mismatches', async () => {
    const { results, ok } = await runDoctorChecks(goodDeps({ loadMemory: async () => ({ MEMORY_TOOL_CONTRACT_VERSION: 9 }) }));
    expect(ok).toBe(false);
    expect(byName(results)['memory-mcp contract'].ok).toBe(false);
  });

  it('fails compat when an installed sibling has drifted outside the declared range', async () => {
    const { results, ok } = await runDoctorChecks(goodDeps({
      installedVersion: (s) => (s === '@justfortytwo/memory' ? '0.3.0' : '0.1.0'), // outside ^0.1.0
    }));
    expect(ok).toBe(false);
    expect(byName(results)['fortytwo.compat'].ok).toBe(false);
  });

  it('names the Ollama endpoint it checked in the embedder detail', async () => {
    const down = await runDoctorChecks(goodDeps({ ollamaModels: async () => null, ollamaBaseUrl: 'http://ollama:11434' }));
    expect(byName(down.results)['embedder model'].detail).toBe('Ollama unreachable at http://ollama:11434 (semantic recall will degrade)');
    const missing = await runDoctorChecks(goodDeps({ ollamaModels: async () => [], ollamaBaseUrl: 'http://ollama:11434' }));
    expect(byName(missing.results)['embedder model'].detail).toMatch(/not pulled at http:\/\/ollama:11434/);
  });

  it('WARNS (does not fail) when Ollama is unreachable — embedder is non-required', async () => {
    const { results, ok } = await runDoctorChecks(goodDeps({ ollamaModels: async () => null }));
    const embedder = byName(results)['embedder model'];
    expect(embedder.ok).toBe(false);
    expect(embedder.required).toBe(false);
    expect(ok).toBe(true); // warn-only must not fail the run
  });

  it('fails (required) when the DB has no migrations applied', async () => {
    const { results, ok } = await runDoctorChecks(goodDeps({ migrationState: async () => 'missing' }));
    expect(ok).toBe(false);
    expect(byName(results)['db migrations'].detail).toMatch(/init|migrat/i);
  });

  // ---------------------------------------------------------------------------
  // Scheduler heartbeat check (warn-only)
  // ---------------------------------------------------------------------------

  it('WARNS (does not fail) when no scheduler heartbeat file exists', async () => {
    const { results, ok } = await runDoctorChecks(goodDeps({ schedulerHeartbeat: () => null }));
    const check = byName(results)['scheduler daemon'];
    expect(check.ok).toBe(false);
    expect(check.required).toBe(false);
    expect(check.detail).toMatch(/not running|no heartbeat/i);
    expect(ok).toBe(true); // warn-only must not fail the aggregate
  });

  it('WARNS (does not fail) when the scheduler heartbeat is stale', async () => {
    const { results, ok } = await runDoctorChecks(goodDeps({
      schedulerHeartbeat: () => ({ pid: 42, ts: FRESH_ISO }),
      now: () => NOW_STALE,
    }));
    const check = byName(results)['scheduler daemon'];
    expect(check.ok).toBe(false);
    expect(check.required).toBe(false);
    expect(check.detail).toMatch(/stale|stopped/i);
    expect(ok).toBe(true); // warn-only must not fail the aggregate
  });

  it('reports ok when the scheduler heartbeat is fresh', async () => {
    const { results, ok } = await runDoctorChecks(goodDeps({
      schedulerHeartbeat: () => ({ pid: 42, ts: FRESH_ISO }),
      now: () => NOW_FRESH,
    }));
    const check = byName(results)['scheduler daemon'];
    expect(check.ok).toBe(true);
    expect(check.required).toBe(false);
    expect(check.detail).toMatch(/alive/i);
    expect(check.detail).toContain('42'); // pid present in detail
    expect(ok).toBe(true);
  });
});

describe('safety gate check', () => {
  const gateCheck = async (gate: DoctorDeps['gate']) =>
    byName((await runDoctorChecks(goodDeps({ gate }))).results)['safety gate'];

  it('reports off as healthy and optional', async () => {
    const r = await gateCheck(() => ({ hook: null, installed: true, manifest: false, allowlist: false }));
    expect(r).toMatchObject({ ok: true, required: false });
    expect(r.detail).toMatch(/^off/);
  });

  it('fails (required) when the gate is switched on for Codex only', async () => {
    const { results, ok } = await runDoctorChecks(goodDeps({
      gate: () => ({ hook: null, installed: true, manifest: true, allowlist: true }),
      codexGateWired: () => true,
    }));
    expect(byName(results)['safety gate']).toEqual({
      name: 'safety gate', ok: false, required: true,
      detail: 'the gate is OFF on Claude Code: it is switched on for Codex only; run `fortytwo gate on`',
    });
    expect(ok).toBe(false);
  });

  it('stays the optional off row when .codex/hooks.json has no gate hook', async () => {
    const r = byName((await runDoctorChecks(goodDeps({
      gate: () => ({ hook: null, installed: true, manifest: true, allowlist: true }),
      codexGateWired: () => false,
    }))).results)['safety gate'];
    expect(r).toEqual({ name: 'safety gate', ok: true, required: false, detail: 'off (optional; turn on with `fortytwo gate on`)' });
  });

  it('reports on', async () => {
    const r = await gateCheck(() => ({ hook: 'node gate-hook.js', installed: true, manifest: true, allowlist: true }));
    expect(r).toMatchObject({ ok: true, required: false, detail: 'on' });
  });

  it('warns, without failing doctor, when the hook is wired but cannot work', async () => {
    const { results, ok } = await runDoctorChecks(goodDeps({
      gate: () => ({ hook: 'node gate-hook.js', installed: true, manifest: false, allowlist: true }),
    }));
    const r = byName(results)['safety gate'];
    expect(r).toMatchObject({ ok: false, required: false });
    expect(r.detail).toMatch(/every tool call is refused/);
    expect(ok).toBe(true);
  });
});
