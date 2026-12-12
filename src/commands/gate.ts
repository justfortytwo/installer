// gate — show or change whether the optional safety gate is on for this project.
//
//   fortytwo gate        show the state, change nothing
//   fortytwo gate on     hold outward and destructive actions for approval
//   fortytwo gate off    remove the hook, for both runtimes; the runtime's own permissions apply again
//
// See ../gate.ts for what "on" means. Claude Code reads hooks when a session
// starts, so a change reaches the running assistant only after a restart.
//
// On Codex the hook goes in .codex/hooks.json, and `on` also has Codex trust the
// project and the hook (../codex-trust.ts): Codex skips an untrusted hook
// without a word, so a failed trust step is reported as "the gate is OFF".
// The status view stays offline; `fortytwo doctor` checks the trust.

import { readAgentRuntime, type AgentRuntime } from '../agent.js';
import { trustCodexProject, type TrustReport } from '../codex-trust.js';
import {
  ALLOWLIST_FILE, CODEX_HOOKS_FILE, MANIFEST_FILE, SETTINGS_FILE,
  disableGate, enableGate, expectedCodexGateHook, gateState, type GateChange, type GateState,
} from '../gate.js';
import { liveRuntime } from '../runtime.js';
import { RUNTIME_LABEL } from '../gate-carry.js';

const usage = (hooksFile: string): string => `fortytwo gate [on|off]

Show or change the optional safety gate. It is off unless you turn it on.

  (no argument)  Show whether the gate is on.
  on             Hold outward and destructive actions until you approve them.
                 Adds the gate's hook to ${hooksFile} and, when missing,
                 ${MANIFEST_FILE} (which tools are held) and
                 ${ALLOWLIST_FILE} (Bash commands that run without asking).
  off            Remove the hook. The two policy files are kept.

With the gate on, \`fortytwo start\` lets paired Telegram chats approve or deny a
held action (set TELEGRAM_APPROVALS=0 to keep that off). Restart fortytwo after
changing the gate.
`;

export interface GateDeps {
  state: () => GateState;
  enable: () => GateChange;
  disable: () => GateChange;
  /** Remove the gate hook for the OTHER runtime too (a runtime switch carries the gate over); throws when its file cannot be read. Omitted = not touched. */
  disableOther?: () => GateChange;
  /** Whether `fortytwo start` is running for this project right now. */
  running: () => boolean;
  /** The project's agent runtime: where the hook lives and who must trust it. */
  runtime: AgentRuntime;
  /** Codex only: have Codex trust the project and the gate hook. */
  trust: () => Promise<TrustReport>;
  out: (s: string) => void;
  err: (s: string) => void;
}

function describe(state: GateState): string {
  if (state.error) return `Safety gate: unknown (${state.error}).\n`;
  if (state.hook === null) {
    return 'Safety gate: off. Claude Code\'s own permissions decide what runs.\nTurn it on with `fortytwo gate on`.\n';
  }
  const problems: string[] = [];
  if (!state.installed) problems.push('@justfortytwo/gate is not installed (run `fortytwo update`)');
  if (!state.manifest) problems.push(`${MANIFEST_FILE} is missing`);
  const lines = [
    'Safety gate: on. Outward and destructive actions wait for your approval.',
    `  hook       ${state.hook}`,
    `  held tools ${MANIFEST_FILE}${state.manifest ? '' : ' (missing)'}`,
    `  free Bash  ${ALLOWLIST_FILE}${state.allowlist ? '' : ' (missing: every Bash command is held)'}`,
  ];
  if (problems.length > 0) {
    lines.push(`! Every tool call is being refused: ${problems.join('; ')}. Run \`fortytwo gate on\` to repair, or \`fortytwo gate off\`.`);
  }
  return `${lines.join('\n')}\n`;
}

const patchNote = (): string =>
  `! ${MANIFEST_FILE} has no "apply_patch" line: every Codex file edit will wait for approval. Add \`"apply_patch" = "internal"\` next to Write/Edit to let workspace edits through.\n`;

function describeCodex(state: GateState): string {
  if (state.error) return `Safety gate: unknown (${state.error}).\n`;
  if (state.hook === null) {
    return 'Safety gate: off. Codex\'s own permissions decide what runs.\nTurn it on with `fortytwo gate on`.\n';
  }
  const problems: string[] = [];
  if (!state.installed) problems.push('@justfortytwo/gate is not installed (run `fortytwo update`)');
  if (!state.manifest) problems.push(`${MANIFEST_FILE} is missing`);
  const lines = [
    'Safety gate: on. Outward and destructive actions wait for your approval.',
    `  hook       ${state.hook}`,
    `  hook file  ${CODEX_HOOKS_FILE}`,
    `  held tools ${MANIFEST_FILE}${state.manifest ? '' : ' (missing)'}`,
    `  free Bash  ${ALLOWLIST_FILE}${state.allowlist ? '' : ' (missing: every Bash command is held)'}`,
  ];
  if (problems.length > 0) {
    lines.push(`! Every tool call is being refused: ${problems.join('; ')}. Run \`fortytwo gate on\` to repair, or \`fortytwo gate off\`.`);
  }
  if (state.stale) {
    lines.push('! The hook command is out of date (the project moved or the gate changed). Run `fortytwo gate on` to rewrite it.');
  }
  let text = `${lines.join('\n')}\n`;
  if (state.manifest && !state.patchTier) text += patchNote();
  return `${text}Whether Codex trusts the hook is checked by \`fortytwo doctor\`.\n`;
}

function restartNote(deps: GateDeps): string {
  const agent = deps.runtime === 'codex' ? 'Codex' : 'Claude Code';
  return deps.running()
    ? 'Fortytwo is running: restart it to apply (`fortytwo stop` then `fortytwo start`, or restart its container/service).\n'
    : `Restart Fortytwo to apply (${agent} reads hooks when a session starts).\n`;
}

const trustFailed = (reason: string): string =>
  `! the hook is written but Codex does not trust it yet, so the gate is OFF: ${reason}. Fix it and run \`fortytwo gate on\` again.\n`;

/** `gate on` for Codex: files first, then trust, then the usual notes. */
async function codexOn(deps: GateDeps, change: GateChange): Promise<number> {
  for (const file of change.created) deps.out(`✓ wrote ${file}\n`);
  if (change.changed) deps.out(`✓ safety gate on (hook ${change.replaced ? 'updated in' : 'added to'} ${CODEX_HOOKS_FILE})\n`);
  let report: TrustReport;
  try {
    report = await deps.trust();
  } catch (e) {
    // A failure can come after the project trust write: say what was written.
    const partial = (e as { report?: TrustReport }).report;
    if (partial?.wroteProject) {
      deps.err(`Codex now trusts this project (${partial.userConfig}; backup: ${partial.backup ?? 'none needed'})\n`);
    }
    deps.err(trustFailed((e as Error).message));
    return 1;
  }
  if (report.hooksListed.length === 0) {
    deps.err(trustFailed(`Codex does not list the gate hook in ${CODEX_HOOKS_FILE}`));
    return 1;
  }
  const wrote = report.wroteProject || report.hooksTrusted.length > 0;
  deps.out(wrote
    ? `✓ Codex trusts this project and the gate hook (${report.userConfig}; backup: ${report.backup ?? 'none needed'})\n`
    : `✓ Codex already trusts this project and the gate hook (${report.userConfig})\n`);
  if (!deps.state().patchTier) deps.out(patchNote());
  if (!change.changed) {
    deps.out('Safety gate is already on.\n');
    if (wrote) deps.out(restartNote(deps));
    return 0;
  }
  deps.out(`Held: everything not listed as safe in ${MANIFEST_FILE}, and any Bash command not in ${ALLOWLIST_FILE}.\n`);
  deps.out('Approve or deny from Telegram (buttons on the held action), or with `npx fortytwo-gate list` and `npx fortytwo-gate approve <id>`.\n');
  deps.out('It applies to every Codex session in this folder, including ones you open by hand.\n');
  deps.out(restartNote(deps));
  return 0;
}

export async function performGate(deps: GateDeps, argv: string[]): Promise<number> {
  const codex = deps.runtime === 'codex';
  const hooksFile = codex ? CODEX_HOOKS_FILE : SETTINGS_FILE;
  const [action, ...extra] = argv;
  if (action === '--help' || action === '-h') { deps.out(usage(hooksFile)); return 0; }
  if (extra.length > 0 || (action !== undefined && action !== 'on' && action !== 'off' && action !== 'status')) {
    deps.err(`gate: expected \`on\` or \`off\`, got \`${argv.join(' ')}\`.\n\n${usage(hooksFile)}`);
    return 2;
  }

  if (action === undefined || action === 'status') {
    const state = deps.state();
    deps.out(codex ? describeCodex(state) : describe(state));
    return state.error ? 1 : 0;
  }

  let change: GateChange;
  try {
    change = action === 'on' ? deps.enable() : deps.disable();
  } catch (e) {
    deps.err(`gate: ${(e as Error).message}. Nothing was changed.\n`);
    return 1;
  }

  if (action === 'on' && codex) return codexOn(deps, change);
  if (action === 'on') {
    for (const file of change.created) deps.out(`✓ wrote ${file}\n`);
    if (!change.changed) {
      deps.out('Safety gate is already on.\n');
      return 0;
    }
    deps.out(`✓ safety gate on (hook added to ${SETTINGS_FILE})\n`);
    deps.out(`Held: everything not listed as safe in ${MANIFEST_FILE}, and any Bash command not in ${ALLOWLIST_FILE}.\n`);
    deps.out('Approve or deny from Telegram (buttons on the held action), or with `npx fortytwo-gate list` and `npx fortytwo-gate approve <id>`.\n');
    deps.out('It applies to every Claude Code session in this folder, including ones you open by hand.\n');
  } else {
    // Off means off for both runtimes: a switch may have carried the hook over.
    const other = RUNTIME_LABEL[codex ? 'claude' : 'codex'];
    let otherChanged = false;
    let otherError: string | null = null;
    try {
      otherChanged = deps.disableOther?.().changed ?? false;
    } catch (e) {
      otherError = (e as Error).message;
    }
    if (change.changed) deps.out(`✓ safety gate off (hook removed from ${hooksFile}; policy files kept)\n`);
    if (otherChanged) deps.out(`✓ also removed the gate hook for ${other}\n`);
    if (otherError !== null) deps.err(`! could not remove the gate hook for ${other}: ${otherError}\n`);
    if (!change.changed && !otherChanged) {
      deps.out('Safety gate is already off.\n');
      return otherError === null ? 0 : 1;
    }
    deps.out(restartNote(deps));
    return otherError === null ? 0 : 1;
  }
  deps.out(restartNote(deps));
  return 0;
}

export async function runGate(argv: string[]): Promise<number> {
  const root = process.cwd();
  let runtime: AgentRuntime;
  try {
    runtime = readAgentRuntime(root);
  } catch (e) {
    process.stderr.write(`gate: ${(e as Error).message}.\n`);
    return 2;
  }
  return performGate({
    state: () => gateState(root, runtime),
    enable: () => enableGate(root, runtime),
    disable: () => disableGate(root, runtime),
    disableOther: () => disableGate(root, runtime === 'codex' ? 'claude' : 'codex'),
    running: () => liveRuntime(root) !== null,
    runtime,
    // `gate on` is the owner asking: it may trust the project itself.
    trust: () => trustCodexProject(root, expectedCodexGateHook(root), {}, { writeProjectTrust: true }),
    out: (s) => { process.stdout.write(s); },
    err: (s) => { process.stderr.write(s); },
  }, argv);
}
