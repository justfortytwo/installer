// gate-carry — keep a switched-on safety gate on across a runtime switch.
//
// The gate's on/off switch is a hook entry in a runtime-specific file
// (`.claude/settings.json` for Claude Code, `.codex/hooks.json` for Codex). A
// switch from one runtime to the other would otherwise leave the gate wired for
// the runtime that is no longer used, so nothing checks tool calls. When the
// gate is wired for the runtime being left and not for the new one, it is
// switched on for the new one (`enableGate`); on Codex the caller's surface step
// then has Codex trust the exact hook. The old runtime's hook file is left as it
// is. When the gate cannot be carried over the caller prints a `!` line and
// exits non-zero.

import type { AgentRuntime } from './agent.js';
import { enableGate, gateState } from './gate.js';

/** How a runtime is named in output. */
export const RUNTIME_LABEL: Record<AgentRuntime, string> = { claude: 'Claude Code', codex: 'Codex' };

export interface GateCarry {
  from: AgentRuntime;
  to: AgentRuntime;
  /** Why the hook could not be written for `to`; null when it was. */
  error: string | null;
}

export interface GateCarryDeps {
  /** True when the gate hook is wired for `runtime`. */
  wired(root: string, runtime: AgentRuntime): boolean;
  /** Wire the gate hook for `runtime`; throws when it cannot. */
  enable(root: string, runtime: AgentRuntime): void;
}

export function defaultGateCarryDeps(): GateCarryDeps {
  return {
    wired: (root, runtime) => gateState(root, runtime).hook !== null,
    enable: (root, runtime) => { enableGate(root, runtime); },
  };
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Switch the gate on for `to` when it is wired for `from` and not for `to`.
 * Null when there is nothing to carry over (same runtime, gate off for `from`,
 * or already wired for `to`).
 */
export function startGateCarry(
  root: string,
  from: AgentRuntime,
  to: AgentRuntime,
  deps: GateCarryDeps = defaultGateCarryDeps(),
): GateCarry | null {
  if (from === to) return null;
  if (!deps.wired(root, from) || deps.wired(root, to)) return null;
  try {
    deps.enable(root, to);
    return { from, to, error: null };
  } catch (e) {
    return { from, to, error: message(e) };
  }
}

/**
 * The report line for a carry-over, once the runtime's surface step has run.
 * `gateProblem` is why the gate is still OFF on `to` after that step (on
 * Codex: the hook is not trusted), or null.
 */
export function finishGateCarry(carry: GateCarry, gateProblem: string | null): { line: string; ok: boolean } {
  const reason = carry.error ?? gateProblem;
  if (reason === null) return { line: `✓ safety gate carried over to ${RUNTIME_LABEL[carry.to]}`, ok: true };
  return {
    line: `! the safety gate was on for ${RUNTIME_LABEL[carry.from]}; it is OFF on ${RUNTIME_LABEL[carry.to]}: ${reason}. Run \`fortytwo gate on\`.`,
    ok: false,
  };
}
