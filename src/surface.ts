// surface — write the Codex-specific config surface of a project.
//
// On Codex, `init`, `update` and `fortytwo runtime codex` all need the same
// extra work beyond the persona and skills: the fortytwo MCP block in
// .codex/config.toml, a refreshed gate hook command (when the gate is on), and
// Codex's own trust for the project and that hook (Codex silently skips what it
// does not trust, so a failure here means no fortytwo tools and no gate).
// On Claude this is a no-op. The function never throws: every failure becomes a
// `!` line and `ok: false`, and the later steps still run (project trust does
// not depend on the config block).

import type { AgentRuntime } from './agent.js';
import { syncCodexConfig, CODEX_CONFIG_FILE } from './codex-config.js';
import { trustCodexProject, type TrustReport } from './codex-trust.js';
import { enableGate, gateState, type GateChange } from './gate.js';

export interface SurfaceDeps {
  syncConfig(root: string): { changed: boolean };
  trust(root: string): Promise<TrustReport>;
  /** True when the gate hook is wired for Codex. */
  gateWired(root: string): boolean;
  /** Rewrite the gate hook command (refreshes a stale one). */
  rewireGate(root: string): GateChange;
}

export function defaultSurfaceDeps(): SurfaceDeps {
  return {
    syncConfig: syncCodexConfig,
    trust: (root) => trustCodexProject(root),
    gateWired: (root) => gateState(root, 'codex').hook !== null,
    rewireGate: (root) => enableGate(root, 'codex'),
  };
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Report lines (✓ / !) and whether the project is usable on this runtime. */
export async function applyRuntimeSurface(
  root: string,
  runtime: AgentRuntime,
  deps: SurfaceDeps = defaultSurfaceDeps(),
): Promise<{ lines: string[]; ok: boolean }> {
  if (runtime !== 'codex') return { lines: [], ok: true };
  const lines: string[] = [];
  let ok = true;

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
    if (gateWired) deps.rewireGate(root);
  } catch (e) {
    ok = false;
    lines.push(`! could not refresh the gate hook: ${message(e)}`);
  }

  try {
    const report = await deps.trust(root);
    if (gateWired && report.hooksListed.length === 0) {
      ok = false;
      lines.push('! the gate hook is written but Codex does not trust it, so the gate is OFF. Run `fortytwo gate on`.');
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
  }
  return { lines, ok };
}
