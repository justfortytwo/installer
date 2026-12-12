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

  it('a rewire error is reported and trust still runs', async () => {
    const { deps, calls } = harness({ gate: true, rewireGate: () => { throw new Error('gate too old'); } });
    const r = await applyRuntimeSurface('/p', 'codex', deps);
    expect(calls).toContain('trust');
    expect(r.lines).toContain('! could not refresh the gate hook: gate too old');
    expect(r.ok).toBe(false);
  });
});
