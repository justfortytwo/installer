// `fortytwo runtime [claude|codex]` with injected deps, like performGate.
import { describe, it, expect } from 'vitest';
import { performRuntime, type RuntimeDeps } from '../src/commands/runtime.js';
import type { AgentRuntime } from '../src/agent.js';

function harness(o: { saved?: string; shell?: string; apply?: RuntimeDeps['apply']; running?: boolean; startsNothing?: boolean } = {}) {
  const log = { out: '', err: '', saved: [] as AgentRuntime[], applied: [] as AgentRuntime[] };
  const deps: RuntimeDeps = {
    saved: () => o.saved,
    shell: () => o.shell,
    running: () => o.running ?? false,
    startsNothing: (r) => r === 'codex' && (o.startsNothing ?? false),
    save: (r) => { log.saved.push(r); },
    apply: o.apply ?? (async (r) => { log.applied.push(r); return { lines: [], ok: true }; }),
    out: (s) => { log.out += s; },
    err: (s) => { log.err += s; },
  };
  return { deps, log };
}

describe('performRuntime', () => {
  it('prints the current runtime with no argument and changes nothing', async () => {
    const { deps, log } = harness({ saved: 'codex' });
    expect(await performRuntime(deps, [])).toBe(0);
    expect(log.out).toBe('Runtime: codex\n');
    expect(log.saved).toEqual([]);
    expect(log.applied).toEqual([]);
  });

  it('defaults to claude when nothing is saved', async () => {
    const { deps, log } = harness();
    expect(await performRuntime(deps, [])).toBe(0);
    expect(log.out).toBe('Runtime: claude\n');
  });

  it('switches: saves, applies, prints lines and the restart note', async () => {
    const { deps, log } = harness({ saved: 'claude', apply: async (r) => ({ lines: [`wired ${r}`], ok: true }) });
    expect(await performRuntime(deps, ['codex'])).toBe(0);
    expect(log.saved).toEqual(['codex']);
    expect(log.out).toBe('wired codex\n✓ runtime set to codex\nRestart Fortytwo to apply.\n');
  });

  it('passes the runtime saved before the switch to apply (undefined when unreadable)', async () => {
    const froms: (AgentRuntime | undefined)[] = [];
    for (const saved of ['claude', undefined, 'gpt']) {
      const { deps } = harness({ saved, apply: async (_r, from) => { froms.push(from); return { lines: [], ok: true }; } });
      await performRuntime(deps, ['codex']);
    }
    expect(froms).toEqual(['claude', 'claude', undefined]);
  });

  it('refuses to switch while Fortytwo is running, before writing anything; showing still works', async () => {
    for (const target of ['codex', 'claude']) {
      const { deps, log } = harness({ saved: 'claude', running: true });
      expect(await performRuntime(deps, [target])).toBe(1);
      expect(log.err).toBe(`! Fortytwo is running: stop it first (\`fortytwo stop\`), then run \`fortytwo runtime ${target}\`\n`);
      expect(log.out).toBe('');
      expect(log.saved).toEqual([]);
      expect(log.applied).toEqual([]);
    }
    const { deps, log } = harness({ saved: 'codex', running: true });
    expect(await performRuntime(deps, [])).toBe(0);
    expect(log.out).toBe('Runtime: codex\n');
  });

  it('switching to Codex with nothing for `start` to run says so instead of the restart note', async () => {
    const { deps, log } = harness({ saved: 'claude', startsNothing: true });
    expect(await performRuntime(deps, ['codex'])).toBe(0);
    expect(log.out).toBe('✓ runtime set to codex\nOpen Codex in this folder. `fortytwo start` has nothing to run on Codex in this release (Telegram and the scheduler need a later Fortytwo release).\n');
    const back = harness({ saved: 'codex', startsNothing: true });
    expect(await performRuntime(back.deps, ['claude'])).toBe(0);
    expect(back.log.out).toBe('✓ runtime set to claude\nRestart Fortytwo to apply.\n');
  });

  it('same value: says so, still saves and applies, no restart note', async () => {
    const { deps, log } = harness({ saved: 'codex' });
    expect(await performRuntime(deps, ['codex'])).toBe(0);
    expect(log.out).toBe('Runtime is already codex.\n');
    expect(log.applied).toEqual(['codex']);
  });

  it('exits 1 when apply is not ok, printing its lines', async () => {
    const { deps, log } = harness({ apply: async () => ({ lines: ['! codex not found'], ok: false }) });
    expect(await performRuntime(deps, ['codex'])).toBe(1);
    expect(log.out).toContain('! codex not found');
    expect(log.out).not.toContain('✓');
  });

  it('exits 2 with usage on an unknown or extra argument, touching nothing', async () => {
    for (const argv of [['gpt'], ['codex', 'claude'], ['Codex']]) {
      const { deps, log } = harness();
      expect(await performRuntime(deps, argv)).toBe(2);
      expect(log.err).toContain('fortytwo runtime [claude|codex]');
      expect(log.saved).toEqual([]);
      expect(log.applied).toEqual([]);
    }
  });

  describe('an invalid saved value', () => {
    it('is reported with no argument, exit 2, nothing changed', async () => {
      const { deps, log } = harness({ saved: 'gpt' });
      expect(await performRuntime(deps, [])).toBe(2);
      expect(log.err).toBe('runtime: FORTYTWO_RUNTIME must be "claude" or "codex", got "gpt"\n');
      expect(log.saved).toEqual([]);
    });

    it('is repaired by naming a valid runtime', async () => {
      const { deps, log } = harness({ saved: 'gpt' });
      expect(await performRuntime(deps, ['codex'])).toBe(0);
      expect(log.saved).toEqual(['codex']);
      expect(log.applied).toEqual(['codex']);
      expect(log.out).toContain('✓ runtime set to codex');
    });

    it('still exits by apply when repairing', async () => {
      const { deps } = harness({ saved: 'gpt', apply: async () => ({ lines: [], ok: false }) });
      expect(await performRuntime(deps, ['codex'])).toBe(1);
    });
  });

  describe('a runtime set in the shell', () => {
    it('is the effective one with no argument, and says what .env says when they differ', async () => {
      const { deps, log } = harness({ saved: 'codex', shell: 'claude' });
      expect(await performRuntime(deps, [])).toBe(0);
      expect(log.out).toBe('Runtime: claude (from the shell; .env says codex)\n');
    });

    it('adds nothing when shell and .env agree', async () => {
      const { deps, log } = harness({ saved: 'codex', shell: 'codex' });
      await performRuntime(deps, []);
      expect(log.out).toBe('Runtime: codex\n');
    });

    it('compares "changed" against .env, not the shell, and warns when the shell differs from the target', async () => {
      const { deps, log } = harness({ saved: 'claude', shell: 'claude' });
      expect(await performRuntime(deps, ['codex'])).toBe(0);
      expect(log.saved).toEqual(['codex']);
      expect(log.out).toContain('✓ runtime set to codex');
      expect(log.out).toContain('! FORTYTWO_RUNTIME=claude is set in this shell and overrides .env; unset it or commands run here keep using claude.\n');
    });

    it('does not say "already" when only the shell holds the target, and does not warn', async () => {
      const { deps, log } = harness({ saved: 'claude', shell: 'codex' });
      expect(await performRuntime(deps, ['codex'])).toBe(0);
      expect(log.out).toContain('✓ runtime set to codex');
      expect(log.out).not.toContain('overrides');
    });

    it('reports an invalid shell value with no argument', async () => {
      const { deps, log } = harness({ shell: 'gpt' });
      expect(await performRuntime(deps, [])).toBe(2);
      expect(log.err).toContain('got "gpt"');
    });
  });
});
