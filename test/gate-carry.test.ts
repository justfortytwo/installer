// startGateCarry / finishGateCarry with injected deps: when a switched-on gate
// follows a runtime switch, and the lines printed when it cannot.
import { describe, expect, it } from 'vitest';
import { finishGateCarry, startGateCarry, type GateCarryDeps } from '../src/gate-carry.js';
import type { AgentRuntime } from '../src/agent.js';

function deps(wired: Partial<Record<AgentRuntime, boolean>>, enable?: (r: AgentRuntime) => void) {
  const enabled: AgentRuntime[] = [];
  const d: GateCarryDeps = {
    wired: (_root, r) => wired[r] ?? false,
    enable: (_root, r) => { (enable ?? (() => {}))(r); enabled.push(r); },
  };
  return { d, enabled };
}

describe('startGateCarry', () => {
  it('switches the gate on for the new runtime when it was on for the old one only', () => {
    const { d, enabled } = deps({ claude: true });
    expect(startGateCarry('/p', 'claude', 'codex', d)).toEqual({ from: 'claude', to: 'codex', error: null });
    expect(enabled).toEqual(['codex']);
  });

  it('does nothing on the same runtime, with the gate off, or when already on for the new one', () => {
    for (const [from, to, wired] of [
      ['codex', 'codex', { codex: true }],
      ['claude', 'codex', {}],
      ['codex', 'claude', { codex: true, claude: true }],
    ] as const) {
      const { d, enabled } = deps(wired);
      expect(startGateCarry('/p', from, to, d)).toBeNull();
      expect(enabled).toEqual([]);
    }
  });

  it('keeps the reason when the hook cannot be written', () => {
    const { d } = deps({ claude: true }, () => { throw new Error('@justfortytwo/gate 1.0.2 is too old for Codex'); });
    expect(startGateCarry('/p', 'claude', 'codex', d)).toEqual({ from: 'claude', to: 'codex', error: '@justfortytwo/gate 1.0.2 is too old for Codex' });
  });
});

describe('finishGateCarry', () => {
  it('says the gate was carried over', () => {
    expect(finishGateCarry({ from: 'claude', to: 'codex', error: null }, null)).toEqual({ line: '✓ safety gate carried over to Codex', ok: true });
    expect(finishGateCarry({ from: 'codex', to: 'claude', error: null }, null)).toEqual({ line: '✓ safety gate carried over to Claude Code', ok: true });
  });

  it('says the gate is OFF with the reason (enable error first, then the surface problem)', () => {
    expect(finishGateCarry({ from: 'claude', to: 'codex', error: 'too old' }, 'untrusted')).toEqual({
      line: '! the safety gate was on for Claude Code; it is OFF on Codex: too old. Run `fortytwo gate on`.', ok: false,
    });
    expect(finishGateCarry({ from: 'claude', to: 'codex', error: null }, 'Codex does not trust the gate hook')).toEqual({
      line: '! the safety gate was on for Claude Code; it is OFF on Codex: Codex does not trust the gate hook. Run `fortytwo gate on`.', ok: false,
    });
  });
});
