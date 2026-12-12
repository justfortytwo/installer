// runtime — show or change which agent runtime this install drives.
//
//   fortytwo runtime          show the current runtime
//   fortytwo runtime codex    save FORTYTWO_RUNTIME=codex in .env, then apply it
//   fortytwo runtime claude   the same for Claude Code
//
// `apply` is where a switch does its work (it also runs when the value is
// unchanged, so it can repair): it refreshes the boot file and the skills for
// the chosen runtime from the saved identity, then writes the Codex config
// surface (../surface.ts). Switching back to claude writes nothing Codex-specific
// and leaves .codex/ and Codex's trust entries where they are. A safety gate
// that is on for the runtime being left is switched on for the new one
// (../gate-carry.ts). A switch is refused while `fortytwo start` is running.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_RUNTIME_ENV, parseAgentRuntime, type AgentRuntime } from '../agent.js';
import { readEnvValue } from '../env.js';
import { DEFAULT_DB_PATH, mergeEnvContent, readProjectSetting } from './init.js';
import { ONEIROS_OFF_LINE } from './update.js';
import { reconcileOneiros, removeOneiros, restoreOneirosCheckpoint } from '../oneiros.js';
import { loadPersonaManifest, renderPersona } from '../render.js';
import { reconcileSkills, skillsReport } from '../skills.js';
import { readIdentity } from '../state.js';
import { applyRuntimeSurface } from '../surface.js';
import { finishGateCarry, startGateCarry } from '../gate-carry.js';
import { codexNothingToStart, codexStartsNothing, liveRuntime } from '../runtime.js';

const USAGE = `fortytwo runtime [claude|codex]

Show or change the agent runtime Fortytwo drives.

  (no argument)  Show the current runtime.
  claude         Use Claude Code.
  codex          Use OpenAI Codex CLI.

Saved as ${AGENT_RUNTIME_ENV} in .env. Stop Fortytwo (\`fortytwo stop\`) before changing it.
`;

export interface RuntimeDeps {
  /** FORTYTWO_RUNTIME as set in the shell, unvalidated. It overrides .env for commands run there. */
  shell: () => string | undefined;
  /** FORTYTWO_RUNTIME saved in the project's .env, unvalidated. */
  saved: () => string | undefined;
  /** True while `fortytwo start` runs for this project (liveRuntime). */
  running: () => boolean;
  /** True when `fortytwo start` on runtime `r` would run no service here (only asked for codex). */
  startsNothing: (r: AgentRuntime) => boolean;
  save: (r: AgentRuntime) => void;
  /** `from` is the runtime saved before this command (undefined when it could not be read). */
  apply: (r: AgentRuntime, from: AgentRuntime | undefined) => Promise<{ lines: string[]; ok: boolean }>;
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
  const shell = deps.shell()?.trim() || undefined;

  if (arg === undefined) {
    let effective: AgentRuntime;
    let saved: AgentRuntime;
    try {
      effective = parseAgentRuntime(shell ?? deps.saved());
      saved = shell ? parseAgentRuntime(deps.saved()) : effective;
    } catch (e) {
      deps.err(`runtime: ${(e as Error).message}\n`);
      return 2;
    }
    deps.out(`Runtime: ${effective}${effective !== saved ? ` (from the shell; .env says ${saved})` : ''}\n`);
    return 0;
  }

  // The running services keep the old runtime until restarted: refuse before writing anything.
  if (deps.running()) {
    deps.err(`! Fortytwo is running: stop it first (\`fortytwo stop\`), then run \`fortytwo runtime ${arg}\`\n`);
    return 1;
  }

  // "Changed" is measured against .env; a value that cannot be read counts as changed.
  let before: AgentRuntime | undefined;
  try { before = parseAgentRuntime(deps.saved()); } catch { before = undefined; }
  try {
    deps.save(arg);
  } catch (e) {
    deps.err(`runtime: ${(e as Error).message}. Nothing was changed.\n`);
    return 1;
  }
  const result = await deps.apply(arg, before);
  for (const line of result.lines) deps.out(`${line}\n`);
  if (!result.ok) return 1;
  deps.out(before !== arg ? `✓ runtime set to ${arg}\n` : `Runtime is already ${arg}.\n`);
  if (before !== arg) {
    deps.out(arg === 'codex' && deps.startsNothing(arg)
      ? `Open Codex in this folder. ${codexNothingToStart()}\n`
      : 'Restart Fortytwo to apply.\n');
  }
  if (shell && shell !== arg) {
    deps.out(`! ${AGENT_RUNTIME_ENV}=${shell} is set in this shell and overrides .env; unset it or commands run here keep using ${shell}.\n`);
  }
  return 0;
}

/** Oneiros follows the runtime: off on Codex (job cancelled, checkpoint moved aside), back on for Claude when it was switched off before. */
async function switchOneiros(root: string, runtime: AgentRuntime): Promise<string[]> {
  const dbPath = readProjectSetting('DB_PATH', root) ?? DEFAULT_DB_PATH;
  if (runtime === 'codex') {
    const off = await removeOneiros(root, dbPath);
    return [...(off.changed ? [ONEIROS_OFF_LINE] : []), ...off.problems.map((p) => `! ${p}`)];
  }
  const back = restoreOneirosCheckpoint(root);
  const lines = back.problems.map((p) => `! ${p}`);
  if (back.restored) {
    try {
      await reconcileOneiros(root, dbPath);
    } catch (e) {
      lines.push(`! could not register Oneiros again: ${(e as Error).message}`);
    }
  }
  return lines;
}

/**
 * Bring the files that depend on the runtime in line with `runtime`: the boot
 * file (CLAUDE.md or AGENTS.md) re-rendered from the saved identity, the shipped
 * skills, and, once .mcp.json exists, the Codex config surface. Context files
 * are not touched. When the other runtime has the safety gate switched on and
 * `runtime` does not, the gate is switched on for `runtime` too
 * (../gate-carry.ts), also on a re-run with the same runtime (a retry); if that
 * fails the result is not ok. `from` undefined (unreadable saved value) skips it.
 */
export async function applyRuntime(
  root: string,
  runtime: AgentRuntime,
  from?: AgentRuntime,
): Promise<{ lines: string[]; ok: boolean }> {
  const lines: string[] = [];
  let ok = true;
  // Before the surface step, so on Codex the new hook is trusted there. Measured
  // against the other runtime even when the runtime is unchanged, so a run after
  // a failed carry-over tries again.
  const carry = from === undefined ? null : startGateCarry(root, runtime === 'codex' ? 'claude' : 'codex', runtime);
  const identity = readIdentity(root);
  if (!identity) {
    lines.push('! no saved identity: run `fortytwo init` first');
    ok = false;
  } else {
    try {
      const manifest = loadPersonaManifest(undefined, root);
      const boot = manifest.files.filter((f) => f.output === 'CLAUDE.md');
      const render = renderPersona(identity, { root, runtime, files: boot, templatesDir: manifest.templatesDir });
      for (const f of render.written) lines.push(`✓ wrote ${f}`);
      for (const f of render.foreign) {
        lines.push(`! left ${f} alone (not written by Fortytwo): Codex will not load the Fortytwo boot file. Move it aside and run \`fortytwo runtime codex\`.`);
        ok = false;
      }
    } catch (e) {
      lines.push(`! could not write the boot file: ${(e as Error).message}`);
      ok = false;
    }
  }
  try {
    lines.push(...skillsReport(reconcileSkills(root, undefined, runtime), runtime));
  } catch (e) {
    lines.push(`! could not install skills: ${(e as Error).message}`);
    ok = false;
  }
  lines.push(...await switchOneiros(root, runtime));
  let gateProblem: string | null = null;
  if (existsSync(join(root, '.mcp.json'))) {
    const surface = await applyRuntimeSurface(root, runtime, undefined, { writeProjectTrust: true });
    lines.push(...surface.lines);
    if (!surface.ok) ok = false;
    gateProblem = surface.gateProblem ?? null;
  } else if (runtime === 'codex') {
    lines.push('! no .mcp.json: the Codex config was not written. Run `fortytwo init`.');
    ok = false;
    gateProblem = 'Codex was not asked to trust the gate hook (no .mcp.json)';
  }
  if (carry) {
    const done = finishGateCarry(carry, gateProblem);
    lines.push(done.line);
    if (!done.ok) ok = false;
  }
  return { lines, ok };
}

export async function runRuntime(argv: string[]): Promise<number> {
  const root = process.cwd();
  const envPath = join(root, '.env');
  return performRuntime({
    shell: () => process.env[AGENT_RUNTIME_ENV],
    running: () => liveRuntime(root) !== null,
    startsNothing: (r) => r === 'codex' && codexStartsNothing(root),
    saved: () => (existsSync(envPath) ? readEnvValue(readFileSync(envPath, 'utf8'), AGENT_RUNTIME_ENV) : undefined),
    save: (r) => {
      const existing = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
      writeFileSync(envPath, mergeEnvContent(existing, { [AGENT_RUNTIME_ENV]: r }), 'utf8');
    },
    apply: (r, from) => applyRuntime(root, r, from),
    out: (s) => { process.stdout.write(s); },
    err: (s) => { process.stderr.write(s); },
  }, argv);
}
