// codex-probe — a READ-ONLY look at how Codex sees this project, for `doctor`.
//
// Codex silently ignores project config and hooks it does not trust, so a Codex
// install can look healthy while its safety gate is off. This probe asks Codex
// itself (one `app-server` session for config + hooks, plus two short spawns of
// the same binary for `--version` and `login status`). It never writes trust,
// never calls writeConfigValue and never backs anything up. Every failure
// becomes `null` / `error` on the result; nothing here throws.
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { CODEX_MCP_SERVERS } from './codex-config.js';
import {
  listHooks, readEffectiveConfig, withCodex, type CodexDeps, type CodexHook,
} from './codex-app-server.js';
import { CODEX_HOOKS_FILE } from './gate.js';

export interface CodexProbe {
  /** `codex --version`; null = not runnable. */
  version: string | null;
  /** `codex login status` exited 0; false = it ran and said no; null = could not run. */
  loggedIn: boolean | null;
  /** The project is `trusted` in Codex's effective config; null = app-server unavailable. */
  projectTrusted: boolean | null;
  /** Names from CODEX_MCP_SERVERS present in the effective config and not disabled. */
  mcpServers: string[];
  /** Hooks Codex lists from this project's .codex/hooks.json whose command names the gate hook. */
  gateHooks: { command: string; eventName: string; trustStatus: string; enabled: boolean }[];
  hookErrors: string[];
  /** Why the app-server could not be used. */
  error?: string;
}

const SPAWN_TIMEOUT_MS = 10_000;

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function realOrSelf(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/** Runs `bin args`; resolves the exit code and stdout, or null when it could not run at all. */
function run(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<{ code: number; stdout: string } | null> {
  return new Promise((resolve) => {
    try {
      execFile(bin, args, { env, cwd, timeout: SPAWN_TIMEOUT_MS, encoding: 'utf8' }, (err, stdout) => {
        if (!err) { resolve({ code: 0, stdout }); return; }
        const code = (err as NodeJS.ErrnoException & { code?: unknown }).code;
        // A numeric code is the process's own exit status; anything else (ENOENT, timeout kill) means it did not run.
        const killed = (err as { killed?: boolean }).killed === true;
        resolve(typeof code === 'number' && !killed ? { code, stdout: String(stdout) } : null);
      });
    } catch {
      resolve(null);
    }
  });
}

function commandNamesGate(command: string): boolean {
  return command.includes('gate-hook');
}

/** Probe Codex for the project in `root`. `deps` (bin, env, timeout) as for withCodex. */
export async function probeCodex(root: string, deps: CodexDeps = {}): Promise<CodexProbe> {
  const env = deps.env ?? process.env;
  const bin = deps.bin || env['CODEX_BIN']?.trim() || 'codex';
  const probe: CodexProbe = {
    version: null, loggedIn: null, projectTrusted: null, mcpServers: [], gateHooks: [], hookErrors: [],
  };

  const v = await run(bin, ['--version'], env, root);
  if (v && v.code === 0) probe.version = v.stdout.split('\n')[0]?.trim() || null;
  const login = await run(bin, ['login', 'status'], env, root);
  if (login) probe.loggedIn = login.code === 0;

  try {
    const realRoot = realpathSync(root);
    const { config, hooks, errors } = await withCodex(root, async (s) => {
      const config = await readEffectiveConfig(s, root);
      const listed = await listHooks(s, root);
      return { config, hooks: listed.hooks, errors: listed.errors };
    }, { ...deps, bin, env });

    const projects = config['projects'];
    const entry = isObject(projects) ? projects[realRoot] : undefined;
    probe.projectTrusted = isObject(entry) && entry['trust_level'] === 'trusted';

    const servers = config['mcp_servers'];
    if (isObject(servers)) {
      probe.mcpServers = CODEX_MCP_SERVERS.filter((n) => {
        const s = servers[n];
        return isObject(s) && s['enabled'] !== false;
      });
    }

    const hooksPath = realOrSelf(join(realRoot, CODEX_HOOKS_FILE));
    probe.gateHooks = hooks
      .filter((h: CodexHook) => realOrSelf(h.sourcePath) === hooksPath && commandNamesGate(h.command))
      .map((h) => ({ command: h.command, eventName: h.eventName, trustStatus: h.trustStatus, enabled: h.enabled }));
    probe.hookErrors = errors;
  } catch (e) {
    probe.error = (e as Error).message;
  }
  return probe;
}
