// agent-check — read FORTYTWO_RUNTIME without ever throwing, for the lifecycle
// commands (doctor, status, start). readAgentRuntime throws on a value that is
// neither claude nor codex; these commands must say so and carry on instead.
import { AGENT_RUNTIME_ENV, readAgentRuntime, type AgentRuntime } from './agent.js';
import { readProjectSetting } from './env.js';

export type RuntimeReading = { runtime: AgentRuntime } | { invalid: string };

/** The project's runtime, or the invalid value found in the shell env / .env. */
export function readRuntimeSafe(root: string = process.cwd()): RuntimeReading {
  try {
    return { runtime: readAgentRuntime(root) };
  } catch {
    return { invalid: readProjectSetting(AGENT_RUNTIME_ENV, root)?.trim() ?? '' };
  }
}

/** The one sentence all three commands use for an invalid value. */
export function invalidRuntimeMessage(value: string): string {
  return `${AGENT_RUNTIME_ENV} in .env is not valid ("${value}"): run \`fortytwo runtime claude\` or \`fortytwo runtime codex\``;
}
