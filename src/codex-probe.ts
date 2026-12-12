// codex-probe — a READ-ONLY look at how Codex sees this project, for `doctor`.
//
// Codex silently ignores project config and hooks it does not trust, so a Codex
// install can look healthy while its safety gate is off. This probe asks Codex
// itself (one `app-server` session for config + hooks, plus two short spawns of
// the same binary for `--version` and `login status`). It never writes trust,
// never calls writeConfigValue and never backs anything up. Every failure
// becomes `null` / `error` on the result; nothing here throws.
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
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

/**
 * Runs `bin args` in its own process group. Resolves the exit code and stdout,
 * or null when it could not run or did not finish in `timeoutMs`; on timeout the
 * whole group is killed and nothing waits for it.
 */
function run(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, timeoutMs: number): Promise<{ code: number; stdout: string } | null> {
  return new Promise((resolve) => {
    let child: ChildProcessByStdio<null, Readable, null>;
    try {
      child = spawn(bin, args, { env, cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve(null);
      return;
    }
    let stdout = '';
    let done = false;
    const finish = (v: { code: number; stdout: string } | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => {
      try { if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
      child.stdout.destroy();
      finish(null);
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c: string) => { stdout += c; });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code === null ? null : { code, stdout }));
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

  const spawnMs = deps.timeoutMs ?? SPAWN_TIMEOUT_MS;
  const [v, login] = await Promise.all([
    run(bin, ['--version'], env, root, spawnMs),
    run(bin, ['login', 'status'], env, root, spawnMs),
  ]);
  if (v && v.code === 0) probe.version = v.stdout.split('\n')[0]?.trim() || null;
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
