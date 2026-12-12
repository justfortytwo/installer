// surface — write the Codex-specific config surface of a project.
//
// On Codex, `init`, `update` and `fortytwo runtime codex` all need the same
// extra work beyond the persona and skills: the fortytwo MCP block in
// .codex/config.toml, a refreshed gate hook command (when the gate is on), and
// Codex's own trust for the project and that hook (Codex silently skips what it
// does not trust, so a failure here means no fortytwo tools and no gate).
// On Claude this is a no-op. The function never throws: every failure becomes a
// `!` line and `ok: false`, and the later steps still run (project trust does
// not depend on the config block). `update` runs it with writeProjectTrust off:
// an unattended run must not re-grant trust the owner removed.

import type { AgentRuntime } from './agent.js';
import { syncCodexConfig, CODEX_CONFIG_FILE } from './codex-config.js';
import { trustCodexProject, type TrustReport } from './codex-trust.js';
import { CODEX_HOOKS_FILE, enableGate, expectedCodexGateHook, gateState, type GateChange } from './gate.js';

export interface SurfaceOptions {
  /** Default false: Codex project trust is only granted when a caller opts in (init and `fortytwo runtime codex` do; `update` never does). */
  writeProjectTrust?: boolean;
}

export interface SurfaceDeps {
  syncConfig(root: string): { changed: boolean };
  trust(root: string, opts?: SurfaceOptions): Promise<TrustReport>;
  /** True when the gate hook is wired for Codex; throws when .codex/hooks.json cannot be read. */
  gateWired(root: string): boolean;
  /** Rewrite the gate hook command (refreshes a stale one). */
  rewireGate(root: string): GateChange;
}

export function defaultSurfaceDeps(): SurfaceDeps {
  return {
    syncConfig: syncCodexConfig,
    trust: (root, opts) => trustCodexProject(root, expectedCodexGateHook(root), {}, opts),
    gateWired: (root) => {
      const state = gateState(root, 'codex');
      if (state.error) throw new Error(state.error);
      return state.hook !== null;
    },
    rewireGate: (root) => enableGate(root, 'codex'),
  };
}

const GATE_OFF = '! the gate hook is written but Codex does not trust it, so the gate is OFF. Run `fortytwo gate on`.';

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export interface SurfaceResult {
  lines: string[];
  ok: boolean;
  /** Set when the gate is wired (or cannot be checked) but is OFF on Codex after this run: why. */
  gateProblem?: string;
}

/** Report lines (✓ / !) and whether the project is usable on this runtime. */
export async function applyRuntimeSurface(
  root: string,
  runtime: AgentRuntime,
  deps: SurfaceDeps = defaultSurfaceDeps(),
  opts: SurfaceOptions = {},
): Promise<SurfaceResult> {
  if (runtime !== 'codex') return { lines: [], ok: true };
  const lines: string[] = [];
  let ok = true;
  let gateProblem: string | undefined;

  try {
    const { changed } = deps.syncConfig(root);
    lines.push(changed
      ? `✓ wrote ${CODEX_CONFIG_FILE} (fortytwo MCP servers)`
      : `✓ ${CODEX_CONFIG_FILE} is up to date (fortytwo MCP servers)`);
  } catch (e) {
    ok = false;
    const m = message(e);
    lines.push(m.includes('outside the managed block')
      ? `! ${CODEX_CONFIG_FILE} already defines a fortytwo MCP server outside the managed block; remove it and run \`fortytwo runtime codex\``
      : `! could not write ${CODEX_CONFIG_FILE}: ${m}`);
  }

  let gateWired = false;
  try {
    gateWired = deps.gateWired(root);
  } catch (e) {
    ok = false;
    gateProblem = `${CODEX_HOOKS_FILE} cannot be read`;
    lines.push(`! the gate is OFF or cannot be checked: ${message(e)}`);
  }
  if (gateWired) {
    try {
      deps.rewireGate(root);
    } catch (e) {
      ok = false;
      gateProblem = `the gate hook could not be refreshed (${message(e)})`;
      lines.push(`! could not refresh the gate hook: ${message(e)}`);
    }
  }

  try {
    const report = await deps.trust(root, { writeProjectTrust: opts.writeProjectTrust ?? false });
    if (!report.projectTrusted) {
      ok = false;
      lines.push('! Codex does not trust this project, so it ignores the Fortytwo config and hooks here. Run `fortytwo runtime codex`.');
      if (gateWired) {
        lines.push(GATE_OFF);
        gateProblem ??= 'Codex does not trust this project';
      }
    } else if (gateWired && report.hooksListed.length === 0) {
      ok = false;
      lines.push(GATE_OFF);
      gateProblem ??= 'Codex does not trust the gate hook';
    } else {
      const what = gateWired ? 'this project and the gate hook' : 'this project';
      const wrote = report.wroteProject || report.hooksTrusted.length > 0;
      lines.push(wrote
        ? `✓ Codex trusts ${what} (${report.userConfig}; backup: ${report.backup ?? 'none'})`
        : `✓ Codex already trusts ${what} (${report.userConfig})`);
    }
  } catch (e) {
    ok = false;
    lines.push(`! Codex does not trust this project yet: ${message(e)}. Until it does, Codex loads no fortytwo tools and no gate. Install or log in to Codex, then run \`fortytwo runtime codex\`.`);
    if (gateWired) {
      lines.push(GATE_OFF);
      gateProblem ??= 'Codex could not be asked to trust the gate hook';
    }
  }
  return gateProblem === undefined ? { lines, ok } : { lines, ok, gateProblem };
}
