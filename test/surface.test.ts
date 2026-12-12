// applyRuntimeSurface with fake deps: order, conflict, trust failure, gate handling.
import { describe, expect, it } from 'vitest';
import { applyRuntimeSurface, type SurfaceDeps } from '../src/surface.js';
import type { TrustReport } from '../src/codex-trust.js';

const REPORT: TrustReport = {
  projectTrusted: true, wroteProject: true, hooksTrusted: [], hooksListed: [], backup: null, userConfig: '/h/config.toml',
};

function harness(o: Partial<SurfaceDeps> & { gate?: boolean } = {}) {
  const calls: string[] = [];
  const deps: SurfaceDeps = {
    syncConfig: o.syncConfig ?? (() => { calls.push('sync'); return { changed: true }; }),
    rewireGate: o.rewireGate ?? (() => { calls.push('rewire'); return { changed: false, created: [] }; }),
    gateWired: o.gateWired ?? (() => o.gate ?? false),
    trust: o.trust ?? (async () => { calls.push('trust'); return REPORT; }),
  };
  return { deps, calls };
}

describe('applyRuntimeSurface', () => {
  it('does nothing on claude', async () => {
    const { deps, calls } = harness();
    expect(await applyRuntimeSurface('/p', 'claude', deps)).toEqual({ lines: [], ok: true });
    expect(calls).toEqual([]);
  });

  it('codex happy path runs sync, rewire, trust in order', async () => {
    const { deps, calls } = harness({ gate: true, trust: async () => { calls.push('trust'); return { ...REPORT, hooksListed: ['k'], hooksTrusted: ['k'] }; } });
    const r = await applyRuntimeSurface('/p', 'codex', deps);
    expect(calls).toEqual(['sync', 'rewire', 'trust']);
    expect(r.ok).toBe(true);
    expect(r.lines[0]).toBe('✓ wrote .codex/config.toml (fortytwo MCP servers)');
    expect(r.lines[1]).toContain('✓ Codex trusts this project and the gate hook');
  });

  it('does not rewire when the gate is not wired', async () => {
    const { deps, calls } = harness({ gate: false });
    const r = await applyRuntimeSurface('/p', 'codex', deps);
    expect(calls).toEqual(['sync', 'trust']);
    expect(r.ok).toBe(true);
  });

  it('a config conflict is reported, trust still runs, ok is false', async () => {
    const { deps, calls } = harness({ syncConfig: () => { throw new Error('.codex/config.toml line 3 (x) defines or replaces fortytwo-* MCP servers outside the managed block. Remove it'); } });
    const r = await applyRuntimeSurface('/p', 'codex', deps);
    expect(calls).toEqual(['trust']);
    expect(r.ok).toBe(false);
    expect(r.lines[0]).toBe('! .codex/config.toml already defines a fortytwo MCP server outside the managed block; remove it and run `fortytwo runtime codex`');
  });

  it('another config error keeps its message', async () => {
    const { deps } = harness({ syncConfig: () => { throw new Error('.mcp.json is not valid JSON'); } });
    const r = await applyRuntimeSurface('/p', 'codex', deps);
    expect(r.lines[0]).toBe('! could not write .codex/config.toml: .mcp.json is not valid JSON');
    expect(r.ok).toBe(false);
  });

  it('a trust failure is a ! line and ok false', async () => {
    const { deps } = harness({ trust: async () => { throw new Error('codex not found'); } });
    const r = await applyRuntimeSurface('/p', 'codex', deps);
    expect(r.ok).toBe(false);
    expect(r.lines.at(-1)).toBe('! Codex does not trust this project yet: codex not found. Until it does, Codex loads no fortytwo tools and no gate. Install or log in to Codex, then run `fortytwo runtime codex`.');
  });

  it('a wired gate whose hook Codex does not list is reported as OFF', async () => {
    const { deps } = harness({ gate: true });
    const r = await applyRuntimeSurface('/p', 'codex', deps);
    expect(r.ok).toBe(false);
    expect(r.lines.at(-1)).toBe('! the gate hook is written but Codex does not trust it, so the gate is OFF. Run `fortytwo gate on`.');
  });

  it('a wired gate that stays untrusted reports why in gateProblem; a trusted one has none', async () => {
    const off = await applyRuntimeSurface('/p', 'codex', harness({ gate: true }).deps);
    expect(off.gateProblem).toBe('Codex does not trust the gate hook');
    const on = await applyRuntimeSurface('/p', 'codex', harness({ gate: true, trust: async () => ({ ...REPORT, hooksListed: ['k'] }) }).deps);
    expect(on.gateProblem).toBeUndefined();
    const failed = await applyRuntimeSurface('/p', 'codex', harness({ gate: true, trust: async () => { throw new Error('no codex'); } }).deps);
    expect(failed.gateProblem).toBe('Codex could not be asked to trust the gate hook');
  });

  it('an unreadable .codex/hooks.json is a ! line (gate OFF or cannot be checked), ok false, trust still runs', async () => {
    const { deps, calls } = harness({ gateWired: () => { throw new Error('.codex/hooks.json is not valid JSON; fix it and run this again'); } });
    const r = await applyRuntimeSurface('/p', 'codex', deps);
    expect(r.ok).toBe(false);
    expect(r.lines).toContain('! the gate is OFF or cannot be checked: .codex/hooks.json is not valid JSON; fix it and run this again');
    expect(r.gateProblem).toBe('.codex/hooks.json cannot be read');
    expect(calls).toEqual(['sync', 'trust']);
  });

  it('a rewire error is reported and trust still runs', async () => {
    const { deps, calls } = harness({ gate: true, rewireGate: () => { throw new Error('gate too old'); } });
    const r = await applyRuntimeSurface('/p', 'codex', deps);
    expect(calls).toContain('trust');
    expect(r.lines).toContain('! could not refresh the gate hook: gate too old');
    expect(r.ok).toBe(false);
  });

  it('a trust failure with the gate wired also says the gate is OFF', async () => {
    const { deps } = harness({ gate: true, trust: async () => { throw new Error('codex not found'); } });
    const r = await applyRuntimeSurface('/p', 'codex', deps);
    expect(r.ok).toBe(false);
    expect(r.lines.at(-2)).toContain('! Codex does not trust this project yet: codex not found.');
    expect(r.lines.at(-1)).toBe('! the gate hook is written but Codex does not trust it, so the gate is OFF. Run `fortytwo gate on`.');
  });

  it('passes writeProjectTrust to trust and reports a project that stays untrusted', async () => {
    const seen: unknown[] = [];
    const { deps } = harness({ gate: true, trust: async (_r, o) => { seen.push(o); return { ...REPORT, projectTrusted: false, wroteProject: false }; } });
    const r = await applyRuntimeSurface('/p', 'codex', deps, { writeProjectTrust: false });
    expect(seen).toEqual([{ writeProjectTrust: false }]);
    expect(r.ok).toBe(false);
    expect(r.lines.slice(-2)).toEqual([
      '! Codex does not trust this project, so it ignores the Fortytwo config and hooks here. Run `fortytwo runtime codex`.',
      '! the gate hook is written but Codex does not trust it, so the gate is OFF. Run `fortytwo gate on`.',
    ]);
  });

  it('an untrusted project without a gate gets only the project line', async () => {
    const { deps } = harness({ trust: async () => ({ ...REPORT, projectTrusted: false, wroteProject: false }) });
    const r = await applyRuntimeSurface('/p', 'codex', deps, { writeProjectTrust: false });
    expect(r.lines.slice(1)).toEqual(['! Codex does not trust this project, so it ignores the Fortytwo config and hooks here. Run `fortytwo runtime codex`.']);
  });

  it('does not ask for project trust unless the caller opts in', async () => {
    const seen: unknown[] = [];
    const { deps } = harness({ trust: async (_r, o) => { seen.push(o); return REPORT; } });
    await applyRuntimeSurface('/p', 'codex', deps);
    await applyRuntimeSurface('/p', 'codex', deps, { writeProjectTrust: true });
    expect(seen).toEqual([{ writeProjectTrust: false }, { writeProjectTrust: true }]);
  });
});
