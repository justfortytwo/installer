// agent — which agent runtime this install drives: Claude Code or Codex CLI.
//
// One runtime per install, chosen by FORTYTWO_RUNTIME=claude|codex (shell env
// first, else the project's .env; default claude). This module only reads,
// validates and asks for the choice; what the choice changes lives elsewhere.
// (Not to be confused with runtime.ts, the service supervisor behind `start`.)

import { readProjectSetting } from './commands/init.js';

export type AgentRuntime = 'claude' | 'codex';
export const AGENT_RUNTIME_ENV = 'FORTYTWO_RUNTIME';
export const DEFAULT_AGENT_RUNTIME: AgentRuntime = 'claude';

/** undefined/blank → 'claude'; surrounding spaces are ignored; anything else but the two names throws. */
export function parseAgentRuntime(v: string | undefined): AgentRuntime {
  const t = v?.trim();
  if (!t) return DEFAULT_AGENT_RUNTIME;
  if (t === 'claude' || t === 'codex') return t;
  throw new Error(`${AGENT_RUNTIME_ENV} must be "claude" or "codex", got "${t}"`);
}

/** The runtime of the project in `root`: shell env first, else its .env, else claude. */
export function readAgentRuntime(root: string = process.cwd()): AgentRuntime {
  return parseAgentRuntime(readProjectSetting(AGENT_RUNTIME_ENV, root));
}

/**
 * Choose the runtime for this init. Precedence: `--runtime` flag, then the
 * FORTYTWO_RUNTIME env, then the value saved in .env, then claude. With `ask`
 * (interactive) and no flag, the owner is asked with the resolved value as the
 * default: Enter keeps it, an invalid answer is re-asked up to 3 times and then
 * the default is kept. Invalid flag/env/saved values throw. Pure: `ask` is injected.
 */
export async function resolveAgentRuntime(opts: {
  flag?: string;
  env?: string;
  saved?: string;
  ask?: (prompt: string) => Promise<string>;
}): Promise<AgentRuntime> {
  if (opts.flag !== undefined) return parseAgentRuntime(opts.flag);
  const current = opts.env?.trim() ? parseAgentRuntime(opts.env) : parseAgentRuntime(opts.saved);
  if (!opts.ask) return current;
  let prompt = `Agent runtime: claude or codex [${current}]: `;
  for (let attempt = 0; attempt < 3; attempt++) {
    const answer = (await opts.ask(prompt)).trim();
    if (!answer) return current;
    try {
      return parseAgentRuntime(answer);
    } catch {
      prompt = `  "${answer}" is not a runtime. Agent runtime: claude or codex [${current}]: `;
    }
  }
  return current;
}
