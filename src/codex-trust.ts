// codex-trust — make Codex trust this project and its safety-gate hook.
//
// Codex silently SKIPS a project hook unless the project is trusted and the
// hook's current definition is trusted (a changed command counts as untrusted
// again). A skipped gate hook means the gate is off without any warning, so
// after wiring the hook `fortytwo gate on` calls trustCodexProject, which
// writes both trust entries through Codex's own API (`codex app-server`) and
// then re-lists the hooks to prove they took. The installer never edits
// ~/.codex/config.toml itself; it backs the file up once before the first write.
//
// Order matters: `hooks/list` shows a project's hooks only once the project is
// trusted. Only the gate's own hook is ever trusted here, by exact identity:
// the command fortytwo wrote, on PreToolUse, from this project's
// .codex/hooks.json. Any other hook in that file that names the gate (a decoy
// in another event, another command) is never trusted and fails the call,
// because trusting it would run something the owner did not ask for. Hooks
// from other config layers (user, managed) are the owner's: never trusted
// here, and not a failure either.

import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  backupUserConfig, codexUserConfigPath, listHooks, readEffectiveConfig, withCodex, writeConfigValue,
  type CodexDeps, type CodexHook, type CodexSession,
} from './codex-app-server.js';
import { CODEX_HOOKS_FILE } from './gate.js';

export interface TrustReport {
  /** Codex trusts the project (already, or after this call). */
  projectTrusted: boolean;
  /** This call wrote the project trust entry. */
  wroteProject: boolean;
  /** Keys of the gate hooks this call wrote a trust entry for. */
  hooksTrusted: string[];
  /** Key of the gate hook Codex lists as trusted and enabled after this call (empty when no hook was expected). */
  hooksListed: string[];
  /** Backup of the user config made by this call; null when none was made (no write, no file, or an earlier backup exists). */
  backup: string | null;
  /** Codex's user config file, where the trust entries live. */
  userConfig: string;
}

/** The trust step failed after (possibly) writing something; `report` says what was written. */
export class CodexTrustError extends Error {
  readonly report: TrustReport;
  constructor(message: string, report: TrustReport) {
    super(message);
    this.name = 'CodexTrustError';
    this.report = report;
  }
}

/** Any hook that names the gate's hook script; only the exact expected one is ever trusted. */
export function looksLikeGateHook(h: { command: string }): boolean {
  return h.command.includes('gate-hook');
}

const isPreToolUse = (eventName: string): boolean => eventName.replace(/[_-]/g, '').toLowerCase() === 'pretooluse';

function realOrSelf(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

function projectTrustLevel(config: Record<string, unknown>, realRoot: string): unknown {
  const projects = config['projects'];
  if (!projects || typeof projects !== 'object' || Array.isArray(projects)) return undefined;
  const entry = (projects as Record<string, unknown>)[realRoot];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  return (entry as Record<string, unknown>)['trust_level'];
}

/**
 * Lists the hooks and returns the one gate hook (exact identity). Throws on
 * listing errors, on any other gate-looking hook, when the gate hook is not
 * listed exactly once, or when it is disabled.
 */
async function listGateHook(
  s: CodexSession, realRoot: string, command: string, report: TrustReport,
): Promise<CodexHook> {
  const { hooks, errors } = await listHooks(s, realRoot);
  if (errors.length > 0) throw new CodexTrustError(`Codex cannot read the project hooks (${errors.join('; ')})`, report);
  const hooksPath = realOrSelf(join(realRoot, CODEX_HOOKS_FILE));
  const fromProject = (h: CodexHook): boolean => realOrSelf(h.sourcePath) === hooksPath;
  const isOurs = (h: CodexHook): boolean => h.command === command && isPreToolUse(h.eventName) && fromProject(h);
  // Look-alikes in other layers (user, managed) are the owner's: never trusted here, never a failure.
  const decoys = hooks.filter((h) => fromProject(h) && !isOurs(h) && looksLikeGateHook(h));
  if (decoys.length > 0) {
    throw new CodexTrustError(
      `another hook in ${CODEX_HOOKS_FILE} looks like the gate but is not the one Fortytwo wrote (${decoys.map((h) => h.key).join(', ')}); remove it, it was not trusted`,
      report,
    );
  }
  const ours = hooks.filter(isOurs);
  if (ours.length === 0) throw new CodexTrustError(`Codex does not list the gate hook from ${CODEX_HOOKS_FILE}`, report);
  if (ours.length > 1) throw new CodexTrustError(`Codex lists the gate hook more than once (${ours.map((h) => h.key).join(', ')})`, report);
  const hook = ours[0]!;
  if (!hook.enabled) throw new CodexTrustError(`Codex lists the gate hook as disabled (${hook.key})`, report);
  return hook;
}

export interface TrustOptions {
  /**
   * Default false (fail closed): a project Codex does not already trust stays
   * untrusted (no write, no backup; hooks cannot be listed then), so no run
   * re-grants trust the owner removed unless its caller opts in with true
   * (e.g. `fortytwo gate on`). A trusted project still gets its gate hook
   * (re)trusted either way.
   */
  writeProjectTrust?: boolean;
}

/**
 * Trusts the project (only with `opts.writeProjectTrust`), then the gate hook whose command is exactly
 * `expected.command` (gate.ts expectedCodexGateHook) when it is untrusted or
 * modified; re-lists and throws unless that hook is trusted and enabled.
 * `expected` null (gate not wired): project trust only, no hook is trusted.
 */
export function trustCodexProject(
  root: string,
  expected: { command: string } | null,
  deps: CodexDeps = {},
  opts: TrustOptions = {},
): Promise<TrustReport> {
  const writeProjectTrust = opts.writeProjectTrust ?? false;
  const env = deps.env ?? process.env;
  const realRoot = realpathSync(root);
  const report: TrustReport = {
    projectTrusted: false, wroteProject: false, hooksTrusted: [], hooksListed: [], backup: null,
    userConfig: codexUserConfigPath(env),
  };
  let backedUp = false;
  const beforeWrite = (): void => {
    if (backedUp) return;
    backedUp = true;
    // backupUserConfig returns an older backup when one exists; report only one made now.
    const dir = dirname(report.userConfig);
    const before = new Set(existsSync(dir) ? readdirSync(dir) : []);
    const made = backupUserConfig(env);
    report.backup = made !== null && !before.has(basename(made)) ? made : null;
  };

  return withCodex(realRoot, async (s) => {
    const config = await readEffectiveConfig(s, realRoot);
    if (projectTrustLevel(config, realRoot) !== 'trusted') {
      if (!writeProjectTrust) return report;
      beforeWrite();
      await writeConfigValue(s, `projects.${JSON.stringify(realRoot)}.trust_level`, 'trusted');
      report.wroteProject = true;
    }
    report.projectTrusted = true;
    if (expected === null) return report;

    const hook = await listGateHook(s, realRoot, expected.command, report);
    if (hook.trustStatus !== 'trusted') {
      beforeWrite();
      await writeConfigValue(s, `hooks.state.${JSON.stringify(hook.key)}.trusted_hash`, hook.currentHash);
      report.hooksTrusted.push(hook.key);
    }

    const after = await listGateHook(s, realRoot, expected.command, report);
    if (after.trustStatus !== 'trusted') {
      throw new CodexTrustError(`Codex still does not trust the gate hook (${after.key}: ${after.trustStatus})`, report);
    }
    report.hooksListed = [after.key];
    return report;
  }, deps);
}
