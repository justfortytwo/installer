// `fortytwo runtime [claude|codex]` with injected deps, like performGate.
import { describe, it, expect } from 'vitest';
import { performRuntime, type RuntimeDeps } from '../src/commands/runtime.js';
import type { AgentRuntime } from '../src/agent.js';

function harness(current: AgentRuntime, apply?: RuntimeDeps['apply']) {
  const log = { out: '', err: '', saved: [] as AgentRuntime[], applied: [] as AgentRuntime[] };
  const deps: RuntimeDeps = {
    current: () => current,
    save: (r) => { log.saved.push(r); },
    apply: apply ?? (async (r) => { log.applied.push(r); return { lines: [], ok: true }; }),
    out: (s) => { log.out += s; },
    err: (s) => { log.err += s; },
  };
  return { deps, log };
}

describe('performRuntime', () => {
  it('prints the current runtime with no argument and changes nothing', async () => {
    const { deps, log } = harness('codex');
    expect(await performRuntime(deps, [])).toBe(0);
    expect(log.out).toBe('Runtime: codex\n');
    expect(log.saved).toEqual([]);
    expect(log.applied).toEqual([]);
  });

  it('switches: saves, applies, prints lines and the restart note', async () => {
    const { deps, log } = harness('claude', async (r) => ({ lines: [`wired ${r}`], ok: true }));
    expect(await performRuntime(deps, ['codex'])).toBe(0);
    expect(log.saved).toEqual(['codex']);
    expect(log.out).toBe('wired codex\n✓ runtime set to codex\nRestart Fortytwo to apply.\n');
  });

  it('same value: says so, still saves and applies, no restart note', async () => {
    const { deps, log } = harness('codex');
    expect(await performRuntime(deps, ['codex'])).toBe(0);
    expect(log.out).toBe('Runtime is already codex.\n');
    expect(log.applied).toEqual(['codex']);
  });

  it('exits 1 when apply is not ok, printing its lines', async () => {
    const { deps, log } = harness('claude', async () => ({ lines: ['! codex not found'], ok: false }));
    expect(await performRuntime(deps, ['codex'])).toBe(1);
    expect(log.out).toContain('! codex not found');
    expect(log.out).not.toContain('✓');
  });

  it('exits 2 with usage on an unknown or extra argument, touching nothing', async () => {
    for (const argv of [['gpt'], ['codex', 'claude'], ['Codex']]) {
      const { deps, log } = harness('claude');
      expect(await performRuntime(deps, argv)).toBe(2);
      expect(log.err).toContain('fortytwo runtime [claude|codex]');
      expect(log.saved).toEqual([]);
      expect(log.applied).toEqual([]);
    }
  });
});
