#!/usr/bin/env node
// @justfortytwo/installer — the all-in-one installer + lifecycle CLI.
//
// Exposed as two bins (same entry):
//   create-fortytwo   — the install-time alias (`npm create fortytwo` / `npx
//                       create-fortytwo`); with no verb it implies `init`.
//   fortytwo          — the post-install lifecycle alias for everyday verbs.
//
// This is the operator's single surface over BOTH halves of the system:
//   - the npm ENGINE (@justfortytwo/memory, /gate, /telegram, /scheduler, embedder), and
//   - the scaffolded PERSONA (CLAUDE.md + context/*, rendered from
//     @justfortytwo/persona templates against .fortytwo/identity.json).
//
// init/doctor/unbind are wired against the local engine siblings; update/rollback
// (npm-registry installs) and forget (a memory deletion API) report clearly that
// they await publish / an upstream API rather than failing opaquely.

import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { runInit } from './commands/init.js';
import { runPair } from './commands/pair.js';
import { runDoctor } from './commands/doctor.js';
import { runUpdate } from './commands/update.js';
import { runRollback } from './commands/rollback.js';
import { runEnrich } from './commands/enrich.js';
import { runOnboard } from './commands/onboard.js';
import { runForget } from './commands/forget.js';
import { runUnbind } from './commands/unbind.js';
import { runStart } from './commands/start.js';
import { runStop } from './commands/stop.js';
import { runStatus } from './commands/status.js';
import { runSchedules } from './commands/schedules.js';
import { runGate } from './commands/gate.js';
import { runRuntime } from './commands/runtime.js';
import { readSelfVersion } from './engine.js';

export type Verb =
  | 'init'
  | 'pair'
  | 'doctor'
  | 'update'
  | 'rollback'
  | 'enrich'
  | 'onboard'
  | 'forget'
  | 'unbind'
  | 'start'
  | 'stop'
  | 'status'
  | 'schedules'
  | 'gate'
  | 'runtime';

const USAGE = `fortytwo — install + lifecycle CLI for fortytwo

Usage:
  create-fortytwo [init] [options]   first-run install + scaffold (init implied)
  fortytwo <verb> [options]

Verbs:
  init        Capture identity, write .env + .fortytwo/identity.json, render
              persona, provision (embedder check/pull at OLLAMA_BASE_URL + db migrate).
  start       Run fortytwo in the foreground (Telegram bridge + scheduler), loading
              .env; Ctrl+C or SIGTERM stops it. Use it as the container/service command.
  status      Show whether fortytwo and its services are running (exit 3 if not).
  stop        Stop the \`fortytwo start\` running for this project.
  pair        Issue a one-time /login pairing code for Telegram (needs \`fortytwo start\`).
  schedules   Show or change which built-in schedules run (daily briefing, sweep,
              learn-review). --list to only show; --set all|none|<job,job>;
              --timezone <IANA name> for the clock their times are on.
  gate        Show or change the optional safety gate: \`gate on\` holds outward and
              destructive actions for your approval, \`gate off\` removes it. Off by default.
  runtime     Show or change the agent runtime (claude or codex).
  doctor      Health-check the engine: memory MCP contract, gate, db migrations,
              embedder model, and installed versions vs fortytwo.compat.
  update      Resolve latest-in-range, install, run doctor, report. Points to
              rollback on failure.
  rollback    Restore the prior version set recorded in .fortytwo/state.json.
  enrich      List the persona fields still empty, by topic, and re-render (a file you
              moved aside under context/ is written again). Fill them by asking the
              assistant "help me fill in my profile". --answers <file.json> saves values.
  onboard     Review the owner profile drafted by the assistant's onboarding
              interview, confirm what to save (persona summary + memory facts).
  forget      Redact/remove specific memories from the memory MCP store.
  unbind      Revoke a channel binding (un-pair a chat / drop the allowlist entry).

Run "fortytwo <verb> --help" for verb-specific options; "fortytwo --version" prints
the version of the CLI this project runs.
`;

/**
 * Decide the verb. `create-fortytwo` with no verb means `init`; `fortytwo` with
 * no verb prints usage. The invoked-as name comes from argv[1]'s basename.
 */
export function resolveVerb(argv: string[], invokedAs: string): Verb | 'help' | 'version' | null {
  const first = argv[0];
  if (first === '--version' || first === '-v' || first === 'version') return 'version';
  const verbs: Verb[] = ['init', 'start', 'stop', 'status', 'pair', 'doctor', 'update', 'rollback', 'enrich', 'onboard', 'forget', 'unbind', 'schedules', 'gate', 'runtime'];
  if (first && (verbs as string[]).includes(first)) return first as Verb;
  if (!first || first === '--help' || first === '-h' || first === 'help') {
    // `create-fortytwo` with no verb implies init; otherwise show help.
    return invokedAs.startsWith('create-') && !first ? 'init' : 'help';
  }
  return null; // unknown verb
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const invokedAs = (process.argv[1] ?? '').split('/').pop() ?? 'fortytwo';
  const verb = resolveVerb(argv, invokedAs);
  const rest = argv.slice(verb && verb !== 'help' && verb !== 'version' && argv[0] === verb ? 1 : 0);

  switch (verb) {
    case 'init':     return runInit(rest);
    case 'pair':     return runPair(rest);
    case 'doctor':   return runDoctor(rest);
    case 'update':   return runUpdate(rest);
    case 'rollback': return runRollback(rest);
    case 'enrich':   return runEnrich(rest);
    case 'onboard':  return runOnboard(rest);
    case 'forget':   return runForget(rest);
    case 'unbind':   return runUnbind(rest);
    case 'start':    return runStart(rest);
    case 'stop':     return runStop(rest);
    case 'status':   return runStatus(rest);
    case 'schedules': return runSchedules(rest);
    case 'gate':     return runGate(rest);
    case 'runtime':  return runRuntime(rest);
    case 'help':
      process.stdout.write(USAGE);
      return 0;
    case 'version':
      process.stdout.write(`${readSelfVersion() ?? 'unknown'}\n`);
      return 0;
    default:
      process.stderr.write(`Unknown command: ${argv[0]}\n\n${USAGE}`);
      return 2;
  }
}

// Run only when invoked as a bin — never when imported (e.g. by tests). Compare
// realpaths so the npm bin SYMLINK (node_modules/.bin/create-fortytwo -> dist/
// index.js) still matches this module's real path.
function invokedAsBin(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try { return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}
if (invokedAsBin()) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`fortytwo: ${err?.stack ?? err}\n`);
      process.exit(1);
    });
}
