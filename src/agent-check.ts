// agent-check — read FORTYTWO_RUNTIME without ever throwing, for the lifecycle
// commands (doctor, status, start). parseAgentRuntime throws on a value that is
// neither claude nor codex; these commands must say so and carry on instead.
// The result is typed: a bad value and an unreadable .env are different things.
import { AGENT_RUNTIME_ENV, parseAgentRuntime, type AgentRuntime } from './agent.js';
import { readProjectSetting } from './env.js';

export type RuntimeReading = { runtime: AgentRuntime } | { invalid: string } | { unreadable: string };

/** Thrown by DoctorDeps.agentRuntime for a FORTYTWO_RUNTIME that is not claude or codex. */
export class InvalidRuntimeError extends Error {
  constructor(readonly value: string) {
    super(`${AGENT_RUNTIME_ENV} must be "claude" or "codex", got "${value}"`);
    this.name = 'InvalidRuntimeError';
  }
}

/** The project's runtime, the invalid value found, or why the setting could not be read. */
export function readRuntimeSafe(root: string = process.cwd()): RuntimeReading {
  let raw: string | undefined;
  try {
    raw = readProjectSetting(AGENT_RUNTIME_ENV, root);
  } catch (e) {
    return { unreadable: (e as Error).message };
  }
  try {
    return { runtime: parseAgentRuntime(raw) };
  } catch {
    return { invalid: raw?.trim() ?? '' };
  }
}

/** The one sentence all three commands use for an invalid value. */
export function invalidRuntimeMessage(value: string): string {
  return `${AGENT_RUNTIME_ENV} in .env is not valid ("${value}"): run \`fortytwo runtime claude\` or \`fortytwo runtime codex\``;
}

/** The sentence for a setting that could not be read. */
export function unreadableRuntimeMessage(reason: string): string {
  return `cannot read .env: ${reason}`;
}
