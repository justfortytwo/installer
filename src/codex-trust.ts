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
// trusted. Only the gate's own hook is ever trusted here, never another hook.

import { realpathSync } from 'node:fs';
import {
  backupUserConfig, codexUserConfigPath, listHooks, readEffectiveConfig, withCodex, writeConfigValue,
  type CodexDeps, type CodexHook, type CodexSession,
} from './codex-app-server.js';

export interface TrustReport {
  /** Codex trusts the project (already, or after this call). */
  projectTrusted: boolean;
  /** This call wrote the project trust entry. */
  wroteProject: boolean;
  /** Keys of the gate hooks this call wrote a trust entry for. */
  hooksTrusted: string[];
  /** Keys of the gate hooks Codex lists as trusted and enabled after this call (empty: no gate hook listed). */
  hooksListed: string[];
  /** Backup of the user config made before the first write; null when nothing was written or there was no file. */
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

/** The gate's Codex hook: its script plus the Codex flag (see gate.ts codexHookCommand). */
export function isGateHook(h: { command: string }): boolean {
  return h.command.includes('gate-hook.js') && h.command.includes('--runtime codex');
}

function projectTrustLevel(config: Record<string, unknown>, realRoot: string): unknown {
  const projects = config['projects'];
  if (!projects || typeof projects !== 'object' || Array.isArray(projects)) return undefined;
  const entry = (projects as Record<string, unknown>)[realRoot];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  return (entry as Record<string, unknown>)['trust_level'];
}

/** Lists the gate hooks; throws on listing errors or a disabled gate hook. */
async function listGateHooks(s: CodexSession, root: string, report: TrustReport): Promise<CodexHook[]> {
  const { hooks, errors } = await listHooks(s, root);
  if (errors.length > 0) throw new CodexTrustError(`Codex cannot read the project hooks (${errors.join('; ')})`, report);
  const gate = hooks.filter(isGateHook);
  const disabled = gate.filter((h) => !h.enabled);
  if (disabled.length > 0) {
    throw new CodexTrustError(`Codex lists the gate hook as disabled (${disabled.map((h) => h.key).join(', ')})`, report);
  }
  return gate;
}

/** Trusts the project, then every gate hook that is untrusted or modified; re-lists and throws if one is still not trusted. */
export function trustCodexProject(root: string, deps: CodexDeps = {}): Promise<TrustReport> {
  const env = deps.env ?? process.env;
  const realRoot = realpathSync(root);
  const report: TrustReport = {
    projectTrusted: false, wroteProject: false, hooksTrusted: [], hooksListed: [], backup: null,
    userConfig: codexUserConfigPath(env),
  };
  let backedUp = false;
  const beforeWrite = (): void => {
    if (backedUp) return;
    report.backup = backupUserConfig(env);
    backedUp = true;
  };

  return withCodex(realRoot, async (s) => {
    const config = await readEffectiveConfig(s, realRoot);
    if (projectTrustLevel(config, realRoot) !== 'trusted') {
      beforeWrite();
      await writeConfigValue(s, `projects.${JSON.stringify(realRoot)}.trust_level`, 'trusted');
      report.wroteProject = true;
    }
    report.projectTrusted = true;

    for (const hook of await listGateHooks(s, realRoot, report)) {
      if (hook.trustStatus === 'trusted') continue;
      beforeWrite();
      await writeConfigValue(s, `hooks.state.${JSON.stringify(hook.key)}.trusted_hash`, hook.currentHash);
      report.hooksTrusted.push(hook.key);
    }

    const after = await listGateHooks(s, realRoot, report);
    const untrusted = after.filter((h) => h.trustStatus !== 'trusted');
    if (untrusted.length > 0) {
      throw new CodexTrustError(
        `Codex still does not trust the gate hook (${untrusted.map((h) => `${h.key}: ${h.trustStatus}`).join(', ')})`,
        report,
      );
    }
    report.hooksListed = after.map((h) => h.key);
    return report;
  }, deps);
}
