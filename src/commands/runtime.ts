// runtime — show or change which agent runtime this install drives.
//
//   fortytwo runtime          show the current runtime
//   fortytwo runtime codex    save FORTYTWO_RUNTIME=codex in .env, then apply it
//   fortytwo runtime claude   the same for Claude Code
//
// `apply` is where a switch does its work (it also runs when the value is
// unchanged, so it can repair). In this version it has nothing to do.
// The running assistant picks the change up after a restart.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_RUNTIME_ENV, parseAgentRuntime, readAgentRuntime, type AgentRuntime } from '../agent.js';
import { mergeEnvContent } from './init.js';

const USAGE = `fortytwo runtime [claude|codex]

Show or change the agent runtime Fortytwo drives.

  (no argument)  Show the current runtime.
  claude         Use Claude Code.
  codex          Use OpenAI Codex CLI.

Saved as ${AGENT_RUNTIME_ENV} in .env. Restart Fortytwo after changing it.
`;

export interface RuntimeDeps {
  current: () => AgentRuntime;
  save: (r: AgentRuntime) => void;
  apply: (r: AgentRuntime) => Promise<{ lines: string[]; ok: boolean }>;
  out: (s: string) => void;
  err: (s: string) => void;
}

export async function performRuntime(deps: RuntimeDeps, argv: string[]): Promise<number> {
  const [arg, ...extra] = argv;
  if (arg === '--help' || arg === '-h') { deps.out(USAGE); return 0; }
  if (extra.length > 0 || (arg !== undefined && arg !== 'claude' && arg !== 'codex')) {
    deps.err(`runtime: expected \`claude\` or \`codex\`, got \`${argv.join(' ')}\`.\n\n${USAGE}`);
    return 2;
  }
  if (arg === undefined) {
    deps.out(`Runtime: ${deps.current()}\n`);
    return 0;
  }

  const before = deps.current();
  const changed = before !== arg;
  try {
    deps.save(arg);
  } catch (e) {
    deps.err(`runtime: ${(e as Error).message}. Nothing was changed.\n`);
    return 1;
  }
  const result = await deps.apply(arg);
  for (const line of result.lines) deps.out(`${line}\n`);
  if (!result.ok) return 1;
  deps.out(changed ? `✓ runtime set to ${arg}\n` : `Runtime is already ${arg}.\n`);
  if (changed) deps.out('Restart Fortytwo to apply.\n');
  return 0;
}

export async function runRuntime(argv: string[]): Promise<number> {
  const root = process.cwd();
  return performRuntime({
    current: () => readAgentRuntime(root),
    save: (r) => {
      const path = join(root, '.env');
      const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
      writeFileSync(path, mergeEnvContent(existing, { [AGENT_RUNTIME_ENV]: parseAgentRuntime(r) }), 'utf8');
    },
    apply: async () => ({ lines: [], ok: true }),
    out: (s) => { process.stdout.write(s); },
    err: (s) => { process.stderr.write(s); },
  }, argv);
}
